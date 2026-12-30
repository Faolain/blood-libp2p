/* What the C library's allocator knows about itself. Only glibc tells; elsewhere all is 0. */
#include <stddef.h>
#include <stdint.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif

/* out[0]: bytes handed out, those in Blood's own small caches included. out[1]: bytes taken from the system.
   out[2]: free bytes in between. */
void p2p_soak_heap(uint64_t *out, size_t n) {
    for (size_t i = 0; i < n; i++) out[i] = 0;
#if defined(__GLIBC__) && (__GLIBC__ > 2 || __GLIBC_MINOR__ >= 33)
    if (n < 3) return;
    struct mallinfo2 m = mallinfo2();
    out[0] = m.uordblks + m.hblkhd;
    out[1] = m.arena + m.hblkhd;
    out[2] = m.fordblks;
#endif
}

void p2p_soak_trim(void) {
#ifdef __GLIBC__
    malloc_trim(0);
#endif
}
