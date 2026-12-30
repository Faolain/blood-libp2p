# p2p.autotls

Gets a web certificate for `*.<peer ID in base 36>.libp2p.direct`, so that browsers can connect to a node over secure WebSocket, and
renews it: ACME (RFC 8555) with an authority such as Let's Encrypt, and a broker that puts the answer to the
authority's question into the DNS (AutoTLS, p2p-forge). A state machine without sockets, clock or randomness of its own.
`Node.start_autotls` of `p2p.swarm` runs it.

| File | Contents |
|---|---|
| `manager.blood` | `Manager`: the steps, their times, and what goes wrong |
| `acme.blood` | URLs, requests, and what the authority's documents say |
| `jose.blood` | Signed requests (JWS with ES256) |
| `certificate.blood` | The request for a certificate (PKCS #10), and `Certificate` |
| `names.blood` | The name of a peer and of an IP address, and the addresses that use it |
| `saved.blood` | `Saved`: account and certificate, to be kept between runs |

## Driving it

- The login at the broker is [`p2p.httpauth`](../httpauth/README.md).
- `Manager.new` takes the node's key and a random seed. Tell it by `set_reachable` where others have confirmed that this node can be reached.
  It asks nobody anything before that.
- For a `Fetch`, connect to the host with TLS, check the certificate for that name, send the request and pass on what comes back with
  `answered`; or call `unreached`. For an `Ask`, look up the TXT records and call `resolved`. Call `tick` at `deadline()`, and drain `poll()` after every call.
- `certificate()` is what a listener should show. `announced` turns the address of a listener into the one to tell others.
- Write down what `Save` brings where only this node can read it. Authorities allow few certificates a week for one name.

## How it goes about it

- The broker is asked first whether it is up, so that nothing is ordered in vain. Then: account, order, proof of our peer ID to the
  broker together with the answer for the DNS, a look whether the DNS has it, and only then the word to the authority. A wrong
  answer there costs an attempt, of which there are few.
- It renews when a third of the certificate's life is left, a little earlier by chance, so that nodes started together don't
  renew together. After a failure it waits 2 minutes, then twice as long each time, up to 6 hours, or as long as the server asks, up to a day.
- The old certificate stays until there is a new one or it runs out.
- Keys are P-256, a new one for each certificate. Browsers take no Ed25519.

## Security

Authority, broker and DNS are strangers:

- Everything goes over `https`, with the certificate checked. Links in the authority's answers have to stay at its own host
  and port, and redirects aren't followed.
- We send our challenge to the broker first, so that it proves its peer ID before it gets a signature or our addresses. If it insists on
  asking first, its proof comes last, and without one the answer doesn't count. What its ID should be isn't known: that is TLS's part.
- Answers have at most 64 KiB and a head of 16 KiB, a call takes at most a minute, and a proof at most three minutes. Lists are bounded.
- A certificate is taken only if it is for our name and our key, and good now.
- Keys have no text form, are wiped when they go, and never get into an event other than `Save`.

**A certificate is public for good**: its name, and with it the peer ID, is in the logs of all certificates. The broker learns our
addresses. So this is off unless it is turned on.

## Gaps

- No revocation, no accounts bound to one elsewhere (EAB), no renewal hints (RFC 9773), and no URLs with an IPv6 address.
- The bearer token that the broker gives isn't used again. The next renewal is two months away.
