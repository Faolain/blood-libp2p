/* Checks bq_ack_gap and bq_note_number of the QUIC shim against a model of a peer, whose packets change places or are lost:
 *   clang -std=gnu11 -g -O1 -fsanitize=address,undefined -I/usr/local/include ack_gap_fuzz.c -L/usr/local/lib -lngtcp2_crypto_ossl -lngtcp2 -lssl -lcrypto
 * ./a.out [CONNECTIONS] [SEED] */
#include "../../pkg/quic/p2p_quic_shim.c"
#include <stdio.h>
#include <stdlib.h>
#define MS 1000000ull
static uint64_t round_trip = 100 * MS, state = 1;
void ngtcp2_conn_get_conn_info2_versioned(const ngtcp2_conn *c, int v, ngtcp2_conn_info *i) { (void)c; (void)v; i->smoothed_rtt = round_trip; }
const ngtcp2_transport_params *ngtcp2_conn_get_remote_transport_params2(const ngtcp2_conn *c) { (void)c; return NULL; }
static uint64_t rnd(uint64_t n) { state ^= state << 13; state ^= state >> 7; state ^= state << 17; return n ? (state >> 11) % n : 0; }
static void bad(const char *why, uint64_t x) { printf("bad: %s (%llu)\n", why, (unsigned long long)x); exit(1); }

typedef struct { uint64_t hi, lo; } R;
static int parse(const uint8_t *b, size_t len, R *r, int cap, uint64_t *ecn, uint8_t *t, size_t *used) {
    const uint8_t *p = b, *e = b + len; uint64_t l, n, f, d; *t = *p++;
    if (!bq_varint(&p,e,&l)||!bq_varint(&p,e,&d)||!bq_varint(&p,e,&n)||!bq_varint(&p,e,&f)) return -1;
    int k = 0; r[k].hi = l; r[k++].lo = l - f; uint64_t low = l - f;
    while (n--) { uint64_t g, m; if (!bq_varint(&p,e,&g)||!bq_varint(&p,e,&m)||k==cap) return -1; r[k].hi = low-g-2; r[k].lo = r[k].hi - m; low = r[k++].lo; }
    if (*t == 3) for (int i = 0; i < 3; i++) if (!bq_varint(&p,e,&ecn[i])) return -1;
    *used = (size_t)(p - b); return k;
}

/* Numbers as ngtcp2 writes them, some left out, some written twice because the first try came to nothing. */
static void numbers(void) {
    for (int it = 0; it < 5000; it++) {
        bq_conn *c = calloc(1, sizeof *c);
        uint64_t next = 0;
        static uint8_t counts[8192];
        int many = it % 50 == 0 ? 6000 : 600;
        for (int i = 0; i < many; i++) {
            if (rnd(40) == 0) counts[next++] = 0;
            int bytes = 1 + (int)rnd(4);
            uint8_t aad[24];
            aad[0] = (uint8_t)(0x40 | (bytes - 1));
            for (int b = 0; b < bytes; b++) aad[9 + b] = (uint8_t)(next >> (8 * (bytes - 1 - b)));
            counts[next] = (uint8_t)rnd(2);
            for (int again = rnd(30) == 0; again >= 0; again--) bq_note_number(c, aad, 9 + (size_t)bytes, counts[next]);
            next++;
            if (c->tx_next != next) bad("lost count", next);
        }
        for (uint64_t x = next > BQ_NUMBERS ? next - BQ_NUMBERS : 0; x < next; x++) if (bq_no_loss(c, x, x) == counts[x]) bad("wrong kind", x);
        free(c);
    }
}

#define LAST 6000
#define HELD 4096
typedef struct { uint8_t frame[HELD]; size_t len; } Kept;
typedef struct {
    uint8_t counts[LAST], there[LAST], heard[LAST], told[LAST];
    uint64_t at[LAST];    /* when it arrives */
    uint64_t seen[LAST];  /* since when a missing one shows */
    uint64_t next, top;   /* the next number, and one more than ngtcp2 heard of */
    uint64_t shows;       /* those below are missing or not, as far as heard */
    uint64_t since;       /* the peer names none below: quinn leaves out what we know it has said */
} Model;
static Model m;
static long kept, dropped, whole, rewritten, nothing, came_late, untold, again;

/* The peer's newest `most` ranges that it still names, then maybe more frames */
static size_t frame(uint8_t *b, int most, int more, int ecn) {
    R r[64]; int k = 0;
    for (uint64_t x = m.next; x-- > m.since && k <= most;) {
        if (!m.there[x]) continue;
        if (k > 0 && r[k - 1].lo == x + 1) r[k - 1].lo = x;
        else if (k == most) break;
        else r[k++] = (R){x, x};
    }
    if (k == 0) return 0;
    uint8_t *w = b;
    for (uint64_t z = rnd(3); z--;) *w++ = 0;
    *w++ = ecn ? 3 : 2;
    w = bq_put_varint(w, r[0].hi); w = bq_put_varint(w, rnd(m.since ? 60 : 100000)); w = bq_put_varint(w, (uint64_t)k - 1); w = bq_put_varint(w, r[0].hi - r[0].lo);
    for (int i = 1; i < k; i++) { w = bq_put_varint(w, r[i-1].lo - r[i].hi - 2); w = bq_put_varint(w, r[i].hi - r[i].lo); }
    if (ecn) for (int i = 0; i < 3; i++) w = bq_put_varint(w, (uint64_t)i * 7000);
    if (more) for (int i = 0; i < 9; i++) *w++ = (uint8_t)(0x40 + i);
    return (size_t)(w - b);
}

static void hear(const uint8_t *b, size_t len, uint64_t now) {
    size_t used, off = 0; uint64_t e[3]; uint8_t t; R r[64];
    while (b[off] == 0) off++;
    int k = parse(b + off, len - off, r, 64, e, &t, &used);
    if (k < 0) bad("model", 0);
    for (int i = 0; i < k; i++) for (uint64_t x = r[i].lo; x <= r[i].hi; x++) if (!m.heard[x]) m.heard[x] = x < m.top ? 2 : 1;
    for (; m.shows < r[0].hi; m.shows++) m.seen[m.shows] = now;
}

/* We have acknowledged all frames, so the peer goes on after what it has said. */
static void forget(uint64_t now) {
    while (m.since < m.next && (m.at[m.since] <= now ? m.heard[m.since] || !m.there[m.since] : m.at[m.since] == UINT64_MAX)) m.since++;
}

/* Gives a frame to the shim and checks what is left of it. `strict`: news comes often enough that none gets old. */
static int give(bq_conn *c, const uint8_t *in, size_t len, int may, uint64_t now, int strict) {
    uint8_t *b = malloc(len); memcpy(b, in, len);
    size_t off = 0; while (in[off] == 0) off++;
    R was[64], q[64]; uint64_t e[3] = {0}; uint8_t t; size_t before, used = 0;
    parse(in + off, len - off, was, 64, e, &t, &before);
    uint64_t top = m.top;
    int full = c->acked_len >= BQ_ACKED - 64;
    int rv = bq_ack_gap(c, b, len, may, 1, now);
    if (rv == BQ_ACK_ROOM) { /* as bq_read_pkt */
        again++; free(b);
        b = calloc(1, BQ_ACK_BYTES + len); memcpy(b + BQ_ACK_BYTES, in, len);
        in = memcpy(calloc(1, BQ_ACK_BYTES + len), b, BQ_ACK_BYTES + len);
        len += BQ_ACK_BYTES; off += BQ_ACK_BYTES;
        if ((rv = bq_ack_gap(c, b, len, may, 0, now)) != BQ_ACK_READ) bad("read twice", (uint64_t)rv);
    }
    if (rv == BQ_ACK_KEEP || rv == BQ_ACK_DROP) {
        if ((rv == BQ_ACK_KEEP) != (may == BQ_MAY_KEEP) || off + before != len) bad("kept", (uint64_t)rv);
        rv == BQ_ACK_KEEP ? kept++ : dropped++;
        free(b);
        return rv;
    }
    size_t at = 0; while (at < off + before && b[at] == 0) at++;
    if (at < off + before) {
        int k = parse(b + at, len - at, q, 64, e, &t, &used);
        if (k < 1 || k > (int)BQ_ACK_RANGES + 31) bad("frame", (uint64_t)k);
        if (t != in[off] || (t == 3 && (e[1] != 7000 || e[2] != 14000))) bad("ECN", t);
        for (int i = 0; i < k && i < (int)BQ_ACK_RANGES; i++) for (uint64_t x = q[i].lo; x <= q[i].hi; x++) { /* ngtcp2 reads no more */
            if (x >= m.next || !m.heard[x] || !m.there[x]) bad("never said", x);
            m.told[x] = 1;
        }
        for (uint64_t x = m.top; strict && !full && may != BQ_LAST_KEPT && x < q[0].hi; x++) {
            if (!m.heard[x] && m.counts[x] && now < m.seen[x] + round_trip / 8) bad("fresh gap", x);
        }
        if (q[0].hi + 1 > m.top) m.top = q[0].hi + 1;
        k == 0 || memcmp(b, in, len) ? rewritten++ : whole++;
    } else nothing++;
    if (may == BQ_LAST_KEPT) { /* what had no room counts as told, and later frames repeat it */
        for (uint64_t x = top; x < c->told; x++) if (m.heard[x]) m.heard[x] = 2;
        if (c->told > m.top) m.top = c->told;
    }
    for (size_t i = at + used; i < off + before; i++) if (b[i]) bad("no padding", i);
    if (memcmp(b + off + before, in + off + before, len - off - before)) bad("the rest", 0);
    if (off >= BQ_ACK_BYTES) free((void *)in);
    free(b);
    return rv;
}

/* A gap grows old below a range of every length near which a field grows, and then come only the shortest frames. */
static void lengths(void) {
    const uint64_t starts[] = {10, 60, 16300, 16384, 1073741700, 1073741824, 1ull << 40}, long_[] = {1, 2, 63, 64, 65, 66, 16383, 16384, 16385, 16386};
    const uint64_t ms = MS;
    round_trip = 20 * ms;
    for (int s = 0; s < 7; s++) for (int l = 0; l < 10; l++) for (int first = 0; first < 2; first++) for (int alone = 0; alone < 2; alone++) {
        bq_conn *c = calloc(1, sizeof *c);
        uint64_t lo = starts[s], hi = lo + long_[l] - 1, now = 1000 * ms;
        memset(c->counts, 255, sizeof c->counts); c->tx_next = hi + 5; c->told = lo - 3;
        uint32_t from = 0;
        if (!bq_acked_add(c, lo, hi, now, &from)) bad("memory", 0);
        now += 2 * round_trip;
        for (uint64_t x = hi + 1; x < hi + 4; x++, now += ms) {
            uint8_t in[600] = {0}, *w = in; size_t used; uint64_t e[3]; uint8_t t; R q[64];
            *w++ = 2; w = bq_put_varint(w, x); *w++ = 1; *w++ = 0; *w++ = 0;
            if (first == 1) in[0] = 0, in[1] = 2, w = bq_put_varint(in + 2, x), *w++ = 1, *w++ = 0, *w++ = 0; /* PADDING before it */
            uint8_t *rest = w;
            if (!alone) { *w++ = 0x10; *w++ = 0x44; *w++ = 0x55; }
            size_t len = (size_t)(w - in), tail = (size_t)(w - rest);
            uint8_t b[600 + BQ_ACK_BYTES] = {0}; size_t n = len; memcpy(b, in, len);
            int rv = bq_ack_gap(c, b, n, BQ_NOT_KEPT, 1, now);
            if (rv == BQ_ACK_ROOM) { again++; memset(b, 0, sizeof b); memcpy(b + BQ_ACK_BYTES, in, len); n += BQ_ACK_BYTES; rv = bq_ack_gap(c, b, n, BQ_NOT_KEPT, 0, now); }
            if (rv != BQ_ACK_READ) bad("length not read", hi - lo + 1);
            size_t at = 0; while (at < n && b[at] == 0) at++;
            int k = at < n ? parse(b + at, n - at, q, 64, e, &t, &used) : 0;
            if (x == hi + 1 && (k != 1 || q[0].lo != lo || q[0].hi != x)) bad("length", hi - lo + 1); /* all, at the first frame */
            if (x > hi + 1 && (k < 1 || q[0].hi != x || q[k - 1].lo < lo)) bad("later", x);
            if (memcmp(b + n - tail, rest, tail)) bad("the rest", 1);
            if (c->acked_len) bad("left", c->acked_len);
        }
        free(c->acked); free(c);
    }
}

/* A peer that names every second packet only, and never what is between: what we remember stays small, and ngtcp2 hears of the rest. */
static void collect(void) {
    bq_conn *c = calloc(1, sizeof *c);
    memset(c->counts, 255, sizeof c->counts); c->tx_next = 400000; round_trip = 100 * MS;
    uint64_t now = 1000 * MS; long told = 0;
    for (uint64_t x = 1; x < 399999; x += 2, now += 1000) {
        uint8_t in[16], b[16 + BQ_ACK_BYTES] = {0}, *w = in; size_t used; uint64_t e[3]; uint8_t t; R q[64];
        *w++ = 2; w = bq_put_varint(w, x); *w++ = 1; *w++ = 0; *w++ = 0;
        size_t n = (size_t)(w - in); memcpy(b, in, n);
        int rv = bq_ack_gap(c, b, n, BQ_NOT_KEPT, 1, now);
        if (rv == BQ_ACK_ROOM) { memset(b, 0, sizeof b); memcpy(b + BQ_ACK_BYTES, in, n); n += BQ_ACK_BYTES; rv = bq_ack_gap(c, b, n, BQ_NOT_KEPT, 0, now); }
        if (c->acked_len > BQ_ACKED || c->acked_cap > BQ_ACKED) bad("too much kept", c->acked_len);
        size_t at = 0; while (at < n && b[at] == 0) at++;
        if (rv != BQ_ACK_READ || at == n) continue;
        int k = parse(b + at, n - at, q, 64, e, &t, &used);
        if (k < 1 || k > (int)BQ_ACK_RANGES) bad("collected frame", x);
        for (int i = 0; i < k; i++) { if (q[i].lo != q[i].hi || q[i].lo % 2 == 0 || q[i].hi > x) bad("never said", q[i].lo); told++; }
    }
    if (told + BQ_ACKED < 199999) bad("not told", (uint64_t)told);
    free(c->acked); free(c);
}

static void broken(const uint8_t *in, size_t len) {
    size_t n = rnd(len) + 1; uint8_t *x = malloc(n); memcpy(x, in, n);
    if (rnd(2)) x[rnd(n)] = (uint8_t)rnd(256);
    bq_conn *c = calloc(1, sizeof *c); c->tx_next = rnd(2) ? LAST : UINT64_MAX;
    memset(c->counts, (int)rnd(256), sizeof c->counts);
    for (int i = 0; i < 3; i++) { uint8_t *y = malloc(n); memcpy(y, x, n); (void)bq_ack_gap(c, y, n, (int)rnd(3), (int)rnd(2), 5 + (uint64_t)i * rnd(2) * MS * 20); free(y); }
    free(c->acked); free(c); free(x);
}

static void connection(void) {
    bq_conn *c = calloc(1, sizeof *c);
    memset(&m, 0, sizeof m);
    round_trip = (uint64_t[]){100 * MS, 20 * MS, 3 * MS / 2}[rnd(3)];
    uint64_t now = 1000 * MS, late = rnd(3) * round_trip / 10 + 1, loss = rnd(3) * 10;
    int most = rnd(2) ? 33 : 64, strict = (int)rnd(4) > 0, forgets = (int)rnd(3) == 0;
    uint32_t numbers = 200 + (uint32_t)rnd(LAST - 500);
    Kept k = {.len = 0};
    for (;;) {
        for (uint64_t n = rnd(40); n-- > 0 && m.next < numbers;) {
            if (rnd(200) == 0) m.next++;
            uint8_t aad[4] = {0x41, 0, (uint8_t)(m.next >> 8), (uint8_t)m.next};
            m.counts[m.next] = rnd(10) > 0;
            bq_note_number(c, aad, 4, m.counts[m.next]);
            m.at[m.next] = rnd(1000) < loss ? UINT64_MAX : now + 1 + rnd(late);
            m.next++;
        }
        now += rnd(4) == 0 ? rnd(round_trip / 10) : rnd(round_trip / 100);
        if (!strict && rnd(100) == 0) now += rnd(4 * round_trip);
        int all = 1;
        for (uint64_t x = 0; x < m.next; x++) {
            if (m.at[x] == 0) continue;
            if (m.at[x] <= now) m.there[x] = 1;
            else if (m.at[x] != UINT64_MAX) all = 0;
        }
        uint8_t b[HELD];
        size_t len = frame(b, most, rnd(3) == 0, rnd(2) == 0);
        if (len > 0 && rnd(10) > 0) {
            if (rnd(50) == 0) broken(b, len);
            hear(b, len, now);
            if (give(c, b, len, (int)rnd(4) > 0, now, strict) == BQ_ACK_KEEP) { memcpy(k.frame, b, len); k.len = len; }
        }
        if (forgets && rnd(4) > 0) forget(now);
        if (c->acked_len == 0) k.len = 0;
        if (k.len > 0 && now >= c->acked[0].at + bq_gap_wait(c, round_trip)) {
            give(c, k.frame, k.len, rnd(4) == 0 ? BQ_LAST_KEPT : BQ_NOT_KEPT, now, strict);
            k.len = 0;
        }
        if (all && m.next >= numbers) break;
    }
    for (int i = 0; i < 100; i++) {
        uint8_t b[HELD];
        now += strict ? round_trip / 9 : 3 * round_trip;
        for (int two = 0; forgets && i < 90 && two < 2; two++, m.next++) { /* probes, each with a short answer */
            uint8_t aad[4] = {0x41, 0, (uint8_t)(m.next >> 8), (uint8_t)m.next};
            bq_note_number(c, aad, 4, m.counts[m.next] = m.there[m.next] = 1);
            m.at[m.next] = now;
        }
        if (forgets) forget(now);
        size_t len = frame(b, most, 0, 0);
        if (len > 0) { hear(b, len, now); give(c, b, len, 0, now, strict); }
        if (forgets && i == 89 && c->acked_len > 0 && now - c->acked[0].at > round_trip) bad("stuck", c->acked[0].lo);
    }
    if (c->acked_len) bad("news left", c->acked_len);
    /* What was heard only after ngtcp2 was told it is missing (2) has to fit into the next frame. A peer that forgets doesn't
     * repeat what had no room, and then it is sent again. */
    for (uint64_t x = 0; strict && !forgets && x < m.next; x++) {
        if (m.heard[x] == 1 && !m.told[x]) bad("never told", x);
        came_late += m.heard[x] == 2;
        untold += m.heard[x] == 2 && !m.told[x];
    }
    for (uint32_t i = 1; i < c->acked_len; i++) if (c->acked[i].lo <= c->acked[i - 1].hi + 1) bad("order", i);
    free(c->acked); free(c);
}

int main(int argc, char **argv) {
    long runs = argc > 1 ? atol(argv[1]) : 3000;
    state = argc > 2 ? strtoull(argv[2], NULL, 10) : 88172645463325252ull;
    numbers(); lengths(); collect();
    while (runs-- > 0) connection();
    printf("ok kept %ld dropped %ld whole %ld rewritten %ld nothing %ld, came late %ld, of them untold %ld, read again %ld\n",
           kept, dropped, whole, rewritten, nothing, came_late, untold, again);
}
