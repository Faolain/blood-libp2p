/* relay LISTENPORT DESTPORT DELAY_US JITTER_US LOSS_PPM BURST SEED [RATE_KBYTES QUEUE_PKTS]
 * One UDP client on 127.0.0.1. Datagram n of a direction is lost or not by (seed, direction, n) alone, so every sender
 * meets the same pattern. BURST 1: single losses; more: runs of that mean length, with the same share lost.
 * The first 12 datagrams of a direction are never lost. JITTER is a delay between 0 and that for each datagram by itself, so they
 * overtake one another. With ORDER=1 in the environment none does: it waits for those before it. SIGTERM: counts to stderr. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
typedef struct { uint64_t at, seq; int dir, len; uint8_t b[1600]; } P;
static P **h; static size_t hn, hc; static uint64_t seq;
static uint64_t cnt[2], lost[2], over[2], bytes[2];
static int less(P *a, P *b) { return a->at < b->at || (a->at == b->at && a->seq < b->seq); }
static void push(P *p) { if (hn == hc) h = realloc(h, (hc = hc ? 2 * hc : 1024) * sizeof *h); size_t i = hn++; while (i && less(p, h[(i-1)/2])) { h[i] = h[(i-1)/2]; i = (i-1)/2; } h[i] = p; }
static P *pop(void) { P *r = h[0], *l = h[--hn]; size_t i = 0; for (;;) { size_t c = 2*i+1; if (c >= hn) break; if (c+1 < hn && less(h[c+1], h[c])) c++; if (!less(h[c], l)) break; h[i] = h[c]; i = c; } h[i] = l; return r; }
static uint64_t now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (uint64_t)t.tv_sec * 1000000000ull + (uint64_t)t.tv_nsec; }
static uint64_t mix(uint64_t x) { x += 0x9e3779b97f4a7c15ull; x = (x ^ x >> 30) * 0xbf58476d1ce4e5b9ull; x = (x ^ x >> 27) * 0x94d049bb133111ebull; return x ^ x >> 31; }
static double u(uint64_t s, int d, uint64_t n, int k) { return (double)(mix(mix(s * 8 + (uint64_t)d * 4 + (uint64_t)k) ^ n) >> 11) / 9007199254740992.0; }
static void done(int s) { (void)s; dprintf(2, "to_dest sent %lu lost %lu over %lu bytes %lu to_client sent %lu lost %lu over %lu\n", cnt[0], lost[0], over[0], bytes[0], cnt[1], lost[1], over[1]); _exit(0); }
int main(int c, char **v) {
  if (c < 8) return 2; signal(SIGTERM, done); signal(SIGINT, done); prctl(PR_SET_TIMERSLACK, 1000);
  uint64_t delay = strtoull(v[3],0,10)*1000, jit = strtoull(v[4],0,10)*1000, seed = strtoull(v[7],0,10); double p = atof(v[5])/1e6, burst = atof(v[6]);
  double rate = c > 8 ? atof(v[8]) * 1000 / 1e9 : 0; uint64_t queue = c > 9 ? strtoull(v[9],0,10) : 0, free_at[2] = {0,0}; int bad[2] = {0,0};
  int order = getenv("ORDER") != NULL; uint64_t last[2] = {0,0};
  int s[2]; struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)}, cl = {0}; int big = 1<<26;
  for (int i = 0; i < 2; i++) { s[i] = socket(AF_INET, SOCK_DGRAM|SOCK_NONBLOCK, 0); setsockopt(s[i], SOL_SOCKET, SO_RCVBUFFORCE, &big, 4); setsockopt(s[i], SOL_SOCKET, SO_RCVBUF, &big, 4); a.sin_port = i ? 0 : htons((uint16_t)atoi(v[1])); if (bind(s[i], (void *)&a, sizeof a)) { perror("bind"); return 1; } }
  a.sin_port = htons((uint16_t)atoi(v[2])); connect(s[1], (void *)&a, sizeof a);
  for (;;) {
    uint64_t t = now(); while (hn && h[0]->at <= t) { P *q = pop(); if (q->dir) sendto(s[0], q->b, (size_t)q->len, 0, (void *)&cl, sizeof cl); else send(s[1], q->b, (size_t)q->len, 0); free(q); }
    struct pollfd f[2] = {{s[0],POLLIN,0},{s[1],POLLIN,0}}; struct timespec w, *wp = NULL; if (hn) { t = now(); uint64_t d = h[0]->at > t ? h[0]->at - t : 0; w.tv_sec = (time_t)(d/1000000000); w.tv_nsec = (long)(d%1000000000); wp = &w; }
    ppoll(f, 2, wp, NULL);
    for (int d = 0; d < 2; d++) for (int k = 0; k < 64; k++) {
      P *q = malloc(sizeof *q); socklen_t sl = sizeof cl; ssize_t n = d ? recv(s[1], q->b, sizeof q->b, 0) : recvfrom(s[0], q->b, sizeof q->b, 0, (void *)&cl, &sl);
      if (n <= 0) { free(q); break; } t = now(); uint64_t i = cnt[d]++; bytes[d] += (uint64_t)n;
      int drop; if (burst <= 1) drop = u(seed,d,i,0) < p; else { double r = 1/burst, g = p*r/(1-p); bad[d] = bad[d] ? u(seed,d,i,1) >= r : u(seed,d,i,1) < g; drop = bad[d]; }
      if (i < 12) drop = 0; if (drop) { lost[d]++; free(q); continue; }
      uint64_t at = t; if (rate > 0) { if (free_at[d] < t) free_at[d] = t; double per = 1400/rate; if ((double)(free_at[d]-t) > per*(double)queue) { over[d]++; free(q); continue; } free_at[d] += (uint64_t)((double)n/rate); at = free_at[d]; }
      q->at = at + delay + (jit ? (uint64_t)(u(seed,d,i,2)*(double)jit) : 0); if (order) { if (q->at < last[d]) q->at = last[d]; last[d] = q->at; } q->seq = seq++; q->dir = d; q->len = (int)n; push(q);
    }
  }
}
