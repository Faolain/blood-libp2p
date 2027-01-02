/*
 * p2p.quic: C11 shim between Blood and libngtcp2 + libngtcp2_crypto_ossl + OpenSSL.
 *
 * Adapted from `pkg/quic/quic_shim.c` of https://github.com/anomalyco/blood,
 * commit b34cf79772b46fe65b51369d27e9991ac6826802. LICENSE.anomaly holds its MIT licence.
 * Every change is marked "p2p:" where it stands. In short:
 *
 * - exported symbols are named p2p_quic_* so that both shims can be linked into one program;
 * - one TLS context serves both roles, always presents our certificate, and asks for one;
 * - OpenSSL's chain check is replaced by a callback that keeps the one certificate the peer sent.
 *   OpenSSL still checks the CertificateVerify signature against that certificate's key;
 * - no stream can be opened, read, written or seen until p2p_quic_conn_accept_peer, which Blood
 *   calls once the libp2p checks have passed;
 * - streams are given back by bq_stream_finish;
 * - ALPN is checked on both sides, not only by the client;
 * - failures are answered with CONNECTION_CLOSE carrying the right code (p2p_quic_conn_abort);
 * - Retry, refusal and invalid-token replies to a client's first packet;
 * - a connection may speak HTTP/3 (ALPN h3) for WebTransport instead of libp2p, see "WebTransport";
 * - many packets can be written in one call, for UDP segmentation offload;
 * - acknowledgements with a fresh gap are held back, see bq_ack_gap;
 * - packet numbers take two bytes at least, see bq_wide_head;
 * - acknowledgements name packets that ngtcp2 has read and forgotten, see bq_ack_more;
 * - DATAGRAM frames only if they are asked for, in queues of their own, see "Datagrams";
 * - upstream's datagrams, socket calls, key update and statistics are gone.
 *
 * As upstream: no cryptography here, TX bytes sit in chunks that do not move until acknowledged,
 * RX queues are bounded by flow control, and the only global is the one-time library set-up.
 */

#ifdef __linux__
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif

#include <arpa/inet.h>
#include <limits.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#if defined(__aarch64__) && defined(__linux__)
#include <asm/hwcap.h>
#include <sys/auxv.h>
#endif

#include <ngtcp2/ngtcp2.h>
#include <ngtcp2/ngtcp2_crypto.h>
#include <ngtcp2/ngtcp2_crypto_ossl.h>

#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <openssl/x509_vfy.h>

#if NGTCP2_VERSION_NUM < 0x011800
#error "p2p.quic needs ngtcp2 1.24 or later"
#endif

/* -------------------------------------------------------------------------- */
/* Flat C-ABI status/error codes shared with `ffi.blood`             */
/* -------------------------------------------------------------------------- */

#define BQ_OK                     0
#define BQ_ERR_INVALID_ARG       -1
#define BQ_ERR_NOMEM             -2
#define BQ_ERR_TLS               -3
#define BQ_ERR_PROTO             -4
#define BQ_ERR_INVALID_STATE     -5
#define BQ_ERR_STREAM_NOT_FOUND  -6
#define BQ_ERR_STREAM_LIMIT      -7
#define BQ_ERR_STREAM_STATE      -8
#define BQ_ERR_FLOW_CONTROL      -9
#define BQ_ERR_WOULD_BLOCK       -10
#define BQ_ERR_CLOSING           -11
#define BQ_ERR_DRAINING          -12
#define BQ_ERR_IDLE_CLOSE        -13
#define BQ_ERR_HANDSHAKE_TIMEOUT -14
#define BQ_ERR_BUF_TOO_SMALL     -15
#define BQ_ERR_VERSION_NEG       -16
#define BQ_ERR_DROP_CONN         -17
#define BQ_ERR_INTERNAL          -18
#define BQ_ERR_DISCARD           -19
#define BQ_ERR_RETRY             -20 /* p2p: ngtcp2 wants the address validated first */
#define BQ_ERR_TOKEN             -21 /* p2p: a Retry token that does not verify */
#define BQ_ERR_DATAGRAM_SIZE     -22 /* p2p */

/* Event tags matching `ffi.blood` */
#define BQ_EV_HANDSHAKE_COMPLETED 1u
#define BQ_EV_STREAM_OPENED       2u
#define BQ_EV_STREAM_READABLE     3u
#define BQ_EV_STREAM_WRITABLE     4u
#define BQ_EV_STREAM_RESET        5u
#define BQ_EV_STREAM_STOP_SENDING 6u
#define BQ_EV_DATAGRAMS           7u /* p2p: some wait for p2p_quic_datagram_take */
#define BQ_EV_DATAGRAM_LOST       8u /* p2p: `code` is its number */

#define BQ_SCID_LEN               16u
#define BQ_CHUNK_SMALL            4096u
#define BQ_CHUNK_MED              16384u
#define BQ_CHUNK_LARGE            65536u
#define BQ_MAX_FREE_SMALL         4u
#define BQ_MAX_FREE_MED           4u
#define BQ_MAX_FREE_LARGE         8u
#define BQ_MAX_EVENTS             65536u
#define BQ_MAX_TX_BUF_PER_STREAM  (2u * 1024u * 1024u)
#define BQ_EARLY_PKTS             32u   /* p2p: see bq_keep_early */
#define BQ_HELD_ACK               512u /* p2p: no longer packet is kept, see bq_ack_gap */
#define BQ_HELD_ACKS              4u   /* p2p: nor more of them */
#define BQ_ACKED                  512u /* p2p: ranges in bq_conn.acked */
#define BQ_ACK_RANGES             33u  /* p2p: ngtcp2 reads no more of a frame */
#define BQ_ACK_BYTES              (BQ_ACK_RANGES * 16u + 32u) /* p2p: nor is a frame of that many ranges longer */
#define BQ_LONGEST_PKT            2048u /* p2p: longer ones aren't read again, see BQ_ACK_ROOM */
#define BQ_GOT                    256u /* p2p: ranges in bq_conn.got, as many gaps as ngtcp2 keeps to tell copies */
#define BQ_GOT_TOLD               3u   /* p2p: how often a packet is named, see bq_ack_more */
#define BQ_MORE_RANGES            64u  /* p2p: added to an acknowledgement at most */
#define BQ_MORE_PKT               1500u /* p2p: no longer packet gets them */
#define BQ_RX_PENDING             8u   /* p2p: see bq_rx_note; ngtcp2 keeps 4 packets that come before their keys */
#define BQ_LATE                   32u  /* p2p: gaps in bq_conn.late_gaps */
#define BQ_GAP_REAL               16u  /* p2p: see bq_late_expire */
#define BQ_FULL_PKT               1444u /* p2p: the longest packet that ngtcp2 probes the path with */
#define BQ_NUMBERS                4096u /* p2p: see bq_note_number */
#define BQ_SKIPPED                16u  /* p2p: see bq_note_number */
#define BQ_MAX_PEER_CERT          16384u /* p2p */
/* p2p: of a server whose certificate comes from an authority */
#define BQ_MAX_PEER_CHAIN         65536u
#define BQ_MAX_PEER_CHAIN_CERTS   16
/* p2p: see bq_resume */
#define BQ_TICKET_FOR_S           3600u
#define BQ_PROOF_FOR_S            86400u
#define BQ_TICKET_KEYS            80u
#define BQ_TICKET_HEAD            8u     /* its number, before what Blood wants to remember */
#define BQ_MAX_WHO                4096u
#define BQ_MAX_SESSIONS           4u     /* from one connection */
#define BQ_MAX_SESSION            8192u
#define BQ_USED_SLOTS             32768u /* a power of two */
#define BQ_USED_SOON              16384u /* then there is a new key */
#define BQ_USED_FULL              24576u /* and with this many no ticket is taken */
#define BQ_RESET_KEY              32u /* p2p: see p2p_quic_write_reset */
#define BQ_RETRY_TOKEN_LIFE       (10u * NGTCP2_SECONDS) /* p2p */

/* -------------------------------------------------------------------------- */
/* Flat C-ABI data structs                                                    */
/* -------------------------------------------------------------------------- */

typedef struct {
    uint8_t ip[16];
    uint32_t scope_id;
    uint16_t port;
    uint8_t family; /* 4 = IPv4, 6 = IPv6 */
    uint8_t pad;
} bq_addr;

typedef struct {
    uint64_t max_idle_timeout_ns;
    uint64_t initial_max_data;
    uint64_t initial_max_stream_data_bidi_local;
    uint64_t initial_max_stream_data_bidi_remote;
    uint64_t initial_max_streams_bidi;
    uint64_t max_udp_payload_size;
    uint64_t keep_alive_ns;
    uint64_t handshake_timeout_ns;
    uint64_t max_window;        /* p2p: what the connection's receive window may grow to */
    uint64_t max_stream_window; /* p2p: and a stream's */
    uint64_t send_buffer;       /* p2p: see bq_send_room */
    uint64_t congestion;        /* p2p: an ngtcp2_cc_algo */
    uint64_t datagrams;         /* p2p: how much of them may wait to be taken, 0 for none at all */
} bq_transport_cfg;

/* p2p: what Blood asks about a connection, in one call. */
typedef struct {
    uint64_t smoothed_rtt_ns;
    uint64_t pto_ns;
    uint64_t streams_bidi_left;
    uint64_t tracked_streams;
    uint64_t close_code;
    uint32_t close_is_app;
    uint32_t scids_changed; /* or the peer's; since the last p2p_quic_conn_scids */
    uint32_t peer_cert_len; /* 0 before the certificate came and after it was accepted */
    uint32_t web;           /* the connection speaks HTTP/3 */
    uint32_t resumed;       /* the peer is known from an earlier session: see p2p_quic_conn_peer_cert */
    uint32_t sessions;      /* for p2p_quic_conn_take_session */
    uint64_t pkt_sent;      /* and what follows: ngtcp2's counts since the connection began */
    uint64_t bytes_sent;
    uint64_t pkt_recv;
    uint64_t bytes_recv;
    uint64_t pkt_lost;
    uint64_t bytes_lost;
    uint64_t unsent;        /* as p2p_quic_conn_unsent answers */
    uint64_t congestion;    /* the ngtcp2_cc_algo that the connection was made with */
} bq_conn_info;

/* p2p: the version-independent header (RFC 8999). */
typedef struct {
    uint8_t dcid[NGTCP2_MAX_CIDLEN];
    uint32_t dcid_len;
    uint32_t kind; /* 0 = known version or short header, 1 = possible Initial, 2 = other version */
} bq_route;

typedef struct {
    uint32_t kind;
    uint32_t extra;
    int64_t stream_id;
    uint64_t code;
} bq_event;

/* -------------------------------------------------------------------------- */
/* One-time OpenSSL / ngtcp2_crypto_ossl initialization                       */
/* -------------------------------------------------------------------------- */

static pthread_once_t g_bq_init_once = PTHREAD_ONCE_INIT;
static int g_bq_init_ok = 0;

static void bq_do_init(void) {
    if (ngtcp2_crypto_ossl_init() == 0) {
        g_bq_init_ok = 1;
    }
}

static int bq_ensure_init(void) {
    pthread_once(&g_bq_init_once, bq_do_init);
    return g_bq_init_ok ? 0 : -1;
}

static void bq_set_err(uint8_t *err_buf, size_t err_cap, size_t *err_len, const char *msg) {
    if (!err_len) return;
    if (!err_buf || err_cap == 0 || !msg) {
        *err_len = 0;
        return;
    }
    size_t n = strlen(msg);
    if (n > err_cap) n = err_cap;
    memcpy(err_buf, msg, n);
    *err_len = n;
}

static void bq_set_ossl_err(uint8_t *err_buf, size_t err_cap, size_t *err_len, const char *fallback) {
    unsigned long e = ERR_get_error();
    if (e != 0) {
        char buf[256];
        ERR_error_string_n(e, buf, sizeof(buf));
        bq_set_err(err_buf, err_cap, err_len, buf);
        while (ERR_get_error() != 0) {}
    } else {
        bq_set_err(err_buf, err_cap, err_len, fallback);
    }
}

static int bq_addr_to_sockaddr(const bq_addr *a, struct sockaddr_storage *ss, socklen_t *out_len) {
    memset(ss, 0, sizeof(*ss));
    if (a->family == 4) {
        struct sockaddr_in *s4 = (struct sockaddr_in *)ss;
        s4->sin_family = AF_INET;
        s4->sin_port = htons(a->port);
        memcpy(&s4->sin_addr, a->ip, 4);
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__)
        s4->sin_len = (uint8_t)sizeof(struct sockaddr_in);
#endif
        *out_len = (socklen_t)sizeof(struct sockaddr_in);
        return 0;
    } else if (a->family == 6) {
        struct sockaddr_in6 *s6 = (struct sockaddr_in6 *)ss;
        s6->sin6_family = AF_INET6;
        s6->sin6_port = htons(a->port);
        s6->sin6_scope_id = a->scope_id;
        memcpy(&s6->sin6_addr, a->ip, 16);
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__)
        s6->sin6_len = (uint8_t)sizeof(struct sockaddr_in6);
#endif
        *out_len = (socklen_t)sizeof(struct sockaddr_in6);
        return 0;
    }
    return -1;
}

static void bq_sockaddr_to_addr(const struct sockaddr *sa, socklen_t salen, bq_addr *out) {
    memset(out, 0, sizeof(*out));
    if (!sa || salen < (socklen_t)sizeof(struct sockaddr)) return;
    if (sa->sa_family == AF_INET && salen >= (socklen_t)sizeof(struct sockaddr_in)) {
        struct sockaddr_in s4;
        memcpy(&s4, sa, sizeof(s4));
        out->family = 4;
        out->port = ntohs(s4.sin_port);
        memcpy(out->ip, &s4.sin_addr, 4);
    } else if (sa->sa_family == AF_INET6 && salen >= (socklen_t)sizeof(struct sockaddr_in6)) {
        struct sockaddr_in6 s6;
        memcpy(&s6, sa, sizeof(s6));
        out->family = 6;
        out->port = ntohs(s6.sin6_port);
        out->scope_id = s6.sin6_scope_id;
        memcpy(out->ip, &s6.sin6_addr, 16);
    }
}

static void bq_copy_path(const ngtcp2_path *path, bq_addr *local, bq_addr *remote) {
    memset(local, 0, sizeof(*local));
    memset(remote, 0, sizeof(*remote));
    if (path && path->local.addr) bq_sockaddr_to_addr(path->local.addr, path->local.addrlen, local);
    if (path && path->remote.addr) bq_sockaddr_to_addr(path->remote.addr, path->remote.addrlen, remote);
}

static int32_t bq_map_ngtcp2_err(int rv) {
    if (rv >= 0) return BQ_OK;
    switch (rv) {
    case NGTCP2_ERR_INVALID_ARGUMENT: return BQ_ERR_INVALID_ARG;
    case NGTCP2_ERR_NOMEM: return BQ_ERR_NOMEM;
    case NGTCP2_ERR_CRYPTO: return BQ_ERR_TLS;
    case NGTCP2_ERR_INVALID_STATE: return BQ_ERR_INVALID_STATE;
    case NGTCP2_ERR_STREAM_NOT_FOUND: return BQ_ERR_STREAM_NOT_FOUND;
    case NGTCP2_ERR_STREAM_ID_BLOCKED:
    case NGTCP2_ERR_STREAM_LIMIT: return BQ_ERR_STREAM_LIMIT;
    case NGTCP2_ERR_STREAM_STATE:
    case NGTCP2_ERR_STREAM_SHUT_WR: return BQ_ERR_STREAM_STATE;
    case NGTCP2_ERR_STREAM_DATA_BLOCKED:
    case NGTCP2_ERR_FLOW_CONTROL: return BQ_ERR_FLOW_CONTROL;
    case NGTCP2_ERR_CLOSING: return BQ_ERR_CLOSING;
    case NGTCP2_ERR_DRAINING: return BQ_ERR_DRAINING;
    case NGTCP2_ERR_IDLE_CLOSE: return BQ_ERR_IDLE_CLOSE;
    case NGTCP2_ERR_HANDSHAKE_TIMEOUT: return BQ_ERR_HANDSHAKE_TIMEOUT;
    case NGTCP2_ERR_NOBUF: return BQ_ERR_BUF_TOO_SMALL;
    case NGTCP2_ERR_RECV_VERSION_NEGOTIATION:
    case NGTCP2_ERR_VERSION_NEGOTIATION:
    case NGTCP2_ERR_VERSION_NEGOTIATION_FAILURE: return BQ_ERR_VERSION_NEG;
    case NGTCP2_ERR_DROP_CONN: return BQ_ERR_DROP_CONN;
    case NGTCP2_ERR_DISCARD_PKT: return BQ_ERR_DISCARD;
    case NGTCP2_ERR_RETRY: return BQ_ERR_RETRY;
    default: return BQ_ERR_PROTO;
    }
}

/* -------------------------------------------------------------------------- */
/* Reusable TLS context                                                       */
/* -------------------------------------------------------------------------- */

/* p2p: what a context has to have to resume sessions. OpenSSL makes the tickets and encrypts them, with a key that
 * exists only here and is replaced after an hour, and then no ticket from before works any more. Each is good once: `used` has the
 * numbers of those that came back, in a hash table with open addressing. Connections may read on several threads, hence the lock.
 * It doesn't guard the key, which OpenSSL reads when a ClientHello shows a ticket and when it makes one. So the key changes only on
 * the thread that owns the endpoint, which also makes the tickets, and while no other thread has a connection in its handshake.
 * Open connections may be at work elsewhere: nothing in them reads the key. `live` stands for it: whoever uses the key reads that
 * without the lock, so that a thread sanitizer sees what it can't see in OpenSSL. */
typedef struct {
    pthread_mutex_t lock;
    uint64_t unix_s;
    uint64_t key_at;
    int live; /* there is a key */
    uint32_t used_count;
    uint64_t used[BQ_USED_SLOTS];
} bq_resume;

typedef struct {
    SSL_CTX *ssl_ctx;
    uint8_t *alpn_wire;
    size_t alpn_wire_len;
    bq_resume *resume; /* NULL if sessions aren't resumed */
    _Atomic uint64_t refs;
} bq_tls_ctx;

static bq_tls_ctx *bq_tls_retain(bq_tls_ctx *ctx) {
    if (!ctx) return NULL;
    uint64_t cur = atomic_load_explicit(&ctx->refs, memory_order_relaxed);
    for (;;) {
        if (cur == 0 || cur == UINT64_MAX) abort();
        if (atomic_compare_exchange_weak_explicit(
                &ctx->refs, &cur, cur + 1, memory_order_relaxed, memory_order_relaxed)) {
            return ctx;
        }
    }
}

static void bq_tls_release(bq_tls_ctx *ctx) {
    if (!ctx) return;
    uint64_t prev = atomic_fetch_sub_explicit(&ctx->refs, 1, memory_order_acq_rel);
    if (prev == 0) abort();
    if (prev == 1) {
        if (ctx->ssl_ctx) SSL_CTX_free(ctx->ssl_ctx);
        if (ctx->resume) pthread_mutex_destroy(&ctx->resume->lock);
        free(ctx->resume);
        free(ctx->alpn_wire);
        free(ctx);
    }
}

static int bq_alpn_select_cb(
    SSL *ssl,
    const unsigned char **out,
    unsigned char *outlen,
    const unsigned char *in,
    unsigned int inlen,
    void *arg
) {
    (void)ssl;
    bq_tls_ctx *ctx = (bq_tls_ctx *)arg;
    if (!ctx || !ctx->alpn_wire || ctx->alpn_wire_len == 0) {
        return SSL_TLSEXT_ERR_ALERT_FATAL;
    }
    unsigned char *selected = NULL;
    unsigned char selected_len = 0;
    int rv = SSL_select_next_proto(
        &selected,
        &selected_len,
        ctx->alpn_wire,
        (unsigned int)ctx->alpn_wire_len,
        in,
        inlen
    );
    if (rv != OPENSSL_NPN_NEGOTIATED) {
        return SSL_TLSEXT_ERR_ALERT_FATAL;
    }
    *out = selected;
    *outlen = selected_len;
    return SSL_TLSEXT_ERR_OK;
}

/* p2p: replaces OpenSSL's chain validation, which a self-signed certificate cannot pass. Keeps the
 * DER of the peer's certificate for Blood to judge, and insists that there is exactly one, unless
 * p2p_quic_conn_client_new was told to take a chain, whose certificates it keeps one after the other.
 * The verdict here only lets the handshake go on to CertificateVerify, which OpenSSL checks. */
static int bq_keep_peer_cert_cb(X509_STORE_CTX *store_ctx, void *arg);
static int bq_client_hello_cb(SSL *ssl, int *alert, void *arg);
static void bq_web_info_cb(const SSL *ssl, int where, int ret);

/* p2p: replaces upstream's client and server contexts. `certs` holds DER certificates one after
 * the other, ours first, and `key` our private key as unencrypted DER. libp2p allows exactly one
 * certificate, but a WebTransport server may have a chain. Tests pass none or two to see the other
 * side refuse.
 *
 * `web` makes a context for WebTransport, where only the server has a certificate: with `certs` it is
 * a server's, without them a client's. */
void *p2p_quic_tls_new(
    const uint8_t *certs,
    size_t certs_len,
    const uint8_t *key_der,
    size_t key_len,
    const uint8_t *alpn_wire,
    size_t alpn_len,
    uint32_t web,
    uint8_t *err_buf,
    size_t err_cap,
    size_t *err_len
) {
    if (err_len) *err_len = 0;
    if (bq_ensure_init() != 0) {
        bq_set_err(err_buf, err_cap, err_len, "ngtcp2_crypto_ossl_init failed");
        return NULL;
    }
    if ((!certs && certs_len > 0) || certs_len > (size_t)INT_MAX ||
        (certs_len > 0 && (!key_der || key_len == 0)) || key_len > (size_t)INT_MAX ||
        !alpn_wire || alpn_len == 0 || alpn_len > 255u) {
        bq_set_err(err_buf, err_cap, err_len, "invalid TLS config");
        return NULL;
    }

    bq_tls_ctx *ctx = (bq_tls_ctx *)calloc(1, sizeof(*ctx));
    if (!ctx) {
        bq_set_err(err_buf, err_cap, err_len, "out of memory");
        return NULL;
    }
    atomic_init(&ctx->refs, 1);
    X509 *cert = NULL;
    EVP_PKEY *pkey = NULL;
    const unsigned char *p = certs;
    const unsigned char *end = certs_len > 0 ? certs + certs_len : certs;
    const char *step = "out of memory";

    ctx->alpn_wire = (uint8_t *)malloc(alpn_len);
    if (!ctx->alpn_wire) goto fail;
    memcpy(ctx->alpn_wire, alpn_wire, alpn_len);
    ctx->alpn_wire_len = alpn_len;

    step = "SSL_CTX_new failed";
    ctx->ssl_ctx = SSL_CTX_new(TLS_method());
    if (!ctx->ssl_ctx) goto fail;
    step = "failed to pin TLS 1.3";
    if (SSL_CTX_set_min_proto_version(ctx->ssl_ctx, TLS1_3_VERSION) != 1 ||
        SSL_CTX_set_max_proto_version(ctx->ssl_ctx, TLS1_3_VERSION) != 1) goto fail;

    step = "invalid certificate";
    for (int first = 1; p != end; first = 0) {
        cert = d2i_X509(NULL, &p, (long)(end - p));
        if (!cert) goto fail;
        if ((first ? SSL_CTX_use_certificate(ctx->ssl_ctx, cert)
                   : SSL_CTX_add1_chain_cert(ctx->ssl_ctx, cert)) != 1) goto fail;
        X509_free(cert);
        cert = NULL;
    }
    step = "invalid private key";
    p = key_der;
    if (key_len > 0) {
        pkey = d2i_AutoPrivateKey(NULL, &p, (long)key_len);
        if (!pkey || p != key_der + key_len) goto fail;
    }
    if (certs_len > 0 && (SSL_CTX_use_PrivateKey(ctx->ssl_ctx, pkey) != 1 ||
        SSL_CTX_check_private_key(ctx->ssl_ctx) != 1)) goto fail;
    step = "SSL_CTX_set_alpn_protos failed";
    if (SSL_CTX_set_alpn_protos(ctx->ssl_ctx, alpn_wire, (unsigned int)alpn_len) != 0) goto fail;

    SSL_CTX_set_mode(ctx->ssl_ctx, SSL_MODE_RELEASE_BUFFERS | SSL_MODE_NO_AUTO_CHAIN);
    /* No session is resumed, so every handshake carries a certificate, unless p2p_quic_tls_resume changes that. */
    SSL_CTX_set_session_cache_mode(ctx->ssl_ctx, SSL_SESS_CACHE_OFF);
    SSL_CTX_set_options(ctx->ssl_ctx, SSL_OP_NO_TICKET);
    SSL_CTX_set_num_tickets(ctx->ssl_ctx, 0);
    SSL_CTX_set_alpn_select_cb(ctx->ssl_ctx, bq_alpn_select_cb, ctx);
    if (web && certs_len > 0) {
        SSL_CTX_set_verify(ctx->ssl_ctx, SSL_VERIFY_NONE, NULL);
    } else {
        SSL_CTX_set_verify(ctx->ssl_ctx, SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT, NULL);
    }
    if (!web) SSL_CTX_set_client_hello_cb(ctx->ssl_ctx, bq_client_hello_cb, NULL);
    SSL_CTX_set_cert_verify_callback(ctx->ssl_ctx, bq_keep_peer_cert_cb, NULL);
    EVP_PKEY_free(pkey);
    ERR_clear_error();
    return ctx;

fail:
    bq_set_ossl_err(err_buf, err_cap, err_len, step);
    X509_free(cert);
    EVP_PKEY_free(pkey);
    bq_tls_release(ctx);
    return NULL;
}

/* What a client offers, in OpenSSL's words, and what a connection has come to use. For tests. */
int32_t p2p_quic_tls_offer(void *tls_ctx, uint32_t rust) {
    return SSL_CTX_set_ciphersuites(((bq_tls_ctx *)tls_ctx)->ssl_ctx, rust
        ? "TLS_CHACHA20_POLY1305_SHA256:TLS_AES_256_GCM_SHA384:TLS_AES_128_GCM_SHA256"
        : "TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384");
}

/* For tests as well: the only key exchange that both sides of a context use, by NamedGroup. */
int32_t p2p_quic_tls_group(void *tls_ctx, uint32_t group) {
    return SSL_CTX_set1_groups_list(((bq_tls_ctx *)tls_ctx)->ssl_ctx, group == 0x17u ? "P-256" : "X25519") == 1;
}

void p2p_quic_tls_free(void *tls_ctx) {
    bq_tls_release((bq_tls_ctx *)tls_ctx);
}

/* -------------------------------------------------------------------------- */
/* Fixed-address chunk pool, streams, events                                  */
/* -------------------------------------------------------------------------- */

typedef struct bq_chunk {
    struct bq_chunk *next;
    uint32_t cap;
    uint32_t len;
    uint32_t pos; /* tx: acked pos; rx: read pos */
    uint8_t data[];
} bq_chunk;

typedef struct bq_stream {
    int64_t id;
    struct bq_stream *hash_next;

    /* Intrusive doubly-linked list of streams with pending TX work */
    struct bq_stream *w_prev;
    struct bq_stream *w_next;
    uint8_t in_writable;

    /* TX chunk queue (stable addresses for ngtcp2 retransmission!) */
    bq_chunk *tx_head;
    bq_chunk *tx_tail;
    bq_chunk *tx_send_chunk;
    uint32_t tx_send_pos;
    size_t tx_unacked;
    size_t tx_unsent;

    /* RX chunk queue */
    bq_chunk *rx_head;
    bq_chunk *rx_tail;
    size_t rx_bytes;

    /* State & flags */
    uint8_t tx_fin_queued;
    uint8_t tx_fin_sent;
    uint8_t tx_blocked;
    uint8_t tx_closed;
    uint8_t tx_write_stalled;
    uint8_t rx_fin;
    uint8_t rx_fin_delivered;
    uint8_t rx_fin_notified;
    uint8_t rx_partial_read;
    uint8_t rx_discarded;
    uint8_t peer_reset;
    uint8_t peer_stop_sending;
    uint8_t closed;
    uint8_t readable_notified;
    uint8_t gone; /* p2p: reset by us; Blood hears nothing more of it */
} bq_stream;

/* p2p: the payload of a DATAGRAM frame (RFC 9221) that waits to be sent or taken. */
typedef struct bq_dgram {
    struct bq_dgram *next;
    uint64_t id;
    size_t len;
    uint8_t data[];
} bq_dgram;

typedef struct {
    bq_dgram *head;
    bq_dgram *tail;
    uint64_t bytes; /* the structs included, so that empty ones count as well */
} bq_dgrams;

/* p2p: a packet that came before its keys. */
typedef struct bq_early {
    struct bq_early *next;
    bq_addr local;
    bq_addr remote;
    size_t len;
    uint8_t pkt[];
} bq_early;

/* p2p: packet numbers from lo to hi. `at` is when the first of them was heard of, `top_at` when hi was. */
typedef struct {
    uint64_t lo;
    uint64_t hi;
    uint64_t at;
    uint64_t top_at;
} bq_range;

/* p2p: packets that came, from lo to hi, and in how many acknowledgements they still have to be named. */
typedef struct {
    uint64_t lo;
    uint64_t hi;
    uint32_t tell;
} bq_got;

typedef struct {
    ngtcp2_conn *conn;
    ngtcp2_crypto_ossl_ctx *ossl_ctx;
    ngtcp2_crypto_conn_ref conn_ref;
    SSL *ssl;
    bq_tls_ctx *tls_ctx;
    uint32_t is_server;
    uint32_t handshake_completed;
    uint32_t rng_failed;
    uint32_t alpn_failed;
    uint64_t max_tx_udp_payload_size;
    uint64_t max_stream_tx_buf;

    /* p2p */
    uint64_t max_send_buffer; /* see bq_send_room */
    uint64_t pkt_recv;        /* ngtcp2's counts after the last packet read */
    uint64_t pkt_discarded;
    uint64_t send_limit;      /* see p2p_quic_conn_limit_send */
    uint8_t reset_key[BQ_RESET_KEY]; /* p2p: what the reset tokens of our IDs are made with */
    uint64_t tx_unacked;      /* the sum over all streams */
    bq_early *early;          /* oldest first, until the handshake is over: see bq_keep_early */
    uint32_t early_count;
    uint64_t early_bytes;
    ngtcp2_mem mem;           /* see bq_mem_malloc */
    uint64_t mem_used;
    /* Acknowledgements above a fresh gap: see bq_ack_gap. */
    uint64_t told;            /* of every number below this ngtcp2 knows what we know */
    bq_range *acked;          /* what the peer has from there on, lowest first */
    uint32_t acked_len;
    uint32_t acked_cap;
    bq_early *held;           /* packets kept to tell ngtcp2 with, the newest first */
    uint32_t held_count;
    uint64_t reorder;         /* how much later than others packets came that came after all: see bq_reordered */
    uint64_t reorder_at;
    int changes_places;       /* a packet came after later ones: see bq_usable_window */
    uint32_t gap_real;        /* see bq_late_expire */
    uint64_t gap_real_at;
    uint8_t *wide;            /* the packet being written if its number gets a second byte, see bq_widen */
    uint8_t *write_end;       /* what it may fill */
    size_t grown;             /* bytes by which its acknowledgement is longer than ngtcp2 knows */
    uint64_t full_at;         /* see bq_narrow_cap */
    size_t wide_len;
    uint8_t wide_head[1 + NGTCP2_MAX_CIDLEN + 2];
    uint8_t wide_mask[NGTCP2_HP_MASKLEN];
    bq_range late_gaps[BQ_LATE]; /* the last gaps that ngtcp2 was told of, in a ring; `at` is 0 if closed */
    uint32_t late_at;
    /* What came, as far as ngtcp2 has read it: see bq_ack_more. */
    bq_got *got;              /* lowest first */
    uint32_t got_len;
    uint32_t got_cap;
    uint64_t rx_next;         /* the number after the largest that came, as ngtcp2 has it */
    uint64_t rx_pending[BQ_RX_PENDING]; /* the packets decrypted in this call */
    uint8_t rx_elicits[BQ_RX_PENDING];  /* whether they want to be acknowledged */
    uint32_t rx_pending_len;
    int rx_lost_track;
    int validating;           /* a path is being validated: see bq_bytes_count */
    uint64_t tx_next;         /* the number after that of the last packet written: see bq_note_number */
    uint8_t counts[BQ_NUMBERS / 8]; /* of the last numbers, which can be lost */
    uint64_t skipped[BQ_SKIPPED]; /* the last numbers left out, in a ring, each plus 1 */
    uint32_t skipped_at;
    uint8_t *peer_cert;      /* DER, until p2p_quic_conn_accept_peer. Or who the peer was when a resumed session began */
    uint32_t peer_cert_len;
    uint8_t peer_cert_seen;
    /* Resuming: see bq_resume */
    uint8_t resumed;
    uint8_t redeemed;        /* a listener has taken the ticket with this number */
    uint64_t ticket;
    uint8_t *who;            /* who the peer is: for the session that a dialer offers, or in the ticket being made */
    uint32_t who_len;
    uint8_t *sessions[BQ_MAX_SESSIONS]; /* what a dialer got, as OpenSSL writes them */
    uint32_t session_lens[BQ_MAX_SESSIONS];
    uint32_t session_lives[BQ_MAX_SESSIONS];
    uint32_t session_count;
    uint32_t session_seen;
    uint8_t peer_chain;      /* a client that takes a whole chain, for Blood to check */
    uint8_t peer_accepted;
    uint8_t scids_changed;
    uint8_t web;             /* speaks HTTP/3 */
    uint8_t web_known;       /* and its peer has said who it is: see bq_credit */
    uint64_t web_credit;     /* how much of the receive window is held back until then */
    uint8_t web_params_len;
    uint8_t web_params[255]; /* our transport parameters, which OpenSSL reads from here */
    bq_tls_ctx *web_tls;     /* what a client that offers HTTP/3 gets, or NULL */
    int last_err;            /* the ngtcp2 error p2p_quic_conn_abort answers */
    uint32_t congestion;     /* the ngtcp2_cc_algo that ngtcp2 was given */
    uint64_t bbr_burst;      /* bytes sent since bq_pace_bbr last told ngtcp2 */
    uint64_t paced_to;       /* when the bytes sent so far were due, at the pace of bq_pace */
    uint64_t resume_at;      /* send nothing before this, or UINT64_MAX */
    uint64_t dg_max;         /* the most bytes in dg_rx, see also bq_dgram_tx_max */
    bq_dgrams dg_tx;
    bq_dgrams dg_rx;
    uint64_t dg_next_id;
    uint64_t dg_dropped;     /* received, but there was no room */
    uint8_t dg_told;         /* BQ_EV_DATAGRAMS is out, and nobody has emptied dg_rx since */
    uint8_t dg_turn;         /* the next packet begins with datagrams, not with streams */
    int32_t late_err;        /* what p2p_quic_conn_write_train has yet to answer */
    bq_early *late;          /* and a packet for another path that it has yet to give out, or NULL */

    /* Path storage */
    struct sockaddr_storage local_ss;
    socklen_t local_len;
    struct sockaddr_storage remote_ss;
    socklen_t remote_len;

    /* 3-tier chunk freelists (4 KiB / 16 KiB / 64 KiB) */
    bq_chunk *free_small;
    bq_chunk *free_med;
    bq_chunk *free_large;
    uint32_t free_small_count;
    uint32_t free_med_count;
    uint32_t free_large_count;

    /* Open-chained stream hash map (power-of-2 buckets) */
    bq_stream **buckets;
    size_t bucket_cap;
    size_t stream_count;

    /* Intrusive round-robin writable & flow-control-blocked stream lists */
    bq_stream *writable_head;
    bq_stream *writable_tail;
    bq_stream *blocked_head;
    bq_stream *blocked_tail;

    /* Event FIFO ring */
    bq_event *events;
    size_t ev_cap;
    size_t ev_head;
    size_t ev_len;
} bq_conn;

/* p2p: ngtcp2 allocates through these, so that p2p_quic_conn_held knows what it keeps for a connection:
 * above all data that arrived behind a gap, which reaches bq_recv_stream_data_cb only when the gap closes.
 * The size stands before each block. */
#define BQ_MEM_HEAD 16u
_Static_assert(BQ_MEM_HEAD >= _Alignof(max_align_t) && BQ_MEM_HEAD >= sizeof(size_t), "the head keeps blocks aligned");

static void *bq_mem_realloc(void *old, size_t size, void *user_data) {
    bq_conn *c = (bq_conn *)user_data;
    uint8_t *head = old ? (uint8_t *)old - BQ_MEM_HEAD : NULL;
    size_t before = 0;
    if (head) memcpy(&before, head, sizeof(before));
    if (size > SIZE_MAX - BQ_MEM_HEAD) return NULL;
    head = (uint8_t *)realloc(head, size + BQ_MEM_HEAD);
    if (!head) return NULL;
    memcpy(head, &size, sizeof(size));
    c->mem_used = c->mem_used - before + size;
    return head + BQ_MEM_HEAD;
}

static void *bq_mem_malloc(size_t size, void *user_data) { return bq_mem_realloc(NULL, size, user_data); }

static void *bq_mem_calloc(size_t count, size_t size, void *user_data) {
    if (size != 0 && count > SIZE_MAX / size) return NULL;
    void *p = bq_mem_malloc(count * size, user_data);
    if (p) memset(p, 0, count * size);
    return p;
}

static void bq_mem_free(void *p, void *user_data) {
    if (!p) return;
    size_t size = 0;
    uint8_t *head = (uint8_t *)p - BQ_MEM_HEAD;
    memcpy(&size, head, sizeof(size));
    ((bq_conn *)user_data)->mem_used -= size;
    free(head);
}

static bq_chunk *bq_chunk_alloc(bq_conn *c, size_t hint_bytes) {
    bq_chunk **head = NULL;
    uint32_t *cnt = NULL;
    uint32_t cap = BQ_CHUNK_SMALL;
    if (hint_bytes > BQ_CHUNK_MED) {
        cap = BQ_CHUNK_LARGE;
        head = &c->free_large;
        cnt = &c->free_large_count;
    } else if (hint_bytes > BQ_CHUNK_SMALL) {
        cap = BQ_CHUNK_MED;
        head = &c->free_med;
        cnt = &c->free_med_count;
    } else {
        cap = BQ_CHUNK_SMALL;
        head = &c->free_small;
        cnt = &c->free_small_count;
    }
    if (*head) {
        bq_chunk *ch = *head;
        *head = ch->next;
        (*cnt)--;
        ch->next = NULL;
        ch->len = 0;
        ch->pos = 0;
        return ch;
    }
    bq_chunk *ch = (bq_chunk *)malloc(sizeof(*ch) + cap);
    if (!ch) return NULL;
    ch->next = NULL;
    ch->cap = cap;
    ch->len = 0;
    ch->pos = 0;
    return ch;
}

static void bq_chunk_release(bq_conn *c, bq_chunk *ch) {
    if (!ch) return;
    if (ch->cap == BQ_CHUNK_SMALL && c->free_small_count < BQ_MAX_FREE_SMALL) {
        ch->next = c->free_small;
        c->free_small = ch;
        c->free_small_count++;
    } else if (ch->cap == BQ_CHUNK_MED && c->free_med_count < BQ_MAX_FREE_MED) {
        ch->next = c->free_med;
        c->free_med = ch;
        c->free_med_count++;
    } else if (ch->cap == BQ_CHUNK_LARGE && c->free_large_count < BQ_MAX_FREE_LARGE) {
        ch->next = c->free_large;
        c->free_large = ch;
        c->free_large_count++;
    } else {
        free(ch);
    }
}

static void bq_push_event(bq_conn *c, uint32_t kind, int64_t stream_id, uint64_t code, uint32_t extra) {
    if (c->ev_len == c->ev_cap) {
        if (c->ev_cap >= BQ_MAX_EVENTS) {
            /* Safety ceiling when caller never drains next_event(): drop oldest event to stay bounded */
            c->ev_head = (c->ev_head + 1u) % c->ev_cap;
            c->ev_len--;
        } else {
            size_t new_cap = c->ev_cap ? c->ev_cap * 2u : 64u;
            if (new_cap > BQ_MAX_EVENTS) new_cap = BQ_MAX_EVENTS;
            bq_event *ne = (bq_event *)malloc(new_cap * sizeof(bq_event));
            if (!ne) return;
            for (size_t i = 0; i < c->ev_len; i++) {
                ne[i] = c->events[(c->ev_head + i) % c->ev_cap];
            }
            free(c->events);
            c->events = ne;
            c->ev_cap = new_cap;
            c->ev_head = 0;
        }
    }
    size_t idx = (c->ev_head + c->ev_len) % c->ev_cap;
    c->events[idx].kind = kind;
    c->events[idx].extra = extra;
    c->events[idx].stream_id = stream_id;
    c->events[idx].code = code;
    c->ev_len++;
}

static inline size_t bq_stream_hash(int64_t id) {
    uint64_t x = (uint64_t)id;
    x ^= x >> 33;
    x *= 0xff51afd7ed558ccdULL;
    x ^= x >> 33;
    return (size_t)x;
}

static void bq_stream_rehash(bq_conn *c, size_t new_cap) {
    bq_stream **nb = (bq_stream **)calloc(new_cap, sizeof(bq_stream *));
    if (!nb) return;
    size_t mask = new_cap - 1u;
    for (size_t i = 0; i < c->bucket_cap; i++) {
        bq_stream *s = c->buckets[i];
        while (s) {
            bq_stream *next = s->hash_next;
            size_t bi = bq_stream_hash(s->id) & mask;
            s->hash_next = nb[bi];
            nb[bi] = s;
            s = next;
        }
    }
    free(c->buckets);
    c->buckets = nb;
    c->bucket_cap = new_cap;
}

static bq_stream *bq_stream_find(bq_conn *c, int64_t id) {
    if (!c->buckets || c->bucket_cap == 0) return NULL;
    size_t bi = bq_stream_hash(id) & (c->bucket_cap - 1u);
    for (bq_stream *s = c->buckets[bi]; s; s = s->hash_next) {
        if (s->id == id) return s;
    }
    return NULL;
}

static bq_stream *bq_stream_get_or_create(bq_conn *c, int64_t id, int *created) {
    if (created) *created = 0;
    bq_stream *s = bq_stream_find(c, id);
    if (s) return s;
    if (c->stream_count * 4u >= c->bucket_cap * 3u) {
        size_t nc = c->bucket_cap ? c->bucket_cap * 2u : 64u;
        bq_stream_rehash(c, nc);
        if (!c->buckets) return NULL;
    }
    s = (bq_stream *)calloc(1, sizeof(*s));
    if (!s) return NULL;
    s->id = id;
    size_t bi = bq_stream_hash(id) & (c->bucket_cap - 1u);
    s->hash_next = c->buckets[bi];
    c->buckets[bi] = s;
    c->stream_count++;
    if (created) *created = 1;
    return s;
}

static void bq_writable_add(bq_conn *c, bq_stream *s) {
    if (s->in_writable || s->tx_blocked || s->tx_closed) return;
    if (s->tx_unsent == 0 && !(s->tx_fin_queued && !s->tx_fin_sent)) return;
    s->w_prev = c->writable_tail;
    s->w_next = NULL;
    if (c->writable_tail) {
        c->writable_tail->w_next = s;
    } else {
        c->writable_head = s;
    }
    c->writable_tail = s;
    s->in_writable = 1;
}

static void bq_writable_remove(bq_conn *c, bq_stream *s) {
    if (!s->in_writable) return;
    if (s->w_prev) {
        s->w_prev->w_next = s->w_next;
    } else {
        c->writable_head = s->w_next;
    }
    if (s->w_next) {
        s->w_next->w_prev = s->w_prev;
    } else {
        c->writable_tail = s->w_prev;
    }
    s->w_prev = NULL;
    s->w_next = NULL;
    s->in_writable = 0;
}

static void bq_writable_rotate(bq_conn *c, bq_stream *s) {
    if (!s->in_writable || c->writable_head == c->writable_tail) return;
    bq_writable_remove(c, s);
    bq_writable_add(c, s);
}

static void bq_blocked_add(bq_conn *c, bq_stream *s) {
    if (s->tx_blocked || s->tx_closed) return;
    bq_writable_remove(c, s);
    s->w_prev = c->blocked_tail;
    s->w_next = NULL;
    if (c->blocked_tail) {
        c->blocked_tail->w_next = s;
    } else {
        c->blocked_head = s;
    }
    c->blocked_tail = s;
    s->tx_blocked = 1;
}

static void bq_blocked_remove(bq_conn *c, bq_stream *s) {
    if (!s->tx_blocked) return;
    if (s->w_prev) {
        s->w_prev->w_next = s->w_next;
    } else {
        c->blocked_head = s->w_next;
    }
    if (s->w_next) {
        s->w_next->w_prev = s->w_prev;
    } else {
        c->blocked_tail = s->w_prev;
    }
    s->w_prev = NULL;
    s->w_next = NULL;
    s->tx_blocked = 0;
}

static void bq_wake_blocked_streams(bq_conn *c) {
    while (c->blocked_head) {
        bq_stream *s = c->blocked_head;
        bq_blocked_remove(c, s);
        bq_writable_add(c, s);
    }
}

static void bq_stream_free_tx(bq_conn *c, bq_stream *s) {
    bq_writable_remove(c, s);
    bq_blocked_remove(c, s);
    bq_chunk *ch = s->tx_head;
    while (ch) {
        bq_chunk *next = ch->next;
        bq_chunk_release(c, ch);
        ch = next;
    }
    s->tx_head = NULL;
    s->tx_tail = NULL;
    s->tx_send_chunk = NULL;
    s->tx_send_pos = 0;
    c->tx_unacked -= s->tx_unacked;
    s->tx_unacked = 0;
    s->tx_unsent = 0;
}

static size_t bq_stream_free_rx(bq_conn *c, bq_stream *s) {
    size_t discarded = s->rx_bytes;
    bq_chunk *ch = s->rx_head;
    while (ch) {
        bq_chunk *next = ch->next;
        bq_chunk_release(c, ch);
        ch = next;
    }
    s->rx_head = NULL;
    s->rx_tail = NULL;
    s->rx_bytes = 0;
    s->readable_notified = 0;
    return discarded;
}

static void bq_stream_free_all(bq_conn *c, bq_stream *s) {
    bq_stream_free_tx(c, s);
    (void)bq_stream_free_rx(c, s);
    free(s);
}

/* -------------------------------------------------------------------------- */
/* ngtcp2 callbacks                                                           */
/* -------------------------------------------------------------------------- */

static ngtcp2_conn *bq_get_conn_cb(ngtcp2_crypto_conn_ref *conn_ref) {
    bq_conn *c = (bq_conn *)conn_ref->user_data;
    return c->conn;
}

static int bq_alpn_matches(const bq_conn *c) {
    if (!c->tls_ctx || !c->tls_ctx->alpn_wire) return 0;
    const unsigned char *selected = NULL;
    unsigned int selected_len = 0;
    SSL_get0_alpn_selected(c->ssl, &selected, &selected_len);
    if (!selected || selected_len == 0) return 0;

    const uint8_t *wire = c->tls_ctx->alpn_wire;
    size_t wire_len = c->tls_ctx->alpn_wire_len;
    size_t off = 0;
    while (off < wire_len) {
        size_t proto_len = wire[off++];
        if (proto_len > wire_len - off) return 0;
        if (proto_len == (size_t)selected_len && memcmp(wire + off, selected, proto_len) == 0) {
            return 1;
        }
        off += proto_len;
    }
    return 0;
}

/* p2p: see p2p_quic_tls_new. */
static int bq_keep_peer_cert_cb(X509_STORE_CTX *store_ctx, void *arg) {
    (void)arg;
    SSL *ssl = (SSL *)X509_STORE_CTX_get_ex_data(store_ctx, SSL_get_ex_data_X509_STORE_CTX_idx());
    ngtcp2_crypto_conn_ref *ref = ssl ? (ngtcp2_crypto_conn_ref *)SSL_get_app_data(ssl) : NULL;
    bq_conn *c = ref ? (bq_conn *)ref->user_data : NULL;
    int problem = X509_V_ERR_UNSPECIFIED;
    if (!c || c->peer_cert_seen) goto refuse;

    /* The chain as the peer sent it, the leaf first (specs/tls/tls.md: exactly one). */
    problem = X509_V_ERR_CERT_CHAIN_TOO_LONG;
    STACK_OF(X509) *sent = X509_STORE_CTX_get0_untrusted(store_ctx);
    int count = sk_X509_num(sent);
    if (count < 1 || count > (c->peer_chain ? BQ_MAX_PEER_CHAIN_CERTS : 1)) goto refuse;

    problem = X509_V_ERR_CERT_REJECTED;
    size_t most = c->peer_chain ? BQ_MAX_PEER_CHAIN : BQ_MAX_PEER_CERT;
    size_t total = 0;
    for (int i = 0; i < count; i++) {
        int len = i2d_X509(sk_X509_value(sent, i), NULL);
        if (len <= 0 || (size_t)len > most - total) goto refuse;
        total += (size_t)len;
    }
    uint8_t *der = (uint8_t *)malloc(total);
    if (!der) goto refuse;
    uint8_t *end = der;
    for (int i = 0; i < count; i++) {
        if (i2d_X509(sk_X509_value(sent, i), &end) <= 0) break;
    }
    if (end != der + total) {
        free(der);
        goto refuse;
    }
    c->peer_cert = der;
    c->peer_cert_len = (uint32_t)total;
    c->peer_cert_seen = 1;
    X509_STORE_CTX_set_error(store_ctx, X509_V_OK);
    return 1;

refuse:
    X509_STORE_CTX_set_error(store_ctx, problem);
    return 0;
}

/* -------------------------------------------------------------------------- */
/* p2p: resuming TLS sessions                                                 */
/* -------------------------------------------------------------------------- */

static bq_conn *bq_conn_of(const SSL *ssl) {
    ngtcp2_crypto_conn_ref *ref = (ngtcp2_crypto_conn_ref *)SSL_get_app_data(ssl);
    return ref ? (bq_conn *)ref->user_data : NULL;
}

static uint64_t bq_load64(const uint8_t *p) {
    uint64_t v;
    memcpy(&v, p, sizeof(v));
    return v;
}

/* What Blood remembers of a peer begins with when its certificate came and when that ends, in seconds and big endian: see
 * Peer.to_memory of p2p.tls, which looks at it again. */
static int bq_still_good(uint64_t unix_s, const uint8_t *who, size_t len) {
    uint64_t proven = 0, until = 0;
    if (len < 16) return 0;
    for (int i = 0; i < 8; i++) {
        proven = proven << 8 | who[i];
        until = until << 8 | who[8 + i];
    }
    return unix_s <= until && unix_s >= proven && unix_s - proven <= BQ_PROOF_FOR_S;
}

/* Notes the number of a ticket. 0 if it was there already, or if there is no more room. */
static int bq_use_once(bq_resume *r, uint64_t number) {
    if (number == 0 || r->used_count >= BQ_USED_FULL) return 0;
    for (size_t i = (size_t)number & (BQ_USED_SLOTS - 1u);; i = (i + 1u) & (BQ_USED_SLOTS - 1u)) {
        if (r->used[i] == number) return 0;
        if (r->used[i] != 0) continue;
        r->used[i] = number;
        r->used_count++;
        return 1;
    }
}

/* OpenSSL is making a ticket: adds a number, and who the peer is. */
static int bq_make_ticket_cb(SSL *ssl, void *arg) {
    (void)arg;
    bq_conn *c = bq_conn_of(ssl);
    uint8_t data[BQ_TICKET_HEAD + BQ_MAX_WHO];
    if (!c || !c->who || c->who_len > BQ_MAX_WHO) return 0;
    do {
        if (RAND_bytes(data, 8) != 1) return 0;
    } while (bq_load64(data) == 0);
    memcpy(data + BQ_TICKET_HEAD, c->who, c->who_len);
    return SSL_SESSION_set1_ticket_appdata(SSL_get_session(ssl), data, BQ_TICKET_HEAD + c->who_len);
}

/* A ticket came back. Whatever is wrong with it, the handshake goes on with certificates. */
static SSL_TICKET_RETURN bq_take_ticket_cb(SSL *ssl, SSL_SESSION *session, const unsigned char *name, size_t name_len,
                                           SSL_TICKET_STATUS status, void *arg) {
    (void)name; (void)name_len;
    bq_resume *r = (bq_resume *)arg;
    bq_conn *c = bq_conn_of(ssl);
    void *data = NULL;
    size_t len = 0;
    /* One that wants HTTP/3 has another context by now, but OpenSSL still asks the first. */
    if (!c || !c->is_server || c->web || !session || (status != SSL_TICKET_SUCCESS && status != SSL_TICKET_SUCCESS_RENEW)) return SSL_TICKET_RETURN_IGNORE;
    if (SSL_SESSION_get0_ticket_appdata(session, &data, &len) != 1 || !data || len <= BQ_TICKET_HEAD || len > BQ_TICKET_HEAD + BQ_MAX_WHO) return SSL_TICKET_RETURN_IGNORE;
    uint64_t number = bq_load64((const uint8_t *)data);
    /* After a HelloRetryRequest the same connection shows it again. */
    if (c->redeemed) return number == c->ticket ? SSL_TICKET_RETURN_USE : SSL_TICKET_RETURN_IGNORE;
    if (!r->live) return SSL_TICKET_RETURN_IGNORE;
    pthread_mutex_lock(&r->lock);
    int good = bq_still_good(r->unix_s, (const uint8_t *)data + BQ_TICKET_HEAD, len - BQ_TICKET_HEAD) &&
        bq_use_once(r, number);
    pthread_mutex_unlock(&r->lock);
    if (!good) return SSL_TICKET_RETURN_IGNORE;
    c->redeemed = 1;
    c->ticket = number;
    return SSL_TICKET_RETURN_USE;
}

/* A dialer got a ticket. Kept as bytes, since OpenSSL makes a session useless if its connection ends without a goodbye. */
static int bq_new_session_cb(SSL *ssl, SSL_SESSION *session) {
    bq_conn *c = bq_conn_of(ssl);
    if (!c || c->is_server || c->web || c->session_seen >= BQ_MAX_SESSIONS) return 0;
    unsigned long life = SSL_SESSION_get_ticket_lifetime_hint(session);
    if (life == 0 || !SSL_SESSION_is_resumable(session)) return 0;
    /* We send no 0-RTT data, whatever the listener allows. */
    SSL_SESSION_set_max_early_data(session, 0);
    int len = i2d_SSL_SESSION(session, NULL);
    if (len <= 0 || (unsigned)len > BQ_MAX_SESSION) return 0;
    uint8_t *out = (uint8_t *)malloc((size_t)len);
    if (!out) return 0;
    uint8_t *end = out;
    if (i2d_SSL_SESSION(session, &end) != len) {
        OPENSSL_cleanse(out, (size_t)len);
        free(out);
        return 0;
    }
    c->session_seen++;
    c->sessions[c->session_count] = out;
    c->session_lens[c->session_count] = (uint32_t)len;
    c->session_lives[c->session_count++] = life > UINT32_MAX ? UINT32_MAX : (uint32_t)life;
    return 0;
}

static int bq_set_who(bq_conn *c, const uint8_t *who, size_t len) {
    if (!who || len == 0 || len > BQ_MAX_WHO) return 0;
    uint8_t *own = (uint8_t *)malloc(len);
    if (!own) return 0;
    memcpy(own, who, len);
    free(c->who);
    c->who = own;
    c->who_len = (uint32_t)len;
    return 1;
}

/* The handshake is over without a certificate. Gives Blood who the peer was when the session began, to judge like a
 * certificate: what a listener put into the ticket, or what a dialer kept beside it. 0 if nothing says so. */
static int bq_recall_peer(bq_conn *c) {
    const uint8_t *who = NULL;
    size_t len = 0;
    if (!c->tls_ctx || !c->tls_ctx->resume || c->web || SSL_session_reused(c->ssl) != 1) return 0;
    if (c->is_server) {
        void *data = NULL;
        SSL_SESSION *session = SSL_get0_session(c->ssl);
        if (!c->redeemed || !session || SSL_SESSION_get0_ticket_appdata(session, &data, &len) != 1 || !data || len <= BQ_TICKET_HEAD) return 0;
        who = (const uint8_t *)data + BQ_TICKET_HEAD;
        len -= BQ_TICKET_HEAD;
    } else {
        who = c->who;
        len = c->who_len;
    }
    if (!who || len == 0 || len > BQ_MAX_WHO) return 0;
    c->peer_cert = (uint8_t *)malloc(len);
    if (!c->peer_cert) return 0;
    memcpy(c->peer_cert, who, len);
    c->peer_cert_len = (uint32_t)len;
    c->resumed = 1;
    return 1;
}

/* Has a context give out tickets and take them, and keep those it gets. Call it before the first connection. */
int32_t p2p_quic_tls_resume(void *tls_ctx) {
    bq_tls_ctx *ctx = (bq_tls_ctx *)tls_ctx;
    unsigned char own[SSL_MAX_SID_CTX_LENGTH];
    if (!ctx || ctx->resume) return BQ_ERR_INVALID_ARG;
    bq_resume *r = (bq_resume *)calloc(1, sizeof(*r));
    if (!r) return BQ_ERR_INTERNAL;
    if (pthread_mutex_init(&r->lock, NULL) != 0) {
        free(r);
        return BQ_ERR_INTERNAL;
    }
    ctx->resume = r;
    /* Sessions belong to this very context, so to one host key. */
    if (RAND_bytes(own, sizeof(own)) != 1 || SSL_CTX_set_session_id_context(ctx->ssl_ctx, own, sizeof(own)) != 1 ||
        SSL_CTX_set_session_ticket_cb(ctx->ssl_ctx, bq_make_ticket_cb, bq_take_ticket_cb, r) != 1 ||
        SSL_CTX_set_max_early_data(ctx->ssl_ctx, 0) != 1 || SSL_CTX_set_recv_max_early_data(ctx->ssl_ctx, 0) != 1) {
        ERR_clear_error();
        return BQ_ERR_INTERNAL;
    }
    SSL_CTX_set_timeout(ctx->ssl_ctx, BQ_TICKET_FOR_S);
    /* PSK always with a new key exchange */
    SSL_CTX_clear_options(ctx->ssl_ctx, SSL_OP_NO_TICKET | SSL_OP_ALLOW_NO_DHE_KEX);
    SSL_CTX_set_session_cache_mode(ctx->ssl_ctx, SSL_SESS_CACHE_CLIENT | SSL_SESS_CACHE_NO_INTERNAL);
    SSL_CTX_sess_set_new_cb(ctx->ssl_ctx, bq_new_session_cb);
    return BQ_OK;
}

/* For tests: a new key each `every` times that any context is told the time, or with 0, as it is at first, only when one is due. Answers how
 * many there were for this since the last call. */
static _Atomic uint32_t bq_hurry_every, bq_hurry_told, bq_hurry_made;
uint32_t p2p_quic_tls_hurry(uint32_t every) {
    atomic_store(&bq_hurry_every, every);
    return atomic_exchange(&bq_hurry_made, 0);
}
static int bq_hurried(void) {
    uint32_t every = atomic_load_explicit(&bq_hurry_every, memory_order_relaxed);
    if (every == 0 || atomic_fetch_add_explicit(&bq_hurry_told, 1, memory_order_relaxed) % every != 0) return 0;
    atomic_fetch_add_explicit(&bq_hurry_made, 1, memory_order_relaxed);
    return 1;
}

/* Tells a context with sessions the time, and has it make a new key for tickets when that is due. Only while no connection of it is
 * in its handshake on another thread, or getting a ticket there: see bq_resume. Without a key no ticket is made or taken. */
void p2p_quic_tls_clock(void *tls_ctx, uint64_t unix_s) {
    bq_tls_ctx *ctx = (bq_tls_ctx *)tls_ctx;
    if (!ctx || !ctx->resume) return;
    bq_resume *r = ctx->resume;
    pthread_mutex_lock(&r->lock);
    r->unix_s = unix_s;
    if (!r->live || unix_s < r->key_at || unix_s - r->key_at >= BQ_TICKET_FOR_S || r->used_count >= BQ_USED_SOON || bq_hurried()) {
        uint8_t keys[BQ_TICKET_KEYS];
        r->live = RAND_bytes(keys, sizeof(keys)) == 1 && SSL_CTX_set_tlsext_ticket_keys(ctx->ssl_ctx, keys, sizeof(keys)) == 1;
        OPENSSL_cleanse(keys, sizeof(keys));
        r->key_at = unix_s;
        r->used_count = 0;
        memset(r->used, 0, sizeof(r->used));
    }
    pthread_mutex_unlock(&r->lock);
}

/* Has a new client connection offer a session from p2p_quic_conn_take_session. `who` is for Blood to judge once it is resumed. */
int32_t p2p_quic_conn_resume(void *ptr, const uint8_t *session, size_t session_len, const uint8_t *who, size_t who_len) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || c->is_server || c->web || !c->tls_ctx->resume || !session || session_len == 0 || session_len > BQ_MAX_SESSION) return BQ_ERR_INVALID_ARG;
    const unsigned char *p = session;
    SSL_SESSION *s = d2i_SSL_SESSION(NULL, &p, (long)session_len);
    int ok = s && p == session + session_len && bq_set_who(c, who, who_len) && SSL_set_session(c->ssl, s) == 1;
    SSL_SESSION_free(s);
    ERR_clear_error();
    return ok ? BQ_OK : BQ_ERR_INTERNAL;
}

/* Gives a client whose handshake is over and who was accepted a ticket, with `who` it is in it. */
int32_t p2p_quic_conn_give_ticket(void *ptr, const uint8_t *who, size_t who_len) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !c->is_server || c->web || !c->handshake_completed || !c->peer_accepted || !c->tls_ctx->resume || !c->tls_ctx->resume->live) return BQ_ERR_INVALID_STATE;
    if (!bq_set_who(c, who, who_len)) return BQ_ERR_INVALID_ARG;
    int ok = SSL_new_session_ticket(c->ssl) == 1 && SSL_do_handshake(c->ssl) == 1;
    ERR_clear_error();
    return ok ? BQ_OK : BQ_ERR_TLS;
}

/* Takes one of the sessions that a client connection got, and how many seconds its listener gives it. 0 if there is none. */
size_t p2p_quic_conn_take_session(void *ptr, uint8_t *out, size_t out_cap, uint64_t *life) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !out || !life || c->session_count == 0) return 0;
    uint32_t i = --c->session_count;
    size_t len = c->session_lens[i];
    *life = c->session_lives[i];
    if (len <= out_cap) memcpy(out, c->sessions[i], len); else len = 0;
    OPENSSL_cleanse(c->sessions[i], c->session_lens[i]);
    free(c->sessions[i]);
    c->sessions[i] = NULL;
    return len;
}

/* For tests: notes up to `n` tickets as used, and says how many there are. */
uint32_t p2p_quic_tls_fill_used(void *tls_ctx, uint32_t n) {
    bq_resume *r = ((bq_tls_ctx *)tls_ctx)->resume;
    if (!r) return 0;
    pthread_mutex_lock(&r->lock);
    for (uint64_t i = 1; i <= n; i++) (void)bq_use_once(r, i * 0x9e3779b97f4a7c15u);
    uint32_t count = r->used_count;
    pthread_mutex_unlock(&r->lock);
    return count;
}

/* For tests: the key exchange that a connection used. */
uint32_t p2p_quic_conn_group(void *ptr) { return (uint32_t)SSL_get_negotiated_group(((bq_conn *)ptr)->ssl) & 0xffffu; }

static int32_t bq_transport_error(const bq_conn *c) {
    if (c->rng_failed) return BQ_ERR_INTERNAL;
    if (c->alpn_failed) return BQ_ERR_TLS;
    return BQ_OK;
}

static void bq_rand_cb(uint8_t *dest, size_t destlen, const ngtcp2_rand_ctx *rand_ctx) {
    if (destlen == 0) return;
    if (RAND_bytes(dest, (int)destlen) != 1) {
        /* ngtcp2 uses this callback for non-cryptographic random values. */
        memset(dest, 0, destlen);
        if (rand_ctx && rand_ctx->native_handle) {
            bq_conn *c = (bq_conn *)rand_ctx->native_handle;
            c->rng_failed = 1;
        }
    }
}

static int bq_get_new_cid_cb(
    ngtcp2_conn *conn,
    ngtcp2_cid *cid,
    uint8_t *token,
    size_t cidlen,
    void *user_data
) {
    (void)conn;
    bq_conn *c = (bq_conn *)user_data;
    if (RAND_bytes(cid->data, (int)cidlen) != 1) {
        return NGTCP2_ERR_CALLBACK_FAILURE;
    }
    cid->datalen = cidlen;
    /* p2p: made from the ID, so that an endpoint that has lost its state can still say so */
    if (ngtcp2_crypto_generate_stateless_reset_token(token, c->reset_key, BQ_RESET_KEY, cid) != 0) {
        return NGTCP2_ERR_CALLBACK_FAILURE;
    }
    c->scids_changed = 1;
    return 0;
}

/* p2p: the peer's ID in use changed, and its reset token with it. */
static int bq_dcid_status_cb(ngtcp2_conn *conn, ngtcp2_connection_id_status_type type, uint64_t seq, const ngtcp2_cid *cid,
                             const uint8_t *token, void *user_data) {
    (void)conn; (void)type; (void)seq; (void)cid; (void)token;
    ((bq_conn *)user_data)->scids_changed = 1;
    return 0;
}

/* p2p: see bq_bytes_count. */
static int bq_begin_path_validation_cb(ngtcp2_conn *conn, uint32_t flags, const ngtcp2_path *path, const ngtcp2_path *fallback, void *user_data) {
    (void)conn; (void)flags; (void)path; (void)fallback;
    ((bq_conn *)user_data)->validating = 1;
    return 0;
}

static int bq_path_validation_cb(ngtcp2_conn *conn, uint32_t flags, const ngtcp2_path *path, const ngtcp2_path *fallback,
                                 ngtcp2_path_validation_result res, void *user_data) {
    (void)conn; (void)flags; (void)path; (void)fallback; (void)res;
    ((bq_conn *)user_data)->validating = 0;
    return 0;
}

static int bq_remove_cid_cb(ngtcp2_conn *conn, const ngtcp2_cid *cid, void *user_data) {
    (void)conn;
    (void)cid;
    bq_conn *c = (bq_conn *)user_data;
    c->scids_changed = 1;
    return 0;
}

static int bq_handshake_completed_cb(ngtcp2_conn *conn, void *user_data) {
    (void)conn;
    bq_conn *c = (bq_conn *)user_data;
    /* p2p: on both sides. A client that offers no ALPN at all never reaches the server's callback. */
    if (!bq_alpn_matches(c)) {
        c->alpn_failed = 1;
        return NGTCP2_ERR_CALLBACK_FAILURE;
    }
    /* p2p: OpenSSL has already refused a handshake without a certificate. Never rely on it alone.
     * A WebTransport client has none: it proves who it is in the session. */
    if (c->web && c->is_server) {
        c->peer_accepted = 1;
    } else if (!c->peer_cert_seen && !bq_recall_peer(c)) {
        return NGTCP2_ERR_CALLBACK_FAILURE;
    }
    if (!c->handshake_completed) {
        c->handshake_completed = 1;
        bq_push_event(c, BQ_EV_HANDSHAKE_COMPLETED, 0, 0, 0);
    }
    return 0;
}

static int bq_stream_open_cb(ngtcp2_conn *conn, int64_t stream_id, void *user_data) {
    (void)conn;
    bq_conn *c = (bq_conn *)user_data;
    int created = 0;
    bq_stream *s = bq_stream_get_or_create(c, stream_id, &created);
    if (!s) return NGTCP2_ERR_CALLBACK_FAILURE;
    bq_push_event(c, BQ_EV_STREAM_OPENED, stream_id, 0, 0);
    return 0;
}

/* p2p: lets the peer send as much again as was consumed. Not a stranger on a WebTransport connection: it
 * gets this only once it is known, for a window that moves also grows. */
static void bq_credit(bq_conn *c, uint64_t len) {
    if (c->web && !c->web_known) {
        c->web_credit += len;
    } else {
        ngtcp2_conn_extend_max_offset(c->conn, len);
    }
}

static int bq_recv_stream_data_cb(
    ngtcp2_conn *conn,
    uint32_t flags,
    int64_t stream_id,
    uint64_t offset,
    const uint8_t *data,
    size_t datalen,
    void *user_data,
    void *stream_user_data
) {
    (void)conn;
    (void)offset;
    (void)stream_user_data;
    bq_conn *c = (bq_conn *)user_data;
    int created = 0;
    bq_stream *s = bq_stream_get_or_create(c, stream_id, &created);
    if (!s) return NGTCP2_ERR_CALLBACK_FAILURE;

    if (s->rx_discarded) {
        if (datalen > 0) {
            bq_credit(c, datalen);
        }
        if (flags & NGTCP2_STREAM_DATA_FLAG_FIN) {
            s->rx_fin = 1;
            s->rx_fin_delivered = 1;
        }
        return 0;
    }

    size_t off = 0;
    while (off < datalen) {
        if (!s->rx_tail || s->rx_tail->len == s->rx_tail->cap) {
            size_t rem = datalen - off;
            size_t hint = s->rx_tail ? (s->rx_tail->cap >= BQ_CHUNK_MED ? BQ_CHUNK_LARGE : BQ_CHUNK_MED) : rem;
            if (rem > hint) hint = rem;
            bq_chunk *ch = bq_chunk_alloc(c, hint);
            if (!ch) return NGTCP2_ERR_CALLBACK_FAILURE;
            if (s->rx_tail) {
                s->rx_tail->next = ch;
            } else {
                s->rx_head = ch;
            }
            s->rx_tail = ch;
        }
        size_t space = s->rx_tail->cap - s->rx_tail->len;
        size_t take = datalen - off;
        if (take > space) take = space;
        memcpy(s->rx_tail->data + s->rx_tail->len, data + off, take);
        s->rx_tail->len += (uint32_t)take;
        s->rx_bytes += take;
        off += take;
    }

    int got_new_fin = 0;
    if ((flags & NGTCP2_STREAM_DATA_FLAG_FIN) && !s->rx_fin) {
        s->rx_fin = 1;
        got_new_fin = 1;
    }

    if ((!s->readable_notified && (s->rx_bytes > 0 || s->rx_fin)) ||
        (got_new_fin && s->rx_partial_read && !s->rx_fin_notified)) {
        s->readable_notified = 1;
        s->rx_partial_read = 0;
        if (s->rx_fin) s->rx_fin_notified = 1;
        bq_push_event(c, BQ_EV_STREAM_READABLE, stream_id, 0, s->rx_fin ? 1u : 0u);
    }
    return 0;
}

/* p2p: how much more a stream may take. What was sent stays here until it is acknowledged, a round trip
 * later, so a fixed limit for each stream is a limit on its speed. Beyond that limit a stream may go on
 * while the whole connection holds less than two congestion windows, which is what the path takes in one
 * round trip and the next: never more than max_send_buffer. A peer that acknowledges nothing keeps the
 * window at its small start, and so gains nothing here. Both limits shrink to `send_limit` while other
 * connections hold much. */
static uint64_t bq_stream_most(const bq_conn *c) {
    return c->send_limit < c->max_stream_tx_buf ? c->send_limit : c->max_stream_tx_buf;
}

static size_t bq_send_room(const bq_conn *c, const bq_stream *s) {
    uint64_t each = bq_stream_most(c);
    uint64_t all = c->send_limit < c->max_send_buffer ? c->send_limit : c->max_send_buffer;
    uint64_t own = s->tx_unacked < each ? each - s->tx_unacked : 0;
    if (c->tx_unacked >= all) return (size_t)own;
    ngtcp2_conn_info ci;
    memset(&ci, 0, sizeof(ci));
    ngtcp2_conn_get_conn_info2(c->conn, &ci);
    uint64_t most = ci.cwnd < all / 2 ? ci.cwnd * 2 : all;
    uint64_t shared = c->tx_unacked < most ? most - c->tx_unacked : 0;
    return (size_t)(own > shared ? own : shared);
}

static int bq_acked_stream_data_offset_cb(
    ngtcp2_conn *conn,
    int64_t stream_id,
    uint64_t offset,
    uint64_t datalen,
    void *user_data,
    void *stream_user_data
) {
    (void)conn;
    (void)offset;
    (void)stream_user_data;
    bq_conn *c = (bq_conn *)user_data;
    bq_stream *s = bq_stream_find(c, stream_id);
    if (!s || datalen == 0) return 0;

    size_t rem = (size_t)datalen;
    if (rem > s->tx_unacked) rem = s->tx_unacked;
    s->tx_unacked -= rem;
    c->tx_unacked -= rem;

    while (rem > 0 && s->tx_head) {
        bq_chunk *ch = s->tx_head;
        uint32_t avail = ch->len - ch->pos;
        if (rem >= avail) {
            rem -= avail;
            s->tx_head = ch->next;
            if (s->tx_tail == ch) s->tx_tail = NULL;
            if (s->tx_send_chunk == ch) {
                s->tx_send_chunk = s->tx_head;
                s->tx_send_pos = 0;
            }
            bq_chunk_release(c, ch);
        } else {
            ch->pos += (uint32_t)rem;
            rem = 0;
        }
    }

    /* p2p: not for every packet acknowledged. A writer moves up all it still has after each write. */
    if (s->tx_write_stalled && bq_send_room(c, s) > bq_stream_most(c) / 8) {
        s->tx_write_stalled = 0;
        bq_push_event(c, BQ_EV_STREAM_WRITABLE, stream_id, 0, 0);
    }
    return 0;
}

static int bq_extend_max_stream_data_cb(
    ngtcp2_conn *conn,
    int64_t stream_id,
    uint64_t max_data,
    void *user_data,
    void *stream_user_data
) {
    (void)conn;
    (void)max_data;
    (void)stream_user_data;
    bq_conn *c = (bq_conn *)user_data;
    bq_stream *s = bq_stream_find(c, stream_id);
    if (!s) return 0;
    if (s->tx_blocked) {
        bq_blocked_remove(c, s);
        bq_writable_add(c, s);
        bq_push_event(c, BQ_EV_STREAM_WRITABLE, stream_id, 0, 0);
    }
    return 0;
}

static int bq_stream_reset_cb(
    ngtcp2_conn *conn,
    int64_t stream_id,
    uint64_t final_size,
    uint64_t app_error_code,
    void *user_data,
    void *stream_user_data
) {
    (void)final_size;
    (void)stream_user_data;
    bq_conn *c = (bq_conn *)user_data;
    bq_stream *s = bq_stream_get_or_create(c, stream_id, NULL);
    if (s) {
        size_t discarded = bq_stream_free_rx(c, s);
        if (discarded > 0) {
            bq_credit(c, discarded);
        }
        s->peer_reset = 1;
        s->rx_fin = 1;
        s->rx_fin_delivered = 1;
    }
    bq_push_event(c, BQ_EV_STREAM_RESET, stream_id, app_error_code, 0);
    return 0;
}

static int bq_recv_stop_sending_cb(
    ngtcp2_conn *conn,
    int64_t stream_id,
    uint64_t app_error_code,
    void *user_data,
    void *stream_user_data
) {
    (void)conn;
    (void)stream_user_data;
    bq_conn *c = (bq_conn *)user_data;
    bq_stream *s = bq_stream_get_or_create(c, stream_id, NULL);
    if (s) {
        s->peer_stop_sending = 1;
    }
    bq_push_event(c, BQ_EV_STREAM_STOP_SENDING, stream_id, app_error_code, 0);
    return 0;
}

static void bq_stream_unlink_and_free(bq_conn *c, bq_stream *target) {
    if (!c->buckets || c->bucket_cap == 0 || !target) return;
    size_t bi = bq_stream_hash(target->id) & (c->bucket_cap - 1u);
    bq_stream **pp = &c->buckets[bi];
    while (*pp) {
        if (*pp == target) {
            *pp = target->hash_next;
            c->stream_count--;
            bq_stream_free_all(c, target);
            return;
        }
        pp = &(*pp)->hash_next;
    }
}

/* p2p: forgets a stream once QUIC has closed it and Blood is done with it, and then lets the peer open
 * another. */
static void bq_stream_finish(bq_conn *c, bq_stream *s) {
    if ((uint32_t)(s->id & 1) != c->is_server) {
        if (s->id & 2) {
            ngtcp2_conn_extend_max_streams_uni(c->conn, 1);
        } else {
            ngtcp2_conn_extend_max_streams_bidi(c->conn, 1);
        }
    }
    bq_stream_unlink_and_free(c, s);
}

static int bq_stream_close_cb(
    ngtcp2_conn *conn,
    uint32_t flags,
    int64_t stream_id,
    uint64_t app_error_code,
    void *user_data,
    void *stream_user_data
) {
    (void)conn;
    (void)flags;
    (void)stream_user_data;
    bq_conn *c = (bq_conn *)user_data;
    bq_stream *s = bq_stream_find(c, stream_id);
    if (s) {
        s->closed = 1;
        s->tx_closed = 1;
        bq_stream_free_tx(c, s);
        /* p2p: a reset by the peer waits for Blood, which answers with p2p_quic_stream_reset. */
        if (s->gone || (!s->peer_reset && s->rx_bytes == 0 && s->rx_fin_delivered)) {
            bq_stream_finish(c, s);
        }
    }
    (void)app_error_code;
    return 0;
}

/* -------------------------------------------------------------------------- */
/* Datagrams (p2p, RFC 9221)                                                  */
/* -------------------------------------------------------------------------- */

/* With more events than this waiting, nobody hears of a lost datagram: bq_push_event would drop others for it. */
#define BQ_LOST_EVENTS 4096u

/* False if there is no room, or no memory. */
static int bq_dgram_push(bq_dgrams *q, uint64_t most, uint64_t id, const uint8_t *data, size_t len) {
    if (len > most || q->bytes + sizeof(bq_dgram) + len > most) return 0;
    bq_dgram *d = (bq_dgram *)malloc(sizeof(*d) + len);
    if (!d) return 0;
    d->next = NULL;
    d->id = id;
    d->len = len;
    if (len > 0) memcpy(d->data, data, len);
    if (q->tail) q->tail->next = d; else q->head = d;
    q->tail = d;
    q->bytes += sizeof(*d) + len;
    return 1;
}

/* Less for those to be sent: over a slow network they grow old in the queue, and whoever sends them learns late that
 * they are too many. What comes, comes in bursts. */
static uint64_t bq_dgram_tx_max(const bq_conn *c) {
    if (c->dg_max >= 8192u) return c->dg_max / 4u;
    return c->dg_max < 2048u ? c->dg_max : 2048u;
}

static void bq_dgram_drop(bq_dgrams *q) {
    bq_dgram *d = q->head;
    if (!d) return;
    q->head = d->next;
    if (!q->head) q->tail = NULL;
    q->bytes -= sizeof(*d) + d->len;
    free(d);
}

static void bq_tell_lost(bq_conn *c, uint64_t id) {
    if (c->ev_len < BQ_LOST_EVENTS) bq_push_event(c, BQ_EV_DATAGRAM_LOST, -1, id, 0);
}

static int bq_recv_datagram_cb(ngtcp2_conn *conn, uint32_t flags, const uint8_t *data, size_t len, void *user_data) {
    (void)conn;
    (void)flags;
    bq_conn *c = (bq_conn *)user_data;
    if (!bq_dgram_push(&c->dg_rx, c->dg_max, 0, data, len)) {
        c->dg_dropped++;
    } else if (!c->dg_told) {
        c->dg_told = 1;
        bq_push_event(c, BQ_EV_DATAGRAMS, -1, 0, 0);
    }
    return 0;
}

static int bq_lost_datagram_cb(ngtcp2_conn *conn, uint64_t id, void *user_data) {
    (void)conn;
    bq_tell_lost((bq_conn *)user_data, id);
    return 0;
}

/* What a DATAGRAM frame with its length takes */
static size_t bq_dgram_frame(size_t len) { return 1u + (len < 64u ? 1u : len < 16384u ? 2u : 4u) + len; }

/* The most data in a DATAGRAM frame of `most` bytes */
static size_t bq_dgram_fit(uint64_t most) {
    static const uint64_t top[3] = { 63u, 16383u, 65535u };
    uint64_t best = 0;
    for (size_t i = 0; i < 3u; i++) {
        uint64_t head = 1u + ((uint64_t)1 << i);
        uint64_t n = most > head ? most - head : 0;
        if (n > top[i]) n = top[i];
        if (n > best) best = n;
    }
    return (size_t)best;
}

/* The frames that a packet for the current path has room for, if its number takes the most bytes */
static size_t bq_packet_space(const bq_conn *c) {
    size_t size = ngtcp2_conn_get_path_max_tx_udp_payload_size2(c->conn);
    if (size > c->max_tx_udp_payload_size) size = (size_t)c->max_tx_udp_payload_size;
    size_t head = 1u + ngtcp2_conn_get_dcid2(c->conn)->datalen + 4u + 16u; /* and the tag of the AEAD */
    return size > head ? size - head : 0;
}

/* The longest datagram that can go out now, 0 if there can be none. It grows with path MTU discovery. */
size_t p2p_quic_datagram_room(void *ptr) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || c->dg_max == 0 || !c->handshake_completed || !c->peer_accepted) return 0;
    const ngtcp2_transport_params *peer = ngtcp2_conn_get_remote_transport_params2(c->conn);
    if (!peer) return 0;
    size_t theirs = bq_dgram_fit(peer->max_datagram_frame_size);
    size_t ours = bq_dgram_fit(bq_packet_space(c));
    return theirs < ours ? theirs : ours;
}

/* Queues a datagram and answers its number. Without room it is not taken. */
int32_t p2p_quic_datagram_send(void *ptr, const uint8_t *data, size_t len, uint64_t *id_out) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !id_out || (len > 0 && !data)) return BQ_ERR_INVALID_ARG;
    size_t room = p2p_quic_datagram_room(c);
    if (room == 0) return BQ_ERR_INVALID_STATE;
    if (len > room) return BQ_ERR_DATAGRAM_SIZE;
    if (!bq_dgram_push(&c->dg_tx, bq_dgram_tx_max(c), c->dg_next_id, data, len)) return BQ_ERR_WOULD_BLOCK;
    *id_out = c->dg_next_id++;
    return BQ_OK;
}

/* The length of the next datagram received, or -1 */
int64_t p2p_quic_datagram_waiting(void *ptr) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c) return -1;
    if (!c->dg_rx.head) c->dg_told = 0;
    return c->dg_rx.head ? (int64_t)c->dg_rx.head->len : -1;
}

/* Copies the next one, which must fit, and forgets it. */
int32_t p2p_quic_datagram_take(void *ptr, uint8_t *out, size_t out_cap) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->dg_rx.head) return BQ_ERR_INVALID_STATE;
    bq_dgram *d = c->dg_rx.head;
    if (d->len > out_cap || (d->len > 0 && !out)) return BQ_ERR_BUF_TOO_SMALL;
    if (d->len > 0) memcpy(out, d->data, d->len);
    bq_dgram_drop(&c->dg_rx);
    return BQ_OK;
}

/* How many were received and dropped, because nobody took those before them */
uint64_t p2p_quic_datagram_dropped(void *ptr) { return ptr ? ((bq_conn *)ptr)->dg_dropped : 0; }

/* -------------------------------------------------------------------------- */
/* WebTransport (p2p)                                                         */
/* -------------------------------------------------------------------------- */

/* Unidirectional streams: HTTP/3 needs three, and a browser may open a few of no use to us. */
#define BQ_WEB_UNI_STREAMS 8u
/* All that a peer can send before it has said who it is. The handshakes of HTTP/3 and Noise take 16 KiB at
 * most, and usually one. */
#define BQ_WEB_FIRST_DATA 65536u
/* draft-ietf-quic-reliable-stream-reset-07 */
#define BQ_FRAME_RESET_STREAM_AT 0x24u
/* The parameter reset_stream_at (0x17f7586d2cb571) as a varint, and its length 0. */
static const uint8_t bq_reset_stream_at[9] = { 0xc0, 0x17, 0xf7, 0x58, 0x6d, 0x2c, 0xb5, 0x71, 0x00 };

/* How much of the connection's window a WebTransport peer gets only once it is known */
static uint64_t bq_web_held_back(const bq_transport_cfg *cfg) {
    return cfg->initial_max_data > BQ_WEB_FIRST_DATA ? cfg->initial_max_data - BQ_WEB_FIRST_DATA : 0;
}

/* WebTransport needs datagrams to be allowed, also by those who have no use for them (draft-15 section 3.1). Without
 * bq_transport_cfg.datagrams any that come are dropped. */
static void bq_web_params(bq_conn *c, ngtcp2_transport_params *params) {
    params->initial_max_data -= c->web_credit;
    params->initial_max_streams_uni = BQ_WEB_UNI_STREAMS;
    params->initial_max_stream_data_uni = 65536;
    params->max_datagram_frame_size = 65535;
}

/* Whether the client offers `name`, by the ALPN extension of its ClientHello. */
static int bq_hello_offers(SSL *ssl, const char *name) {
    const unsigned char *ext = NULL;
    size_t len = 0;
    if (SSL_client_hello_get0_ext(ssl, TLSEXT_TYPE_application_layer_protocol_negotiation, &ext, &len) != 1 || len < 2) return 0;
    size_t want = strlen(name);
    size_t off = 2;
    while (off < len) {
        size_t n = ext[off++];
        if (n > len - off) return 0;
        if (n == want && memcmp(ext + off, name, n) == 0) return 1;
        off += n;
    }
    return 0;
}

/* Whether this processor has instructions for AES-GCM. */
static int bq_fast_aes(void) {
#if defined(__x86_64__)
    return __builtin_cpu_supports("aes") && __builtin_cpu_supports("pclmul");
#elif defined(__aarch64__) && defined(__linux__)
    return (getauxval(AT_HWCAP) & (HWCAP_AES | HWCAP_PMULL)) == (HWCAP_AES | HWCAP_PMULL);
#elif defined(__aarch64__) && defined(__APPLE__)
    return 1;
#else
    return 0;
#endif
}

/* Whether AES is to be used although the client names ChaCha20 first. With instructions for it AES takes a fifth of the time.
 * Clients that lack them say so with ChaCha20 and then AES-128, as Go's and Chrome's do. rust-libp2p has the same list, with
 * AES-256 second, on every machine. */
static int bq_prefer_aes(SSL *ssl) {
    static const unsigned char rust[] = {0x13, 0x03, 0x13, 0x02, 0x13, 0x01};
    const unsigned char *list = NULL;
    size_t len = SSL_client_hello_get0_ciphers(ssl, &list);
    return len >= sizeof(rust) && memcmp(list, rust, sizeof(rust)) == 0 && bq_fast_aes();
}

/* Turns a connection whose client wants HTTP/3 and not libp2p into one for WebTransport, with its own
 * certificate and transport parameters. */
static int bq_client_hello_cb(SSL *ssl, int *alert, void *arg) {
    (void)arg;
    ngtcp2_crypto_conn_ref *ref = (ngtcp2_crypto_conn_ref *)SSL_get_app_data(ssl);
    bq_conn *c = ref ? (bq_conn *)ref->user_data : NULL;
    if (bq_prefer_aes(ssl)) SSL_set_options(ssl, SSL_OP_CIPHER_SERVER_PREFERENCE);
    if (!c || !c->web_tls || c->web || bq_hello_offers(ssl, "libp2p") || !bq_hello_offers(ssl, "h3")) {
        return SSL_CLIENT_HELLO_SUCCESS;
    }
    ngtcp2_transport_params params = *ngtcp2_conn_get_local_transport_params2(c->conn);
    bq_web_params(c, &params);
    if (!SSL_set_SSL_CTX(ssl, c->web_tls->ssl_ctx) || ngtcp2_conn_set_local_transport_params(c->conn, &params) != 0) {
        *alert = SSL_AD_INTERNAL_ERROR;
        return SSL_CLIENT_HELLO_ERROR;
    }
    SSL_set_verify(ssl, SSL_VERIFY_NONE, NULL);
    SSL_set_info_callback(ssl, bq_web_info_cb);
    bq_tls_release(c->tls_ctx);
    c->tls_ctx = c->web_tls;
    c->web_tls = NULL;
    c->web = 1;
    return SSL_CLIENT_HELLO_SUCCESS;
}

/* ngtcp2 1.27 cannot send the parameter reset_stream_at, without which webtransport-go
 * v0.14 refuses a server. So its parameters are set once more, with that one behind them. OpenSSL calls this
 * between the steps of a handshake, and so between ngtcp2 setting them (as soon as there are keys) and
 * OpenSSL writing them into the next message. */
static void bq_web_info_cb(const SSL *ssl, int where, int ret) {
    (void)ret;
    if ((where & (SSL_CB_LOOP | SSL_CB_HANDSHAKE_START)) == 0) return;
    ngtcp2_crypto_conn_ref *ref = (ngtcp2_crypto_conn_ref *)SSL_get_app_data(ssl);
    bq_conn *c = ref ? (bq_conn *)ref->user_data : NULL;
    if (!c || !c->conn || c->handshake_completed) return;
    size_t room = sizeof(c->web_params) - sizeof(bq_reset_stream_at);
    ngtcp2_ssize n = ngtcp2_conn_encode_local_transport_params2(c->conn, c->web_params, room);
    if (n < 0) return;
    memcpy(c->web_params + n, bq_reset_stream_at, sizeof(bq_reset_stream_at));
    c->web_params_len = (uint8_t)((size_t)n + sizeof(bq_reset_stream_at));
    (void)SSL_set_quic_tls_transport_params((SSL *)ssl, c->web_params, c->web_params_len);
}

/* Moves *p past a varint and gives its value. 0 if the bytes end first. */
static int bq_varint(const uint8_t **p, const uint8_t *end, uint64_t *v) {
    if (*p == end) return 0;
    size_t n = (size_t)1 << (**p >> 6);
    if ((size_t)(end - *p) < n) return 0;
    *v = **p & 0x3fu;
    for (size_t i = 1; i < n; i++) *v = *v << 8 | (*p)[i];
    *p += n;
    return 1;
}

/* Moves *p past `count` varints, and with `data` past as many bytes as the last one says. */
static int bq_skip(const uint8_t **p, const uint8_t *end, int count, int data) {
    uint64_t v = 0;
    while (count-- > 0) if (!bq_varint(p, end, &v)) return 0;
    if (!data) return 1;
    if (v > (uint64_t)(end - *p)) return 0;
    *p += v;
    return 1;
}

/* Turns every RESET_STREAM_AT in a decrypted packet into a RESET_STREAM and PADDING, because ngtcp2
 * 1.27 does not know that frame. Giving up the data the peer would still deliver is allowed: here that
 * is the head of a stream that is over anyway. What is not understood is left for ngtcp2 to refuse. */
static void bq_rewrite_resets(uint8_t *pkt, size_t len) {
    const uint8_t *p = pkt;
    const uint8_t *end = pkt + len;
    while (p < end) {
        uint8_t *frame = pkt + (p - pkt);
        uint8_t type = *p++;
        int ok = 0;
        switch (type) {
        case 0x00: case 0x01: case 0x1e: ok = 1; break; /* PADDING, PING, HANDSHAKE_DONE */
        case 0x02: case 0x03: { /* ACK */
            uint64_t ranges = 0;
            uint64_t v;
            ok = bq_skip(&p, end, 2, 0) && bq_varint(&p, end, &ranges) && bq_varint(&p, end, &v);
            /* A range takes two bytes at least, so this ends with the packet. */
            while (ok && ranges-- > 0) ok = bq_skip(&p, end, 2, 0);
            if (ok && type == 0x03) ok = bq_skip(&p, end, 3, 0);
            break;
        }
        case 0x04: ok = bq_skip(&p, end, 3, 0); break; /* RESET_STREAM */
        case 0x05: ok = bq_skip(&p, end, 2, 0); break; /* STOP_SENDING */
        case 0x06: ok = bq_skip(&p, end, 2, 1); break; /* CRYPTO */
        case 0x07: ok = bq_skip(&p, end, 1, 1); break; /* NEW_TOKEN */
        case 0x10: case 0x12: case 0x13: case 0x14: case 0x16: case 0x17: case 0x19: /* MAX_*, *_BLOCKED, RETIRE */
            ok = bq_skip(&p, end, 1, 0);
            break;
        case 0x11: case 0x15: ok = bq_skip(&p, end, 2, 0); break; /* MAX_STREAM_DATA, STREAM_DATA_BLOCKED */
        case 0x18: /* NEW_CONNECTION_ID */
            ok = bq_skip(&p, end, 2, 0) && p < end && (size_t)(end - p) >= (size_t)1 + *p + 16u;
            if (ok) p += (size_t)1 + *p + 16u;
            break;
        case 0x1a: case 0x1b: /* PATH_CHALLENGE, PATH_RESPONSE */
            ok = end - p >= 8;
            if (ok) p += 8;
            break;
        case BQ_FRAME_RESET_STREAM_AT: {
            uint64_t final_size = 0;
            uint64_t reliable = 0;
            ok = bq_skip(&p, end, 2, 0) && bq_varint(&p, end, &final_size);
            uint8_t *tail = pkt + (p - pkt);
            ok = ok && bq_varint(&p, end, &reliable) && reliable <= final_size;
            if (ok) {
                *frame = 0x04;
                memset(tail, 0, (size_t)(p - tail));
            }
            break;
        }
        case 0x31: ok = bq_skip(&p, end, 1, 1); break; /* DATAGRAM with its length */
        default:
            /* STREAM: the ID, the offset if there is one, and the length. Without that, and like a
             * DATAGRAM without one, it is the last frame. */
            if ((type & 0xf8) == 0x08 && (type & 0x02) != 0) ok = bq_skip(&p, end, (type & 0x04) ? 3 : 2, 1);
            break;
        }
        if (!ok) return;
    }
}

static uint8_t *bq_put_varint(uint8_t *p, uint64_t v) {
    unsigned size = v < 64 ? 0 : v < 16384 ? 1 : v < 1073741824 ? 2 : 3;
    for (size_t n = (size_t)1 << size, i = n; i-- > 0; v >>= 8) p[i] = (uint8_t)(v & 0xff);
    *p |= (uint8_t)(size << 6);
    return p + ((size_t)1 << size);
}

/* ngtcp2 1.27 declares a packet lost once as many later ones were acknowledged as half of those in
 * flight, but at least 3 and at most 256. Packets that only changed places on the way then count as lost, and
 * CUBIC cuts its window, at the end of a burst to the little that is in flight. Growing back takes seconds.
 * RFC 9002 section 6.1.2 waits an eighth of a round trip instead. The library has no setting for it, so it
 * hears of nothing above a gap before the gap is that old.
 *
 * Until then the shim remembers what the peer has (`acked`). It has to: an acknowledgement names 32 or 64
 * ranges at most, the newest, and packets that change places at speed make hundreds. What one said may be
 * missing in all that follow. When a gap is closed or old, the next acknowledgement is rewritten to say all that
 * has come together. If none comes in time, a kept one serves (p2p_quic_conn_handle_expiry): up to BQ_HELD_ACKS
 * small packets with nothing else in them stay unread for that.
 *
 * What has come together can be longer than the frame that is to say it. quinn leaves out what we have acknowledged
 * hearing, so its frames can be a few bytes long, all of them, and ngtcp2 would wait for one probe after the other. Such a
 * packet is read once more with PADDING before its frames, BQ_ACK_ROOM.
 *
 * If packets of an old gap turn out to be there after all, the time gets longer, see bq_late_gap. */
enum { BQ_ACK_READ = 0, BQ_ACK_KEEP = 1, BQ_ACK_DROP = 2, BQ_ACK_ROOM = 3 };
enum { BQ_NOT_KEPT = 0, BQ_MAY_KEEP = 1, BQ_LAST_KEPT = 2 };

/* ngtcp2 leaves out a packet number now and then, to catch peers that acknowledge what they never got (RFC 9000
 * section 21.4). Every acknowledgement after it has a gap there, but no packet is missing. Nor does it matter if one with
 * nothing but an acknowledgement is: the library doesn't look for those, and a peer that runs this shim keeps some unread.
 * It doesn't say which numbers these are, so they are read off the packets it writes. `aad` is a short header, which ends
 * in the last bytes of the number. */
static void bq_note_number(bq_conn *c, const uint8_t *aad, size_t aadlen, int counts) {
    size_t n = (size_t)(aad[0] & 3u) + 1;
    if (aadlen <= n) return;
    uint64_t low = 0;
    for (size_t i = aadlen - n; i < aadlen; i++) low = low << 8 | aad[i];
    uint64_t span = (uint64_t)1 << (8 * n);
    uint64_t ahead = (low - c->tx_next) & (span - 1);
    if (ahead >= span / 2) { /* the last number was not used after all */
        uint64_t back = span - ahead;
        c->tx_next = c->tx_next > back ? c->tx_next - back : 0;
        ahead = 0;
    }
    for (uint64_t i = 0; i <= ahead && i < BQ_NUMBERS; i++) {
        uint64_t at = (c->tx_next + ahead - i) % BQ_NUMBERS;
        c->counts[at / 8] &= (uint8_t)~(1u << at % 8);
        if (i == 0 && counts) c->counts[at / 8] |= (uint8_t)(1u << at % 8);
        if (i > 0 && i <= BQ_SKIPPED) c->skipped[c->skipped_at++ % BQ_SKIPPED] = c->tx_next + ahead - i + 1;
    }
    c->tx_next += ahead + 1;
}

/* Whether ngtcp2 counts the bytes that may go to an address, as nobody has shown to be there yet (RFC 9000 section 8). No packet
 * may grow then. */
static int bq_bytes_count(const bq_conn *c) { return c->validating || (c->is_server && !c->handshake_completed); }

/* ngtcp2 1.27 sends one byte of a packet number if fewer than 129 packets are out. The receiver takes such a number for
 * one 256 higher once it has a packet 127 or more ahead of it, and the packet is lost. On a path where packets change
 * places that happens to the start of every burst, and CUBIC then cuts its window to the little that was in flight.
 * RFC 9000 section 17.1 wants numbers long enough for packets that come late, but the library has no setting. So such a
 * number gets a second byte here: the packet is encrypted for the longer header, and the byte put in once ngtcp2 is done.
 *
 * Returns the additional data for that, or NULL if there is no room. `aad` is the packet's short header. */
static const uint8_t *bq_wide_head(bq_conn *c, const uint8_t *aad, size_t aadlen, size_t sealed) {
    c->wide = NULL;
    if (bq_bytes_count(c)) return NULL;
    if ((aad[0] & 3u) != 0 || aadlen >= sizeof(c->wide_head)) return NULL;
    if ((size_t)(c->write_end - aad) < aadlen + sealed + 1u) return NULL;
    uint64_t number = c->tx_next - 1;
    memcpy(c->wide_head, aad, aadlen);
    c->wide_head[0] |= 1u;
    c->wide_head[aadlen - 1] = (uint8_t)(number >> 8);
    c->wide_head[aadlen] = (uint8_t)number;
    c->wide = (uint8_t *)aad;
    c->wide_len = aadlen + 1;
    return c->wide_head;
}

/* Puts the longer header before the `written` bytes at `out`, which bq_ack_more may have made more. Returns the new length. */
static size_t bq_widen(bq_conn *c, uint8_t *out, size_t written) {
    uint8_t *pkt = c->wide;
    c->wide = NULL;
    if (written == 0) return 0;
    written += c->grown;
    if (!pkt) return written;
    size_t n = c->wide_len;
    memmove(pkt + n, pkt + n - 1, (size_t)(out + written - pkt) - (n - 1));
    memcpy(pkt, c->wide_head, n);
    pkt[0] ^= c->wide_mask[0] & 0x1fu;
    pkt[n - 2] ^= c->wide_mask[1];
    pkt[n - 1] ^= c->wide_mask[2];
    return written + 1;
}

/* Bytes that ranges below those of ngtcp2 need in the next acknowledgement. */
static size_t bq_got_room(const bq_conn *c) {
    size_t n = 0;
    for (uint32_t i = 0; i + BQ_ACK_RANGES < c->got_len && n < BQ_MORE_RANGES; i++) n += c->got[i].tell > 0;
    return n > 0 ? 4u * n + 4u : 0;
}

/* How long a packet ngtcp2 may write into `cap` bytes, so that there is room for bq_widen and bq_ack_more. Its probes for a
 * longer packet need all of it, so while there can be some one packet each round trip gets that. */
static size_t bq_narrow_cap(bq_conn *c, size_t cap, uint64_t now) {
    size_t path = ngtcp2_conn_get_path_max_tx_udp_payload_size2(c->conn);
    size_t less = bq_got_room(c) + (c->tx_next + 1 - c->told <= 128u);
    if (path <= NGTCP2_MAX_UDP_PAYLOAD_SIZE || less == 0) return cap;
    if (cap < path) path = cap;
    else if (path < BQ_FULL_PKT && now >= c->full_at) {
        ngtcp2_conn_info ci;
        memset(&ci, 0, sizeof(ci));
        ngtcp2_conn_get_conn_info2(c->conn, &ci);
        c->full_at = now + ci.smoothed_rtt;
        return cap;
    }
    if (path <= NGTCP2_MAX_UDP_PAYLOAD_SIZE) return cap;
    return path - NGTCP2_MAX_UDP_PAYLOAD_SIZE > less ? path - less : NGTCP2_MAX_UDP_PAYLOAD_SIZE;
}

static int bq_counts(const bq_conn *c, uint64_t x) {
    if (x + BQ_NUMBERS >= c->tx_next) return c->counts[x % BQ_NUMBERS / 8] >> x % 8 & 1u;
    for (size_t i = 0; i < BQ_SKIPPED; i++) if (c->skipped[i] == x + 1) return 0;
    return 1;
}

/* Whether none of these numbers can be lost. */
static int bq_no_loss(const bq_conn *c, uint64_t from, uint64_t to) {
    for (uint64_t x = from; x <= to; x++) if (bq_counts(c, x)) return 0;
    return 1;
}

/* How long a gap is fresh: an eighth of a round trip, or a quarter more than packets are known to come late, up to a round
 * trip. RFC 9002 section 6.1 allows the latter, and RFC 8985 (RACK) does so for TCP. */
static uint64_t bq_gap_wait(const bq_conn *c, uint64_t rtt) {
    uint64_t least = rtt / 2 < NGTCP2_MILLISECONDS ? rtt / 2 : NGTCP2_MILLISECONDS;
    uint64_t wait = rtt / 8 > least ? rtt / 8 : least;
    uint64_t late = c->reorder + c->reorder / 4;
    if (late > rtt) late = rtt;
    return late > wait ? late : wait;
}

/* A gap that ngtcp2 was told of at `told` closed after `took`. The end of a burst makes that look longer than it is, as the
 * peer's acknowledgement waits for its timer, so the time at most doubles, and once for all gaps told of by then. */
static void bq_reordered(bq_conn *c, uint64_t took, uint64_t told, uint64_t rtt, uint64_t now) {
    c->gap_real = 0;
    if (told < c->reorder_at || took <= c->reorder) return;
    uint64_t most = 2 * bq_gap_wait(c, rtt);
    c->reorder = took < most ? took : most;
    c->reorder_at = now;
}

/* Remembers that the peer has the packets from lo to hi. `from` is where to look, and then where they are: the ranges
 * of a frame come from the highest down. 0 if there is no memory. */
static int bq_acked_add(bq_conn *c, uint64_t lo, uint64_t hi, uint64_t now, uint32_t *from) {
    uint32_t i = *from; /* the ranges from i on lie above */
    while (i > 0 && c->acked[i - 1].lo > hi + 1) i--;
    bq_range r = {lo, hi, now, now};
    uint32_t end = i;
    int known = i > 0 && c->acked[i - 1].lo <= lo && c->acked[i - 1].hi >= hi;
    if (!known && end < c->acked_len && c->acked[end].at < now && !bq_no_loss(c, lo, hi)) c->changes_places = 1;
    while (i > 0 && c->acked[i - 1].hi + 1 >= lo) {
        const bq_range *o = &c->acked[--i];
        if (o->lo < r.lo) r.lo = o->lo;
        if (o->hi >= r.hi) {
            r.hi = o->hi;
            r.top_at = o->top_at;
        }
        if (o->at < r.at) r.at = o->at;
    }
    if (i == end) {
        if (c->acked_len == c->acked_cap) {
            uint32_t cap = c->acked_cap ? c->acked_cap * 2 : 16;
            bq_range *more = cap > BQ_ACKED ? NULL : (bq_range *)realloc(c->acked, cap * sizeof(*more));
            if (!more) return 0;
            c->acked = more;
            c->acked_cap = cap;
        }
        memmove(&c->acked[i + 1], &c->acked[i], (c->acked_len - i) * sizeof(r));
        c->acked_len++;
    } else {
        memmove(&c->acked[i + 1], &c->acked[end], (c->acked_len - end) * sizeof(r));
        c->acked_len -= end - i - 1;
    }
    c->acked[i] = r;
    *from = i + 1;
    return 1;
}

/* Forgets the lowest `n` ranges. */
static void bq_acked_drop(bq_conn *c, uint32_t n) {
    c->acked_len -= n;
    if (c->acked_len > 0) {
        memmove(c->acked, c->acked + n, c->acked_len * sizeof(*c->acked));
        return;
    }
    if (c->acked_cap > 64) {
        free(c->acked);
        c->acked = NULL;
        c->acked_cap = 0;
    }
    while (c->held) {
        bq_early *e = c->held;
        c->held = e->next;
        free(e);
    }
    c->held_count = 0;
}

static void bq_late_push(bq_conn *c, uint64_t lo, uint64_t hi, uint64_t seen, uint64_t now) {
    c->late_gaps[c->late_at] = (bq_range){lo, hi, seen, now};
    c->late_at = (c->late_at + 1) % BQ_LATE;
}

/* The peer has the packets from lo to hi. Returns whether ngtcp2 was told that some were missing. */
static int bq_late_gap(bq_conn *c, uint64_t lo, uint64_t hi, uint64_t rtt, uint64_t now) {
    int found = 0;
    for (uint32_t i = 0; i < BQ_LATE; i++) {
        bq_range *g = &c->late_gaps[i];
        if (g->at == 0 || g->lo > hi || g->hi < lo) continue;
        bq_reordered(c, now - g->at, g->top_at, rtt, now);
        found = 1;
        bq_range old = *g;
        if (lo <= old.lo && hi >= old.hi) {
            g->at = 0;
        } else if (lo <= old.lo) {
            g->lo = hi + 1;
        } else {
            g->hi = lo - 1;
            if (hi < old.hi) bq_late_push(c, hi + 1, old.hi, old.at, old.top_at);
        }
    }
    return found;
}

/* Gaps nobody closed for three round trips were real. After BQ_GAP_REAL round trips with such and no others the path is
 * taken to keep the order, as in RFC 8985. */
static void bq_late_expire(bq_conn *c, uint64_t rtt, uint64_t now) {
    for (uint32_t i = 0; i < BQ_LATE; i++) {
        bq_range *g = &c->late_gaps[i];
        if (g->at == 0 || now - g->top_at < 3 * rtt) continue;
        if (g->at >= c->gap_real_at + rtt) {
            c->gap_real_at = g->at;
            if (++c->gap_real >= BQ_GAP_REAL) c->reorder = 0;
        }
        g->at = 0;
    }
}

/* How many of the ranges in `acked` have no fresh gap below them. A gap shows since the first packet above it was heard
 * of, so a lower one is never younger. */
static uint32_t bq_acked_ready(const bq_conn *c, uint64_t wait, uint64_t now) {
    uint32_t n = c->acked_len;
    for (uint64_t seen = UINT64_MAX; n > 0; n--) {
        if (c->acked[n - 1].at < seen) seen = c->acked[n - 1].at;
        if (now >= seen + wait) break;
    }
    for (uint64_t next = n > 0 ? c->acked[n - 1].hi + 1 : c->told; n < c->acked_len; n++) {
        if (c->acked[n].lo > next && !bq_no_loss(c, next, c->acked[n].lo - 1)) break;
        next = c->acked[n].hi + 1;
    }
    /* No room for more: the oldest have to go. */
    if (n < 8 && c->acked_len == BQ_ACKED) n = 8;
    return n;
}

/* ngtcp2 learns of the lowest `n` ranges now, and so of the gaps below them. */
static void bq_acked_tell(bq_conn *c, uint32_t n, uint64_t now) {
    if (n == 0) return;
    uint64_t seen = UINT64_MAX;
    for (uint32_t i = c->acked_len; i-- > 0;) {
        if (c->acked[i].at < seen) seen = c->acked[i].at;
        uint64_t below = i > 0 ? c->acked[i - 1].hi + 1 : c->told;
        if (i < n && c->acked[i].lo > below && !bq_no_loss(c, below, c->acked[i].lo - 1)) {
            bq_late_push(c, below, c->acked[i].lo - 1, seen, now);
        }
    }
    c->told = c->acked[n - 1].hi + 1;
    bq_acked_drop(c, n);
}

/* The ranges of an ACK frame, from the highest down. */
typedef struct {
    const uint8_t *p;
    const uint8_t *end;
    uint64_t left;
    uint64_t lo;
    uint64_t hi;
} bq_ack_ranges;

/* 1 for the next range, 0 if there is none, -1 if the frame is broken. */
static int bq_ack_next(bq_ack_ranges *r) {
    if (r->left == 0) return 0;
    r->left--;
    uint64_t gap, more;
    if (!bq_varint(&r->p, r->end, &gap) || !bq_varint(&r->p, r->end, &more) || r->lo < gap + 2 || r->lo - gap - 2 < more) return -1;
    r->hi = r->lo - gap - 2;
    r->lo = r->hi - more;
    return 1;
}

/* What ngtcp2 reads of a frame, from the highest down. */
typedef struct {
    uint64_t lo[BQ_ACK_RANGES];
    uint64_t hi[BQ_ACK_RANGES];
    uint32_t len;
} bq_ack_list;

static int bq_ack_put(bq_ack_list *l, uint64_t lo, uint64_t hi) {
    if (l->len > 0 && hi + 1 >= l->lo[l->len - 1]) {
        l->lo[l->len - 1] = lo;
        return 1;
    }
    if (l->len == BQ_ACK_RANGES) return 0;
    l->lo[l->len] = lo;
    l->hi[l->len++] = hi;
    return 1;
}

static size_t bq_varint_len(uint64_t v) { return v < 64 ? 1 : v < 16384 ? 2 : v < 1073741824 ? 4 : 8; }

/* Writes the frame's fields but for its type, at most `room` bytes: fewer ranges if they don't fit, but not fewer than
 * `least`. Returns their length, or 0. The delay can take more bytes than the peer's, and if that is too many it says less. */
static size_t bq_ack_write(uint8_t *out, size_t room, const bq_ack_list *l, uint32_t least, uint64_t delay) {
    size_t need = 0;
    for (uint32_t i = 0; i < least; i++) {
        need += bq_varint_len(l->hi[i] - l->lo[i]) + (i > 0 ? bq_varint_len(l->lo[i - 1] - l->hi[i] - 2) : 0);
    }
    if (bq_varint_len(l->hi[0]) + bq_varint_len(delay) + 1u + need > room) delay = delay < 63 ? delay : 63;
    size_t size = bq_varint_len(l->hi[0]) + bq_varint_len(delay) + 1u + bq_varint_len(l->hi[0] - l->lo[0]);
    if (size > room) return 0;
    uint32_t n = 1;
    for (; n < l->len; n++) {
        size += bq_varint_len(l->lo[n - 1] - l->hi[n] - 2) + bq_varint_len(l->hi[n] - l->lo[n]);
        if (size > room) break;
    }
    if (n < least) return 0;
    uint8_t *w = bq_put_varint(out, l->hi[0]);
    w = bq_put_varint(w, delay);
    w = bq_put_varint(w, n - 1);
    w = bq_put_varint(w, l->hi[0] - l->lo[0]);
    for (uint32_t i = 1; i < n; i++) {
        w = bq_put_varint(w, l->lo[i - 1] - l->hi[i] - 2);
        w = bq_put_varint(w, l->hi[i] - l->lo[i]);
    }
    return (size_t)(w - out);
}

/* How long the news of the packet `hi` waited here, in the unit of the frame. */
static uint64_t bq_ack_waited(const bq_conn *c, const bq_range *r, uint64_t now) {
    const ngtcp2_transport_params *peer = ngtcp2_conn_get_remote_transport_params2(c->conn);
    return (now - r->top_at) / NGTCP2_MICROSECONDS >> (peer ? peer->ack_delay_exponent : 3);
}

/* Whether the lowest `n` ranges are old news. Whoever mostly receives gets few acknowledgements. The time since then would
 * pass for a round trip if ngtcp2 heard of the last of these as the newest, so it hears all, or of the frame at least. */
static int bq_ack_stale(const bq_conn *c, uint32_t n, uint64_t wait, uint64_t now) {
    return n > 0 && now - c->acked[n - 1].top_at > 2 * wait + 25 * NGTCP2_MILLISECONDS;
}

/* `longer`: the packet can be read again with BQ_ACK_BYTES before its frames. */
static int bq_ack_gap(bq_conn *c, uint8_t *pkt, size_t len, int keep, int longer, uint64_t now) {
    const uint8_t *p = pkt;
    const uint8_t *end = pkt + len;
    while (p < end && *p == 0) p++;
    if (p == end || (*p != 0x02 && *p != 0x03)) return BQ_ACK_READ;
    uint8_t type = *p++;
    uint64_t largest, delay, count, first;
    if (!bq_varint(&p, end, &largest) || !bq_varint(&p, end, &delay) || !bq_varint(&p, end, &count) ||
        !bq_varint(&p, end, &first) || first > largest || largest >= c->tx_next) return BQ_ACK_READ;
    const bq_ack_ranges top = {p, end, count, largest - first, largest};
    bq_ack_ranges r = top;
    int more;
    while ((more = bq_ack_next(&r)) > 0) {}
    if (more < 0) return BQ_ACK_READ;
    const uint8_t *tail = p = r.p;
    if (type == 0x03 && !bq_skip(&p, end, 3, 0)) return BQ_ACK_READ;
    size_t tail_len = (size_t)(p - tail);
    const uint8_t *after = p;
    while (p < end && *p == 0) p++;
    int alone = p == end;

    ngtcp2_conn_info ci;
    memset(&ci, 0, sizeof(ci));
    ngtcp2_conn_get_conn_info2(c->conn, &ci);
    uint64_t rtt = ci.smoothed_rtt;
    if (rtt == 0) return BQ_ACK_READ;
    bq_late_expire(c, rtt, now);
    int late = 0;
    int whole = c->acked_len == 0 && count < BQ_ACK_RANGES; /* the frame says all there is to say */
    uint32_t from = c->acked_len;
    r = top;
    do {
        if (r.lo < c->told) late |= bq_late_gap(c, r.lo, r.hi < c->told ? r.hi : c->told - 1, rtt, now);
        if (r.hi >= c->told) whole &= bq_acked_add(c, r.lo > c->told ? r.lo : c->told, r.hi, now, &from);
    } while (bq_ack_next(&r) > 0);

    uint64_t wait = bq_gap_wait(c, rtt);
    uint32_t n = bq_acked_ready(c, wait, now);
    /* The last packet kept says all, as nothing is left to tell of a later gap. */
    int last = keep == BQ_LAST_KEPT;
    if (last || bq_ack_stale(c, n, wait, now)) n = c->acked_len;
    if (whole && n == c->acked_len) {
        bq_acked_tell(c, n, now);
        return BQ_ACK_READ;
    }
    if (n == 0 && !late && alone) return keep == BQ_MAY_KEEP ? BQ_ACK_KEEP : BQ_ACK_DROP;

    uint8_t out[BQ_ACK_BYTES];
    size_t room = (size_t)((alone ? end : after) - pkt) - 1u - tail_len;
    if (room > sizeof(out)) room = sizeof(out);
    for (;; n--) {
        bq_ack_list l;
        l.len = 0;
        int fits = 1;
        for (uint32_t i = n; i-- > 0 && fits;) fits = bq_ack_put(&l, c->acked[i].lo, c->acked[i].hi);
        uint32_t least = l.len;
        r = top;
        if (fits) do {
            if (r.lo < c->told && !bq_ack_put(&l, r.lo, r.hi < c->told ? r.hi : c->told - 1)) break;
        } while (bq_ack_next(&r) > 0);
        uint64_t took = delay;
        if (n > 0) took = bq_ack_waited(c, &c->acked[n - 1], now) + (c->acked[n - 1].hi == largest ? delay : 0);
        size_t size = fits && l.len > 0 ? bq_ack_write(out, room, &l, least, took) : 0;
        if (size == 0 && n > 0 && fits && longer) return BQ_ACK_ROOM;
        if (size == 0 && (last || bq_ack_stale(c, n, wait, now) || bq_ack_stale(c, n - (n > 0), wait, now))) {
            bq_acked_tell(c, c->acked_len, now);
            return BQ_ACK_READ;
        }
        if (size == 0 && n > 0) continue;
        uint8_t *w = pkt; /* PADDING if nothing is left */
        if (size > 0) {
            *w++ = type;
            memmove(w + size, tail, tail_len);
            memcpy(w, out, size);
            w += size + tail_len;
        }
        if (w < after) memset(w, 0, (size_t)(after - w));
        bq_acked_tell(c, n, now);
        return BQ_ACK_READ;
    }
}

/* The connection whose packet this thread is reading, when, what may become of the packet, and what bq_ack_gap says. */
static _Thread_local bq_conn *g_bq_reading = NULL;
static _Thread_local uint64_t g_bq_reading_at = 0;
static _Thread_local int g_bq_keep = 0;
static _Thread_local int g_bq_verdict = 0;
/* How many bytes were added to that packet, and whether some may be. */
static _Thread_local size_t g_bq_added = 0;
static _Thread_local int g_bq_longer = 0;
/* Set while this thread reads a packet of a WebTransport connection. */
static _Thread_local int g_bq_reading_web = 0;

/* The connection whose packet this thread is reading, before the end of the handshake too. */
static _Thread_local bq_conn *g_bq_receiving = NULL;

/* The connection that this thread writes a packet for. */
static _Thread_local bq_conn *g_bq_writing = NULL;

/* Whether these frames are nothing but acknowledgements. */
static int bq_only_acks(const uint8_t *p, size_t len) {
    const uint8_t *end = p + len;
    while (p < end) {
        uint8_t type = *p++;
        if (type == 0) continue;
        uint64_t largest, delay, count, first;
        if ((type != 0x02 && type != 0x03) || !bq_varint(&p, end, &largest) || !bq_varint(&p, end, &delay) ||
            !bq_varint(&p, end, &count) || !bq_varint(&p, end, &first) || first > largest) return 0;
        bq_ack_ranges r = {p, end, count, largest - first, largest};
        while (bq_ack_next(&r) > 0) {}
        p = r.p;
        if (type == 0x03 && !bq_skip(&p, end, 3, 0)) return 0;
    }
    return 1;
}

/* Whether the peer has to acknowledge the packet. Most begin with a frame that says so. */
static inline int bq_elicits(const uint8_t *p, size_t len) {
    return (len > 0 && *p > 0x03) || !bq_only_acks(p, len);
}

/* ngtcp2 1.27 remembers the newest 33 ranges of what came. A packet that arrives below them is read like any other, but
 * never acknowledged, and one whose range is pushed out before the next acknowledgement isn't either. The peer sends them
 * all again and slows down. The library has no setting for it, so the shim keeps ranges of its own. They hold a number only if
 * ngtcp2 has read the packet: one it threw away must be sent again. */
static void bq_got_add(bq_conn *c, uint64_t x, int elicits) {
    uint32_t tell = elicits ? BQ_GOT_TOLD : 0;
    uint32_t i = c->got_len;
    while (i > 0 && c->got[i - 1].lo > x) i--; /* the ranges from i on lie above */
    if (i > 0 && c->got[i - 1].hi >= x) return;
    int joins = i < c->got_len && c->got[i].lo == x + 1;
    if (i > 0 && c->got[i - 1].hi + 1 == x) {
        bq_got *g = &c->got[i - 1];
        g->hi = joins ? c->got[i].hi : x;
        if (joins && c->got[i].tell > tell) tell = c->got[i].tell;
        if (tell > g->tell) g->tell = tell;
        if (joins) memmove(&c->got[i], &c->got[i + 1], (--c->got_len - i) * sizeof(*g));
        return;
    }
    if (joins) {
        c->got[i].lo = x;
        if (tell > c->got[i].tell) c->got[i].tell = tell;
        return;
    }
    if (c->got_len == BQ_GOT) { /* the lowest has to go */
        if (i == 0) return;
        memmove(c->got, c->got + 1, --c->got_len * sizeof(*c->got));
        i--;
    }
    if (c->got_len == c->got_cap) {
        uint32_t cap = c->got_cap ? c->got_cap * 2 : 4;
        bq_got *more = (bq_got *)realloc(c->got, cap * sizeof(*more));
        if (!more) return;
        c->got = more;
        c->got_cap = cap;
    }
    memmove(&c->got[i + 1], &c->got[i], (c->got_len - i) * sizeof(*c->got));
    c->got[i] = (bq_got){x, x, tell};
    c->got_len++;
}

/* A packet with this short header was decrypted. Its number is worked out as ngtcp2 does (RFC 9000 appendix A.3). */
static void bq_rx_note(bq_conn *c, const uint8_t *aad, size_t aadlen, int elicits) {
    size_t n = (size_t)(aad[0] & 3u) + 1;
    if (aadlen <= n || c->rx_pending_len == BQ_RX_PENDING) {
        c->rx_lost_track = 1;
        return;
    }
    uint64_t low = 0;
    for (size_t i = aadlen - n; i < aadlen; i++) low = low << 8 | aad[i];
    uint64_t span = 1ull << (8 * n);
    uint64_t x = (c->rx_next & ~(span - 1)) | low;
    if (x + span / 2 <= c->rx_next) x += span;
    else if (x > c->rx_next + span / 2 && x >= span) x -= span;
    c->rx_elicits[c->rx_pending_len] = (uint8_t)elicits;
    c->rx_pending[c->rx_pending_len++] = x;
    /* The next one of this call is worked out from here, but if this one is thrown away it has to be undone. */
    if (x >= c->rx_next) c->rx_next = x + 1;
}

/* ngtcp2 is done with the packets decrypted in this call, and threw `discarded` away. */
static void bq_rx_settle(bq_conn *c, uint64_t next_before, uint64_t discarded) {
    if (discarded == 0) {
        for (uint32_t i = 0; i < c->rx_pending_len; i++) bq_got_add(c, c->rx_pending[i], c->rx_elicits[i]);
    } else if (c->rx_pending_len == 1) {
        c->rx_next = next_before;
    } else if (c->rx_pending_len > 1) {
        c->rx_lost_track = 1; /* nobody says which */
    }
    c->rx_pending_len = 0;
}

/* Copies the frames of a packet to `out`, which has `cap` bytes, with the acknowledgement that comes first written anew from
 * bq_conn.got. It names the ranges that ngtcp2 does, in full, and those the peer wasn't told of BQ_GOT_TOLD times. All
 * others are forgotten. Returns the length, `len` at least, or 0 if the packet has to stay as it is. */
static size_t bq_ack_more(bq_conn *c, const uint8_t *in, size_t len, uint8_t *out, size_t cap) {
    if (c->got_len < 2 || c->rx_lost_track || bq_bytes_count(c) || cap < len) return 0;
    const uint8_t *end = in + len;
    const uint8_t *p = in;
    if (p < end && *p == 0x01) p++; /* PING */
    if (p == end || (*p != 0x02 && *p != 0x03)) return 0;
    uint8_t type = *p++;
    uint64_t largest, delay, count, first;
    if (!bq_varint(&p, end, &largest) || !bq_varint(&p, end, &delay)) return 0;
    size_t head = (size_t)(p - in);
    if (!bq_varint(&p, end, &count) || !bq_varint(&p, end, &first) || first > largest) return 0;
    bq_ack_ranges r = {p, end, count, largest - first, largest};
    uint8_t named[BQ_GOT] = {0};
    uint32_t n = 0;
    uint32_t top = 0;
    uint32_t i = c->got_len;
    do {
        while (i > 0 && c->got[i - 1].lo > r.lo) i--;
        if (i == 0 || c->got[i - 1].hi < r.hi) return 0;
        if (n == 0) top = i - 1;
        n += !named[i - 1];
        named[i - 1] = 1;
    } while (bq_ack_next(&r) > 0);
    const uint8_t *tail = p = r.p;
    if (type == 0x03 && !bq_skip(&p, end, 3, 0)) return 0;

    /* The lowest first: the peer is closest to giving those up. */
    size_t limit = n + (cap - len) / 4;
    if (limit > n + BQ_MORE_RANGES) limit = n + BQ_MORE_RANGES;
    for (i = 0; i < top && n < limit; i++) if (c->got[i].tell > 0 && !named[i]) named[i] = 1, n++;

    uint8_t *w = out + head;
    memcpy(out, in, head);
    w = bq_put_varint(w, n - 1);
    uint64_t lo = 0;
    for (i = top + 1; i-- > 0;) {
        if (!named[i]) continue;
        const bq_got *g = &c->got[i];
        if ((size_t)(w - out) + 16 + (size_t)(end - tail) > BQ_MORE_PKT) return 0;
        if (i < top) w = bq_put_varint(w, lo - g->hi - 2);
        w = bq_put_varint(w, (i < top ? g->hi : largest) - g->lo);
        lo = g->lo;
    }
    memcpy(w, tail, (size_t)(p - tail));
    w += p - tail;
    size_t rest = (size_t)(end - p);
    size_t size = (size_t)(w - out) + rest;
    if (size > cap) return 0;
    if (size < len) { /* ranges that became one: PADDING */
        memset(w, 0, len - size);
        w += len - size;
        size = len;
    }
    memcpy(w, p, rest);

    uint32_t kept = 0;
    for (i = 0; i < c->got_len; i++) {
        bq_got g = c->got[i];
        if (named[i] && g.tell > 0) g.tell--;
        if (named[i] || g.tell > 0) c->got[kept++] = g;
    }
    c->got_len = kept;
    return size;
}

static int bq_encrypt_cb(
    uint8_t *dest,
    const ngtcp2_crypto_aead *aead,
    const ngtcp2_crypto_aead_ctx *aead_ctx,
    const uint8_t *plaintext,
    size_t plaintextlen,
    const uint8_t *nonce,
    size_t noncelen,
    const uint8_t *aad,
    size_t aadlen
) {
    uint8_t more[BQ_MORE_PKT];
    if (g_bq_writing && aadlen > 0 && (aad[0] & 0x80u) == 0) {
        bq_note_number(g_bq_writing, aad, aadlen, bq_elicits(plaintext, plaintextlen));
        /* One byte stays free for bq_wide_head. */
        size_t other = (size_t)(plaintext - aad) + aead->max_overhead + 1u;
        size_t room = (size_t)(g_bq_writing->write_end - aad);
        size_t cap = room > other ? room - other : 0;
        size_t grown = bq_ack_more(g_bq_writing, plaintext, plaintextlen, more, cap < sizeof(more) ? cap : sizeof(more));
        if (grown > 0) {
            g_bq_writing->grown = grown - plaintextlen;
            plaintext = more;
            plaintextlen = grown;
        }
        const uint8_t *wide = bq_wide_head(g_bq_writing, aad, aadlen, plaintextlen + aead->max_overhead);
        if (wide) aad = wide, aadlen++;
    }
    return ngtcp2_crypto_encrypt_cb(dest, aead, aead_ctx, plaintext, plaintextlen, nonce, noncelen, aad, aadlen);
}

static int bq_hp_mask_cb(
    uint8_t *dest, const ngtcp2_crypto_cipher *hp, const ngtcp2_crypto_cipher_ctx *hp_ctx, const uint8_t *sample
) {
    bq_conn *c = g_bq_writing;
    if (!c || !c->wide) return ngtcp2_crypto_hp_mask_cb(dest, hp, hp_ctx, sample);
    /* The sample starts four bytes after the start of the number, and what is there now moves up by one. */
    memset(dest, 0, NGTCP2_HP_MASKLEN);
    return ngtcp2_crypto_hp_mask_cb(c->wide_mask, hp, hp_ctx, sample - 1);
}

static int bq_decrypt_cb(
    uint8_t *dest,
    const ngtcp2_crypto_aead *aead,
    const ngtcp2_crypto_aead_ctx *aead_ctx,
    const uint8_t *ciphertext,
    size_t ciphertextlen,
    const uint8_t *nonce,
    size_t noncelen,
    const uint8_t *aad,
    size_t aadlen
) {
    size_t added = aadlen > 0 && (aad[0] & 0x80u) == 0 && ciphertextlen > g_bq_added ? g_bq_added : 0;
    int rv = ngtcp2_crypto_decrypt_cb(dest, aead, aead_ctx, ciphertext, ciphertextlen - added, nonce, noncelen, aad, aadlen);
    if (rv == 0 && added > 0 && ciphertextlen - added >= 16u) {
        memmove(dest + added, dest, ciphertextlen - added - 16u);
        memset(dest, 0, added);
    }
    /* The frame is only allowed in packets with a short header. Every AEAD of TLS 1.3 here has a tag of 16. */
    if (rv == 0 && g_bq_reading_web && aadlen > 0 && (aad[0] & 0x80u) == 0 && ciphertextlen > 16u) {
        bq_rewrite_resets(dest, ciphertextlen - 16u);
    }
    if (rv == 0 && g_bq_reading && aadlen > 0 && (aad[0] & 0x80u) == 0 && ciphertextlen > 16u &&
        (g_bq_verdict = bq_ack_gap(g_bq_reading, dest, ciphertextlen - 16u, g_bq_keep, g_bq_longer, g_bq_reading_at)) != BQ_ACK_READ) {
        /* To ngtcp2 it is as if the packet had not come. */
        return NGTCP2_ERR_DECRYPT;
    }
    if (rv == 0 && g_bq_receiving && aadlen > 0 && (aad[0] & 0x80u) == 0 && ciphertextlen > 16u) {
        bq_rx_note(g_bq_receiving, aad, aadlen, bq_elicits(dest, ciphertextlen - 16u));
    }
    return rv;
}

/* p2p: OpenSSL keeps a list of errors for each thread, which has to be empty before a step of the handshake. */
static int bq_client_initial_cb(ngtcp2_conn *conn, void *user_data) {
    ERR_clear_error();
    return ngtcp2_crypto_client_initial_cb(conn, user_data);
}

static int bq_recv_crypto_data_cb(ngtcp2_conn *conn, ngtcp2_encryption_level level, uint64_t offset, const uint8_t *data,
                                  size_t datalen, void *user_data) {
    ERR_clear_error();
    return ngtcp2_crypto_recv_crypto_data_cb(conn, level, offset, data, datalen, user_data);
}

static int bq_apply_settings_and_params(
    ngtcp2_settings *settings,
    ngtcp2_transport_params *params,
    const bq_transport_cfg *cfg,
    uint64_t now_ns,
    int is_server
) {
    ngtcp2_settings_default(settings);
    settings->initial_ts = now_ns;
    size_t max_tx = (size_t)cfg->max_udp_payload_size;
    if (max_tx < NGTCP2_MAX_UDP_PAYLOAD_SIZE) max_tx = NGTCP2_MAX_UDP_PAYLOAD_SIZE;
    if (max_tx > NGTCP2_MAX_TX_UDP_PAYLOAD_SIZE) max_tx = NGTCP2_MAX_TX_UDP_PAYLOAD_SIZE;
    settings->max_tx_udp_payload_size = max_tx;
    if (cfg->handshake_timeout_ns > 0) {
        settings->handshake_timeout = cfg->handshake_timeout_ns;
    }
    /* p2p: configured */
    settings->max_window = cfg->max_window;
    settings->max_stream_window = cfg->max_stream_window;
    settings->cc_algo = (ngtcp2_cc_algo)cfg->congestion; /* p2p */

    ngtcp2_transport_params_default(params);
    params->max_idle_timeout = cfg->max_idle_timeout_ns;
    params->initial_max_data = cfg->initial_max_data;
    params->initial_max_stream_data_bidi_local = cfg->initial_max_stream_data_bidi_local;
    params->initial_max_stream_data_bidi_remote = cfg->initial_max_stream_data_bidi_remote;
    params->initial_max_streams_bidi = cfg->initial_max_streams_bidi;
    /* p2p: libp2p has no use for unidirectional streams. */
    params->initial_max_streams_uni = 0;
    params->max_udp_payload_size = (uint64_t)max_tx;
    params->active_connection_id_limit = 8;
    /* p2p: the value RFC 9221 section 3 recommends, "any that fits into a packet" */
    if (cfg->datagrams > 0) params->max_datagram_frame_size = 65535;
    if (is_server) {
        params->disable_active_migration = 1;
    }
    return 0;
}

static void bq_fill_callbacks(ngtcp2_callbacks *cb, int is_server, int datagrams) {
    memset(cb, 0, sizeof(*cb));
    if (is_server) {
        cb->recv_client_initial = ngtcp2_crypto_recv_client_initial_cb;
    } else {
        cb->client_initial = bq_client_initial_cb;
        cb->recv_retry = ngtcp2_crypto_recv_retry_cb;
    }
    cb->recv_crypto_data = bq_recv_crypto_data_cb;
    cb->handshake_completed = bq_handshake_completed_cb;
    cb->encrypt = bq_encrypt_cb; /* p2p */
    cb->decrypt = bq_decrypt_cb; /* p2p */
    cb->hp_mask = bq_hp_mask_cb; /* p2p */
    cb->update_key = ngtcp2_crypto_update_key_cb;
    cb->delete_crypto_aead_ctx = ngtcp2_crypto_delete_crypto_aead_ctx_cb;
    cb->delete_crypto_cipher_ctx = ngtcp2_crypto_delete_crypto_cipher_ctx_cb;
    cb->get_path_challenge_data2 = ngtcp2_crypto_get_path_challenge_data2_cb;
    cb->version_negotiation = ngtcp2_crypto_version_negotiation_cb;
    cb->rand = bq_rand_cb;
    cb->get_new_connection_id = bq_get_new_cid_cb;
    cb->remove_connection_id = bq_remove_cid_cb;
    cb->dcid_status = bq_dcid_status_cb; /* p2p */
    cb->begin_path_validation = bq_begin_path_validation_cb; /* p2p */
    cb->path_validation = bq_path_validation_cb; /* p2p */
    cb->stream_open = bq_stream_open_cb;
    cb->recv_stream_data = bq_recv_stream_data_cb;
    cb->acked_stream_data_offset = bq_acked_stream_data_offset_cb;
    cb->extend_max_stream_data = bq_extend_max_stream_data_cb;
    cb->stream_reset = bq_stream_reset_cb;
    cb->recv_stop_sending = bq_recv_stop_sending_cb;
    cb->stream_close = bq_stream_close_cb;
    if (datagrams) { /* p2p */
        cb->recv_datagram = bq_recv_datagram_cb;
        cb->lost_datagram = bq_lost_datagram_cb;
    }
}

static bq_conn *bq_conn_alloc_base(const bq_addr *local, const bq_addr *remote, const bq_transport_cfg *cfg, int is_server) {
    bq_conn *c = (bq_conn *)calloc(1, sizeof(*c));
    if (!c) return NULL;
    c->resume_at = UINT64_MAX;
    c->is_server = is_server ? 1u : 0u;
    c->max_tx_udp_payload_size = cfg->max_udp_payload_size >= NGTCP2_MAX_UDP_PAYLOAD_SIZE
        ? cfg->max_udp_payload_size
        : NGTCP2_MAX_UDP_PAYLOAD_SIZE;
    c->max_send_buffer = cfg->send_buffer;
    c->send_limit = UINT64_MAX;
    c->dg_max = cfg->datagrams;
    c->max_stream_tx_buf = cfg->initial_max_stream_data_bidi_local;
    if (c->max_stream_tx_buf < 256u * 1024u) c->max_stream_tx_buf = 256u * 1024u;
    if (c->max_stream_tx_buf > BQ_MAX_TX_BUF_PER_STREAM) c->max_stream_tx_buf = BQ_MAX_TX_BUF_PER_STREAM;

    if (bq_addr_to_sockaddr(local, &c->local_ss, &c->local_len) != 0 ||
        bq_addr_to_sockaddr(remote, &c->remote_ss, &c->remote_len) != 0) {
        free(c);
        return NULL;
    }
    c->conn_ref.get_conn = bq_get_conn_cb;
    c->conn_ref.user_data = c;
    c->mem = (ngtcp2_mem){ c, bq_mem_malloc, bq_mem_free, bq_mem_calloc, bq_mem_realloc };
    return c;
}

static void bq_free_early(bq_conn *c) {
    while (c->early) {
        bq_early *next = c->early->next;
        free(c->early);
        c->early = next;
    }
    c->early_count = 0;
    c->early_bytes = 0;
}

void p2p_quic_conn_free(void *ptr) {
    if (!ptr) return;
    bq_conn *c = (bq_conn *)ptr;
    if (c->ssl) {
        SSL_set_app_data(c->ssl, NULL);
    }
    if (c->conn) {
        ngtcp2_conn_del(c->conn);
        c->conn = NULL;
    }
    if (c->ossl_ctx) {
        ngtcp2_crypto_ossl_ctx_del(c->ossl_ctx);
        c->ossl_ctx = NULL;
    }
    if (c->ssl) {
        SSL_free(c->ssl);
        c->ssl = NULL;
    }
    if (c->tls_ctx) {
        bq_tls_release(c->tls_ctx);
        c->tls_ctx = NULL;
    }
    bq_tls_release(c->web_tls);
    c->web_tls = NULL;
    for (size_t i = 0; i < c->bucket_cap; i++) {
        bq_stream *s = c->buckets[i];
        while (s) {
            bq_stream *next = s->hash_next;
            bq_stream_free_all(c, s);
            s = next;
        }
    }
    free(c->buckets);
    bq_chunk *ch = c->free_small;
    while (ch) { bq_chunk *next = ch->next; free(ch); ch = next; }
    ch = c->free_med;
    while (ch) { bq_chunk *next = ch->next; free(ch); ch = next; }
    ch = c->free_large;
    while (ch) { bq_chunk *next = ch->next; free(ch); ch = next; }
    bq_free_early(c);
    c->acked_len = 0;
    bq_acked_drop(c, 0);
    free(c->acked);
    free(c->got);
    while (c->dg_tx.head) bq_dgram_drop(&c->dg_tx);
    while (c->dg_rx.head) bq_dgram_drop(&c->dg_rx);
    free(c->late);
    free(c->peer_cert);
    free(c->who);
    while (c->session_count > 0) {
        c->session_count--;
        OPENSSL_cleanse(c->sessions[c->session_count], c->session_lens[c->session_count]);
        free(c->sessions[c->session_count]);
    }
    free(c->events);
    free(c);
}

void *p2p_quic_conn_client_new(
    void *tls_ctx_ptr,
    const bq_addr *local,
    const bq_addr *remote,
    const bq_transport_cfg *cfg,
    uint64_t now_ns,
    uint32_t web,        /* p2p: speak HTTP/3, and with 2 take a chain of certificates */
    const uint8_t *name, /* p2p: the server name to ask for, or none */
    size_t name_len,
    const uint8_t *reset_key, /* p2p: BQ_RESET_KEY bytes */
    size_t reset_key_len,
    uint8_t *err_buf,
    size_t err_cap,
    size_t *err_len
) {
    if (err_len) *err_len = 0;
    bq_tls_ctx *tctx = (bq_tls_ctx *)tls_ctx_ptr;
    char host[256];
    if (!tctx || !local || !remote || !cfg || !reset_key || reset_key_len != BQ_RESET_KEY || name_len >= sizeof(host) || (name_len > 0 && !name)) {
        bq_set_err(err_buf, err_cap, err_len, "invalid client connection arguments");
        return NULL;
    }

    bq_conn *c = bq_conn_alloc_base(local, remote, cfg, 0);
    if (!c) {
        bq_set_err(err_buf, err_cap, err_len, "invalid address or out of memory");
        return NULL;
    }
    memcpy(c->reset_key, reset_key, BQ_RESET_KEY);

    c->ssl = SSL_new(tctx->ssl_ctx);
    if (!c->ssl) {
        bq_set_ossl_err(err_buf, err_cap, err_len, "SSL_new failed");
        p2p_quic_conn_free(c);
        return NULL;
    }
    c->tls_ctx = bq_tls_retain(tctx);
    SSL_set_app_data(c->ssl, &c->conn_ref);
    SSL_set_connect_state(c->ssl);
    /* p2p */
    if (name_len > 0) {
        memcpy(host, name, name_len);
        host[name_len] = 0;
        if (SSL_set_tlsext_host_name(c->ssl, host) != 1) {
            bq_set_ossl_err(err_buf, err_cap, err_len, "SSL_set_tlsext_host_name failed");
            p2p_quic_conn_free(c);
            return NULL;
        }
    }
    if (web) {
        c->web = 1;
        c->peer_chain = web == 2;
        SSL_set_info_callback(c->ssl, bq_web_info_cb);
    }

    if (ngtcp2_crypto_ossl_configure_client_session(c->ssl) != 0) {
        bq_set_ossl_err(err_buf, err_cap, err_len, "ngtcp2_crypto_ossl_configure_client_session failed");
        p2p_quic_conn_free(c);
        return NULL;
    }
    if (ngtcp2_crypto_ossl_ctx_new(&c->ossl_ctx, c->ssl) != 0) {
        bq_set_err(err_buf, err_cap, err_len, "ngtcp2_crypto_ossl_ctx_new failed");
        p2p_quic_conn_free(c);
        return NULL;
    }

    ngtcp2_cid dcid, scid;
    dcid.datalen = BQ_SCID_LEN;
    scid.datalen = BQ_SCID_LEN;
    if (RAND_bytes(dcid.data, (int)dcid.datalen) != 1 ||
        RAND_bytes(scid.data, (int)scid.datalen) != 1) {
        bq_set_err(err_buf, err_cap, err_len, "RAND_bytes failed");
        p2p_quic_conn_free(c);
        return NULL;
    }

    ngtcp2_callbacks cb;
    ngtcp2_settings settings;
    ngtcp2_transport_params params;
    bq_fill_callbacks(&cb, 0, cfg->datagrams > 0);
    if (bq_apply_settings_and_params(&settings, &params, cfg, now_ns, 0) != 0) {
        bq_set_err(err_buf, err_cap, err_len, "RAND_bytes failed");
        p2p_quic_conn_free(c);
        return NULL;
    }
    if (web) {
        c->web_credit = bq_web_held_back(cfg);
        settings.max_window -= c->web_credit;
        bq_web_params(c, &params);
    }
    settings.rand_ctx.native_handle = c;
    c->congestion = (uint32_t)settings.cc_algo;

    ngtcp2_path path;
    path.local.addr = (struct sockaddr *)&c->local_ss;
    path.local.addrlen = c->local_len;
    path.remote.addr = (struct sockaddr *)&c->remote_ss;
    path.remote.addrlen = c->remote_len;
    path.user_data = NULL;

    int rv = ngtcp2_conn_client_new(
        &c->conn,
        &dcid,
        &scid,
        &path,
        NGTCP2_PROTO_VER_V1,
        &cb,
        &settings,
        &params,
        &c->mem,
        c
    );
    if (rv != 0) {
        bq_set_err(err_buf, err_cap, err_len, ngtcp2_strerror(rv));
        p2p_quic_conn_free(c);
        return NULL;
    }
    if (c->rng_failed) {
        bq_set_err(err_buf, err_cap, err_len, "RAND_bytes failed");
        p2p_quic_conn_free(c);
        return NULL;
    }
    ngtcp2_conn_set_tls_native_handle(c->conn, c->ossl_ctx);
    if (cfg->keep_alive_ns > 0) {
        ngtcp2_conn_set_keep_alive_timeout(c->conn, cfg->keep_alive_ns);
    }
    return c;
}

/* p2p: 1 if `hd` carries a valid token from our own Retry, 0 if it has no such token, or
 * BQ_ERR_TOKEN if it has one that does not verify. */
static int bq_check_token(
    ngtcp2_cid *odcid,
    const ngtcp2_pkt_hd *hd,
    const uint8_t *secret,
    size_t secret_len,
    const bq_addr *remote,
    uint64_t now_ns
) {
    if (hd->tokenlen == 0 || hd->token[0] != NGTCP2_CRYPTO_TOKEN_MAGIC_RETRY) return 0;
    struct sockaddr_storage ss;
    socklen_t slen = 0;
    if (bq_addr_to_sockaddr(remote, &ss, &slen) != 0) return BQ_ERR_TOKEN;
    int rv = ngtcp2_crypto_verify_retry_token(
        odcid, hd->token, hd->tokenlen, secret, secret_len, hd->version,
        (const ngtcp2_sockaddr *)&ss, (ngtcp2_socklen)slen, &hd->dcid, BQ_RETRY_TOKEN_LIFE, now_ns
    );
    return rv == 0 ? 1 : BQ_ERR_TOKEN;
}

/* p2p: whether `pkt` can open a connection: 1 with a valid Retry token, 0 without a token,
 * BQ_ERR_TOKEN with a bad one, BQ_ERR_DISCARD if it is no acceptable v1 Initial. */
int32_t p2p_quic_initial_check(
    const uint8_t *secret,
    size_t secret_len,
    const uint8_t *pkt,
    size_t pkt_len,
    const bq_addr *remote,
    uint64_t now_ns
) {
    if (!secret || !pkt || !remote) return BQ_ERR_INVALID_ARG;
    ngtcp2_pkt_hd hd;
    if (pkt_len < NGTCP2_MAX_UDP_PAYLOAD_SIZE || ngtcp2_accept(&hd, pkt, pkt_len) != 0 ||
        hd.version != NGTCP2_PROTO_VER_V1 || hd.type != NGTCP2_PKT_INITIAL ||
        hd.dcid.datalen < 8u) {
        return BQ_ERR_DISCARD;
    }
    ngtcp2_cid odcid;
    return bq_check_token(&odcid, &hd, secret, secret_len, remote, now_ns);
}

/* p2p: answers an Initial that passed p2p_quic_initial_check without keeping any state: with a
 * Retry if `close_code` is 0, else with CONNECTION_CLOSE. The answer is far smaller than the
 * packet, so it amplifies nothing. */
int32_t p2p_quic_initial_reply(
    const uint8_t *secret,
    size_t secret_len,
    const uint8_t *pkt,
    size_t pkt_len,
    const bq_addr *remote,
    uint64_t close_code,
    uint64_t now_ns,
    uint8_t *out,
    size_t out_cap,
    size_t *written_out
) {
    if (!secret || !pkt || !remote || !out || !written_out) return BQ_ERR_INVALID_ARG;
    *written_out = 0;
    ngtcp2_pkt_hd hd;
    if (ngtcp2_accept(&hd, pkt, pkt_len) != 0) return BQ_ERR_DISCARD;
    ngtcp2_ssize n;
    if (close_code != 0) {
        n = ngtcp2_crypto_write_connection_close(
            out, out_cap, hd.version, &hd.scid, &hd.dcid, close_code, NULL, 0
        );
    } else {
        struct sockaddr_storage ss;
        socklen_t slen = 0;
        ngtcp2_cid scid;
        uint8_t token[NGTCP2_CRYPTO_MAX_RETRY_TOKENLEN];
        scid.datalen = BQ_SCID_LEN;
        if (bq_addr_to_sockaddr(remote, &ss, &slen) != 0) return BQ_ERR_INVALID_ARG;
        if (RAND_bytes(scid.data, (int)scid.datalen) != 1) return BQ_ERR_INTERNAL;
        n = ngtcp2_crypto_generate_retry_token(
            token, secret, secret_len, hd.version, (const ngtcp2_sockaddr *)&ss,
            (ngtcp2_socklen)slen, &scid, &hd.dcid, now_ns
        );
        if (n < 0) return BQ_ERR_INTERNAL;
        n = ngtcp2_crypto_write_retry(
            out, out_cap, hd.version, &hd.scid, &scid, &hd.dcid, token, (size_t)n
        );
    }
    if (n < 0) return BQ_ERR_INTERNAL;
    *written_out = (size_t)n;
    return BQ_OK;
}

void *p2p_quic_conn_server_new(
    void *tls_ctx_ptr,
    void *web_tls_ptr, /* p2p: for clients that offer HTTP/3, or NULL */
    const uint8_t *secret,
    size_t secret_len,
    const uint8_t *initial_pkt,
    size_t initial_len,
    const bq_addr *local,
    const bq_addr *remote,
    const bq_transport_cfg *cfg,
    uint64_t now_ns,
    const uint8_t *reset_key, /* p2p: BQ_RESET_KEY bytes */
    size_t reset_key_len,
    uint8_t *err_buf,
    size_t err_cap,
    size_t *err_len
) {
    if (err_len) *err_len = 0;
    bq_tls_ctx *tctx = (bq_tls_ctx *)tls_ctx_ptr;
    if (!tctx || !secret || !reset_key || reset_key_len != BQ_RESET_KEY || !initial_pkt || initial_len < NGTCP2_MAX_UDP_PAYLOAD_SIZE ||
        !local || !remote || !cfg) {
        bq_set_err(err_buf, err_cap, err_len, "invalid server connection arguments or Initial < 1200B");
        return NULL;
    }

    ngtcp2_pkt_hd hd;
    int accept_rv = ngtcp2_accept(&hd, initial_pkt, initial_len);
    if (accept_rv != 0) {
        bq_set_err(err_buf, err_cap, err_len, ngtcp2_strerror(accept_rv));
        return NULL;
    }
    if (hd.version != NGTCP2_PROTO_VER_V1) {
        bq_set_err(err_buf, err_cap, err_len, "unsupported QUIC version");
        return NULL;
    }
    if (hd.type != NGTCP2_PKT_INITIAL) {
        bq_set_err(err_buf, err_cap, err_len, "new server connection requires a client Initial packet");
        return NULL;
    }
    if (hd.dcid.datalen < 8u) {
        bq_set_err(err_buf, err_cap, err_len, "client Initial DCID must be at least 8 bytes");
        return NULL;
    }

    /* p2p: a token from our Retry proves the address and names the client's first DCID. */
    ngtcp2_cid odcid;
    int token = bq_check_token(&odcid, &hd, secret, secret_len, remote, now_ns);
    if (token < 0) {
        bq_set_err(err_buf, err_cap, err_len, "invalid Retry token");
        return NULL;
    }

    bq_conn *c = bq_conn_alloc_base(local, remote, cfg, 1);
    if (!c) {
        bq_set_err(err_buf, err_cap, err_len, "invalid address or out of memory");
        return NULL;
    }
    memcpy(c->reset_key, reset_key, BQ_RESET_KEY);

    c->ssl = SSL_new(tctx->ssl_ctx);
    if (!c->ssl) {
        bq_set_ossl_err(err_buf, err_cap, err_len, "SSL_new failed");
        p2p_quic_conn_free(c);
        return NULL;
    }
    c->tls_ctx = bq_tls_retain(tctx);
    SSL_set_app_data(c->ssl, &c->conn_ref);
    c->web_tls = bq_tls_retain((bq_tls_ctx *)web_tls_ptr);
    SSL_set_accept_state(c->ssl);

    if (ngtcp2_crypto_ossl_configure_server_session(c->ssl) != 0) {
        bq_set_ossl_err(err_buf, err_cap, err_len, "ngtcp2_crypto_ossl_configure_server_session failed");
        p2p_quic_conn_free(c);
        return NULL;
    }
    if (ngtcp2_crypto_ossl_ctx_new(&c->ossl_ctx, c->ssl) != 0) {
        bq_set_err(err_buf, err_cap, err_len, "ngtcp2_crypto_ossl_ctx_new failed");
        p2p_quic_conn_free(c);
        return NULL;
    }

    ngtcp2_cid scid;
    scid.datalen = BQ_SCID_LEN;
    if (RAND_bytes(scid.data, (int)scid.datalen) != 1) {
        bq_set_err(err_buf, err_cap, err_len, "RAND_bytes failed");
        p2p_quic_conn_free(c);
        return NULL;
    }

    ngtcp2_callbacks cb;
    ngtcp2_settings settings;
    ngtcp2_transport_params params;
    bq_fill_callbacks(&cb, 1, cfg->datagrams > 0);
    if (bq_apply_settings_and_params(&settings, &params, cfg, now_ns, 1) != 0) {
        bq_set_err(err_buf, err_cap, err_len, "RAND_bytes failed");
        p2p_quic_conn_free(c);
        return NULL;
    }
    if (c->web_tls) {
        /* ngtcp2 counts its window from the first one, and what p2p_quic_conn_web_known adds comes on top. This
         * keeps the sum within max_window. Whether the client is one for WebTransport shows only later, so
         * all others grow that much less as well. */
        c->web_credit = bq_web_held_back(cfg);
        settings.max_window -= c->web_credit;
    }
    settings.rand_ctx.native_handle = c;
    c->congestion = (uint32_t)settings.cc_algo;
    /* p2p: see bq_get_new_cid_cb */
    if (ngtcp2_crypto_generate_stateless_reset_token(params.stateless_reset_token, c->reset_key, BQ_RESET_KEY, &scid) != 0) {
        bq_set_err(err_buf, err_cap, err_len, "no stateless reset token");
        p2p_quic_conn_free(c);
        return NULL;
    }
    params.stateless_reset_token_present = 1;
    params.original_dcid = hd.dcid;
    params.original_dcid_present = 1;
    if (token == 1) {
        params.original_dcid = odcid;
        params.retry_scid = hd.dcid;
        params.retry_scid_present = 1;
        settings.token = hd.token;
        settings.tokenlen = hd.tokenlen;
        settings.token_type = NGTCP2_TOKEN_TYPE_RETRY;
    }

    ngtcp2_path path;
    path.local.addr = (struct sockaddr *)&c->local_ss;
    path.local.addrlen = c->local_len;
    path.remote.addr = (struct sockaddr *)&c->remote_ss;
    path.remote.addrlen = c->remote_len;
    path.user_data = NULL;

    int rv = ngtcp2_conn_server_new(
        &c->conn,
        &hd.scid,
        &scid,
        &path,
        hd.version,
        &cb,
        &settings,
        &params,
        &c->mem,
        c
    );
    if (rv != 0) {
        bq_set_err(err_buf, err_cap, err_len, ngtcp2_strerror(rv));
        p2p_quic_conn_free(c);
        return NULL;
    }
    if (c->rng_failed) {
        bq_set_err(err_buf, err_cap, err_len, "RAND_bytes failed");
        p2p_quic_conn_free(c);
        return NULL;
    }
    ngtcp2_conn_set_tls_native_handle(c->conn, c->ossl_ctx);
    if (cfg->keep_alive_ns > 0) {
        ngtcp2_conn_set_keep_alive_timeout(c->conn, cfg->keep_alive_ns);
    }

    /* p2p: Blood feeds the packet through p2p_quic_conn_read_pkt, so that a failure on it is
     * answered like any other. */
    return c;
}

/* -------------------------------------------------------------------------- */
/* Packet pump (read, write, batch write, expiry, close)                      */
/* -------------------------------------------------------------------------- */

/* The peer's first data follows its last handshake packet closely and may overtake it. ngtcp2 1.27 keeps
 * no more than 4 such packets. Losing the others ends the peer's slow start before it has begun, and it
 * takes seconds to reach the speed of the path. So they wait here, a first flight of them. */
static void bq_keep_early(bq_conn *c, const uint8_t *pkt, size_t len, const bq_addr *local, const bq_addr *remote) {
    if (c->early_count >= BQ_EARLY_PKTS || len > c->max_tx_udp_payload_size) return;
    bq_early *e = (bq_early *)malloc(sizeof(*e) + len);
    if (!e) return;
    e->next = NULL;
    e->local = *local;
    e->remote = *remote;
    e->len = len;
    memcpy(e->pkt, pkt, len);
    bq_early **at = &c->early;
    while (*at) at = &(*at)->next;
    *at = e;
    c->early_count++;
    c->early_bytes += sizeof(*e) + len;
}

/* Keeps a packet for p2p_quic_conn_handle_expiry, in place of the oldest if there are enough. */
static void bq_hold(bq_conn *c, const uint8_t *pkt, size_t len, const bq_addr *local, const bq_addr *remote) {
    bq_early *e = (bq_early *)malloc(sizeof(*e) + len);
    if (!e) return;
    e->next = c->held;
    e->local = *local;
    e->remote = *remote;
    e->len = len;
    memcpy(e->pkt, pkt, len);
    c->held = e;
    if (c->held_count < BQ_HELD_ACKS) {
        c->held_count++;
        return;
    }
    bq_early *last = e;
    while (last->next->next) last = last->next;
    free(last->next);
    last->next = NULL;
}

static int32_t bq_read_pkt(
    void *ptr,
    const uint8_t *pkt,
    size_t pkt_len,
    const bq_addr *local,
    const bq_addr *remote,
    int keep,
    uint64_t now_ns
) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !pkt || pkt_len == 0 || !local || !remote) {
        return BQ_ERR_INVALID_ARG;
    }
    if (bq_transport_error(c) != BQ_OK) return bq_transport_error(c);

    struct sockaddr_storage lss, rss;
    socklen_t llen = 0, rlen = 0;
    if (bq_addr_to_sockaddr(local, &lss, &llen) != 0 ||
        bq_addr_to_sockaddr(remote, &rss, &rlen) != 0) {
        return BQ_ERR_INVALID_ARG;
    }

    ngtcp2_path path;
    path.local.addr = (struct sockaddr *)&lss;
    path.local.addrlen = llen;
    path.remote.addr = (struct sockaddr *)&rss;
    path.remote.addrlen = rlen;
    path.user_data = NULL;

    ngtcp2_pkt_info pi;
    memset(&pi, 0, sizeof(pi));

    /* A packet read here may have waited for its keys. A server's first one decides about `web`, and
     * no RESET_STREAM_AT can come that early. */
    g_bq_reading_web = c->web;
    g_bq_reading = c->handshake_completed ? c : NULL;
    g_bq_reading_at = now_ns;
    g_bq_receiving = c;
    uint64_t rx_next = c->rx_next;
    g_bq_keep = keep == BQ_MAY_KEEP && pkt_len > BQ_HELD_ACK ? BQ_NOT_KEPT : keep;
    g_bq_verdict = BQ_ACK_READ;
    g_bq_longer = pkt_len <= BQ_LONGEST_PKT && !bq_bytes_count(c);
    int rv = ngtcp2_conn_read_pkt(c->conn, &path, &pi, pkt, pkt_len, now_ns);
    if (g_bq_verdict == BQ_ACK_ROOM) {
        uint8_t more[BQ_LONGEST_PKT + BQ_ACK_BYTES] = {0};
        memcpy(more, pkt, pkt_len);
        ngtcp2_conn_info once;
        ngtcp2_conn_get_conn_info2(c->conn, &once);
        c->pkt_discarded = once.pkt_discarded;
        g_bq_verdict = BQ_ACK_READ;
        g_bq_longer = 0;
        g_bq_added = BQ_ACK_BYTES;
        rv = ngtcp2_conn_read_pkt(c->conn, &path, &pi, more, pkt_len + BQ_ACK_BYTES, now_ns);
        g_bq_added = 0;
    }
    g_bq_reading_web = 0;
    g_bq_reading = NULL;
    g_bq_receiving = NULL;
    if (rv != 0) {
        c->rx_next = rx_next;
        c->rx_pending_len = 0;
    }
    ngtcp2_conn_info ci;
    ngtcp2_conn_get_conn_info2(c->conn, &ci);
    uint64_t discarded = ci.pkt_discarded - c->pkt_discarded;
    int nothing = ci.pkt_recv == c->pkt_recv;
    c->pkt_discarded = ci.pkt_discarded;
    c->pkt_recv = ci.pkt_recv;
    if (bq_transport_error(c) != BQ_OK) return bq_transport_error(c);
    if (g_bq_verdict == BQ_ACK_DROP) return BQ_OK;
    if (g_bq_verdict == BQ_ACK_KEEP) {
        bq_hold(c, pkt, pkt_len, local, remote);
        return BQ_OK;
    }
    if (rv == NGTCP2_ERR_DISCARD_PKT) {
        return BQ_ERR_DISCARD;
    }
    if (rv != 0) c->last_err = rv; /* p2p */
    if (rv == 0) {
        bq_rx_settle(c, rx_next, discarded);
        if (nothing) return BQ_ERR_DISCARD;
        if (c->blocked_head && ngtcp2_conn_get_max_data_left2(c->conn) > 0) {
            bq_wake_blocked_streams(c);
        }
        return BQ_OK;
    }
    return bq_map_ngtcp2_err(rv);
}

/* p2p: keeps the error for p2p_quic_conn_abort. */
static int32_t bq_fail(bq_conn *c, int rv) {
    c->last_err = rv;
    return bq_map_ngtcp2_err(rv);
}

static int32_t bq_write_one_pkt(
    bq_conn *c,
    uint8_t *out,
    size_t out_cap,
    uint64_t now_ns,
    size_t *written_out,
    bq_addr *local_out, /* p2p: a listener on every address must answer from the one it was sent to */
    bq_addr *remote_out
) {
    *written_out = 0;
    if (ngtcp2_conn_in_closing_period2(c->conn) || ngtcp2_conn_in_draining_period2(c->conn)) {
        return BQ_OK;
    }

    size_t pkt_cap = out_cap;
    if (pkt_cap > c->max_tx_udp_payload_size) {
        pkt_cap = (size_t)c->max_tx_udp_payload_size;
    }
    if (pkt_cap < NGTCP2_MAX_UDP_PAYLOAD_SIZE) {
        return BQ_ERR_BUF_TOO_SMALL;
    }
    size_t path_max = ngtcp2_conn_get_path_max_tx_udp_payload_size2(c->conn); /* p2p: see bq_widen */
    c->write_end = out + (path_max < pkt_cap ? path_max : pkt_cap);
    pkt_cap = bq_narrow_cap(c, pkt_cap, now_ns);

    ngtcp2_path_storage ps;
    ngtcp2_path_storage_zero(&ps);
    ngtcp2_pkt_info pi;
    memset(&pi, 0, sizeof(pi));

    int coalescing = 0;
    /* p2p: datagrams and streams take turns to fill a packet, and the other kind gets what is left of it. So
     * neither can hold up the other, and packets stay of one size, as p2p_quic_conn_write_train wants them. */
    int dgrams_first = c->dg_turn;
    int dgrams_done = 0;
    size_t dgrams_len = 0;
    for (;;) {
        bq_stream *s = (c->handshake_completed && c->peer_accepted) ? c->writable_head : NULL; /* p2p */
        bq_dgram *d = c->dg_tx.head;
        if (d && !dgrams_done && (dgrams_first || !s)) {
            /* The path may have become narrower since p2p_quic_datagram_send. */
            if (d->len > p2p_quic_datagram_room(c)) {
                bq_tell_lost(c, d->id);
                bq_dgram_drop(&c->dg_tx);
                continue;
            }
            dgrams_len += bq_dgram_frame(d->len);
            if (dgrams_len > bq_packet_space(c)) {
                dgrams_done = 1;
                continue;
            }
            ngtcp2_vec vec = { d->data, d->len };
            int took = 0;
            ngtcp2_ssize n = ngtcp2_conn_writev_datagram(
                c->conn, &ps.path, &pi, out, pkt_cap, &took, NGTCP2_WRITE_DATAGRAM_FLAG_MORE, d->id, &vec, 1, now_ns
            );
            if (took) {
                bq_dgram_drop(&c->dg_tx);
                c->dg_turn = 0;
            }
            if (n == NGTCP2_ERR_WRITE_MORE) {
                coalescing = 1;
                continue;
            }
            if (n < 0) return bq_fail(c, (int)n);
            /* The packet is full, or an acknowledgement took the room. Or there is none, because the window is
             * full, or a train wants no packet this long: then streams have to wait as well. */
            *written_out = (size_t)n;
            if (n > 0) bq_copy_path(&ps.path, local_out, remote_out);
            return BQ_OK;
        }
        if (!s) {
            ngtcp2_ssize nwrite = ngtcp2_conn_writev_stream(
                c->conn,
                &ps.path,
                &pi,
                out,
                pkt_cap,
                NULL,
                NGTCP2_WRITE_STREAM_FLAG_NONE,
                -1,
                NULL,
                0,
                now_ns
            );
            if (nwrite < 0) {
                return bq_fail(c, (int)nwrite);
            }
            *written_out = (size_t)nwrite;
            if (nwrite > 0) bq_copy_path(&ps.path, local_out, remote_out);
            return BQ_OK;
        }

        /* Build up to 4 iovecs from s->tx_send_chunk */
        ngtcp2_vec vecs[4];
        size_t vec_cnt = 0;
        size_t total_vec = 0;
        while (s->tx_send_chunk && s->tx_send_pos == s->tx_send_chunk->len && s->tx_send_chunk->next) {
            s->tx_send_chunk = s->tx_send_chunk->next;
            s->tx_send_pos = 0;
        }
        bq_chunk *ch = s->tx_send_chunk;
        uint32_t pos = s->tx_send_pos;
        while (ch && vec_cnt < 4u) {
            if (ch->len > pos) {
                vecs[vec_cnt].base = ch->data + pos;
                vecs[vec_cnt].len = ch->len - pos;
                total_vec += vecs[vec_cnt].len;
                vec_cnt++;
            }
            ch = ch->next;
            pos = 0;
        }

        uint32_t flags = NGTCP2_WRITE_STREAM_FLAG_NONE;
        int sends_fin = (s->tx_fin_queued && !s->tx_fin_sent && total_vec == s->tx_unsent);
        if (sends_fin) {
            flags |= NGTCP2_WRITE_STREAM_FLAG_FIN;
        }
        if (s->w_next != NULL && total_vec < 1024u) {
            flags |= NGTCP2_WRITE_STREAM_FLAG_MORE;
        }

        ngtcp2_ssize wdatalen = -1;
        ngtcp2_ssize nwrite = ngtcp2_conn_writev_stream(
            c->conn,
            &ps.path,
            &pi,
            out,
            pkt_cap,
            &wdatalen,
            flags,
            s->id,
            vec_cnt > 0 ? vecs : NULL,
            vec_cnt,
            now_ns
        );

        if (wdatalen >= 0 && dgrams_len == 0) c->dg_turn = 1; /* p2p */
        if (wdatalen > 0) {
            size_t adv = (size_t)wdatalen;
            if (adv > s->tx_unsent) adv = s->tx_unsent;
            s->tx_unsent -= adv;
            while (adv > 0 && s->tx_send_chunk) {
                uint32_t avail = s->tx_send_chunk->len - s->tx_send_pos;
                if (adv >= avail) {
                    adv -= avail;
                    if (s->tx_send_chunk->next) {
                        s->tx_send_chunk = s->tx_send_chunk->next;
                        s->tx_send_pos = 0;
                    } else {
                        s->tx_send_pos = s->tx_send_chunk->len;
                    }
                } else {
                    s->tx_send_pos += (uint32_t)adv;
                    adv = 0;
                }
            }
        }
        if (wdatalen >= 0 && sends_fin && s->tx_unsent == 0) {
            s->tx_fin_sent = 1;
        }

        if (nwrite == NGTCP2_ERR_WRITE_MORE) {
            coalescing = 1;
            if (s->tx_unsent == 0 && (!s->tx_fin_queued || s->tx_fin_sent)) {
                bq_writable_remove(c, s);
            } else {
                bq_writable_rotate(c, s);
            }
            continue;
        }
        if (nwrite == NGTCP2_ERR_STREAM_DATA_BLOCKED) {
            bq_blocked_add(c, s);
            continue;
        }
        if (nwrite == NGTCP2_ERR_STREAM_SHUT_WR || nwrite == NGTCP2_ERR_STREAM_NOT_FOUND) {
            s->tx_closed = 1;
            bq_writable_remove(c, s);
            continue;
        }
        if (nwrite < 0) {
            return bq_fail(c, (int)nwrite);
        }

        if (s->tx_unsent == 0 && (!s->tx_fin_queued || s->tx_fin_sent)) {
            bq_writable_remove(c, s);
        } else if (wdatalen > 0) {
            bq_writable_rotate(c, s);
        }

        if (nwrite > 0) {
            *written_out = (size_t)nwrite;
            bq_copy_path(&ps.path, local_out, remote_out);
            return BQ_OK;
        }

        /* nwrite == 0: finalize if coalescing, else congestion/flow limited */
        if (coalescing) {
            ngtcp2_ssize fin_w = ngtcp2_conn_writev_stream(
                c->conn,
                &ps.path,
                &pi,
                out,
                pkt_cap,
                NULL,
                NGTCP2_WRITE_STREAM_FLAG_NONE,
                -1,
                NULL,
                0,
                now_ns
            );
            if (fin_w < 0) return bq_fail(c, (int)fin_w);
            *written_out = (size_t)fin_w;
            if (fin_w > 0) bq_copy_path(&ps.path, local_out, remote_out);
            return BQ_OK;
        }
        *written_out = 0;
        return BQ_OK;
    }
}

/* What of the window the peer's flow control lets us use. A transfer after a pause opens with a large window and little
 * credit. At the pace of the window that goes out as one burst, and if its packets change places the peer can't name them
 * all in its acknowledgements: it forgets some, they count as lost, and CUBIC cuts the window to the credit. */
static uint64_t bq_usable_window(const bq_conn *c, const ngtcp2_conn_info *ci) {
    if (!c->changes_places) return ci->cwnd;
    uint64_t credit = 0;
    unsigned seen = 0;
    for (const bq_stream *s = c->writable_head; s && ci->bytes_in_flight + credit < ci->cwnd; s = s->w_next) {
        if (++seen > 64u) return ci->cwnd;
        credit += ngtcp2_conn_get_max_stream_data_left2(c->conn, s->id);
    }
    uint64_t all = ngtcp2_conn_get_max_data_left2(c->conn);
    uint64_t window = ci->bytes_in_flight + (credit < all ? credit : all);
    uint64_t least = 10u * NGTCP2_MAX_UDP_PAYLOAD_SIZE;
    if (window < least) window = least;
    return window < ci->cwnd ? window : ci->cwnd;
}

/* p2p: paces in place of ngtcp2_conn_update_pkt_tx_time. ngtcp2 1.27 works its pace out again only when
 * an acknowledgement finds the window full. Light traffic never fills it, and so keeps for good the pace
 * of the handshake, whose round trip includes the peer's certificate work.
 *
 * The pace is the window per round trip, times 2 in slow start and 1.25 after it, as in ngtcp2. An idle
 * sender may fall behind it by an initial window, the burst RFC 9002 section 7.7 allows, or by what the
 * pace sends in a tenth of a millisecond, up to 64 KiB. On a very fast path a turn of our loop takes longer
 * than an initial window does, so with that alone the loop would set the speed. BBR allows a whole
 * millisecond, but at 20 ms with packets that change places that made transfers slower.
 *
 * All that is for CUBIC. BBR measures what the path carries and sets its own pace by it, a little more or less in turns,
 * with a window of twice that only as a limit: see bq_pace_bbr. */
static void bq_pace(bq_conn *c, size_t sent, uint64_t now_ns) {
    if (!c->handshake_completed) return;
    ngtcp2_conn_info ci;
    memset(&ci, 0, sizeof(ci));
    ngtcp2_conn_get_conn_info2(c->conn, &ci);
    if (ci.cwnd == 0 || ci.smoothed_rtt == 0) return;
    uint64_t rtt = ci.smoothed_rtt < 10 * NGTCP2_SECONDS ? ci.smoothed_rtt : 10 * NGTCP2_SECONDS;
    uint64_t window = bq_usable_window(c, &ci);
    uint64_t rate = ci.cwnd < ci.ssthresh ? window * 2 : window + window / 4; /* bytes per round trip */
    uint64_t slack = 10u * NGTCP2_MAX_UDP_PAYLOAD_SIZE * rtt / rate;
    uint64_t most = 65536u * rtt / rate;
    if (most > 100u * NGTCP2_MICROSECONDS) most = 100u * NGTCP2_MICROSECONDS;
    if (slack < most) slack = most;
    if (now_ns > slack && c->paced_to < now_ns - slack) c->paced_to = now_ns - slack;
    c->paced_to += (uint64_t)sent * rtt / rate;
    if (c->paced_to > now_ns) {
        /* Wait a little longer, so that packets go out several at a time and not each on a timer. */
        uint64_t extra = slack / 2 < NGTCP2_MILLISECONDS ? slack / 2 : NGTCP2_MILLISECONDS;
        c->resume_at = c->paced_to + extra;
    }
}

/* p2p: BBR's own pace, which ngtcp2 works out on every acknowledgement. Without it a whole window would go out at once, and fill
 * the queues that BBR is there to keep short. ngtcp2 holds packets back until the time it sets here, and that is in its expiry.
 * It wants to hear of it after every burst: when there have been enough bytes for one, or there is no more to send. */
static void bq_pace_bbr(bq_conn *c, size_t sent, uint64_t now_ns) {
    c->bbr_burst += sent;
    if (c->bbr_burst == 0 || (sent > 0 && c->bbr_burst < ngtcp2_conn_get_send_quantum2(c->conn))) return;
    c->bbr_burst = 0;
    ngtcp2_conn_update_pkt_tx_time(c->conn, now_ns);
}

int32_t p2p_quic_conn_write_pkt(
    void *ptr,
    uint8_t *out,
    size_t out_cap,
    uint64_t now_ns,
    size_t *written_out,
    bq_addr *local_out,
    bq_addr *remote_out
) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !out || !written_out || !local_out || !remote_out) return BQ_ERR_INVALID_ARG;
    *written_out = 0;
    if (bq_transport_error(c) != BQ_OK) return bq_transport_error(c);
    if (c->resume_at != UINT64_MAX) {
        if (now_ns < c->resume_at) return BQ_OK;
        c->resume_at = UINT64_MAX;
    }
    c->wide = NULL;
    c->grown = 0;
    g_bq_writing = c;
    int32_t rv = bq_write_one_pkt(c, out, out_cap, now_ns, written_out, local_out, remote_out);
    g_bq_writing = NULL;
    *written_out = bq_widen(c, out, *written_out);
    if (bq_transport_error(c) != BQ_OK) {
        *written_out = 0;
        return bq_transport_error(c);
    }
    if (c->congestion == NGTCP2_CC_ALGO_BBR) bq_pace_bbr(c, *written_out, now_ns);
    else if (*written_out > 0) bq_pace(c, *written_out, now_ns);
    return rv;
}

/* p2p: writes up to `most` packets one behind the other, the first of at most `first_cap` bytes, the others of just
 * as many as it has, but for a shorter one at the end. So they can go to the system in one call. They are all for
 * one path. */
int32_t p2p_quic_conn_write_train(
    void *ptr,
    uint8_t *out,
    size_t out_cap,
    size_t first_cap,
    size_t most,
    uint64_t now_ns,
    size_t *written_out,
    size_t *size_out,
    bq_addr *local_out,
    bq_addr *remote_out
) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !out || !written_out || !size_out || !local_out || !remote_out || out_cap < first_cap) return BQ_ERR_INVALID_ARG;
    *written_out = 0;
    *size_out = 0;
    if (c->late_err != BQ_OK) {
        int32_t rv = c->late_err;
        c->late_err = BQ_OK;
        return rv;
    }
    if (c->late) {
        bq_early *e = c->late;
        c->late = NULL;
        size_t len = e->len;
        if (len <= first_cap) {
            memcpy(out, e->pkt, len);
            *local_out = e->local;
            *remote_out = e->remote;
            *written_out = *size_out = len;
        }
        free(e);
        if (len <= first_cap) return BQ_OK;
    }
    size_t size = first_cap;
    for (size_t n = 0; n < most && out_cap - *written_out >= size; n++) {
        uint8_t *at = out + *written_out;
        size_t len = 0;
        bq_addr local, remote;
        int32_t rv = p2p_quic_conn_write_pkt(c, at, size, now_ns, &len, &local, &remote);
        if (n == 0) {
            if (rv != BQ_OK || len == 0) return rv;
            *local_out = local;
            *remote_out = remote;
            size = len;
        } else {
            if (rv != BQ_OK) c->late_err = rv;
            if (rv != BQ_OK || len == 0) break;
            if (memcmp(&local, local_out, sizeof(local)) != 0 || memcmp(&remote, remote_out, sizeof(remote)) != 0) {
                /* Without memory it is lost, as packets may be. */
                bq_early *e = (bq_early *)malloc(sizeof(*e) + len);
                if (e) {
                    e->next = NULL;
                    e->local = local;
                    e->remote = remote;
                    e->len = len;
                    memcpy(e->pkt, at, len);
                    c->late = e;
                }
                break;
            }
        }
        *written_out += len;
        /* ngtcp2 takes no less room than this for a packet. */
        if (len < size || size < NGTCP2_MAX_UDP_PAYLOAD_SIZE) break;
    }
    *size_out = size;
    return BQ_OK;
}

/* When the packet kept by bq_ack_gap is read if no other comes. The peer may have what was missing by now
 * and still take its longest delay to say so. Waiting for that costs nothing at the end of a burst, and
 * it is there that a loss found wrongly would cut the window to the little in flight. But while the window
 * is full, the acknowledgement kept is what lets us send, so then the time of the gap has to do. */
static uint64_t bq_held_until(const bq_conn *c) {
    if (!c->held || c->acked_len == 0) return UINT64_MAX;
    ngtcp2_conn_info ci;
    memset(&ci, 0, sizeof(ci));
    ngtcp2_conn_get_conn_info2(c->conn, &ci);
    uint64_t seen = UINT64_MAX;
    for (uint32_t i = 0; i < c->acked_len; i++) if (c->acked[i].at < seen) seen = c->acked[i].at;
    uint64_t until = seen + bq_gap_wait(c, ci.smoothed_rtt);
    if (ci.bytes_in_flight >= ci.cwnd / 2) return until;
    const ngtcp2_transport_params *peer = ngtcp2_conn_get_remote_transport_params2(c->conn);
    return until + (peer ? peer->max_ack_delay : 0);
}

uint64_t p2p_quic_conn_expiry(void *ptr) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn) return UINT64_MAX;
    uint64_t at = ngtcp2_conn_get_expiry2(c->conn);
    uint64_t held = bq_held_until(c);
    if (held < at) at = held;
    return at < c->resume_at ? at : c->resume_at;
}

int32_t p2p_quic_conn_read_pkt(
    void *ptr,
    const uint8_t *pkt,
    size_t pkt_len,
    const bq_addr *local,
    const bq_addr *remote,
    uint64_t now_ns
) {
    bq_conn *c = (bq_conn *)ptr;
    if (c && pkt && pkt_len > 0 && local && remote && !c->handshake_completed && (pkt[0] & 0x80u) == 0) {
        bq_keep_early(c, pkt, pkt_len, local, remote);
        return BQ_ERR_DISCARD;
    }
    int32_t rv = bq_read_pkt(ptr, pkt, pkt_len, local, remote, BQ_MAY_KEEP, now_ns);
    if (rv != BQ_OK) return rv;
    while (c->early && c->handshake_completed) {
        bq_early *e = c->early;
        c->early = e->next;
        c->early_count--;
        c->early_bytes -= sizeof(*e) + e->len;
        int32_t got = bq_read_pkt(c, e->pkt, e->len, &e->local, &e->remote, BQ_MAY_KEEP, now_ns);
        free(e);
        if (got != BQ_OK && got != BQ_ERR_DISCARD) return got;
    }
    return BQ_OK;
}

/* p2p: `len` bytes of datagrams that came from one sender, each of `size` bytes but for a shorter last one. How many of the bytes
 * p2p_quic_conn_read_train may have: the first datagram, and those behind it that name the same connection with a short header. */
size_t p2p_quic_alike(const uint8_t *data, size_t len, size_t size) {
    if (size == 0 || size >= len) return len;
    if (size <= BQ_SCID_LEN || (data[0] & 0x80u) != 0) return size;
    size_t at = size;
    while (len - at > BQ_SCID_LEN && (data[at] & 0x80u) == 0 && memcmp(data + at + 1, data + 1, BQ_SCID_LEN) == 0) {
        if (len - at <= size) return len;
        at += size;
    }
    return at;
}

/* p2p: reads such datagrams until one fails, or Blood has a certificate to look at. `read` gets the bytes of those read. BQ_OK if
 * there was anything in them, and `fine` is then 1 also if a later one failed. */
int32_t p2p_quic_conn_read_train(
    void *ptr,
    const uint8_t *data,
    size_t len,
    size_t size,
    const bq_addr *local,
    const bq_addr *remote,
    uint64_t now_ns,
    size_t *read,
    uint32_t *fine
) {
    bq_conn *c = (bq_conn *)ptr;
    *read = 0;
    *fine = 0;
    if (!c || !data || len == 0 || size == 0) return BQ_ERR_INVALID_ARG;
    do {
        size_t n = len - *read < size ? len - *read : size;
        int32_t rv = p2p_quic_conn_read_pkt(c, data + *read, n, local, remote, now_ns);
        *read += n;
        if (rv == BQ_OK) *fine = 1;
        else if (rv != BQ_ERR_DISCARD) return rv;
    } while (*read < len && c->peer_cert_len == 0);
    return *fine ? BQ_OK : BQ_ERR_DISCARD;
}

int32_t p2p_quic_conn_handle_expiry(void *ptr, uint64_t now_ns) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn) return BQ_ERR_INVALID_ARG;
    if (bq_transport_error(c) != BQ_OK) return bq_transport_error(c);
    while (now_ns >= bq_held_until(c)) {
        /* The oldest, as the later ones have room for more. */
        bq_early **last = &c->held;
        while ((*last)->next) last = &(*last)->next;
        bq_early *e = *last;
        *last = NULL;
        c->held_count--;
        int32_t got = bq_read_pkt(c, e->pkt, e->len, &e->local, &e->remote, c->held ? BQ_NOT_KEPT : BQ_LAST_KEPT, now_ns);
        free(e);
        if (got != BQ_OK && got != BQ_ERR_DISCARD) return got;
    }
    int rv = ngtcp2_conn_handle_expiry(c->conn, now_ns);
    if (rv != 0) c->last_err = rv; /* p2p */
    if (bq_transport_error(c) != BQ_OK) return bq_transport_error(c);
    return bq_map_ngtcp2_err(rv);
}

/* p2p: shared by p2p_quic_conn_close and p2p_quic_conn_abort. */
static int32_t bq_write_close(
    bq_conn *c,
    const ngtcp2_ccerr *ccerr,
    uint8_t *out,
    size_t out_cap,
    uint64_t now_ns,
    size_t *written_out
) {
    if (ngtcp2_conn_in_draining_period2(c->conn)) return BQ_OK;
    ngtcp2_path_storage ps;
    ngtcp2_path_storage_zero(&ps);
    ngtcp2_pkt_info pi;
    memset(&pi, 0, sizeof(pi));
    ngtcp2_ssize nwrite = ngtcp2_conn_write_connection_close(
        c->conn, &ps.path, &pi, out, out_cap, ccerr, now_ns
    );
    if (nwrite < 0) return bq_map_ngtcp2_err((int)nwrite);
    *written_out = (size_t)nwrite;
    return BQ_OK;
}

int32_t p2p_quic_conn_close(
    void *ptr,
    uint64_t app_code,
    uint8_t *out,
    size_t out_cap,
    uint64_t now_ns,
    size_t *written_out
) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !out || !written_out) return BQ_ERR_INVALID_ARG;
    *written_out = 0;
    ngtcp2_ccerr ccerr;
    ngtcp2_ccerr_default(&ccerr);
    ngtcp2_ccerr_set_application_error(&ccerr, app_code, NULL, 0);
    return bq_write_close(c, &ccerr, out, out_cap, now_ns, written_out);
}

/* p2p: closes after a failure. `alert` is the TLS alert for a certificate Blood refused, or 0 to
 * answer whatever this shim or ngtcp2 last failed with. `code_out` is the code that was sent. */
int32_t p2p_quic_conn_abort(
    void *ptr,
    uint32_t alert,
    uint8_t *out,
    size_t out_cap,
    uint64_t now_ns,
    size_t *written_out,
    uint64_t *code_out
) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !out || !written_out || !code_out) return BQ_ERR_INVALID_ARG;
    *written_out = 0;
    if (alert == 0 && c->alpn_failed) alert = SSL_AD_NO_APPLICATION_PROTOCOL;
    if (alert == 0 && c->last_err == NGTCP2_ERR_CRYPTO) alert = ngtcp2_conn_get_tls_alert2(c->conn);
    ngtcp2_ccerr ccerr;
    ngtcp2_ccerr_default(&ccerr);
    if (alert != 0) {
        ngtcp2_ccerr_set_tls_alert(&ccerr, (uint8_t)alert, NULL, 0);
    } else {
        ngtcp2_ccerr_set_liberr(&ccerr, c->last_err ? c->last_err : NGTCP2_ERR_INTERNAL, NULL, 0);
    }
    *code_out = ccerr.error_code;
    return bq_write_close(c, &ccerr, out, out_cap, now_ns, written_out);
}

/* -------------------------------------------------------------------------- */
/* Connection metadata, the peer's certificate, SCIDs                         */
/* -------------------------------------------------------------------------- */

void p2p_quic_conn_info(void *ptr, bq_conn_info *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn) return;
    ngtcp2_conn_info ci;
    memset(&ci, 0, sizeof(ci));
    ngtcp2_conn_get_conn_info2(c->conn, &ci);
    out->smoothed_rtt_ns = ci.smoothed_rtt;
    out->pto_ns = ngtcp2_conn_get_pto2(c->conn);
    out->streams_bidi_left = ngtcp2_conn_get_streams_bidi_left2(c->conn);
    out->tracked_streams = c->stream_count;
    const ngtcp2_ccerr *cc = ngtcp2_conn_get_ccerr2(c->conn);
    if (cc) {
        out->close_code = cc->error_code;
        out->close_is_app = (cc->type == NGTCP2_CCERR_TYPE_APPLICATION) ? 1u : 0u;
    }
    out->scids_changed = c->scids_changed;
    out->peer_cert_len = c->peer_cert_len;
    out->web = c->web;
    out->resumed = c->resumed;
    out->sessions = c->session_count;
    out->pkt_sent = ci.pkt_sent;
    out->bytes_sent = ci.bytes_sent;
    out->pkt_recv = ci.pkt_recv;
    out->bytes_recv = ci.bytes_recv;
    out->pkt_lost = ci.pkt_lost;
    out->bytes_lost = ci.bytes_lost;
    out->unsent = c->tx_unacked;
    out->congestion = c->congestion;
}

/* p2p: bytes buffered for one stream: received and not read, and written but not acknowledged. For all of
 * them if `stream_id` is negative, and then with all that ngtcp2 keeps for the connection and the packets
 * that came before their keys, and the datagrams that wait. What is written lies here alone: ngtcp2 only
 * points at it. */
uint64_t p2p_quic_conn_held(void *ptr, int64_t stream_id) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c) return 0;
    if (stream_id >= 0) {
        bq_stream *s = bq_stream_find(c, stream_id);
        return s ? (uint64_t)s->rx_bytes + s->tx_unacked : 0;
    }
    uint64_t sum = c->mem_used + c->early_bytes + c->acked_cap * sizeof(bq_range) + c->got_cap * sizeof(bq_got) + c->held_count * (sizeof(bq_early) + BQ_HELD_ACK) + c->dg_tx.bytes + c->dg_rx.bytes;
    for (size_t i = 0; i < c->bucket_cap; i++) {
        for (bq_stream *s = c->buckets[i]; s; s = s->hash_next) sum += (uint64_t)s->rx_bytes + s->tx_unacked;
    }
    return sum;
}

/* p2p: bytes written on all streams and not acknowledged. */
uint64_t p2p_quic_conn_unsent(void *ptr) {
    bq_conn *c = (bq_conn *)ptr;
    return c ? c->tx_unacked : 0;
}

void p2p_quic_leave_error(void) { ERR_raise(ERR_LIB_SSL, ERR_R_INTERNAL_ERROR); }

uint32_t p2p_quic_conn_cipher(void *ptr) {
    const SSL_CIPHER *in_use = SSL_get_current_cipher(((bq_conn *)ptr)->ssl);
    return in_use ? SSL_CIPHER_get_protocol_id(in_use) : 0;
}

/* p2p: from now on, what a connection may hold of sent data that is not acknowledged, if that is less than its own limits. */
void p2p_quic_conn_limit_send(void *ptr, uint64_t most) { if (ptr) ((bq_conn *)ptr)->send_limit = most; }

/* p2p: the stateless reset tokens (RFC 9000 section 10.3) of the peer's IDs in use, 16 bytes each. */
size_t p2p_quic_conn_reset_tokens(void *ptr, uint8_t *out, size_t max) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !out) return 0;
    ngtcp2_cid_token2 ids[8];
    size_t n = ngtcp2_conn_get_active_dcid2(c->conn, NULL);
    if (n > sizeof(ids) / sizeof(ids[0])) return 0;
    n = ngtcp2_conn_get_active_dcid2(c->conn, ids);
    size_t got = 0;
    for (size_t i = 0; i < n && got < max; i++) {
        if (ids[i].token_present) memcpy(out + NGTCP2_STATELESS_RESET_TOKENLEN * got++, ids[i].token.data, NGTCP2_STATELESS_RESET_TOKENLEN);
    }
    return got;
}

/* p2p: copies the certificate the peer presented, for the libp2p checks. On a resumed connection it is what Blood wanted to
 * remember of the peer when that had passed. */
size_t p2p_quic_conn_peer_cert(void *ptr, uint8_t *out, size_t out_cap) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !out || !c->peer_cert || c->peer_cert_len > out_cap) return 0;
    memcpy(out, c->peer_cert, c->peer_cert_len);
    return c->peer_cert_len;
}

/* p2p: the certificate passed. Streams work from here on, once the handshake is over as well. */
void p2p_quic_conn_accept_peer(void *ptr) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->peer_cert) return;
    c->peer_accepted = 1;
    free(c->peer_cert);
    c->peer_cert = NULL;
    c->peer_cert_len = 0;
}

/* p2p: the peer of a WebTransport connection is known, so it gets the whole receive window. */
void p2p_quic_conn_web_known(void *ptr) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !c->web || c->web_known) return;
    c->web_known = 1;
    ngtcp2_conn_extend_max_offset(c->conn, c->web_credit);
    c->web_credit = 0;
}

int32_t p2p_quic_conn_path(void *ptr, bq_addr *local, bq_addr *remote) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !local || !remote) return BQ_ERR_INVALID_ARG;
    bq_copy_path(ngtcp2_conn_get_path2(c->conn), local, remote);
    return remote->family != 0 ? BQ_OK : BQ_ERR_INVALID_STATE;
}

size_t p2p_quic_conn_scids(void *ptr, uint8_t *out, size_t max_cids, uint8_t *lens_out) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !out || !lens_out || max_cids == 0) return 0;
    c->scids_changed = 0;
    size_t n = ngtcp2_conn_get_scid2(c->conn, NULL);
    if (n == 0 || n > SIZE_MAX / sizeof(ngtcp2_cid)) return 0;
    ngtcp2_cid stack_cids[16];
    ngtcp2_cid *cids = n <= 16u ? stack_cids : (ngtcp2_cid *)malloc(n * sizeof(ngtcp2_cid));
    if (!cids) return 0;
    size_t got = ngtcp2_conn_get_scid2(c->conn, cids);
    if (got > n) got = n;
    if (got > max_cids) got = max_cids;
    for (size_t i = 0; i < got; i++) {
        size_t len = cids[i].datalen;
        if (len > NGTCP2_MAX_CIDLEN) len = NGTCP2_MAX_CIDLEN;
        lens_out[i] = (uint8_t)len;
        memcpy(out + i * NGTCP2_MAX_CIDLEN, cids[i].data, len);
    }
    if (cids != stack_cids) free(cids);
    return got;
}

/* -------------------------------------------------------------------------- */
/* Streams                                                                    */
/* -------------------------------------------------------------------------- */

int32_t p2p_quic_stream_open(void *ptr, uint32_t uni, int64_t *stream_id_out) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !stream_id_out) return BQ_ERR_INVALID_ARG;
    if (!c->peer_accepted) return BQ_ERR_INVALID_STATE; /* p2p */
    int64_t sid = -1;
    int rv = uni ? ngtcp2_conn_open_uni_stream(c->conn, &sid, NULL) : ngtcp2_conn_open_bidi_stream(c->conn, &sid, NULL);
    if (rv != 0) return bq_map_ngtcp2_err(rv);
    bq_stream *s = bq_stream_get_or_create(c, sid, NULL);
    if (!s) return BQ_ERR_NOMEM;
    *stream_id_out = sid;
    return BQ_OK;
}

int32_t p2p_quic_stream_write(
    void *ptr,
    int64_t stream_id,
    const uint8_t *data,
    size_t len,
    uint32_t fin,
    size_t *written_out
) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !written_out || stream_id < 0 || (len > 0 && !data)) return BQ_ERR_INVALID_ARG;
    if (!c->peer_accepted) return BQ_ERR_INVALID_STATE; /* p2p */
    *written_out = 0;

    bq_stream *s = bq_stream_find(c, stream_id);
    if (!s || s->gone) return BQ_ERR_STREAM_NOT_FOUND; /* p2p */
    if (((s->id & 2) != 0 && (uint32_t)(s->id & 1) != c->is_server) ||
        s->tx_closed || s->tx_fin_queued || s->peer_stop_sending) {
        return BQ_ERR_STREAM_STATE;
    }

    size_t avail_cap = bq_send_room(c, s); /* p2p */
    size_t to_write = len;
    if (to_write > avail_cap) {
        to_write = avail_cap;
        s->tx_write_stalled = 1;
    }

    size_t off = 0;
    while (off < to_write) {
        if (!s->tx_tail || s->tx_tail->len == s->tx_tail->cap) {
            size_t rem = to_write - off;
            size_t hint = s->tx_tail ? (s->tx_tail->cap >= BQ_CHUNK_MED ? BQ_CHUNK_LARGE : BQ_CHUNK_MED) : rem;
            if (rem > hint) hint = rem;
            bq_chunk *ch = bq_chunk_alloc(c, hint);
            if (!ch) return BQ_ERR_NOMEM;
            bq_chunk *prev_tail = s->tx_tail;
            if (prev_tail) {
                prev_tail->next = ch;
            } else {
                s->tx_head = ch;
            }
            s->tx_tail = ch;
            if (!s->tx_send_chunk || (s->tx_send_chunk == prev_tail && s->tx_send_pos == prev_tail->len)) {
                s->tx_send_chunk = ch;
                s->tx_send_pos = 0;
            }
        }
        size_t space = s->tx_tail->cap - s->tx_tail->len;
        size_t take = to_write - off;
        if (take > space) take = space;
        memcpy(s->tx_tail->data + s->tx_tail->len, data + off, take);
        s->tx_tail->len += (uint32_t)take;
        s->tx_unacked += take;
        c->tx_unacked += take;
        s->tx_unsent += take;
        off += take;
    }

    if (fin && off == len) {
        s->tx_fin_queued = 1;
    }
    bq_writable_add(c, s);
    *written_out = off;
    return BQ_OK;
}

int32_t p2p_quic_stream_readable(
    void *ptr,
    int64_t stream_id,
    size_t *avail_out,
    uint32_t *fin_out
) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !avail_out || !fin_out || stream_id < 0) return BQ_ERR_INVALID_ARG;
    if (!c->peer_accepted) return BQ_ERR_INVALID_STATE; /* p2p */
    *avail_out = 0;
    *fin_out = 0;
    bq_stream *s = bq_stream_find(c, stream_id);
    if (!s || s->gone) return BQ_ERR_STREAM_NOT_FOUND; /* p2p */
    *avail_out = s->rx_bytes;
    if (s->rx_bytes == 0) {
        s->readable_notified = 0;
        *fin_out = (s->rx_fin && !s->rx_fin_delivered) ? 1u : 0u; /* p2p: reported once */
        if (s->rx_fin) s->rx_fin_delivered = 1;
        if (s->closed && s->rx_fin && !s->peer_reset) bq_stream_finish(c, s); /* p2p */
    }
    return BQ_OK;
}

int32_t p2p_quic_stream_read(
    void *ptr,
    int64_t stream_id,
    uint8_t *out,
    size_t max_bytes,
    size_t *read_out,
    uint32_t *fin_out
) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || !read_out || !fin_out || stream_id < 0) return BQ_ERR_INVALID_ARG;
    if (!c->peer_accepted) return BQ_ERR_INVALID_STATE; /* p2p */
    *read_out = 0;
    *fin_out = 0;

    bq_stream *s = bq_stream_find(c, stream_id);
    if (!s || s->gone) return BQ_ERR_STREAM_NOT_FOUND; /* p2p */

    size_t copied = 0;
    while (copied < max_bytes && s->rx_head) {
        bq_chunk *ch = s->rx_head;
        uint32_t avail = ch->len - ch->pos;
        size_t want = max_bytes - copied;
        size_t take = want < avail ? want : avail;
        if (take > 0 && out) {
            memcpy(out + copied, ch->data + ch->pos, take);
        }
        ch->pos += (uint32_t)take;
        copied += take;
        s->rx_bytes -= take;
        if (ch->pos == ch->len) {
            s->rx_head = ch->next;
            if (!s->rx_head) s->rx_tail = NULL;
            bq_chunk_release(c, ch);
        }
    }

    if (copied > 0) {
        bq_credit(c, copied);
        if (!s->rx_fin && !s->peer_reset && !s->closed) {
            (void)ngtcp2_conn_extend_max_stream_offset(c->conn, stream_id, copied);
        }
    }

    if (s->rx_bytes == 0) {
        s->readable_notified = 0;
        s->rx_partial_read = 0;
        *fin_out = (s->rx_fin && !s->rx_fin_delivered) ? 1u : 0u; /* p2p: reported once */
        if (s->rx_fin) s->rx_fin_delivered = 1;
        if (s->closed && s->rx_fin && !s->peer_reset) bq_stream_finish(c, s); /* p2p */
    } else {
        if (copied > 0) s->rx_partial_read = 1;
        *fin_out = 0u;
    }
    *read_out = copied;
    return BQ_OK;
}

/* p2p: ends both directions, as a reset does in every other libp2p muxer. */
int32_t p2p_quic_stream_reset(void *ptr, int64_t stream_id, uint64_t app_code) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !c->conn || stream_id < 0) return BQ_ERR_INVALID_ARG;
    if (!c->peer_accepted) return BQ_ERR_INVALID_STATE; /* p2p */
    bq_stream *s = bq_stream_find(c, stream_id);
    if (!s || s->gone) return BQ_ERR_STREAM_NOT_FOUND;
    int rv = ngtcp2_conn_shutdown_stream(c->conn, 0, stream_id, app_code);
    if (rv != 0) return bq_map_ngtcp2_err(rv);
    s->gone = 1;
    s->tx_closed = 1;
    bq_stream_free_tx(c, s);
    size_t discarded = bq_stream_free_rx(c, s);
    if (discarded > 0) {
        bq_credit(c, discarded);
    }
    s->rx_discarded = 1;
    s->rx_fin = 1;
    s->rx_fin_delivered = 1;
    s->tx_write_stalled = 0;
    if (s->closed) bq_stream_finish(c, s);
    return BQ_OK;
}

/* -------------------------------------------------------------------------- */
/* Events, routing, stateless version negotiation                             */
/* -------------------------------------------------------------------------- */

/* p2p: what is left to say about a stream Blood has reset is skipped here. */
int32_t p2p_quic_conn_next_event(void *ptr, bq_event *out) {
    bq_conn *c = (bq_conn *)ptr;
    if (!c || !out) return BQ_ERR_INVALID_ARG;
    if (!c->peer_accepted) return 0; /* p2p: they wait until the peer is known */
    int32_t found = 0;
    while (!found && c->ev_len > 0) {
        *out = c->events[c->ev_head];
        c->ev_head = (c->ev_head + 1u) % c->ev_cap;
        c->ev_len--;
        const bq_stream *s = bq_stream_find(c, out->stream_id);
        found = out->kind == BQ_EV_HANDSHAKE_COMPLETED || out->kind == BQ_EV_DATAGRAMS || out->kind == BQ_EV_DATAGRAM_LOST ||
            (s && !s->gone);
    }
    if (c->ev_len == 0 && c->ev_cap > 256u) {
        bq_event *shrunk = (bq_event *)malloc(64u * sizeof(bq_event));
        if (shrunk) {
            free(c->events);
            c->events = shrunk;
            c->ev_cap = 64u;
            c->ev_head = 0;
        }
    }
    return found;
}

/* p2p: takes the client's packet, which p2p_quic_route gave kind 2, instead of its two IDs. */
int32_t p2p_quic_write_version_neg(
    const uint8_t *pkt,
    size_t pkt_len,
    uint8_t *out,
    size_t out_cap,
    size_t *written_out
) {
    if (!pkt || !out || !written_out) return BQ_ERR_INVALID_ARG;
    *written_out = 0;
    ngtcp2_version_cid vc;
    if (ngtcp2_pkt_decode_version_cid(&vc, pkt, pkt_len, BQ_SCID_LEN) != NGTCP2_ERR_VERSION_NEGOTIATION) {
        return BQ_ERR_DISCARD;
    }
    uint8_t rand_byte = 0;
    if (RAND_bytes(&rand_byte, 1) != 1) {
        return BQ_ERR_INTERNAL;
    }
    const uint32_t sv[1] = { NGTCP2_PROTO_VER_V1 };
    ngtcp2_ssize n = ngtcp2_pkt_write_version_negotiation(
        out, out_cap, rand_byte, vc.scid, vc.scidlen, vc.dcid, vc.dcidlen, sv, 1u
    );
    if (n < 0) return bq_map_ngtcp2_err((int)n);
    *written_out = (size_t)n;
    return BQ_OK;
}

/* p2p: a stateless reset (RFC 9000 section 10.3) of `out_len` bytes, for whoever sent a packet to one of our
 * IDs that we no longer know: random bytes in the shape of a short header, and the ID's token. */
int32_t p2p_quic_write_reset(const uint8_t *key, size_t key_len, const uint8_t *id, size_t id_len, uint8_t *out, size_t out_len) {
    if (!key || key_len != BQ_RESET_KEY || !id || id_len != BQ_SCID_LEN || !out || out_len < 5u + NGTCP2_STATELESS_RESET_TOKENLEN) {
        return BQ_ERR_INVALID_ARG;
    }
    ngtcp2_cid cid;
    ngtcp2_cid_init(&cid, id, id_len);
    size_t head = out_len - NGTCP2_STATELESS_RESET_TOKENLEN;
    if (RAND_bytes(out, (int)head) != 1 || ngtcp2_crypto_generate_stateless_reset_token(out + head, key, key_len, &cid) != 0) {
        return BQ_ERR_INTERNAL;
    }
    out[0] = (uint8_t)((out[0] & 0x3fu) | 0x40u);
    return BQ_OK;
}

/* p2p: where a datagram belongs, read by ngtcp2 instead of a second header parser. */
int32_t p2p_quic_route(const uint8_t *pkt, size_t pkt_len, bq_route *out) {
    if (!pkt || !out) return BQ_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));
    if (pkt_len == 0) return BQ_ERR_DISCARD;
    ngtcp2_version_cid vc;
    int rv = ngtcp2_pkt_decode_version_cid(&vc, pkt, pkt_len, BQ_SCID_LEN);
    if (rv == NGTCP2_ERR_VERSION_NEGOTIATION) {
        out->kind = 2;
        return BQ_OK;
    }
    if (rv != 0 || vc.dcidlen > NGTCP2_MAX_CIDLEN) return BQ_ERR_DISCARD;
    memcpy(out->dcid, vc.dcid, vc.dcidlen);
    out->dcid_len = (uint32_t)vc.dcidlen;
    /* Long header, version 1, type 0. */
    out->kind = (vc.version == NGTCP2_PROTO_VER_V1 && (pkt[0] & 0xb0u) == 0x80u) ? 1u : 0u;
    return BQ_OK;
}
