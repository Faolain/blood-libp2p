# Speed

Measured on 29 December 2026 with Blood 0.0.25 against go-libp2p 0.55.0, rust-libp2p 0.57.1 and js-libp2p 3.6.2. Each implementation talks to itself over loopback, with two CPUs
a side; medians of 5 rounds, and of 15 for connections over TLS and QUIC.

The connections a second under TCP TLS are from before the post-quantum key exchange, which slows them: see [below](#what-the-post-quantum-key-exchange-costs).

**Read them with care.** They come from one shared virtual machine, whose neighbours took up to 17% of the CPU at times, so a few percent mean nothing. Nothing here was
measured over a real network card. `interop/bench` repeats them.

| TCP Noise | Blood | go | rust | js |
|---|---|---|---|---|
| upload, 1 stream, MB/s | 1,731 | 1,114 | 1,037 | 512 |
| upload, 8 streams, MB/s | 1,572 | 1,533 | 1,073 | 528 |
| download, 1 stream, MB/s | 1,609 | 1,173 | 1,028 | 597 |
| download, 8 streams, MB/s | 1,956 | 1,434 | 1,034 | 550 |
| connections a second | 2,527 | 785 | 1,116 | 285 |
| pings a second | 54,266 | 21,252 | 31,393 | 14,829 |
| streams a second | 96,668 | 11,491 | 10,574 | 5,912 |
| requests of 1 KB a second | 75,698 | 9,614 | 9,206 | 4,160 |
| gossip messages a second | 24,552 | 10,800 | 18,624 | 5,235 |

| TCP TLS | Blood | go | rust | js |
|---|---|---|---|---|
| upload, 1 stream, MB/s | 1,965 | 1,105 | 896 | 565 |
| upload, 8 streams, MB/s | 2,125 | 1,212 | 807 | 566 |
| download, 1 stream, MB/s | 2,042 | 1,088 | 859 | 588 |
| download, 8 streams, MB/s | 2,018 | 1,189 | 962 | 558 |
| connections a second | 1,657 | 792 | 1,209 resuming sessions, 693 without [¹](#footnotes) | 111 |
| pings a second | 44,181 | 22,630 | 23,828 | 7,314 |
| streams a second | 94,550 | 12,407 | 10,410 | 4,810 |
| requests of 1 KB a second | 97,475 | 11,224 | 8,241 | 5,100 |
| gossip messages a second | 24,837 | 10,871 | 19,117 | 3,349 |

| WebSocket Noise | Blood | go | rust | js |
|---|---|---|---|---|
| upload, 1 stream, MB/s | 1,443 | 394 | 490 | 233 |
| upload, 8 streams, MB/s | 1,454 | 400 | 498 | 213 |
| download, 1 stream, MB/s | 1,661 | 1,050 | 780 | 396 |
| download, 8 streams, MB/s | 1,595 | 1,166 | 832 | 379 |
| connections a second | 2,489 | 759 | 1,020 | 214 |
| pings a second | 42,590 | 22,888 | 23,038 | 11,108 |
| streams a second | 145,194 | 13,771 | 10,417 | 4,151 |
| requests of 1 KB a second | 82,863 | 11,031 | 7,466 | 3,586 |
| gossip messages a second | 28,596 | 11,316 | 19,177 | 5,699 |

| QUIC | Blood | go | rust | js |
|---|---|---|---|---|
| upload, 1 stream, MB/s | 1,008 | 571 | 504 | 163 |
| upload, 8 streams, MB/s | 1,077 | 596 | 525 | 189 |
| download, 1 stream, MB/s | 1,113 | 567 | 482 | 165 |
| download, 8 streams, MB/s | 1,191 | 542 | 485 | 212 |
| connections a second | 715 | 663 | 1,053 resuming sessions, 764 without [¹](#footnotes) | 579 |
| pings a second | 35,803 | 12,933 | fails | 10,501 |
| streams a second | 92,450 | 14,661 | 11,297 | 3,823 |
| requests of 1 KB a second | 66,760 | 12,047 | 11,597 | 3,195 |
| gossip messages a second | 22,698 | 9,197 | 14,376 | 4,125 |

## Opening connections

Blood leads everywhere but in opening connections: over QUIC it is level with go and behind rust, and over TCP with TLS it is ahead of go and level with rust.

rust-libp2p resumes the TLS session when it dials a rust peer again, which leaves out certificates and signatures. go and Blood do the whole handshake each time, so the
job compares unequal work; the tables have rust without resumption too.

Blood doesn't resume sessions, on purpose for now: [the footnote](#footnotes) says why.

## What the post-quantum key exchange costs

Since 30 December 2026 our TLS over TCP agrees on a key with ML-KEM-768 as well as X25519, so that somebody who records a connection now can't read it with a quantum
computer later. That takes work from both sides, once for each connection. The same source with and without it, next to go and rust, medians of 15 rounds with the
middle half of the runs:

| Opening connections, TCP TLS | Connections a second | CPU for each, dialer and listener | Handshake |
|---|---|---|---|
| Blood without it | 1,370 (1,191 to 1,444) | 0.40 + 0.40 ms | whole, each time |
| Blood with it, the default | 976 (897 to 1,051), 29% fewer | 0.57 + 0.52 ms | whole, each time |
| go | 689 (614 to 749) | 1.20 + 0.95 ms | whole, each time |
| rust | 966 (891 to 1,187) | 0.82 + 0.75 ms | shortened: it resumes the session [¹](#footnotes) |

What is open already is as fast as before, as the key exchange is over by then. TCP Noise and WebSocket Noise don't have it unless you
ask for the draft, and nothing changed for QUIC. The machine was slower than the one of the tables above, so compare only within a table.

## Blood 0.0.28 against 0.0.25

The same source built with both, by turns, 8 rounds, and 15 for connections over TLS:

| | Blood 0.0.25 | Blood 0.0.28 | Difference |
|---|---|---|---|
| connections a second, TCP TLS | 910 | 976 | within the spread |
| connections a second, QUIC | 515 | 509 | within the spread |
| upload, 1 stream, TCP Noise, MB/s | 826 | 1,033 | 25% faster |
| download, 8 streams, TCP Noise, MB/s | 1,148 | 1,035 | within the spread |
| requests of 1 KB a second, TCP Noise | 57,987 | 52,776 | 9% slower |
| upload, 1 stream, QUIC, MB/s | 614 | 612 | none |
| download, 8 streams, QUIC, MB/s | 590 | 597 | none |
| requests of 1 KB a second, QUIC | 43,098 | 43,536 | none |

## Where Blood isn't ahead

- **Several CPUs.** A node is one loop, and [threads](../pkg/swarm/README.md), off by default, take work off it. With a server on 4 CPUs it is about level with go and rust over TCP. QUIC downloads
  to go's clients are level with go and behind rust.
- **Random loss on QUIC.** From 0.5% loss up, transfers are 10 to 20% slower than go's. Blood keeps to RFC 9438's growth after a loss.
- **Pings over TCP** with one CPU a side are close to rust's and go's.

## Calls that change networks

A WebRTC call between two of our pages goes on when a phone switches between Wi-Fi and mobile data. On an Android phone with Chrome 159 (31 December 2026) it was
silent for 4 to 9 s each time, in 21 of 22 changes; once it was lost and dialed anew. [Where that time goes](DEVIATIONS.md) is in the list of deviations.²

## Footnotes

**¹ Resuming sessions.** rust-libp2p does it when it dials a rust peer again, Blood and go don't.

**Why not:**
- **It rarely helps.** Resuming only speeds up dialing a peer you've connected to before. Keeping that connection open and reusing it is faster still.
- **It adds a security risk.** A resumed connection skips the certificates, so a mistake in that code could let in the wrong peer.
- **It can hurt privacy.** If a session ticket is used twice, someone watching the network can recognise the peer.
- **Nobody needs it.** go, rust and js all connect to us without it.

**What we'd gain:** in our earlier QUIC experiment, a prototype went from 886 to 1,239 connections a second. That version left out safety checks, so a finished one would probably gain less.

I'd reconsider if an app often reconnects to the same peers, such as phones that keep losing their connection. It would be off by default and get its own security review.

Rust's 966 in the post-quantum table is with resuming. I didn't measure it without resuming this time. In the older TLS table, turning it off took rust from 1,209 to 693 connections a second, so we'd probably be ahead of rust when both do the whole handshake.

**² Reconnecting without the 1 s wait: tried and taken back.** The side that was called waits 1 s before it reconnects, to leave the first try to the caller. Commit d05d952 dropped that wait when
this side had changed networks itself.

| | With the wait | Without |
|---|---|---|
| Between two pages in Chrome, on test machines | 1.0 to 1.1 s | 0.1 to 0.2 s |
| From a native node to a page, on test machines | 1.7 s | 0.3 to 0.5 s |
| Phone, silence after a change to Wi-Fi | 7.3 s (8 changes) | 8.8 s (13 changes) |
| Phone, silence after a change to mobile data | 4.9 s (6 changes) | 4.6 s (10 changes) |

- **Slower on the real phone:** Chrome held on to the old path for longer when we reconnected sooner. We don't know why.
- **A small pause:** if a change is reported while the old connection still works, a call from a native node sometimes paused for about 0.3 s. That happened in 5 of 12 runs, and in none of 7 before.
