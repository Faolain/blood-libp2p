/* One TLS 1.3 connection by OpenSSL, on loopback, with the key exchanges it is told to take.
 *   peer listen GROUPS CERT KEY          prints the port, then takes one connection
 *   peer dial   GROUPS CERT KEY PORT
 * It checks nobody's identity; it asks for a certificate, and picks or offers the muxer in ALPN as libp2p does. It then prints the group and how many
 * bytes of application data the other side had sent, and says something itself. */
#include <arpa/inet.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <unistd.h>

static const unsigned char ALPN[] = "\x0c/yamux/1.0.0\x06libp2p";
static int retries;

static int anybody(int ok, X509_STORE_CTX *x) { (void)ok; (void)x; return 1; }

static int choose(SSL *s, const unsigned char **out, unsigned char *n, const unsigned char *in, unsigned len, void *arg) {
    (void)s; (void)arg;
    return SSL_select_next_proto((unsigned char **)out, n, ALPN, sizeof ALPN - 1, in, len) == OPENSSL_NPN_NEGOTIATED ? SSL_TLSEXT_ERR_OK : SSL_TLSEXT_ERR_ALERT_FATAL;
}

/* Counts the ServerHellos that carry the random of a HelloRetryRequest. */
static void watch(int write, int version, int type, const void *buf, size_t len, SSL *s, void *arg) {
    static const unsigned char retry[4] = {0xcf, 0x21, 0xad, 0x74};
    const unsigned char *b = buf;
    (void)write; (void)version; (void)s; (void)arg;
    if (type == SSL3_RT_HANDSHAKE && len > 38 && b[0] == SSL3_MT_SERVER_HELLO && !memcmp(b + 6, retry, 4)) retries++;
}

static int broken(const char *what) {
    fprintf(stderr, "%s: ", what);
    ERR_print_errors_fp(stderr);
    printf("failed\n");
    return 1;
}

int main(int argc, char **argv) {
    if (argc < 5) return 2;
    int listens = !strcmp(argv[1], "listen");
    SSL_CTX *c = SSL_CTX_new(listens ? TLS_server_method() : TLS_client_method());
    SSL_CTX_set_min_proto_version(c, TLS1_3_VERSION);
    if (SSL_CTX_set1_groups_list(c, argv[2]) != 1) return broken("groups");
    if (SSL_CTX_use_certificate_file(c, argv[3], SSL_FILETYPE_PEM) != 1 || SSL_CTX_use_PrivateKey_file(c, argv[4], SSL_FILETYPE_PEM) != 1) return broken("certificate");
    SSL_CTX_set_verify(c, SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT, anybody);
    SSL_CTX_set_num_tickets(c, 0);
    SSL_CTX_set_msg_callback(c, watch);
    if (listens) SSL_CTX_set_alpn_select_cb(c, choose, NULL);
    else SSL_CTX_set_alpn_protos(c, ALPN, sizeof ALPN - 1);

    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(listens ? 0 : atoi(argv[5])), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    socklen_t n = sizeof a;
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct timeval wait = {.tv_sec = 5};
    if (listens) {
        int l = fd;
        if (bind(l, (void *)&a, n) || listen(l, 1) || getsockname(l, (void *)&a, &n)) return 1;
        setsockopt(l, SOL_SOCKET, SO_RCVTIMEO, &wait, sizeof wait);
        printf("%d\n", ntohs(a.sin_port));
        fflush(stdout);
        fd = accept(l, NULL, NULL);
    } else if (connect(fd, (void *)&a, n)) return 1;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, sizeof wait);
    /* multistream-select settles on TLS first. Both sides say the same two lines. */
    static const char lines[] = "\x13/multistream/1.0.0\n\x0b/tls/1.0.0\n";
    char heard[sizeof lines - 1];
    if (write(fd, lines, sizeof heard) != sizeof heard || recv(fd, heard, sizeof heard, MSG_WAITALL) != sizeof heard || memcmp(heard, lines, sizeof heard)) {
        printf("no multistream\n");
        return 1;
    }
    SSL *s = SSL_new(c);
    SSL_set_fd(s, fd);
    if ((listens ? SSL_accept(s) : SSL_connect(s)) != 1) return broken("handshake");
    unsigned char in[4096];
    /* yamux: a ping, which every side of it answers */
    static const unsigned char ping[12] = {0, 2, 0, 1, 0, 0, 0, 0, 0, 0, 0, 7};
    SSL_write(s, ping, sizeof ping);
    int got = 0, answered = 0;
    while (!answered) {
        int r = SSL_read(s, in + got, sizeof in - got);
        if (r <= 0) break;
        got += r;
        for (int i = 0; i + 12 <= got; i++) if (!memcmp(in + i, "\0\2\0\2\0\0\0\0\0\0\0\7", 12)) answered = 1;
    }
    printf("%s, %d retries, yamux ping %s\n", SSL_get0_group_name(s), retries, answered ? "answered" : "not answered");
    return !answered;
}
