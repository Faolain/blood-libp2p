/* Marks the secrets as undefined and calls ML-KEM. Memcheck then reports each branch and each address that depends on them.
   Usage: taint keygen | encaps | decaps | control. `control` branches on a secret on purpose, to show that it would be seen. */
#include <stdio.h>
#include <string.h>
#include <valgrind/memcheck.h>
#include "kem.h"

#define B(x) x, sizeof x
static uint8_t ek[1184], dk[2400], ct[1088], ss[32], seed[64], m[32];

static int check(const char *what, int32_t code) {
    if (code || blood_last_trap_code()) printf("%s failed: %d, trap %d\n", what, code, blood_last_trap_code());
    return code != 0;
}

int main(int argc, char **argv) {
    const char *job = argc > 1 ? argv[1] : "";
    int bad = 0;
    for (int i = 0; i < 64; i++) seed[i] = (uint8_t)(i * 7 + 3);
    for (int i = 0; i < 32; i++) m[i] = (uint8_t)(i * 5 + 1);
    if (!strcmp(job, "keygen")) {
        VALGRIND_MAKE_MEM_UNDEFINED(seed, sizeof seed);
        kem_keygen(B(seed), B(ek), B(dk));
        return 0;
    }
    bad |= check("keygen", kem_keygen(B(seed), B(ek), B(dk)));
    if (!strcmp(job, "encaps")) VALGRIND_MAKE_MEM_UNDEFINED(m, sizeof m);
    int32_t code = kem_encaps(B(ek), B(m), B(ct), B(ss));
    if (!strcmp(job, "encaps")) return 0;
    bad |= check("encaps", code);
    if (!strcmp(job, "decaps")) {
        VALGRIND_MAKE_MEM_UNDEFINED(dk, 1152);      /* s */
        VALGRIND_MAKE_MEM_UNDEFINED(dk + 2368, 32); /* z */
        kem_decaps(B(dk), B(ct), B(ss));
        ct[5] ^= 1; /* and once refused */
        kem_decaps(B(dk), B(ct), B(ss));
    }
    if (!strcmp(job, "control")) {
        VALGRIND_MAKE_MEM_UNDEFINED(m, sizeof m);
        if (m[3] == 9) puts("nine");
    }
    return bad;
}
