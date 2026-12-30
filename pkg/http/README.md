# p2p.http

HTTP/1.1 between peers (`specs/http`), without sockets or a clock of its own. `p2p.swarm` runs it on streams with `/http/1.1` and over HTTPS: see
"HTTP" in [its README](../swarm/README.md).

| File | Contents |
|---|---|
| `exchange.blood` | `Exchange`: one request and its answer, as client or server. What has come waits until somebody reads it, and what is written has a limit, so whoever is too fast has to wait |
| `site.blood` | `Site`: which protocol is served under which path, who may ask, the login, and the list at `/.well-known/libp2p/protocols` |
| `place.blood` | `Place`: a server and a path, from `multiaddr:/…/http-path/a%2Fb` or `https://name/a/b`, and where a `Location` leads |
| `http.blood` | `Limits`, faults, and the date |

## What a stranger can cost us

A head has at most 16 KiB and 100 headers and has to be there within 10 seconds, all of it, whatever its pace. A body has the limit of its `Mount`, 1 MiB by default,
and only 64 KiB of it are kept until the application reads on. An exchange ends after a minute in which nothing moves, and after ten minutes in any case
(`Limits`; a long download needs more). Whatever leaves a doubt about where a request ends is refused by [`p2p.h1`](../h1/README.md). One request goes on each stream or connection, so
there is no next one to smuggle something into.

## Who may ask

`Mount.who` is `Anyone` or `Peers`. For `Peers`, the peer at the other end of a libp2p stream is known, and no login is needed; if it logs in all the same, it has
to be the same peer. Over HTTPS the client has to log in (`p2p.httpauth`), under one of the names that the `Site` was given and no other.
A handler sees only the path below its own. `.` and `..` are resolved before that, and escapes that hide a `/` stay as they are.

## Not here

Keep-alive, `Upgrade`, HTTP/2, compression, caching, following redirects by itself, CORS for browsers, and handing on requests to other servers.
Trailers are read and dropped.
