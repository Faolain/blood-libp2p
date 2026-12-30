# p2p.web

Browser host for `p2p.swarm.Node`. See [build and use](../../web/README.md)
and [what was tested](../../docs/STATUS.md#browsers).

The exported `web_run` call owns one node. Binaryen suspends it only on
`web_wait`. Each resume consumes at most one 64 KiB command. Calls to
`web_result` copy out byte arrays before wasm memory can grow. Polling and
delivery of JS events run on separate turns of the call stack. No application
callback may reenter this node from an import.

`host.blood` adapts the clock, wall time, secure randomness, descriptors and
poll readiness. `session.blood` maps the swarm's Quic service to browser stream
and data channel handles. The browser owns HTTP/3, ICE, DTLS and SCTP.
`p2p.webrtc` shares the existing SDP and message codecs. The standalone Noise
and yamux adapters and key/address conversions use a second wasm instance per
module for synchronous calls. The link wrapper caps each linear memory at
256 MiB. This limit does not cover JS and browser queues.

`native_guard.c` is linked only for native builds of this browser package.
It aborts if a native test ever calls a browser import. Browser functionality
is exercised by wasm tests in `web/test`. The smoke fixture is a separate
package with deterministic, test-only keys.
