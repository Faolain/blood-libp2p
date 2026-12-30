# Web certificates from a broker and an authority of our own

A real ACME authority (Pebble) and a real AutoTLS broker (p2p-forge) with its DNS, in a network namespace without a way out, so that
nothing here can reach `libp2p.direct` or Let's Encrypt. Blood, go (p2p-forge's client) and js (`@ipshipyard/libp2p-auto-tls`)
get certificates from the same two servers. Runs as root in the VM.

- `build` fetches and builds the programs. Copy Blood's peer to `AT_HOME/bin/peerd`.
- `python3 trials.py [TRIAL...]` runs the trials and prints what happened. `AT_LAB` names the namespace, so that several can run side by side.
  - `obtain`: each client gets a certificate, and Blood, go, js, rust and Chrome dial each over secure WebSocket: with the address as told, in both
    forms, by a name the certificate isn't for, and trusting another authority. Lines with `WRONG` are failures.
  - `renew`: certificates that last 150 seconds, for six minutes, with an open connection to each node.
  - `faults`: an authority or broker that answers with errors, rubbish, redirects, no end, silence or half an answer, has a stranger's certificate or isn't there.
  - `down`: broker and authority away, and back, and an authority that is away until the certificate has run out.
  - `restart`: with and without what was saved, and nodes that nobody can reach.
- `lab.py` sets all of it up. `front.py` stands before both servers with TLS and spoils answers on request.

The dialers for go, js and rust are small programs that dial an address, check the certificate against one authority and ping: `near` among
the [peers](../peers), which `interop/build` builds. `NEAR` names another folder with them. go and js as listeners take only a few connections a
second from one address, so the trials go slowly with them.
