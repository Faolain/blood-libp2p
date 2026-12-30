/*
 * p2p.webrtc: C11 shim between Blood and OpenSSL's DTLS 1.2 and 1.3.
 *
 * No sockets and no policy: datagrams go in and out through memory, and Blood checks the
 * certificate's fingerprint. A connection has one owner and is not thread safe, and neither is a
 * context, since it holds the half-made connection that takes the next hello.
 *
 * OpenSSL times its own retransmissions with the system clock, the only clock used here. Blood asks
 * how long is left (p2p_webrtc_conn_wait) and calls p2p_webrtc_conn_timeout.
 */

#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include <openssl/bio.h>
#include <openssl/bn.h>
#include <openssl/crypto.h>
#include <openssl/ec.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <openssl/srtp.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <openssl/x509_vfy.h>

#if OPENSSL_VERSION_NUMBER < 0x30000000L
#error "p2p.webrtc needs OpenSSL 3 or later"
#endif

/* DTLS 1.3 came with OpenSSL 4.1. Without it everything goes on with 1.2. */
#if defined(DTLS1_3_VERSION) && !defined(OPENSSL_NO_DTLS1_3)
#define WR_DTLS13 1
#else
#define WR_DTLS13 0
#endif

/* Results shared with ffi.blood. */
#define WR_OK       0
#define WR_DATA     1
#define WR_FAILED  -1
#define WR_CLOSED  -2

/* The most datagrams waiting to be sent. A handshake flight is far below it. */
#define WR_OUT_MAX   64
#define WR_COOKIE    32
/* A record's payload is at most 2^14 bytes (RFC 6347 4.1). */
#define WR_PLAIN_MAX 16384
#define WR_CERT_MAX  16384
/* New keys after this many records. AES-GCM is good for 2^24.5 (RFC 9147 4.5.3). */
#ifndef WR_REKEY
#define WR_REKEY     (1u << 23)
#endif

typedef struct wr_dgram {
    struct wr_dgram *next;
    size_t len;
    uint8_t bytes[];
} wr_dgram;

typedef struct {
    SSL_CTX *ssl;
    BIO_METHOD *method;
    uint32_t mtu;
    uint32_t resend_us;
    int dtls13; /* whether it speaks DTLS 1.3 too */
    struct wr_conn *listener; /* takes the next hello, made when needed */
} wr_ctx;

typedef struct wr_conn {
    wr_ctx *ctx;
    SSL *ssl;
    /* The datagram being read. It belongs to the caller, who waits. */
    const uint8_t *in;
    size_t in_len;
    int peek;
    int up; /* the handshake is over. OpenSSL calls a change of keys in DTLS 1.3 another one. */
    uint32_t sent;
    wr_dgram *out_first;
    wr_dgram *out_last;
    size_t out_count;
    uint8_t cookie[WR_COOKIE]; /* the one that Blood has found right */
} wr_conn;

/* ------------------------------------------------------------------ BIO: datagrams in memory */

static int wr_bio_write(BIO *b, const char *data, int len) {
    wr_conn *c = BIO_get_data(b);
    BIO_clear_retry_flags(b);
    if (!c || len <= 0) return -1;
    /* Beyond the limit it is lost, as on any network. */
    if (c->out_count >= WR_OUT_MAX) return len;
    wr_dgram *d = malloc(sizeof(*d) + (size_t)len);
    if (!d) return len;
    d->next = NULL;
    d->len = (size_t)len;
    memcpy(d->bytes, data, (size_t)len);
    if (c->out_last) c->out_last->next = d; else c->out_first = d;
    c->out_last = d;
    c->out_count++;
    return len;
}

static int wr_bio_read(BIO *b, char *out, int cap) {
    wr_conn *c = BIO_get_data(b);
    BIO_clear_retry_flags(b);
    if (!c || !c->in || cap <= 0) {
        BIO_set_retry_read(b);
        return -1;
    }
    size_t n = c->in_len < (size_t)cap ? c->in_len : (size_t)cap;
    memcpy(out, c->in, n);
    if (!c->peek) c->in = NULL;
    return (int)n;
}

static long wr_bio_ctrl(BIO *b, int cmd, long num, void *ptr) {
    wr_conn *c = BIO_get_data(b);
    (void)ptr;
    switch (cmd) {
    case BIO_CTRL_FLUSH:
    case BIO_CTRL_DUP:
        return 1;
    case BIO_CTRL_DGRAM_SET_PEEK_MODE:
        if (c) c->peek = num != 0;
        return 1;
    case BIO_CTRL_DGRAM_QUERY_MTU:
    case BIO_CTRL_DGRAM_GET_MTU:
    case BIO_CTRL_DGRAM_GET_FALLBACK_MTU:
        return c ? (long)c->ctx->mtu : 0;
    case BIO_CTRL_DGRAM_GET_MTU_OVERHEAD:
        return 0; /* our MTU is that of the datagram's contents */
    case BIO_CTRL_PENDING:
        return c && c->in ? (long)c->in_len : 0;
    default:
        return 0;
    }
}

static int wr_bio_create(BIO *b) {
    BIO_set_init(b, 1);
    return 1;
}

/* ------------------------------------------------------------------ callbacks */

/* Any certificate will do here: Blood compares fingerprints, and the Noise handshake binds them to
 * the peer's identity. OpenSSL still checks that the peer signed with the certificate's key. */
static int wr_any_cert(X509_STORE_CTX *store, void *arg) {
    (void)arg;
    X509_STORE_CTX_set_error(store, X509_V_OK);
    return 1;
}

static int wr_cookie_new(SSL *ssl, unsigned char *out, unsigned int *len) {
    wr_conn *c = SSL_get_app_data(ssl);
    if (!c) return 0;
    memcpy(out, c->cookie, WR_COOKIE);
    *len = WR_COOKIE;
    return 1;
}

static int wr_cookie_check(SSL *ssl, const unsigned char *cookie, unsigned int len) {
    wr_conn *c = SSL_get_app_data(ssl);
    return c && len == WR_COOKIE && CRYPTO_memcmp(c->cookie, cookie, WR_COOKIE) == 0;
}

static unsigned int wr_timer(SSL *ssl, unsigned int last_us) {
    wr_conn *c = SSL_get_app_data(ssl);
    unsigned int first = c ? c->ctx->resend_us : 1000000;
    if (last_us == 0) return first;
    return last_us >= 8 * first ? last_us : 2 * last_us;
}

/* ------------------------------------------------------------------ certificates */

static int wr_export(int len, const unsigned char *der, uint8_t *out, size_t cap, size_t *written) {
    if (len <= 0 || (size_t)len > cap) return -1;
    memcpy(out, der, (size_t)len);
    *written = (size_t)len;
    return 0;
}

/* Makes a P-256 key and a self-signed certificate for it, valid from `from_s` to `until_s`. */
int32_t p2p_webrtc_cert_new(int64_t from_s, int64_t until_s, uint8_t *cert, size_t cert_cap, uint8_t *key, size_t key_cap,
                            size_t *cert_len, size_t *key_len) {
    int32_t rc = WR_FAILED;
    unsigned char *cert_der = NULL, *key_der = NULL;
    int cert_n = 0, key_n = 0;
    PKCS8_PRIV_KEY_INFO *p8 = NULL;
    unsigned char serial[16];
    BIGNUM *number = NULL;
    X509 *x = X509_new();
    EVP_PKEY *pk = EVP_EC_gen("P-256");
    X509_NAME *name = X509_NAME_new();
    if (!x || !pk || !name || RAND_bytes(serial, sizeof(serial)) != 1) goto done;
    serial[0] = (unsigned char)((serial[0] & 0x7f) | 0x40); /* positive, and never short */
    number = BN_bin2bn(serial, sizeof(serial), NULL);
    if (!number || !BN_to_ASN1_INTEGER(number, X509_get_serialNumber(x))) goto done;
    if (!X509_NAME_add_entry_by_txt(name, "CN", MBSTRING_ASC, (const unsigned char *)"WebRTC", -1, -1, 0)) goto done;
    if (!X509_set_version(x, X509_VERSION_3) || !X509_set_subject_name(x, name) || !X509_set_issuer_name(x, name)) goto done;
    if (!ASN1_TIME_set(X509_getm_notBefore(x), (time_t)from_s) || !ASN1_TIME_set(X509_getm_notAfter(x), (time_t)until_s)) goto done;
    if (!X509_set_pubkey(x, pk) || !X509_sign(x, pk, EVP_sha256())) goto done;
    p8 = EVP_PKEY2PKCS8(pk);
    if (!p8) goto done;
    cert_n = i2d_X509(x, &cert_der);
    key_n = i2d_PKCS8_PRIV_KEY_INFO(p8, &key_der);
    if (wr_export(cert_n, cert_der, cert, cert_cap, cert_len) || wr_export(key_n, key_der, key, key_cap, key_len)) goto done;
    rc = WR_OK;
done:
    if (key_der) OPENSSL_clear_free(key_der, key_n > 0 ? (size_t)key_n : 0);
    OPENSSL_free(cert_der);
    PKCS8_PRIV_KEY_INFO_free(p8);
    BN_free(number);
    X509_NAME_free(name);
    EVP_PKEY_free(pk);
    X509_free(x);
    ERR_clear_error();
    return rc;
}

/* ------------------------------------------------------------------ context */

static void wr_conn_drop(wr_conn *c) {
    if (!c) return;
    SSL_free(c->ssl);
    while (c->out_first) {
        wr_dgram *d = c->out_first;
        c->out_first = d->next;
        free(d);
    }
    free(c);
}

void p2p_webrtc_ctx_free(wr_ctx *ctx) {
    if (!ctx) return;
    wr_conn_drop(ctx->listener);
    SSL_CTX_free(ctx->ssl);
    BIO_meth_free(ctx->method);
    free(ctx);
}

/* The newest version, and the key exchanges for it. The slash has a server insist on the hybrid with
 * whoever knows it, and the star has a client send a key for that alone: given the choice, Firefox takes
 * X25519. A server without the hybrid asks for another key, which costs a round trip. */
static int wr_ctx_newest(wr_ctx *ctx, int32_t dtls13) {
    SSL_CTX *s = ctx->ssl;
#if WR_DTLS13
    if (dtls13 && SSL_CTX_set_max_proto_version(s, DTLS1_3_VERSION)) {
        ctx->dtls13 = 1;
        if (!SSL_CTX_set_ciphersuites(s, "TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256")) return -1;
        /* Nobody resumes a session here. */
        if (!SSL_CTX_set_num_tickets(s, 0)) return -1;
        if (SSL_CTX_set1_groups_list(s, "*X25519MLKEM768/X25519:P-256:P-384")) return 0;
    }
#endif
    (void)dtls13;
    if (!ctx->dtls13 && !SSL_CTX_set_max_proto_version(s, DTLS1_2_VERSION)) return -1;
    return SSL_CTX_set1_groups_list(s, "X25519:P-256:P-384") ? 0 : -1;
}

static int wr_ctx_set(wr_ctx *ctx, const uint8_t *cert, size_t cert_len, const uint8_t *key, size_t key_len) {
    SSL_CTX *s = ctx->ssl;
    if (cert_len > INT_MAX || key_len > INT_MAX) return -1;
    if (!SSL_CTX_set_min_proto_version(s, DTLS1_2_VERSION)) return -1;
    /* What RFC 8827 6.5 asks for, all with forward secrecy and authenticated encryption. */
    if (!SSL_CTX_set_cipher_list(s, "ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:"
                                    "ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:"
                                    "ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305")) return -1;
    SSL_CTX_set_options(s, SSL_OP_NO_QUERY_MTU | SSL_OP_NO_TICKET | SSL_OP_NO_RENEGOTIATION | SSL_OP_NO_COMPRESSION);
    SSL_CTX_set_session_cache_mode(s, SSL_SESS_CACHE_OFF);
    SSL_CTX_set_verify(s, SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT, NULL);
    SSL_CTX_set_cert_verify_callback(s, wr_any_cert, NULL);
    SSL_CTX_set_max_cert_list(s, WR_CERT_MAX);
    SSL_CTX_set_cookie_generate_cb(s, wr_cookie_new);
    SSL_CTX_set_cookie_verify_cb(s, wr_cookie_check);
    /* Nothing here carries media, but WebRTC libraries (pion) refuse a peer that settles no profile. */
    if (SSL_CTX_set_tlsext_use_srtp(s, "SRTP_AEAD_AES_128_GCM:SRTP_AES128_CM_SHA1_80") != 0) return -1;
    if (SSL_CTX_use_certificate_ASN1(s, (int)cert_len, cert) != 1) return -1;
    const unsigned char *p = key;
    EVP_PKEY *pk = d2i_AutoPrivateKey(NULL, &p, (long)key_len);
    if (!pk) return -1;
    int ok = SSL_CTX_use_PrivateKey(s, pk) == 1 && SSL_CTX_check_private_key(s) == 1;
    EVP_PKEY_free(pk);
    return ok ? 0 : -1;
}

/* `mtu` is the largest datagram to send, `resend_us` the first wait before a flight is repeated.
 * With `dtls13` 0 there is only DTLS 1.2. */
wr_ctx *p2p_webrtc_ctx_new(const uint8_t *cert, size_t cert_len, const uint8_t *key, size_t key_len, uint32_t mtu,
                           uint32_t resend_us, int32_t dtls13) {
    wr_ctx *ctx = calloc(1, sizeof(*ctx));
    if (!ctx) return NULL;
    ctx->ssl = SSL_CTX_new(DTLS_method());
    ctx->method = BIO_meth_new(BIO_get_new_index() | BIO_TYPE_SOURCE_SINK, "p2p.webrtc datagrams");
    ctx->mtu = mtu;
    ctx->resend_us = resend_us;
    if (!ctx->ssl || !ctx->method) goto bad;
    if (!BIO_meth_set_write(ctx->method, wr_bio_write) || !BIO_meth_set_read(ctx->method, wr_bio_read) ||
        !BIO_meth_set_ctrl(ctx->method, wr_bio_ctrl) || !BIO_meth_set_create(ctx->method, wr_bio_create)) goto bad;
    if (wr_ctx_newest(ctx, dtls13) != 0 || wr_ctx_set(ctx, cert, cert_len, key, key_len) != 0) goto bad;
    ERR_clear_error();
    return ctx;
bad:
    ERR_clear_error();
    p2p_webrtc_ctx_free(ctx);
    return NULL;
}

/* Whether it speaks DTLS 1.3. */
int32_t p2p_webrtc_ctx_dtls13(wr_ctx *ctx) { return ctx->dtls13; }

/* ------------------------------------------------------------------ connections */

static wr_conn *wr_conn_new(wr_ctx *ctx) {
    wr_conn *c = calloc(1, sizeof(*c));
    if (!c) return NULL;
    c->ctx = ctx;
    c->ssl = SSL_new(ctx->ssl);
    BIO *b = BIO_new(ctx->method);
    if (!c->ssl || !b) {
        BIO_free(b);
        wr_conn_drop(c);
        return NULL;
    }
    BIO_set_data(b, c);
    SSL_set_bio(c->ssl, b, b);
    SSL_set_app_data(c->ssl, c);
    SSL_set_mtu(c->ssl, (long)ctx->mtu);
    DTLS_set_timer_cb(c->ssl, wr_timer);
    return c;
}

/* A connection that has yet to be told its role. */
wr_conn *p2p_webrtc_conn_new(wr_ctx *ctx) {
    wr_conn *c = wr_conn_new(ctx);
    ERR_clear_error();
    return c;
}

/* Before the first p2p_webrtc_conn_read. A server made this way asks for no cookie, so the client's
 * address must have been proven by other means. */
void p2p_webrtc_conn_role(wr_conn *c, int32_t client) {
    if (client) SSL_set_connect_state(c->ssl); else SSL_set_accept_state(c->ssl);
}

/* Hands out the next datagram to send. 1 if there was one. One longer than `cap` is dropped. */
int32_t p2p_webrtc_conn_out(wr_conn *c, uint8_t *out, size_t cap, size_t *written) {
    *written = 0;
    while (c->out_first) {
        wr_dgram *d = c->out_first;
        c->out_first = d->next;
        if (!c->out_first) c->out_last = NULL;
        c->out_count--;
        size_t n = d->len;
        if (n <= cap) memcpy(out, d->bytes, n);
        free(d);
        if (n > cap) continue;
        *written = n;
        return 1;
    }
    return 0;
}

/* DTLS 1.2: takes a ClientHello with a cookie that Blood has found right, and makes the connection, which has yet
 * to go on with its handshake (p2p_webrtc_conn_read). NULL for a hello that OpenSSL can't read. What it
 * may answer to one goes to `out`. */
wr_conn *p2p_webrtc_listen(wr_ctx *ctx, const uint8_t *dgram, size_t len, const uint8_t *cookie, size_t cookie_len, uint8_t *out,
                           size_t cap, size_t *written) {
    *written = 0;
    if (cookie_len != WR_COOKIE || len == 0 || len > INT_MAX) return NULL;
    if (!ctx->listener) ctx->listener = wr_conn_new(ctx);
    wr_conn *c = ctx->listener;
    BIO_ADDR *who = BIO_ADDR_new();
    if (!c || !who) {
        BIO_ADDR_free(who);
        return NULL;
    }
    memcpy(c->cookie, cookie, WR_COOKIE);
    c->in = dgram;
    c->in_len = len;
    ERR_clear_error();
    int rc = DTLSv1_listen(c->ssl, who);
    BIO_ADDR_free(who);
    ERR_clear_error();
    c->in = NULL;
    c->peek = 0;
    (void)p2p_webrtc_conn_out(c, out, cap, written);
    if (rc > 0) {
        ctx->listener = NULL;
#if WR_DTLS13
        /* DTLSv1_listen takes DTLS 1.3 away. Blood brings only hellos without it here, and the client is told
         * that we have it: whoever has it too will know that somebody else took it out of the hello. */
        if (ctx->dtls13 && !SSL_set_max_proto_version(c->ssl, DTLS1_3_VERSION)) {
            wr_conn_drop(c);
            return NULL;
        }
#endif
        return c;
    }
    if (rc < 0) {
        /* Its state can no longer be trusted. */
        wr_conn_drop(c);
        ctx->listener = NULL;
    }
    return NULL;
}

void p2p_webrtc_conn_free(wr_conn *c) { wr_conn_drop(c); }

/* What a call that got no data means. */
static int32_t wr_verdict(wr_conn *c, int rc) {
    int why = SSL_get_error(c->ssl, rc);
    int closed = (SSL_get_shutdown(c->ssl) & SSL_RECEIVED_SHUTDOWN) != 0;
    ERR_clear_error();
    if (closed || why == SSL_ERROR_ZERO_RETURN) return WR_CLOSED;
    return why == SSL_ERROR_WANT_READ || why == SSL_ERROR_WANT_WRITE ? WR_OK : WR_FAILED;
}

static int wr_up(wr_conn *c) {
    if (!c->up) c->up = SSL_is_init_finished(c->ssl);
    return c->up;
}

/* Starts or goes on with the handshake, reading from `dgram`, which may be empty. Once that is over it
 * reads one record. Call it again without a datagram while it answers WR_DATA. */
int32_t p2p_webrtc_conn_read(wr_conn *c, const uint8_t *dgram, size_t len, uint8_t *out, size_t cap, size_t *written) {
    *written = 0;
    if (cap < WR_PLAIN_MAX || cap > INT_MAX) return WR_FAILED;
    c->in = len > 0 ? dgram : NULL;
    c->in_len = len;
    ERR_clear_error();
    int32_t verdict = WR_OK;
    if (!wr_up(c)) {
        int rc = SSL_do_handshake(c->ssl);
        if (rc != 1) verdict = wr_verdict(c, rc);
    }
    if (verdict == WR_OK && wr_up(c)) {
        int n = SSL_read(c->ssl, out, (int)cap);
        if (n > 0) {
            *written = (size_t)n;
            verdict = WR_DATA;
        } else {
            verdict = wr_verdict(c, n);
        }
    }
    c->in = NULL;
    return verdict;
}

int32_t p2p_webrtc_conn_ready(wr_conn *c) { return wr_up(c) ? 1 : 0; }

/* The version as it is on the wire, 0 before it is settled, and the name of the key exchange if OpenSSL tells it. */
int32_t p2p_webrtc_conn_dtls(wr_conn *c, uint8_t *group, size_t cap, size_t *written) {
    *written = 0;
    if (!wr_up(c)) return 0;
#if OPENSSL_VERSION_NUMBER >= 0x30200000L
    const char *name = SSL_get0_group_name(c->ssl);
    size_t n = name ? strlen(name) : 0;
    if (n > 0 && n <= cap) {
        memcpy(group, name, n);
        *written = n;
    }
#else
    (void)group;
    (void)cap;
#endif
    ERR_clear_error();
    return SSL_version(c->ssl);
}

/* Sends one record. */
int32_t p2p_webrtc_conn_write(wr_conn *c, const uint8_t *data, size_t len) {
    if (len == 0 || len > WR_PLAIN_MAX || !wr_up(c)) return WR_FAILED;
    ERR_clear_error();
#if WR_DTLS13
    if (++c->sent == WR_REKEY && SSL_version(c->ssl) == DTLS1_3_VERSION) {
        c->sent = 0;
        (void)SSL_key_update(c->ssl, SSL_KEY_UPDATE_NOT_REQUESTED);
    }
#endif
    int rc = SSL_write(c->ssl, data, (int)len);
    ERR_clear_error();
    return rc > 0 ? WR_OK : WR_FAILED;
}

/* Tells the peer that this is the end. */
void p2p_webrtc_conn_close(wr_conn *c) {
    ERR_clear_error();
    if (wr_up(c)) (void)SSL_shutdown(c->ssl);
    ERR_clear_error();
}

/* Nanoseconds until p2p_webrtc_conn_timeout has something to do; UINT64_MAX for never. */
uint64_t p2p_webrtc_conn_wait(wr_conn *c) {
    struct timeval left;
    if (DTLSv1_get_timeout(c->ssl, &left) != 1) return UINT64_MAX;
    return (uint64_t)left.tv_sec * 1000000000u + (uint64_t)left.tv_usec * 1000u;
}

int32_t p2p_webrtc_conn_timeout(wr_conn *c) {
    ERR_clear_error();
    long rc = DTLSv1_handle_timeout(c->ssl);
    ERR_clear_error();
    return rc < 0 ? WR_FAILED : WR_OK;
}

/* The peer's certificate in DER, and its length; 0 if there is none or it does not fit. */
size_t p2p_webrtc_conn_cert(wr_conn *c, uint8_t *out, size_t cap) {
    X509 *x = SSL_get0_peer_certificate(c->ssl);
    unsigned char *der = NULL;
    size_t n = 0;
    if (x && wr_export(i2d_X509(x, &der), der, out, cap, &n) != 0) n = 0;
    OPENSSL_free(der);
    ERR_clear_error();
    return n;
}
