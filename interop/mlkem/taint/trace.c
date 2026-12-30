/* Calls ML-KEM with the public values it always has and secrets made from a number: ../check.py arm compares the traces.
   Usage: trace keygen | encaps | decaps | control NUMBER */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "kem.h"

#define B(x) x, sizeof x
static uint8_t ek[1184], dk[2400], ct[1088], ss[32], seed[64], m[32];
static uint64_t state;

__attribute__((noinline)) void kem_on(void) { __asm__ volatile(""); }
__attribute__((noinline)) void kem_off(void) { __asm__ volatile(""); }
static uint8_t next(void) { state = state * 6364136223846793005u + 1442695040888963407u; return state >> 56; }

int main(int argc, char **argv) {
    const char *job = argv[1];
    int bad = 0;
    for (int i = 0; i < 64; i++) seed[i] = (uint8_t)(i * 7 + 3);
    kem_keygen(B(seed), B(ek), B(dk));
    state = strtoull(argv[2], NULL, 10) + 1;
    for (int i = 0; i < 32; i++) m[i] = next();
    if (!strcmp(job, "keygen")) {
        for (int i = 0; i < 64; i++) seed[i] = next();
        kem_on(); bad = kem_keygen(B(seed), B(ek), B(dk)); kem_off();
    } else if (!strcmp(job, "encaps")) {
        kem_on(); bad = kem_encaps(B(ek), B(m), B(ct), B(ss)); kem_off();
    } else if (!strcmp(job, "decaps")) {
        kem_encaps(B(ek), B(m), B(ct), B(ss));
        /* An even number has the right key, an odd one a key with another secret, whose public half stays: the ciphertext is refused. */
        if (state & 1) {
            for (int i = 0; i < 1152; i += 3) {
                unsigned a = (next() << 8 | next()) % 3329, b = (next() << 8 | next()) % 3329;
                dk[i] = a; dk[i + 1] = a >> 8 | b << 4; dk[i + 2] = b >> 4;
            }
            for (int i = 0; i < 32; i++) dk[2368 + i] = next();
        }
        kem_on(); bad = kem_decaps(B(dk), B(ct), B(ss)); kem_off();
    } else {
        kem_on(); if (m[3] & 1) ss[0] = m[ss[1]]; kem_off();
    }
    for (int i = 0; i < 32; i++) printf("%02x", ss[i]);
    printf(" %d\n", bad);
    return bad;
}
