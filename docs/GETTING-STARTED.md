# Getting started

For people who know some Blood and want a program of theirs to talk libp2p. The programs shown here are whole, and live in
[`pkg/examples`](../pkg/examples), one file each. The automatic tests build them and run them against each other.

Two warnings first. Version 0.1.1 is a preview, and the API can change from one version to the next: stay on its tag, `v0.1.1`, until you want
to move. And the cryptography underneath, Blood's and ours, has not been audited.

## Installing

You need Blood, Clang 16 or later, and for QUIC, WebTransport and WebRTC the libraries ngtcp2 and OpenSSL 4.
[Without those three](#without-native-libraries) you can skip the libraries.

**macOS 15 or later on Apple silicon**, with [Homebrew](https://brew.sh):

```sh
xcode-select --install          # Clang, unless you have it
brew install libngtcp2 openssl@4
curl -fsSLO https://raw.githubusercontent.com/anomalyco/blood/HEAD/tools/install/install.sh
sh install.sh --version 0.0.28  # have a look at it first
export PATH="$HOME/.blood/bin:$PATH"
```

**Ubuntu 24.04 on x86-64**, whose own OpenSSL is too old, so a script of this repository builds both libraries into `/usr/local`,
which takes a few minutes:

```sh
sudo apt-get update && sudo apt-get install -y clang curl git build-essential
git clone --branch v0.1.1 URL blood-libp2p && cd blood-libp2p
interop/setup/blood             # Blood, in ~/.blood
interop/setup/native            # asks for sudo
export PATH="$HOME/.blood/bin:$PATH"
```

`URL` is the address of this repository. In a clone of it, this makes sure that everything is there:

```sh
blood pkg lock
blood run p2p.examples.node.main -- node.key /ip4/127.0.0.1/tcp/4001 /ip4/127.0.0.1/udp/4001/quic-v1
```

The first build takes a minute or so. Then the program prints two addresses, and waits. On macOS the linker warns that the libraries were
built for a newer version, which does no harm.

## In a workspace of your own

**With a clone beside your package.** This is the easy way today. Put this repository into your workspace, as a submodule for example,
and name its packages as members:

```
my-workspace/
  workspace.blood
  app/package.blood
  app/main.blood
  blood-libp2p/
```

```blood
Workspace {
    members: ["app", "blood-libp2p/pkg/*"]
    toolchain: "0.0.28"
}
```

```blood
Package {
    name: "app"
    entry: "app.main"
    ffi: Ffi { symbols: [] }
    deps: [
        Dep { name: "p2p.multi" }
        Dep { name: "p2p.peer", caps: [.Fs] }
        Dep { name: "p2p.swarm", caps: [.Clock, .Fs, .Net, .Random], allow_ffi: true }
        Dep { name: "p2p.engines", caps: [.Clock, .Fs, .Net, .Random], allow_ffi: true }
    ]
}
```

The empty `ffi` looks odd but is needed: your `main` provides native code of others. `p2p.gossipsub`, `p2p.kad`, `p2p.proto` and `p2p.http`
come in the same way as `p2p.peer`, when you use their types. Then run `blood pkg lock`, copy one of the examples, change its `namespace`,
and `blood run app.main`.

**As a Git dependency.** Give each `Dep` a `source`, all with the same commit:

```blood
Dep { name: "p2p.multi", source: .Git { url: "URL", rev: "COMMIT", path: "pkg/multi" } }
```

Blood lets packages from outside do nothing that you haven't granted, and here that also goes for what they depend on. `blood pkg lock`
prints the `grants` that are missing, about fifteen lines, to paste into your manifest. A repository that isn't public needs Git
credentials (`gh auth setup-git`).

### Without native libraries

`p2p.engines` is all that needs them. Leave it out of `deps`, and have `main` provide

```blood
provide { std.sys.Host, p2p.swarm.HostSockets, p2p.swarm.NoQuic } { .. }
```

Then the node has TCP, WebSocket and relays, and the program links nothing but the system's own library.

## The event loop

This is the one thing to understand before the examples.

**A node is a value that you own, and it lives only while you poll it.** There are no callbacks and no threads behind your back. Calls such as
`dial`, `ping`, `write` and `publish` queue work and return at once. `Node.poll` does it all: it sends and receives, keeps the timers, and comes back
with one `Event`, or with `.None` when the time you gave it is over.

```blood
n.dial(address)?
while true {
    match n.poll(.None)? {
        .Some(.Connected(c)) => n.ping(c.conn)?
        .Some(.Pong { rtt_ns, .. }) => ..
        _ => {}
    }
}
```

What follows from that:

- **Come back to `poll` quickly.** While you compute for a second, the node answers nobody for a second. Long work belongs in another thread.
- **An answer is an event, not a return value.** Other events come in between, also those of other peers. Compare the ID in the event with the one
  that the call returned, as `ask` in [`upper.blood`](../pkg/examples/upper.blood) does.
- **`poll` waits for the node's own sockets and nothing else.** If your program also has a keyboard, a signal or a channel to look at, give `poll`
  a short time limit and look in between, as [`chat.blood`](../pkg/examples/chat.blood) does.
- **Only what the node does by itself has a time limit**: connecting, agreeing on a protocol. How long an answer of your own protocol may take is yours to
  decide and to watch.
- **`write` may take less than you give it.** `Writable` says when to go on. Read every stream or reset it, since what nobody reads holds up the peer.
- **End with `Node.stop`**, or the others only notice after a while that you are gone.

Functions of yours that poll write `needs { p2p.swarm.NodeIo }`, which stands for all the services a node wants. `main` provides them:

```blood
provide { std.sys.Host, p2p.engines.HostLibraries, p2p.engines.QuicEngines } { .. }
```

Do that once, around the whole program, and never inside a loop: the engines keep their connections in there.

## The examples

All are run in a clone of this repository, as shown above. An address such as `/ip4/127.0.0.1/tcp/4001/p2p/12D3KooW…` says how to get to a peer and who has to be
there. Give it whole: without the ID at the end, the node takes anybody who answers. Port 0 stands for any free port.

### 1. A node with an identity: [`node.blood`](../pkg/examples/node.blood)

```sh
blood run p2p.examples.node.main -- node.key /ip4/0.0.0.0/tcp/4001 /ip4/0.0.0.0/udp/4001/quic-v1
```

The peer ID is made from the key, so whoever wants to be found again has to keep the key: the program writes it to a file that only you can read, and
takes it from there the next time. `0.0.0.0` listens on every network of this machine, and the node tells others the machine's real addresses. A firewall
may ask or refuse.

Two random seeds go into a node. The one of the key is secret and lasts, the other one is new for each start.

### 2. Ping: [`ping.blood`](../pkg/examples/ping.blood)

```sh
blood run p2p.examples.ping.main -- ADDRESS
```

`ADDRESS` is one that the first program has printed, or that of any libp2p peer. The rest of the loop is about what can go wrong: a dial can fail, a
connection can end, and an answer may never come. Every program needs these three arms.

Names in addresses work only because of `Config.dns_servers`. Without that, `/dns4/…` and `/dnsaddr/…` end in `Unresolved`.

### 3. A protocol of your own: [`upper.blood`](../pkg/examples/upper.blood)

```sh
blood run p2p.examples.upper.main -- serve /ip4/127.0.0.1/tcp/4001
blood run p2p.examples.upper.main -- ask ADDRESS "some words"
```

A protocol is a name and an agreement about the bytes. The server calls `handle` with the name, and gets a `StreamOpened` for every request. One stream
for each request is the custom in libp2p: streams cost next to nothing, and the end of the stream says that the request is whole.

Both sides guard themselves. Whoever writes a server must expect peers that send too much, too slowly or nothing at all, so each request has a
greatest length and a time after which it is reset. The client tells "doesn't speak this protocol" from "refused" and "too slow".

### 4. A chat over gossipsub: [`chat.blood`](../pkg/examples/chat.blood)

```sh
blood run p2p.examples.chat.main -- /ip4/127.0.0.1/tcp/0
blood run p2p.examples.chat.main -- /ip4/127.0.0.1/tcp/0 ADDRESS      # in a second window, and a third
```

Messages go to a topic, not to a peer, and those who are subscribed pass them on. So everybody hears everybody, although each is only connected to the
first. Messages are signed by their author, and the node drops those whose signature is wrong. What was said before you came is gone.

`Config.key` of gossipsub is ignored by a node, which uses its own.

### 5. Peers and records in a DHT: [`dht.blood`](../pkg/examples/dht.blood)

```sh
blood run p2p.examples.dht.main -- serve /ip4/127.0.0.1/tcp/4001
blood run p2p.examples.dht.main -- serve /ip4/127.0.0.1/tcp/4002 ADDRESS      # knows the first
blood run p2p.examples.dht.main -- put ADDRESS "some words"                   # prints the key
blood run p2p.examples.dht.main -- get ADDRESS_OF_THE_OTHER KEY
blood run p2p.examples.dht.main -- find ADDRESS PEER_ID_OF_THE_OTHER
```

A record has a key and a value, and lives on the peers whose IDs are nearest to the key. As anybody can store anything, a DHT needs a rule that tells
good records from bad: a `Validator`. Here the key is the hash of the value. Records whose namespace has no validator are refused.

A client can ask only once it knows a server, which is after `Identified`. This is a DHT of its own, under its own name. **For a public one, set the last argument of
`start_kad` to `false`**, and dial what it tells you with `dial_public`: otherwise strangers can have your node dial inside your network.

### 6. Behind a NAT: [`nat.blood`](../pkg/examples/nat.blood)

```sh
blood run p2p.examples.nat.main -- relay /ip4/0.0.0.0/udp/4001/quic-v1   # on a server that everybody can reach
blood run p2p.examples.nat.main -- wait ADDRESS                          # at home
blood run p2p.examples.nat.main -- call ADDRESS_THAT_WAIT_PRINTED        # in another home
```

A home router lets nobody in who wasn't called. So `wait` keeps a connection to the relay and takes a slot there (`reserve`), which gives it an address that leads
through the relay. `call` dials that. Now the two can talk, slowly and only for a while, since relays limit what they pass on. With `Config.hole_punching` on both sides they use that
connection to agree on a moment at which both dial. Each router then sees its own side calling, and lets the other in.

It works with most home routers, but not between two that take another port for every destination: these stay on the relay. A server whose public
address isn't its own, as with many cloud hosts, has to name it with `add_external`.

To see it on one machine, write `local` before `relay`, `wait` and `call`, and listen on `127.0.0.1`.

### 7. HTTP between peers: [`http.blood`](../pkg/examples/http.blood)

```sh
blood run p2p.examples.http.main -- serve /ip4/127.0.0.1/tcp/4001
blood run p2p.examples.http.main -- get ADDRESS /guide/hello/1.0.0/you
```

Instead of a format of your own, a request can be HTTP. It needs neither certificate nor host name, and the server knows for certain which peer is asking.

### 8. Files: [`share.blood`](../pkg/examples/share.blood)

```sh
blood run p2p.examples.share.main -- serve /ip4/127.0.0.1/tcp/4001 FILE...      # prints a ticket for each file
blood run p2p.examples.share.main -- get ADDRESS TICKET NEW_FILE
```

The first example whose data doesn't fit into a stream at once. `write` answers how much it took, and `Writable` says when there is room for more, so a file of any
size goes out with only a piece of it in memory. The ticket is the file's hash and size: whoever fetches it checks both, and a file that is wrong or incomplete
never gets its name. Anybody who has a ticket and the address can fetch the file.

### 9. From a web page

The [browser module](../web/README.md#ping) runs the same node in a web page, and has an example that pings a native one. A page can't open TCP
connections, so the native node has to listen on something that browsers have: `/ip4/…/tcp/4001/ws` for trying it on your own machine, and `/tls/ws`, WebTransport
or WebRTC Direct for others.

## What is off until you ask for it

A plain node connects, says who it is (identify) and answers pings. The rest costs something or tells others something, so it waits for a call. The links lead to
what it means to turn each on.

| For | Do this |
|---|---|
| Pubsub | `start_gossip`, then `subscribe` |
| Topics with settings of their own, a topic filter, defence against floods, relays without a subscription | the [finer controls](../pkg/gossipsub/README.md#finer-controls) of gossipsub |
| gossipsub 1.3 | add `.V13` to `versions` in its `Config`, or set `partial` for [partial messages](../pkg/swarm/README.md#pubsub), which adds it |
| DHT | [`start_kad`](../pkg/swarm/README.md#dht), and `server: false` in its `Config` for a client |
| A second DHT for the local network | [`start_lan_kad`](../pkg/swarm/README.md#a-second-dht-for-the-local-network) |
| Peers, records and announcements that survive a restart | [`p2p.keep`](../pkg/keep/README.md), as in [`state.blood`](../pkg/examples/state.blood) |
| Peers on the local network | [`start_mdns`](../pkg/swarm/README.md#peers-on-the-local-network) |
| Rendezvous | [`register_at` and `search_at`](../pkg/swarm/README.md#rendezvous), and `serve_rendezvous` for the point where peers meet |
| Fetch | [`fetch`](../pkg/swarm/README.md#fetch) to ask, `serve_fetch` to answer |
| HTTP | [`start_http`](../pkg/swarm/README.md#http), then `http_ask` or `http_serve` |
| A web certificate, by AutoTLS | [`start_autotls`](../pkg/swarm/README.md#a-certificate-from-autotls), with `Config.web_roots`. Your peer ID goes on public record |
| Datagrams | [`Config.datagrams`](../pkg/swarm/README.md#datagrams), on both sides |
| Speed on lines that lose packets | [`Config.quic_congestion`](../pkg/swarm/README.md#lines-that-lose-packets-cubic-or-bbr), for QUIC. Not fair to others on a busy line |
| Metrics for Prometheus | [`serve_metrics`](../pkg/metrics/README.md#what-a-node-tells), as in [`watched.blood`](../pkg/examples/watched.blood) |
| Being a relay | [`serve_relay`](../pkg/swarm/README.md#relays) |
| Hole punching | [`Config.hole_punching`](../pkg/swarm/README.md#behind-a-nat), on both sides |
| Finding out whether others can reach you | [`check_reach`](../pkg/swarm/README.md#behind-a-nat), and `serve_autonat` to tell others |
| Opening a port on the home router | [`Config.port_mapping`](../pkg/swarm/README.md#behind-a-nat) |
| WebRTC calls between two that can't be reached | [`Config.webrtc`](../pkg/swarm/README.md#webrtc) |
| Dialing `/wss` | [`Config.web_roots`](../pkg/swarm/README.md#websockets-over-tls) |
| WebTransport with your own web certificate | [`serve_webtransport`](../pkg/swarm/README.md#webtransport). go, js and web pages can't dial it |
| Names in addresses | [`Config.dns_servers`](../pkg/swarm/README.md#names) |
| Keeping peers and addresses out, or all others | [`block`, `allow` and `allow_only`](../pkg/swarm/README.md#who-may-connect) |
| Keeping connections to those who matter | [`protect`, `tag`, `trim_at` and `keep`](../pkg/swarm/README.md#whom-to-keep) |
| A private network | [`Config.psk`](../pkg/swarm/README.md#private-networks) |

## When something doesn't work

| You see | Because |
|---|---|
| `Unresolved` | No `Config.dns_servers`, or no such name |
| `Unsupported` | Nothing here can dial that kind of address: QUIC with `NoQuic`, for example, or with a private network's key |
| `NoRoots` | A `/wss` address, or one with `/webtransport` and no `/certhash`, and no `Config.web_roots` |
| `NotPublic` | The address came from others and is a private one: see `dial_public` |
| `Blocked` | [`block`, `allow_only`](../pkg/swarm/README.md#who-may-connect) or the application's own answer forbids it |
| `Oneself` | You dialed your own node |
| Nothing at all | Is the program polling? |
| `libngtcp2.so.16` not found, on Linux | `sudo ldconfig` |

## Reading on

- [`pkg/swarm`](../pkg/swarm/README.md): everything a node does, its limits, and what is missing. `blood map --sig --docs 'p2p.swarm.Node.*'` lists the calls.
- [`pkg/peerd`](../pkg/peerd/README.md): one program that uses nearly all of it, with signals and a clean end.
- [Where we differ from the spec or from others](DEVIATIONS.md).
