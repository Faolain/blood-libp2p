# Rules for working here

The goal is a libp2p that works with go-libp2p, rust-libp2p and js-libp2p.

## The spec decides

The other implementations can have bugs of their own, so none of them is an oracle.

- Where the spec is clear and an implementation differs, follow the spec in what we send. Accept the difference from others only if that is safe, and never if it weakens
  authentication, bounds or the check of a signature.
- Where the spec is ambiguous, prefer what go and rust agree on. If they disagree, pick the safer choice that still works with both.
- A vector or a result from one implementation is evidence, not proof.
- Each case goes into [DEVIATIONS.md](docs/DEVIATIONS.md): what the spec says, what the others do, what we do and why, and whether it was observed in a run or only read.
- A security problem in another implementation is reported to that project in private, and not described here.

## Shape

Every protocol is a state machine without I/O. It never touches sockets, clocks or the system:

- Time is a parameter: `now_ns: u64` (monotonic), and `unix_s: u64` for the calendar.
- Randomness is a parameter: a `[u8; 32]` seed.
- Bytes come in as `mut rx: std.bytes.Bytes`. Take what was parsed and leave a partial tail. Bytes go out at the end of `mut tx: std.bytes.Bytes`.
- Decisions come out of `poll(mut self) -> Option<Event>`, never as callbacks.

One reactor in `p2p.swarm` has the sockets and timers.

**Whatever a peer sends is hostile.** Every length is bounded before memory is taken, every failure is a typed error, and no input may trap. Use checked arithmetic.
Maps with keys that a peer chooses are `std.SecureMap` or have a limit. Secrets and MACs are compared with the constant-time helpers of `std.crypto`.

## Dependencies

Only `std` and Anomaly's own packages (`source: .Blood`), and the native libraries that are there: ngtcp2, OpenSSL and libsecp256k1. Native code stays out of what
everything depends on (`multi`, `peer`, `mss`, `yamux`, `noise`, `tls`).

The peers under `interop/` bring in code from Go, crates.io and npm. Build and run them only in a virtual machine.

## Tests

- They are in `foo_tests.blood` beside `foo.blood`. Use the spec's vectors, and say where others came from.
- Add round trips, malformed input, and input split at every byte. Never weaken a test to make it pass.
- `tools/iso NAME test pkg/PACKAGE` tests a package in a clean copy; then `check` and `lint`.
- Say what passes, what wasn't tested, and what is missing. Each package has a short README with its gaps.

## Commits

[Conventional Commits](https://www.conventionalcommits.org), with the package as the scope: `feat(tls): ...`, `fix(kad): ...`, `docs: ...`. The same for the titles of pull requests.
