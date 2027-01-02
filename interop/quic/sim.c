/* sim: two connections of the QUIC shim on a made-up path in virtual time, one stream up. A run takes milliseconds and gives
 * the same result each time.
 *   cc -std=gnu11 -O2 -I/usr/local/include -DSHIM='"../../pkg/quic/p2p_quic_shim.c"' sim.c -o sim \
 *      -L/usr/local/lib -lngtcp2_crypto_ossl -lngtcp2 -lssl -lcrypto -lm
 *   sim RTT_MS JITTER_MS LOSS_PCT BYTES SEEDS [key=value...]
 * JITTER is added to each datagram, evenly between 0 and that, once in each direction, as in relay.c.
 *   order=1     no datagram overtakes another: the delay varies, the order stays
 *   gust=MS     the delay moves smoothly between random values this far apart instead of from datagram to datagram
 *   tail=1      exponential delays with that mean instead of even ones
 *   rate=KB/S queue=PACKETS    a bottleneck on the way up
 *   flows=N     N connections share the path and its queue, each sending BYTES; gap=MS between their starts
 *   cc=0|1|2    Reno, CUBIC, BBR; other=0|1|2 is for every second flow
 *   both=1      as much comes back on the same stream at the same time, and a run ends with the later of the two
 *   check=1     stops if a stream's bytes are wrong, or an acknowledgement names a packet that ngtcp2 did not read, by its log
 *   dup=PCT     so many datagrams come again, half of them at once and half up to a second later; bad=PCT come damaged
 *   keys=MS     the first side changes its keys this often; nat=MS its address changes once, after this time
 *   train=US    datagrams that are due within so many microseconds arrive in one call, as the system joins them
 *   forget=1    the receiver of flow 0 leaves out of its acknowledgements what the sender has heard already, as quinn does
 *   burst=US    a datagram lost on the way up takes all that follow within so many microseconds with it, as a full socket does
 *   warm=0      without the stream of a tenth of the size that goes first, untimed, as in peerd's perf
 *   trace=FILE  time, window, threshold, bytes in flight, latest, smoothed and smallest round trip, lost packets, for flow 0
 *   log=FILE    ngtcp2's own log of flow 0, sender (S) and receiver (R)
 * One line a run: seconds until the receiver has all, the longest time in ms without anything new for it, packets sent, dropped on the way, and declared lost, bytes that went back,
 * and how many ms a packet stood in the queue of the bottleneck on average. */
#define _GNU_SOURCE
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <openssl/rand.h>
#include <ngtcp2/ngtcp2.h>
#include <ngtcp2/ngtcp2_crypto.h>
static uint64_t mix(uint64_t x) { x += 0x9e3779b97f4a7c15ull; x = (x ^ x >> 30) * 0xbf58476d1ce4e5b9ull; x = (x ^ x >> 27) * 0x94d049bb133111ebull; return x ^ x >> 31; }
static uint64_t rand_state;
static int sim_rand(unsigned char *b, int n) { while (n-- > 0) *b++ = (unsigned char)(rand_state = mix(rand_state)); return 1; }
static FILE *log_file, *trace_file;
static void sim_log(void *user, const char *fmt, ...);
static int check, forget;
static uint64_t train;
static void sim_settings(ngtcp2_settings *s) { ngtcp2_settings_default(s); if (log_file || check) s->log_printf = sim_log; }
static int sim_encrypt(uint8_t *dest, const ngtcp2_crypto_aead *aead, const ngtcp2_crypto_aead_ctx *ctx, const uint8_t *text, size_t len, const uint8_t *nonce, size_t noncelen, const uint8_t *aad, size_t aadlen);
#undef ngtcp2_settings_default
#define ngtcp2_settings_default sim_settings
#define RAND_bytes sim_rand
#define ngtcp2_crypto_encrypt_cb sim_encrypt
#include SHIM
#undef ngtcp2_crypto_encrypt_cb
static const uint8_t reset_key[BQ_RESET_KEY] = {2};

#define MS 1000000ull
#define FLOWS 16
typedef struct { uint32_t len; uint64_t lo[32], hi[32]; } Said;
typedef struct { uint64_t at, seq; int flow, dir, len, port; Said said; uint8_t b[1500]; } P;
static P **h; static size_t hn, hc; static uint64_t seq;
static int less(P *a, P *b) { return a->at < b->at || (a->at == b->at && a->seq < b->seq); }
static void push(P *p) { if (hn == hc) h = realloc(h, (hc = hc ? 2 * hc : 1024) * sizeof *h); size_t i = hn++; while (i && less(p, h[(i-1)/2])) { h[i] = h[(i-1)/2]; i = (i-1)/2; } h[i] = p; }
static P *pop(void) { P *r = h[0], *l = h[--hn]; size_t i = 0; for (;;) { size_t c = 2*i+1; if (c >= hn) break; if (c+1 < hn && less(h[c+1], h[c])) c++; if (!less(h[c], l)) break; h[i] = h[c]; i = c; } if (hn) h[i] = l; return r; }
static double u(uint64_t s, int d, uint64_t n, int k) { return (double)(mix(mix(s * 8 + (uint64_t)d * 4 + (uint64_t)k) ^ n) >> 11) / 9007199254740992.0; }

typedef struct { bq_conn *c[2]; bq_addr a[2]; int64_t id; uint64_t size, left, got, back_left, back_got, due, began, ended, moved, pause, cnt[2]; int part; } Flow; /* part: 0 none yet, 1 the warm-up, 2 the stream that counts */
static Flow flow[FLOWS];
#define NUMBERS (1u << 20)
static uint8_t known[NUMBERS]; static Said said; static size_t shorter; /* with forget=1: what the sender has heard, and the frame being written */
static uint8_t was_read[2][NUMBERS]; static int64_t reading[2]; static long acks, named; /* with check=1, of flow 0 */
static double rtt = 100, jit = 0, loss = 0, gust = 0, rate = 0, gap = 0, dup = 0, bad = 0, keys = 0, nat = 0; static int order, tail, both, warm = 1, queue = 1000, flows = 1, cc = NGTCP2_CC_ALGO_CUBIC, other = -1;
static uint64_t now, seed, keys_at, back_bytes, cnt[2], dropped, over, last_at[2], free_at, burst, full_until, queued, stood;
static bq_transport_cfg cfg = {.max_idle_timeout_ns = 60000 * MS, .initial_max_data = 786432, .initial_max_stream_data_bidi_local = 524288,
    .initial_max_stream_data_bidi_remote = 524288, .initial_max_streams_bidi = 256, .max_udp_payload_size = 1452, .handshake_timeout_ns = 10000 * MS,
    .max_window = 15728640, .max_stream_window = 10485760, .send_buffer = 8388608};
static void *tls;

static void sim_log(void *user, const char *fmt, ...) {
    if (user != flow[0].c[0] && user != flow[0].c[1]) return;
    int side = user == flow[0].c[1]; char line[1024];
    va_list v; va_start(v, fmt); vsnprintf(line, sizeof line, fmt, v); va_end(v);
    if (log_file) fprintf(log_file, "%s %s\n", side ? "R" : "S", line);
    if (!check) return;
    char *n = strstr(line, " pkt rx pkn=");
    if (n) reading[side] = strstr(line, "type=1RTT") ? atoll(n + 12) : -1;
    if (strstr(line, " pkt read packet ") && reading[side] >= 0) {
        if (reading[side] < NUMBERS) was_read[side][reading[side]] = 1;
        reading[side] = -1;
    }
}
/* A packet with nothing but an acknowledgement, without what the sender knows. Returns its new length. */
static size_t forgetful(uint8_t *out, const uint8_t *text, size_t len) {
    const uint8_t *p = text, *end = text + len; uint64_t top, delay, count, first;
    if (*p++ != 2 || !bq_varint(&p, end, &top) || !bq_varint(&p, end, &delay) || !bq_varint(&p, end, &count) || !bq_varint(&p, end, &first)) return len;
    bq_ack_ranges r = {p, end, count, top - first, top}; Said s = {0};
    do for (uint64_t x = r.hi + 1; x-- > r.lo;) {
        if (x < NUMBERS && known[x]) continue;
        if (s.len && s.lo[s.len - 1] == x + 1) { s.lo[s.len - 1] = x; continue; }
        if (s.len == 32) break;
        s.lo[s.len] = s.hi[s.len] = x; s.len++;
    } while (bq_ack_next(&r) > 0);
    for (p = r.p; p < end; p++) if (*p) return len;
    if (r.left || s.len == 0) return len;
    uint8_t *w = out; *w++ = 2; w = bq_put_varint(w, s.hi[0]); w = bq_put_varint(w, delay); w = bq_put_varint(w, s.len - 1); w = bq_put_varint(w, s.hi[0] - s.lo[0]);
    for (uint32_t i = 1; i < s.len; i++) { w = bq_put_varint(w, s.lo[i - 1] - s.hi[i] - 2); w = bq_put_varint(w, s.hi[i] - s.lo[i]); }
    if ((size_t)(w - out) > len) return len;
    said = s; return (size_t)(w - out);
}
static int sim_encrypt(uint8_t *dest, const ngtcp2_crypto_aead *aead, const ngtcp2_crypto_aead_ctx *ctx, const uint8_t *text, size_t len, const uint8_t *nonce, size_t noncelen, const uint8_t *aad, size_t aadlen) {
    bq_conn *c = g_bq_writing; int side = c && c == flow[0].c[1];
    if (check && c && (c == flow[0].c[0] || side) && !(aad[0] & 0x80)) {
        const uint8_t *p = text, *end = text + len; while (p < end && *p <= 1) p++;
        uint64_t top, delay, count, first;
        if (p < end && (*p == 2 || *p == 3)) {
            p++; if (!bq_varint(&p, end, &top) || !bq_varint(&p, end, &delay) || !bq_varint(&p, end, &count) || !bq_varint(&p, end, &first) || first > top) { puts("bad: frame"); exit(1); }
            bq_ack_ranges r = {p, end, count, top - first, top}; int more;
            do for (uint64_t x = r.lo; x <= r.hi; x++) { named++; if (x < NUMBERS && !was_read[side][x]) { printf("bad: %s acknowledges %llu, seed %llu\n", side ? "R" : "S", (unsigned long long)x, (unsigned long long)seed); exit(1); } } while ((more = bq_ack_next(&r)) > 0);
            if (more < 0) { puts("bad: ranges"); exit(1); }
            acks++;
        }
    }
    uint8_t less[2048];
    if (forget && side && !(aad[0] & 0x80) && len <= 1500) {
        size_t n = forgetful(less, text, len);
        if (n < len) { shorter = len - n; text = less; len = n; }
    }
    return ngtcp2_crypto_encrypt_cb(dest, aead, ctx, text, len, nonce, noncelen, aad, aadlen);
}
static double extra(int d, uint64_t n) {
    if (jit == 0 || n < 8) return 0;
    if (gust > 0) { double x = (double)now / 1e6 / gust, f = x - floor(x); uint64_t k = (uint64_t)x; return jit * (u(seed, d, k, 2) * (1 - f) + u(seed, d, k + 1, 2) * f); }
    return tail ? -log(1 - u(seed, d, n, 2)) * jit : u(seed, d, n, 2) * jit;
}
static void launch(int f, int d, const uint8_t *b, size_t len) {
    if (d == 1) back_bytes += len;
    uint64_t n = cnt[d]++, mine = flow[f].cnt[d]++, at = now;
    if (d == 0 && now < full_until) { dropped++; return; }
    if (mine >= 12 && u(seed, d, n, 0) < loss / 100) { dropped++; if (d == 0) full_until = now + burst * 1000; return; }
    if (d == 0 && rate > 0) {
        if (free_at < now) free_at = now;
        if ((double)(free_at - now) > 1.4e9 / rate * queue) { over++; return; }
        queued++; stood += free_at - now;
        at = free_at += (uint64_t)((double)len * 1e6 / rate);
    }
    P *p = malloc(sizeof *p); p->flow = f; p->dir = d; p->len = (int)len; p->seq = seq++; p->said = said; memcpy(p->b, b, len);
    p->at = at + (uint64_t)((rtt / 2 + extra(d, mine)) * 1e6);
    if (order) { if (p->at < last_at[d]) p->at = last_at[d]; last_at[d] = p->at; }
    p->port = 4001 + f + (d == 0 && nat > 0 && now > 1000 * MS + (uint64_t)(nat * 1e6) ? 100 : 0);
    if (u(seed, d, n, 3) < dup / 100) {
        P *q = malloc(sizeof *q); *q = *p; q->seq = seq++; q->at += n % 2 ? 1000 * (n % 1000) : n % 1000 * MS; push(q);
    }
    if (mine >= 12 && u(seed, d, mix(n), 3) < bad / 100) p->b[mix(n) % len] ^= (uint8_t)(1u << n % 8);
    push(p);
}
static void trace(void) {
    ngtcp2_conn_info i; ngtcp2_conn_get_conn_info2(flow[0].c[0]->conn, &i);
    fprintf(trace_file, "%.3f %llu %ld %llu %.3f %.3f %.3f %.3f %llu\n", (double)now / 1e6, (unsigned long long)i.cwnd, (long)i.ssthresh, (unsigned long long)i.bytes_in_flight,
        (double)i.latest_rtt / 1e6, (double)i.smoothed_rtt / 1e6, (double)i.min_rtt / 1e6, (double)i.rttvar / 1e6, (unsigned long long)i.pkt_lost);
}
static void feed(Flow *f, int side) {
    static uint8_t bytes[(1 << 20) + 251]; size_t w = 1; uint64_t *left = side ? &f->back_left : &f->left;
    if (!bytes[1]) for (size_t i = 0; i < sizeof bytes; i++) bytes[i] = (uint8_t)(i % 251);
    uint64_t size = f->part == 2 ? f->size : f->size / 10;
    while (*left > 0 && w > 0) {
        size_t n = *left < 1 << 20 ? (size_t)*left : 1 << 20;
        if (p2p_quic_stream_write(f->c[side], f->id, bytes + (size - *left) % 251, n, n == *left, &w) != BQ_OK) { puts("write failed"); exit(1); }
        *left -= w;
    }
}
static void turn(int k, int side) {
    Flow *f = &flow[k]; bq_conn *c = f->c[side]; uint8_t out[1500]; size_t len; bq_addr l, r; bq_event e;
    if (!c) return;
    if (c->peer_cert) p2p_quic_conn_accept_peer(c);
    while (p2p_quic_conn_next_event(c, &e)) {
        if (e.kind == BQ_EV_STREAM_WRITABLE) feed(f, side);
        if (e.kind == BQ_EV_STREAM_READABLE) {
            size_t n; uint32_t fin; static uint8_t in[1 << 20]; uint64_t *got = side ? &f->got : &f->back_got;
            if (side == 1 && both && f->part == 2 && f->back_left == 0 && f->got == 0) { f->back_left = f->size; feed(f, 1); }
            do { if (p2p_quic_stream_read(c, e.stream_id, check ? in : NULL, 1 << 20, &n, &fin) != BQ_OK) break;
                for (size_t i = 0; check && i < n; i++) if (in[i] != (*got + i) % 251) { printf("bad: byte %llu, seed %llu\n", (unsigned long long)(*got + i), (unsigned long long)seed); exit(1); }
                if (n > 0 && side == 1 && f->part == 2) { if (*got && now - f->moved > f->pause) f->pause = now - f->moved; f->moved = now; }
                *got += n; } while (n > 0);
        }
    }
    if (side == 0 && now >= f->due && c->handshake_completed && c->peer_accepted && p2p_quic_stream_open(c, 0, &f->id) == BQ_OK) {
        f->part = f->part || !warm ? 2 : 1; f->left = f->part == 2 ? f->size : f->size / 10; f->got = 0; f->due = UINT64_MAX; f->began = now; feed(f, 0);
    }
    for (;;) {
        said.len = 0; shorter = 0;
        int32_t rv = p2p_quic_conn_write_pkt(c, out, sizeof out, now, &len, &l, &r);
        if (rv != BQ_OK) { printf("write: %d (%d)\n", rv, c->last_err); exit(1); }
        if (len == 0) break;
        launch(k, side, out, len - shorter);
    }
    if (trace_file && k == 0 && side == 0) trace();
}
static void make_tls(void) {
    EVP_PKEY *k = EVP_PKEY_Q_keygen(NULL, NULL, "ED25519"); X509 *x = X509_new(); uint8_t *cd = NULL, *kd = NULL, err[256]; size_t el;
    ASN1_INTEGER_set(X509_get_serialNumber(x), 1); X509_gmtime_adj(X509_getm_notBefore(x), -3600); X509_gmtime_adj(X509_getm_notAfter(x), 86400); X509_set_pubkey(x, k); X509_sign(x, k, NULL);
    int cl = i2d_X509(x, &cd), kl = i2d_PrivateKey(k, &kd); const uint8_t alpn[] = "\x06libp2p";
    tls = p2p_quic_tls_new(cd, (size_t)cl, kd, (size_t)kl, alpn, 7, 0, err, sizeof err, &el);
    OPENSSL_free(cd); OPENSSL_free(kd); X509_free(x); EVP_PKEY_free(k);
    if (!tls) { printf("tls: %.*s\n", (int)el, err); exit(1); }
}
static void start(int k, uint64_t bytes) {
    Flow *f = &flow[k]; memset(f, 0, sizeof *f); f->size = bytes; uint8_t err[256]; size_t el; cfg.congestion = (uint64_t)(other >= 0 && k % 2 ? other : cc);
    for (int s = 0; s < 2; s++) { f->a[s].family = 4; f->a[s].ip[0] = 10; f->a[s].ip[3] = (uint8_t)(1 + s); f->a[s].port = (uint16_t)(4001 + k); }
    f->c[0] = p2p_quic_conn_client_new(tls, &f->a[0], &f->a[1], &cfg, now, 0, NULL, 0, reset_key, sizeof reset_key, err, sizeof err, &el);
    if (!f->c[0]) { printf("client: %.*s\n", (int)el, err); exit(1); }
    turn(k, 0);
}
static void learn(P *p) {
    for (uint32_t i = 0; p->dir == 1 && p->flow == 0 && i < p->said.len; i++) for (uint64_t x = p->said.lo[i]; x <= p->said.hi[i] && x < NUMBERS; x++) known[x] = 1;
}
static void arrive(P *p) {
    Flow *f = &flow[p->flow]; int side = !p->dir; bq_addr from = f->a[!side]; if (side) from.port = (uint16_t)p->port; static const uint8_t secret[32] = {1}; uint8_t err[256]; size_t el;
    if (!f->c[side]) f->c[side] = p2p_quic_conn_server_new(tls, NULL, secret, 32, p->b, (size_t)p->len, &f->a[1], &from, &cfg, now, reset_key, sizeof reset_key, err, sizeof err, &el);
    if (!f->c[side]) { printf("server: %.*s\n", (int)el, err); exit(1); }
    int32_t rv = p2p_quic_conn_read_pkt(f->c[side], p->b, (size_t)p->len, &f->a[side], &from, now);
    if (rv != BQ_OK && rv != BQ_ERR_DISCARD) { printf("read: %d, seed %llu\n", rv, (unsigned long long)seed); exit(1); }
    learn(p);
    turn(p->flow, side);
}
/* The first of those due, and all behind it that the system would have joined to it */
static void arrive_joined(P *p) {
    Flow *f = &flow[p->flow]; int side = !p->dir; size_t len = (size_t)p->len, size = len, at = 0; uint64_t until = now + train * 1000;
    if (!f->c[side]) { arrive(p); return; }
    uint8_t *all = malloc(len); memcpy(all, p->b, len); learn(p);
    while (hn && h[0]->at <= until && h[0]->flow == p->flow && h[0]->dir == p->dir && h[0]->port == p->port && (size_t)h[0]->len <= size && len + (size_t)h[0]->len <= 65000) {
        P *q = pop(); learn(q); all = realloc(all, len + (size_t)q->len); memcpy(all + len, q->b, (size_t)q->len); len += (size_t)q->len; int last = (size_t)q->len < size; free(q);
        if (last) break;
    }
    bq_addr from = f->a[!side]; if (side) from.port = (uint16_t)p->port;
    while (at < len) {
        size_t n = p2p_quic_alike(all + at, len - at, size), read = 0; uint32_t fine;
        int32_t rv = p2p_quic_conn_read_train(f->c[side], all + at, n, size, &f->a[side], &from, now, &read, &fine);
        if (rv != BQ_OK && rv != BQ_ERR_DISCARD) { printf("read: %d, seed %llu\n", rv, (unsigned long long)seed); exit(1); }
        at += read; turn(p->flow, side);
    }
    free(all);
}
static void run(uint64_t bytes) {
    memset(known, 0, sizeof known); memset(was_read, 0, sizeof was_read); reading[0] = reading[1] = -1; keys_at = 1000 * MS + (uint64_t)(keys * 1e6);
    now = 1000 * MS; back_bytes = seq = dropped = over = free_at = full_until = queued = stood = 0; rand_state = seed; memset(cnt, 0, sizeof cnt); memset(last_at, 0, sizeof last_at); memset(flow, 0, sizeof flow);
    int up = 0, left = flows;
    while (left > 0) {
        while (up < flows && now >= 1000 * MS + (uint64_t)(gap * 1e6) * (uint64_t)up) start(up++, bytes);
        uint64_t next = hn ? h[0]->at : UINT64_MAX; int who = -1;
        if (up < flows) { uint64_t t = 1000 * MS + (uint64_t)(gap * 1e6) * (uint64_t)up; if (t < next) next = t; }
        for (int i = 0; i < 2 * up; i++) { bq_conn *c = flow[i/2].c[i%2]; uint64_t t = c ? p2p_quic_conn_expiry(c) : UINT64_MAX; if (i % 2 == 0 && flow[i/2].part == 1 && flow[i/2].due < t) t = flow[i/2].due; if (t < next) { next = t; who = i; } }
        if (next > now) now = next;
        if (keys > 0 && now >= keys_at && flow[0].c[0]) { ngtcp2_conn_initiate_key_update(flow[0].c[0]->conn, now); keys_at = now + (uint64_t)(keys * 1e6); }
        if (now > 2000000 * MS) { puts("stuck"); exit(1); }
        if (who >= 0) { bq_conn *c = flow[who/2].c[who%2]; int32_t rv = p2p_quic_conn_handle_expiry(c, now); if (rv != BQ_OK) { printf("expiry: %d\n", rv); exit(1); } turn(who/2, who%2); }
        else while (hn && h[0]->at <= now) {
            P *p = pop(); Flow *f = &flow[p->flow]; if (train) arrive_joined(p); else arrive(p); free(p);
            if (f->part == 1 && f->due == UINT64_MAX && f->got == bytes / 10) f->due = now + (uint64_t)(rtt * 5e5);
            if (f->part == 2 && !f->ended && f->got == bytes && (!both || f->back_got == bytes)) { f->ended = now; left--; }
        }
    }
    for (int k = 0; k < flows; k++) {
        ngtcp2_conn_info i; ngtcp2_conn_get_conn_info2(flow[k].c[0]->conn, &i);
        printf("rtt=%g jit=%g loss=%g size=%llu seed=%llu flow=%d s=%.3f pause=%.1f sent=%llu dropped=%llu over=%llu declared=%llu back=%llu cwnd=%llu wait=%.1f\n", rtt, jit, loss, (unsigned long long)bytes, (unsigned long long)seed, k,
            (double)(flow[k].ended - flow[k].began) / 1e9, (double)flow[k].pause / 1e6, (unsigned long long)i.pkt_sent, (unsigned long long)dropped, (unsigned long long)over, (unsigned long long)i.pkt_lost, (unsigned long long)back_bytes, (unsigned long long)i.cwnd, queued ? (double)stood / (double)queued / 1e6 : 0);
        p2p_quic_conn_free(flow[k].c[0]); p2p_quic_conn_free(flow[k].c[1]);
    }
    while (hn) free(pop());
}
int main(int argc, char **v) {
    if (argc < 6) return 2;
    rtt = atof(v[1]); jit = atof(v[2]); loss = atof(v[3]); uint64_t bytes = strtoull(v[4], 0, 10); char *e; uint64_t a = strtoull(v[5], &e, 10), b = *e ? strtoull(e + 1, 0, 10) : a;
    for (int i = 6; i < argc; i++) {
        char *x = strchr(v[i], '='); if (!x) return 2;
        *x++ = 0; double n = atof(x);
        if (!strcmp(v[i], "order")) order = (int)n; else if (!strcmp(v[i], "check")) check = (int)n; else if (!strcmp(v[i], "burst")) burst = (uint64_t)n; else if (!strcmp(v[i], "forget")) forget = (int)n; else if (!strcmp(v[i], "dup")) dup = n; else if (!strcmp(v[i], "bad")) bad = n;
        else if (!strcmp(v[i], "keys")) keys = n; else if (!strcmp(v[i], "nat")) nat = n; else if (!strcmp(v[i], "both")) both = (int)n; else if (!strcmp(v[i], "tail")) tail = (int)n; else if (!strcmp(v[i], "gust")) gust = n; else if (!strcmp(v[i], "warm")) warm = (int)n;
        else if (!strcmp(v[i], "rate")) rate = n; else if (!strcmp(v[i], "queue")) queue = (int)n; else if (!strcmp(v[i], "flows")) flows = (int)n;
        else if (!strcmp(v[i], "gap")) gap = n; else if (!strcmp(v[i], "train")) train = (uint64_t)n; else if (!strcmp(v[i], "cc")) cc = (int)n; else if (!strcmp(v[i], "other")) { other = (int)n; cfg.keep_alive_ns = 5000 * MS; /* the faster flow waits long */ }
        else if (!strcmp(v[i], "trace")) trace_file = fopen(x, "w"); else if (!strcmp(v[i], "log")) log_file = fopen(x, "w"); else return 2;
    }
    make_tls();
    for (seed = a; seed <= b; seed++) { run(bytes); fflush(stdout); }
    if (check) printf("ok: %ld acknowledgements, %ld numbers in them\n", acks, named);
    p2p_quic_tls_free(tls); free(h);
}
