/* A plugin for qemu-aarch64 that hashes where a program goes and which addresses it touches, from `kem_on` to `kem_off`. Equal
   hashes for different secrets say that neither depended on them. Arguments, all addresses: on=, off=, and pairs of skip= and back=, for
   the sampling of the matrix from a public seed, which may differ. See check.py arm. */
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <qemu-plugin.h>

QEMU_PLUGIN_EXPORT int qemu_plugin_version = QEMU_PLUGIN_VERSION;

static uint64_t on, off, skip[16], back[16], hash = 14695981039346656037u, count;
static int skips, backs, live, away;

static void mix(uint64_t x) { hash = (hash ^ x) * 1099511628211u; hash ^= hash >> 29; }

static void step(unsigned cpu, void *at) {
    uint64_t pc = (uint64_t) (uintptr_t) at;
    if (pc == on) live = 1;
    if (pc == off) live = 0;
    for (int i = 0; i < backs; i++) if (pc == back[i]) away = 0;
    for (int i = 0; i < skips; i++) if (pc == skip[i]) away = 1;
    if (live && !away) { mix(pc); count++; }
}

static void touch(unsigned cpu, qemu_plugin_meminfo_t info, uint64_t address, void *at) { if (live && !away) mix(address); }

static void translated(qemu_plugin_id_t id, struct qemu_plugin_tb *tb) {
    for (size_t i = 0; i < qemu_plugin_tb_n_insns(tb); i++) {
        struct qemu_plugin_insn *insn = qemu_plugin_tb_get_insn(tb, i);
        void *at = (void *) (uintptr_t) qemu_plugin_insn_vaddr(insn);
        qemu_plugin_register_vcpu_insn_exec_cb(insn, step, QEMU_PLUGIN_CB_NO_REGS, at);
        qemu_plugin_register_vcpu_mem_cb(insn, touch, QEMU_PLUGIN_CB_NO_REGS, QEMU_PLUGIN_MEM_RW, at);
    }
}

static void finished(qemu_plugin_id_t id, void *data) { fprintf(stderr, "trace %016" PRIx64 " %" PRIu64 "\n", hash, count); }

QEMU_PLUGIN_EXPORT int qemu_plugin_install(qemu_plugin_id_t id, const qemu_info_t *info, int argc, char **argv) {
    for (int i = 0; i < argc; i++) {
        char *value = strchr(argv[i], '=') + 1;
        uint64_t n = strtoull(value, NULL, 0);
        if (!strncmp(argv[i], "on=", 3)) on = n;
        else if (!strncmp(argv[i], "off=", 4)) off = n;
        else if (!strncmp(argv[i], "skip=", 5)) skip[skips++] = n;
        else if (!strncmp(argv[i], "back=", 5)) back[backs++] = n;
    }
    qemu_plugin_register_vcpu_tb_trans_cb(id, translated);
    qemu_plugin_register_atexit_cb(id, finished, NULL);
    return 0;
}
