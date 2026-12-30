/* tlscost: a TLS 1.3 handshake with a certificate on both sides, as libp2p's, through memory only. It builds against OpenSSL and against
 * AWS-LC or BoringSSL, to compare the libraries: rust-libp2p has the cryptography of AWS-LC.
 *   cc -std=gnu11 -O2 -I$PREFIX/include tlscost.c -o tlscost -L$PREFIX/lib -lssl -lcrypto -lpthread
 *   tlscost [COUNT] [GROUPS]
 * Prints the median time for both sides together, in microseconds. */
#include <openssl/ec.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static uint64_t ns(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (uint64_t)t.tv_sec * 1000000000ull + (uint64_t)t.tv_nsec; }
static void die(const char *what) { fprintf(stderr, "%s\n", what); ERR_print_errors_fp(stderr); exit(1); }
static int by_size(const void *a, const void *b) { double x = *(const double *)a, y = *(const double *)b; return (x > y) - (x < y); }
static int accept_any(X509_STORE_CTX *x, void *arg) { (void)arg; X509_STORE_CTX_set_error(x, X509_V_OK); return 1; }

static SSL_CTX *context(const char *groups) {
    EC_KEY *ec = EC_KEY_new_by_curve_name(NID_X9_62_prime256v1);
    EVP_PKEY *pk = EVP_PKEY_new();
    X509 *x = X509_new();
    if (!ec || !pk || !x || !EC_KEY_generate_key(ec) || !EVP_PKEY_set1_EC_KEY(pk, ec)) die("key");
    X509_set_version(x, 2);
    ASN1_INTEGER_set(X509_get_serialNumber(x), 1);
    X509_gmtime_adj(X509_getm_notBefore(x), -3600);
    X509_gmtime_adj(X509_getm_notAfter(x), 86400);
    X509_set_pubkey(x, pk);
    if (!X509_sign(x, pk, EVP_sha256())) die("X509_sign");
    SSL_CTX *c = SSL_CTX_new(TLS_method());
    if (!c || !SSL_CTX_set_min_proto_version(c, TLS1_3_VERSION) || !SSL_CTX_use_certificate(c, x) || !SSL_CTX_use_PrivateKey(c, pk)) die("context");
    if (!SSL_CTX_set1_groups_list(c, groups)) die("groups");
    SSL_CTX_set_session_cache_mode(c, SSL_SESS_CACHE_OFF);
    SSL_CTX_set_options(c, SSL_OP_NO_TICKET);
    SSL_CTX_set_num_tickets(c, 0);
    SSL_CTX_set_verify(c, SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT, NULL);
    SSL_CTX_set_cert_verify_callback(c, accept_any, NULL);
    return c;
}

int main(int argc, char **argv) {
    int count = argc > 1 ? atoi(argv[1]) : 2000;
    SSL_CTX *ctx = context(argc > 2 ? argv[2] : "X25519MLKEM768");
    double *us = malloc(sizeof(double) * (size_t)count);
    for (int i = 0; i < count; i++) {
        uint64_t t = ns();
        SSL *c = SSL_new(ctx), *s = SSL_new(ctx);
        BIO *up = BIO_new(BIO_s_mem()), *down = BIO_new(BIO_s_mem());
        BIO_set_mem_eof_return(up, -1);
        BIO_set_mem_eof_return(down, -1);
        BIO_up_ref(up);
        BIO_up_ref(down);
        SSL_set_bio(c, down, up);
        SSL_set_bio(s, up, down);
        SSL_set_connect_state(c);
        SSL_set_accept_state(s);
        for (int n = 0; !(SSL_is_init_finished(c) && SSL_is_init_finished(s)); n++) {
            SSL *side = n % 2 ? s : c;
            int rv = SSL_do_handshake(side);
            if (n > 8 || (rv != 1 && SSL_get_error(side, rv) != SSL_ERROR_WANT_READ)) die("handshake");
        }
        if (i == 0) printf("%s, %s: ", SSL_get_cipher_name(c), OPENSSL_VERSION_TEXT);
        SSL_free(c);
        SSL_free(s);
        us[i] = (double)(ns() - t) / 1e3;
    }
    qsort(us, (size_t)count, sizeof(double), by_size);
    printf("%.1f us (middle half %.1f to %.1f)\n", us[count / 2], us[count / 4], us[count * 3 / 4]);
    return 0;
}
