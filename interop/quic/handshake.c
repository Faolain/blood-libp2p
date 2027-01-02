/* handshake: what a QUIC handshake costs in the shim, ngtcp2 and OpenSSL, without sockets and without Blood. Both sides run in this
 * process, one after the other.
 *   cc -std=gnu11 -O2 -I/usr/local/lib/p2p-ngtcp2/include -I/usr/local/include -DSHIM='"../../pkg/quic/p2p_quic_shim.c"' \
 *      handshake.c -o handshake -L/usr/local/lib/p2p-ngtcp2 -L/usr/local/lib -lngtcp2_crypto_ossl -lngtcp2 -lssl -lcrypto -lm
 *   handshake [COUNT] [groups=LIST] [ciphers=LIST] [sigs=LIST]    the lists as OpenSSL writes them
 *             [resume=1] [resume=bad]    each handshake but the first resumes the session before; or offers it with a changed byte
 * Prints the median time of each step, and then that of the operations of cryptography by themselves, in microseconds. */
#define _GNU_SOURCE
#include <stdio.h>
#include <time.h>
#include SHIM

static uint64_t ns(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (uint64_t)t.tv_sec * 1000000000ull + (uint64_t)t.tv_nsec; }
static void die(const char *what) { fprintf(stderr, "%s\n", what); ERR_print_errors_fp(stderr); exit(1); }

#define STEPS 24
static struct { const char *name; double *us; int n; } step[STEPS];
static int count = 2000;
static int resume; /* 2: with changed bytes */
static void took(const char *name, uint64_t from) {
    double us = (double)(ns() - from) / 1e3;
    int i = 0;
    while (step[i].name && strcmp(step[i].name, name) != 0) i++;
    if (!step[i].name) { step[i].name = name; step[i].us = malloc(sizeof(double) * (size_t)count); }
    if (step[i].n < count) step[i].us[step[i].n++] = us;
}
static int by_size(const void *a, const void *b) { double x = *(const double *)a, y = *(const double *)b; return (x > y) - (x < y); }
static void print(void) {
    double sum = 0;
    for (int i = 0; i < STEPS && step[i].name; i++) {
        qsort(step[i].us, (size_t)step[i].n, sizeof(double), by_size);
        double m = step[i].us[step[i].n / 2];
        sum += m;
        printf("%8.1f  %s\n", m, step[i].name);
        free(step[i].us);
        step[i].name = NULL;
        step[i].n = 0;
    }
    printf("%8.1f  together\n\n", sum);
}

static int certificate(uint8_t *cert, uint8_t *key, int *key_len) {
    EVP_PKEY *pk = EVP_EC_gen("P-256");
    X509 *x = X509_new();
    if (!pk || !x) die("no certificate");
    X509_set_version(x, 2);
    ASN1_INTEGER_set(X509_get_serialNumber(x), 1);
    X509_gmtime_adj(X509_getm_notBefore(x), -3600);
    X509_gmtime_adj(X509_getm_notAfter(x), 86400);
    X509_set_pubkey(x, pk);
    if (!X509_sign(x, pk, EVP_sha256())) die("X509_sign");
    PKCS8_PRIV_KEY_INFO *p8 = EVP_PKEY2PKCS8(pk);
    uint8_t *p = key;
    *key_len = i2d_PKCS8_PRIV_KEY_INFO(p8, &p);
    p = cert;
    int n = i2d_X509(x, &p);
    PKCS8_PRIV_KEY_INFO_free(p8);
    X509_free(x);
    EVP_PKEY_free(pk);
    return n;
}

typedef struct { uint8_t b[8][1500]; size_t len[8]; int n; } Flight;
static void write_all(bq_conn *c, Flight *f) {
    bq_addr l, r;
    for (f->n = 0; f->n < 8; f->n++) {
        f->len[f->n] = 0;
        if (p2p_quic_conn_write_pkt(c, f->b[f->n], 1500, ns(), &f->len[f->n], &l, &r) != BQ_OK && resume != 2) die("write");
        if (f->len[f->n] == 0) return;
    }
}
static void read_all(bq_conn *c, const Flight *f, const bq_addr *l, const bq_addr *r) {
    for (int i = 0; i < f->n; i++) {
        int32_t rv = p2p_quic_conn_read_pkt(c, f->b[i], f->len[i], l, r, ns());
        if (rv != BQ_OK && rv != BQ_ERR_DISCARD && resume != 2) die("read");
        if (c->peer_cert_len > 0) p2p_quic_conn_accept_peer(c);
    }
}

/* What Blood would remember of a peer whose certificate came at 1000 and is good for long */
static const uint8_t who[40] = {[6] = 1000 >> 8, [7] = 1000 & 255, [8] = 1};

static void handshakes(void *tls, const bq_transport_cfg *cfg) {
    uint8_t secret[32] = {7}, reset_key[32] = {2}, err[256];
    size_t el;
    bq_addr a = {.ip = {127, 0, 0, 1}, .port = 1000, .family = 4}, b = {.ip = {127, 0, 0, 1}, .port = 2000, .family = 4};
    static Flight f, g;
    uint8_t session[BQ_MAX_SESSION];
    size_t session_len = 0;
    int resumed = 0, refused = 0;
    for (int i = 0; i < count; i++) {
        uint64_t t = ns();
        bq_conn *c = p2p_quic_conn_client_new(tls, &a, &b, cfg, ns(), 0, NULL, 0, reset_key, sizeof reset_key, err, sizeof(err), &el);
        if (!c) die("client");
        took("dialer: a new connection", t);
        if (resume) p2p_quic_tls_clock(tls, 1000 + (uint64_t)i);
        if (session_len > 0) {
            if (resume == 2) session[(size_t)rand() % session_len] ^= (uint8_t)(1 + rand() % 255);
            t = ns();
            if (p2p_quic_conn_resume(c, session, session_len, who, sizeof who) != BQ_OK && resume == 1) die("resume");
            took("dialer: takes the session", t);
        }
        t = ns(); write_all(c, &f); took("dialer: writes ClientHello", t);
        t = ns();
        bq_conn *s = p2p_quic_conn_server_new(tls, NULL, secret, 32, f.b[0], f.len[0], &b, &a, cfg, ns(), reset_key, sizeof reset_key, err, sizeof(err), &el);
        if (!s) die("server");
        took("listener: a new connection", t);
        t = ns(); read_all(s, &f, &b, &a); took("listener: reads ClientHello, signs", t);
        t = ns(); write_all(s, &g); took("listener: writes its flight", t);
        t = ns(); read_all(c, &g, &a, &b); took("dialer: reads it, checks, signs", t);
        t = ns(); write_all(c, &f); took("dialer: writes its certificate", t);
        t = ns(); read_all(s, &f, &b, &a); took("listener: reads that, checks", t);
        if (!c->handshake_completed || !s->handshake_completed) {
            if (resume != 2) die("no handshake");
            /* The ticket was good, but not the key that goes with it. */
            ERR_clear_error();
            p2p_quic_conn_free(c);
            p2p_quic_conn_free(s);
            session_len = 0;
            refused++;
            continue;
        }
        t = ns(); write_all(s, &g); took("listener: writes the rest", t);
        if (c->resumed != s->resumed) die("only one side resumed");
        resumed += c->resumed;
        if (resume) {
            uint64_t life;
            t = ns();
            if (p2p_quic_conn_give_ticket(s, who, sizeof who) != BQ_OK) die("ticket");
            took("listener: makes a ticket", t);
            t = ns(); write_all(s, &g); took("listener: writes the rest", t);
            t = ns(); read_all(c, &g, &a, &b); took("dialer: reads that with the ticket", t);
            /* Now and then one is left in the connection. */
            if (i % 7 != 3) session_len = p2p_quic_conn_take_session(c, session, sizeof session, &life); else session_len = 0;
            if (i % 7 != 3 && session_len == 0) die("no session");
            t = ns();
        }
        if (i == 0) printf("%s, %s\n", SSL_group_to_name(c->ssl, (int)SSL_get_negotiated_group(c->ssl)), SSL_get_cipher_name(c->ssl));
        t = ns(); p2p_quic_conn_free(c); took("dialer: frees the connection", t);
        t = ns(); p2p_quic_conn_free(s); took("listener: frees the connection", t);
    }
    print();
    if (resume) printf("%d of %d resumed, %d refused\n\n", resumed, count, refused);
    if (resume == 1 && resumed != count - 1 - (count + 2) / 7) die("not all were resumed");
}

static EVP_PKEY *keygen(const char *name) {
    EVP_PKEY_CTX *x = EVP_PKEY_CTX_new_from_name(NULL, name, NULL);
    EVP_PKEY *k = NULL;
    if (!x || EVP_PKEY_keygen_init(x) <= 0 || EVP_PKEY_generate(x, &k) <= 0) die(name);
    EVP_PKEY_CTX_free(x);
    return k;
}

static void primitives(void) {
    uint8_t msg[130] = {1}, sig[128], ct[2048], a[128], b[128];
    EVP_PKEY *p256 = EVP_EC_gen("P-256"), *ed = keygen("ED25519");
    for (int i = 0; i < count; i++) {
        size_t cl = sizeof(ct), al = sizeof(a), bl = sizeof(b), sl = sizeof(sig);
        uint64_t t = ns(); EVP_PKEY *k = keygen("X25519MLKEM768"); took("X25519MLKEM768: a key", t);
        t = ns();
        EVP_PKEY_CTX *x = EVP_PKEY_CTX_new_from_pkey(NULL, k, NULL);
        if (EVP_PKEY_encapsulate_init(x, NULL) <= 0 || EVP_PKEY_encapsulate(x, ct, &cl, a, &al) <= 0) die("encapsulate");
        EVP_PKEY_CTX_free(x); took("X25519MLKEM768: the listener's side", t);
        t = ns();
        x = EVP_PKEY_CTX_new_from_pkey(NULL, k, NULL);
        if (EVP_PKEY_decapsulate_init(x, NULL) <= 0 || EVP_PKEY_decapsulate(x, b, &bl, ct, cl) <= 0) die("decapsulate");
        EVP_PKEY_CTX_free(x); took("X25519MLKEM768: the dialer's side", t);
        EVP_PKEY_free(k);
        t = ns(); k = keygen("X25519"); took("X25519: a key", t);
        EVP_PKEY *k2 = keygen("X25519");
        t = ns();
        x = EVP_PKEY_CTX_new_from_pkey(NULL, k, NULL);
        al = sizeof(a);
        if (EVP_PKEY_derive_init(x) <= 0 || EVP_PKEY_derive_set_peer(x, k2) <= 0 || EVP_PKEY_derive(x, a, &al) <= 0) die("derive");
        EVP_PKEY_CTX_free(x); took("X25519: the secret", t);
        EVP_PKEY_free(k); EVP_PKEY_free(k2);
        EVP_MD_CTX *m = EVP_MD_CTX_new();
        t = ns();
        if (EVP_DigestSignInit(m, NULL, EVP_sha256(), NULL, p256) <= 0 || EVP_DigestSign(m, sig, &sl, msg, sizeof(msg)) <= 0) die("sign");
        took("ECDSA P-256: a signature", t);
        EVP_MD_CTX_reset(m);
        t = ns();
        if (EVP_DigestVerifyInit(m, NULL, EVP_sha256(), NULL, p256) <= 0 || EVP_DigestVerify(m, sig, sl, msg, sizeof(msg)) != 1) die("verify");
        took("ECDSA P-256: its check", t);
        EVP_MD_CTX_reset(m);
        sl = sizeof(sig);
        if (EVP_DigestSignInit(m, NULL, NULL, NULL, ed) <= 0 || EVP_DigestSign(m, sig, &sl, msg, sizeof(msg)) <= 0) die("sign");
        EVP_MD_CTX_reset(m);
        t = ns();
        if (EVP_DigestVerifyInit(m, NULL, NULL, NULL, ed) <= 0 || EVP_DigestVerify(m, sig, sl, msg, sizeof(msg)) != 1) die("verify");
        took("Ed25519: a check", t);
        EVP_MD_CTX_free(m);
    }
    print();
}

int main(int argc, char **argv) {
    uint8_t cert[2048], key[512], alpn[] = "\6libp2p", err[256];
    size_t el;
    int key_len, cert_len = certificate(cert, key, &key_len);
    void *tls = p2p_quic_tls_new(cert, (size_t)cert_len, key, (size_t)key_len, alpn, 7, 0, err, sizeof(err), &el);
    if (!tls) die("tls");
    SSL_CTX *ssl = ((bq_tls_ctx *)tls)->ssl_ctx;
    for (int i = 1; i < argc; i++) {
        if (atoi(argv[i])) count = atoi(argv[i]);
        else if (!strncmp(argv[i], "groups=", 7)) { if (!SSL_CTX_set1_groups_list(ssl, argv[i] + 7)) die("groups"); }
        else if (!strncmp(argv[i], "ciphers=", 8)) { if (!SSL_CTX_set_ciphersuites(ssl, argv[i] + 8)) die("ciphers"); }
        else if (!strncmp(argv[i], "sigs=", 5)) { if (!SSL_CTX_set1_sigalgs_list(ssl, argv[i] + 5) || !SSL_CTX_set1_client_sigalgs_list(ssl, argv[i] + 5)) die("sigs"); }
        else if (!strncmp(argv[i], "resume=", 7)) { resume = strcmp(argv[i] + 7, "bad") ? 1 : 2; if (p2p_quic_tls_resume(tls) != BQ_OK) die("resume"); }
        else die("what?");
    }
    bq_transport_cfg cfg = {.max_idle_timeout_ns = 60000000000ull, .initial_max_data = 786432, .initial_max_stream_data_bidi_local = 524288,
        .initial_max_stream_data_bidi_remote = 524288, .initial_max_streams_bidi = 256, .max_udp_payload_size = 1452, .handshake_timeout_ns = 10000000000ull,
        .max_window = 16777216, .max_stream_window = 16777216, .send_buffer = 8388608, .congestion = 1};
    handshakes(tls, &cfg);
    if (!getenv("ONLY")) primitives();
    p2p_quic_tls_free(tls);
    return 0;
}
