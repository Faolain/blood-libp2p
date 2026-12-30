# p2p.httpauth

Proves over HTTP which peer one is, and has the other side prove it too (`specs/http/peer-id-auth.md`, scheme `libp2p-PeerID`). No sockets,
clock or randomness of its own: whoever calls gives it the time and fresh random bytes.

| File | Contents |
|---|---|
| `wire.blood` | Headers of the scheme, and the bytes that are signed |
| `client.blood` | `Client`: `hello`, `answer`, `finish`, and then `server()` and `token()`. AutoTLS and `p2p.http` log in with it |
| `server.blood` | `Server.check` judges the `Authorization` of a request |

- The client goes first, so that the server has proven itself before it gets a signature or a body. A server that insists on going first
  proves itself last, and until then nothing that it says counts.
- The server keeps nothing between requests. Its challenge and its token travel with the client under an HMAC, each with the host name, the time and its own
  purpose. A challenge is good for five minutes, a token for as long as the server is told, and both only for the host name they were made for.
- **The caller has to check the host name** before `Server.check`. `p2p.http.Site` does that.
- A token is as good as a password to whoever sees it, so this is for TLS and libp2p connections only.

The spec's test vectors are in the tests, except for its opaque and token fields: those are go's own format, which only the server that made them reads.
