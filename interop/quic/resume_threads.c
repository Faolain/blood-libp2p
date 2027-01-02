/* resume_threads: resumed sessions as the endpoint and its jobs share them out, for the thread sanitizer. Between rounds one thread opens the
 * connections, tells the time and so changes the key for tickets, and gives out tickets; in a round several threads read and write, each with
 * its own connections. In every round some of them offer the same ticket at once, which must be good for one of them only. check.sh builds it.
 *   resume_threads [ROUNDS] */
#define main handshake_main
#include "handshake.c"
#undef main

#define THREADS 8
#define TWINS 4 /* so many offer the same ticket */
typedef struct { bq_conn *c, *s; Flight f, g; uint8_t session[BQ_MAX_SESSION]; size_t len; } Pair;
static Pair pair[THREADS];
static void *context;
static const bq_transport_cfg *config;
static const bq_addr A = {.ip = {127, 0, 0, 1}, .port = 1000, .family = 4}, B = {.ip = {127, 0, 0, 1}, .port = 2000, .family = 4};

/* As `who` of handshake.c, but seen just now: the proof would be too old after a day's worth of rounds. */
static uint8_t seen[40] = {[8] = 1};
static void see(uint64_t now) { for (int i = 0; i < 8; i++) seen[i] = (uint8_t)(now >> (56 - 8 * i)); }

static void *work(void *arg) {
    Pair *p = arg;
    read_all(p->s, &p->f, &B, &A);
    write_all(p->s, &p->g);
    read_all(p->c, &p->g, &A, &B);
    write_all(p->c, &p->f);
    read_all(p->s, &p->f, &B, &A);
    write_all(p->s, &p->g);
    read_all(p->c, &p->g, &A, &B);
    return NULL;
}
static void *last(void *arg) {
    Pair *p = arg;
    uint64_t life;
    write_all(p->s, &p->g);
    read_all(p->c, &p->g, &A, &B);
    p->len = p2p_quic_conn_take_session(p->c, p->session, sizeof p->session, &life);
    return NULL;
}
static void all(void *(*f)(void *)) {
    pthread_t t[THREADS];
    for (int i = 0; i < THREADS; i++) if (pthread_create(&t[i], NULL, f, &pair[i])) die("thread");
    for (int i = 0; i < THREADS; i++) pthread_join(t[i], NULL);
}

int main(int argc, char **argv) {
    uint8_t cert[2048], key[512], alpn[] = "\6libp2p", err[256], secret[32] = {7}, reset_key[32] = {2};
    size_t el;
    int rounds = argc > 1 ? atoi(argv[1]) : 200, key_len, cert_len = certificate(cert, key, &key_len), resumed = 0;
    context = p2p_quic_tls_new(cert, (size_t)cert_len, key, (size_t)key_len, alpn, 7, 0, err, sizeof err, &el);
    if (!context || p2p_quic_tls_resume(context) != BQ_OK) die("tls");
    bq_transport_cfg cfg = {.max_idle_timeout_ns = 60000000000ull, .initial_max_data = 786432, .initial_max_stream_data_bidi_local = 524288,
        .initial_max_stream_data_bidi_remote = 524288, .initial_max_streams_bidi = 256, .max_udp_payload_size = 1452, .handshake_timeout_ns = 10000000000ull,
        .max_window = 16777216, .max_stream_window = 16777216, .send_buffer = 8388608, .congestion = 1};
    config = &cfg;
    uint64_t now = 1000;
    for (int r = 0; r < rounds; r++) {
        /* A new key in every fifth round, so that the tickets from before are worth nothing */
        int fresh = r % 5 == 4;
        now += fresh ? 3600 : 1;
        p2p_quic_tls_clock(context, now);
        for (int i = 0; i < THREADS; i++) {
            Pair *p = &pair[i], *from = i < TWINS ? &pair[0] : p;
            p->c = p2p_quic_conn_client_new(context, &A, &B, config, ns(), 0, NULL, 0, reset_key, sizeof reset_key, err, sizeof err, &el);
            if (!p->c) die("client");
            if (from->len && p2p_quic_conn_resume(p->c, from->session, from->len, seen, sizeof seen) != BQ_OK) die("resume");
            write_all(p->c, &p->f);
            p->s = p2p_quic_conn_server_new(context, NULL, secret, 32, p->f.b[0], p->f.len[0], &B, &A, config, ns(), reset_key, sizeof reset_key, err, sizeof err, &el);
            if (!p->s) die("server");
        }
        all(work);
        see(now);
        int twins = 0, others = 0;
        for (int i = 0; i < THREADS; i++) {
            Pair *p = &pair[i];
            if (!p->c->handshake_completed || !p->s->handshake_completed) die("no handshake");
            if (p->c->resumed != p->s->resumed) die("only one side resumed");
            if (i < TWINS) twins += p->s->resumed; else others += p->s->resumed;
            if (p2p_quic_conn_give_ticket(p->s, seen, sizeof seen) != BQ_OK) die("ticket");
        }
        int good = r > 0 && !fresh;
        if (twins != good || others != good * (THREADS - TWINS)) die("a ticket was good more than once, or not at all");
        resumed += twins + others;
        all(last);
        for (int i = 0; i < THREADS; i++) {
            if (pair[i].len == 0) die("no session");
            p2p_quic_conn_free(pair[i].c);
            p2p_quic_conn_free(pair[i].s);
        }
    }
    p2p_quic_tls_free(context);
    printf("%d rounds with %d threads, %d resumed\n", rounds, THREADS, resumed);
    return 0;
}
