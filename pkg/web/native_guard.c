// Native blood test retains references from the exported wasm entry points.
// Only codecs are tested natively. Fail immediately if anything uses the host.
// This file is excluded from wasm builds.
#include <stdint.h>
#include <stdlib.h>

#define HOST(result, name, ...) _Noreturn result web_##name(__VA_ARGS__) { abort(); }
#define INPUT const uint8_t *, uint64_t
#define OUTPUT uint8_t *, uint64_t

HOST(uint32_t, setting, uint32_t)
HOST(int32_t, upgrade, uint64_t, uint32_t, INPUT, INPUT)
HOST(int32_t, gate, uint64_t, INPUT, INPUT)
HOST(int32_t, relayed, uint64_t, uint64_t, INPUT, INPUT)
HOST(uint32_t, wait, int32_t)
HOST(uint32_t, id, void)
HOST(uint32_t, input, OUTPUT)
HOST(uint64_t, now, void)
HOST(int64_t, wall, void)
HOST(int32_t, random, OUTPUT)
HOST(int32_t, open, INPUT)
HOST(int32_t, ready, int32_t)
HOST(int32_t, send, int32_t, INPUT)
HOST(int32_t, recv, int32_t, OUTPUT)
HOST(void, close, int32_t)
HOST(void, result, INPUT)

HOST(int32_t, sign, uint64_t, INPUT, OUTPUT)
HOST(int32_t, check, uint64_t, INPUT, INPUT, INPUT)
HOST(void, unask, uint64_t)
HOST(int32_t, descriptor, void)
HOST(uint64_t, session, uint64_t, INPUT, INPUT)
HOST(uint32_t, has_rtc, void)
HOST(uint64_t, direct, uint64_t, INPUT)
HOST(uint64_t, call, uint64_t, uint32_t)
HOST(void, signal, uint64_t, uint32_t, INPUT)
HOST(int32_t, control, uint64_t, OUTPUT)
HOST(int32_t, restart, uint64_t, uint32_t)
HOST(void, forgo, uint64_t)
HOST(int32_t, names, uint64_t, OUTPUT)
HOST(uint64_t, next, uint64_t)
HOST(void, hold, uint64_t, uint32_t)
HOST(void, credit, uint64_t, uint64_t)
HOST(uint64_t, stream, uint64_t)
HOST(int32_t, put, uint64_t, uint64_t, INPUT)
HOST(int32_t, take, uint64_t, uint64_t, OUTPUT)
HOST(void, finish, uint64_t, uint64_t, uint32_t)
HOST(void, hangup, uint64_t)
