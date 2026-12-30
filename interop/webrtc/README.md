# WebRTC trials

Test peers for `/webrtc-direct` on go-libp2p, rust-libp2p, js-libp2p in Node, and js-libp2p's browser build
in headless browsers. They run only in the VM, against `pkg/webrtc_peer`. The command line and the JSON lines
are those of [../README.md](../README.md), with three additions: `--do echo` and `--do slow-echo` (the answer
comes 2.5 s after the end of the question, over a half-closed stream), `--version 1|2` and `--every MS`.

```sh
export BLOOD_INTEROP_VM=<the VM>
interop/webrtc/send                 # copies and builds everything; `send blood` only our peer
interop/vm sh 580 'cd /srv/interop/webrtc && python3 peers/trial.py all go,js,rust'
interop/vm sh 60  'cd /srv/interop/webrtc && python3 peers/trial.py -6 blood rust --do ping'
interop/vm sh 580 'cd /srv/interop/webrtc && python3 peers/browser/trials.py chromium firefox webkit'
```

`browser/own.py` has the trials run in a browser that a person opens, such as Safari on a Mac. It takes our `peerd` and
the bundle built in the VM, and serves the page on loopback:

```sh
python3 interop/webrtc/browser/own.py PEERD BUNDLE                  # WebRTC Direct
KIND=calls python3 interop/webrtc/browser/own.py PEERD BUNDLE IP    # calls over a relay; IP is the machine's own
```

## Calls

`calls.py` tries `/webrtc`: Blood, js-libp2p in Node and the three browsers, each as the one who calls and the
one who is called, with the signaling over a real relay. `nat.py` does the same with both peers behind a NAT of
their own, in network namespaces named `rtcnat-*`, which it removes afterwards. It runs as root.

```sh
interop/vm sh 580 'cd /srv/interop/webrtc/peers && python3 calls.py'
boat exec "$BLOOD_INTEROP_VM" --timeout 590 -- bash -lc 'cd /srv/interop/webrtc/peers && sudo python3 nat.py'
```

`nat.py turn` has the calls go through two routers that take a new port for every destination, over coturn from
Ubuntu's archive (`apt-get install coturn`, with its service disabled). It runs only in the namespace in the middle. The script checks
that it is used there, and not between two ordinary routers, and that Blood gives back what it borrowed.

`turn_tcp.py` blocks UDP at both routers and has `peerd` call and be called by itself, Chrome and Firefox over coturn on TCP and
TLS (`calls`), with good and bad certificates (`certs`), with the server killed during a call (`kill`), and with large
transfers compared to UDP (`speed`). It needs `certutil` (`libnss3-tools`), and for TLS a coturn with TLS 1.3, which
Ubuntu 24.04's isn't. Its namespaces are named `tt-*`.

Build that coturn with CMake against the system's OpenSSL 3, headers included, and check with `ldd` that it loads only one
`libssl`. In our VM `./configure` takes OpenSSL 4 from `/usr/local` while `libevent_openssl` brings in 3, and such a server
crashes at the first TLS connection. `TURNSERVER` names the binary.

With a round trip of 20 ms, a call over TCP or TLS gets a fraction of what it gets over UDP. That is coturn's doing: it drops
what comes for a client on a stream once 32 KB wait (`BUFFEREVENT_MAX_UDP_TO_TCP_WRITE`), and with a larger limit there the
difference is mostly gone.

```sh
boat exec "$BLOOD_INTEROP_VM" --timeout 590 -- bash -lc 'cd /srv/interop/webrtc/peers && sudo TURNSERVER=/path/to/turnserver python3 turn_tcp.py certs'
```

`routers.py` has `peerd` call and punch holes (DCUtR) through every pair of four kinds of routers, from one that lets
everybody in to one that takes a new port for every destination. The relay is reached over TCP, WebSocket or QUIC, and
the caller has a slot there, only listens, or neither, with and without STUN. It first checks that the routers do what they
should. Its namespaces are named `rcN-*`, and the head of the file has the options.

```sh
boat exec "$BLOOD_INTEROP_VM" --timeout 590 -- bash -lc 'cd /srv/interop/webrtc/peers && sudo PEERD=/path/to/peerd WORKERS=16 python3 routers.py 3 "port-port quic"'
```

Of the 16 pairs of routers, these can be passed. Every case came out the same way each time (2026-12-26):

| Relay reached over | Call without STUN | Call with STUN | Hole punch |
|---|---|---|---|
| QUIC, by both | 13 | 13 | 11 |
| TCP, by both | none | 13 | 11 |
| WebSocket, by both | none | 13 | none |
| QUIC by the caller, TCP by the other | 4, if the caller's router lets everybody in | not tried | not tried |
| TCP by the caller, QUIC by the other | 4, if the other's router does | not tried | not tried |

The three pairs that no call passes are two `strict` routers, and `strict` with `port`: they need TURN. A call also passes `strict` with
`open` or `near` in either direction, a punch only if it is the caller's router that is strict.

`peerd` as one of a pair is our whole node, for example `ROUNDS=10 python3 calls.py chromium:peerd peerd:firefox`.

The relay is `pkg/peerd`, built as `/srv/interop/webrtc/bin/relay`. Our peer takes `--transport webrtc`, with
`--relay ADDR` to listen, `--stun IP:PORT`, `--turn USER:PASSWORD@IP:PORT`, `--private 1` to allow private addresses, and `--listen` for its
UDP address in either mode. go-libp2p and rust-libp2p don't have this transport.

## ICE restarts

`restart.py` has two bare endpoints call each other, without libp2p, and break the path while numbers flow both ways: Blood
(`--transport bare`) and `browser/bare.js`, a plain `RTCPeerConnection` in Chrome or Firefox. The script carries the signaling, so it can
hold it up or lose it. It says how long either side heard nothing. `nodes.py` does the same with two `peerd`, whose restarts go over a
relay, and with js-libp2p, which has none. The heads of both files list the cases and options.

```sh
boat exec "$BLOOD_INTEROP_VM" --timeout 590 -- bash -lc 'cd /srv/interop/webrtc/peers && sudo python3 restart.py moved,forgot blood:chrome'
boat exec "$BLOOD_INTEROP_VM" --timeout 590 -- bash -lc 'cd /srv/interop/webrtc/peers && sudo PEERD=/path/to/peerd python3 nodes.py all'
```

- **Restart at `disconnected`, not at `failed`**, if one side is Firefox: it closes every channel at `failed`.
- **Firefox stays with the first path that it was told to use** until a restart. Chrome follows when we choose another.
- **A router in a lab needs a range of outside ports.** With a single one, a socket that comes back from another address gets none, as
  the one before still has it.

## Speed

`speed.py` measures one large upload, one large download and new connections one after another, for each peer with
itself and with go, with the harness and options of [`interop/bench`](../bench). Run it on a quiet machine:

```sh
interop/vm sh 580 'cd /srv/interop/webrtc && python3 peers/speed.py --check'
interop/vm sh 580 'cd /srv/interop/webrtc && python3 peers/speed.py --rounds 5 --name webrtc'
```

Blood is `peerd` there, the others are the peers of this folder. Dials that rust
fails don't count towards its rate, but the JSON has their number. `send` brings the harness along.

## Browsers

The browsers come from Playwright, once, as the user `peer`:

```sh
cd /srv/interop/webrtc/peers/browser
PLAYWRIGHT_BROWSERS_PATH=/srv/interop/webrtc/browsers npx playwright install chromium firefox webkit
```

Their libraries need root: `npx playwright install-deps chromium firefox webkit`. `chrome` as a browser name
is the VM's own Google Chrome.

- **Chromium runs twice**, also with the field trial `WebRTC-NoSdpMangleUfrag`, under which version 1 can't
  work. Version 0 leaves the choice to js-libp2p.
- **Firefox dials no loopback address**, so its listener gets the VM's own.
- The page and its bundle are served on loopback, for the length of a trial.
- rust-libp2p dials only from a listener's socket, so its peer listens in both modes.
- Versions are pinned by the lock files. `libp2p-webrtc` 0.10.0-alpha is the newest on crates.io.
