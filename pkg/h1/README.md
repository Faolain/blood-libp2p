# p2p.h1

HTTP/1.1 as bytes, without sockets.

| File | Contents |
|---|---|
| `h1.blood` | `Reader`: the answer to the one request of a connection, with its body, as `p2p.portmap` and `p2p.autotls` ask for it. It bears with much, because routers do as they please |
| `head.blood` | Heads of requests and answers from strangers, for `p2p.http`: `take_request`, `take_answer`, and `put_head` to write them |
| `body.blood` | `Body`: a body by length, in chunks or up to the end, taken from the buffer only as somebody reads it |

`head.blood` and `body.blood` refuse whatever two programs could read differently, for that is how requests get smuggled: a length
next to chunks, more than one length or one that isn't plain digits, any coding but `chunked`, chunk sizes with anything around them, line feeds without a
carriage return, spaces before a colon, folded lines, control characters, and in requests a missing or second `Host`. `Reader` shares the
body with them and only allows for a little more. `Limits` holds before memory is taken. Redirects are answers like any other: nothing is followed.

Anomaly's `http` does the same and much more, but its package wants the capabilities for files, processes and sockets,
which a machine without I/O can't give.
