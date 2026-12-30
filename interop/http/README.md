# HTTP over libp2p

Our peer, go-libp2p's `p2p/http` and `@libp2p/http` ask each other, over streams and over HTTPS, with and without a login. `node` is node's own HTTP
client over a stream of js-libp2p, and `curl` asks over HTTPS. rust-libp2p has no HTTP.

    ./build                      # in the VM: peers of go and js, and a certificate for localhost
    ./trials.py [--all]          # over streams; --all also has the others ask each other
    ./trials.py --web [--all]    # over HTTPS

`HTTP_HOME`, `/srv/interop/http` by default, holds what is built. Put our own peer at `bin/peer-blood` there. The table says `known` where another implementation is
at fault, which `known()` explains, and the last run is in `out/trials.json`.

## The peers

All take the options of `trials.py` and print one JSON object per line. Listeners serve two protocols, the second only for those whose peer ID is known:

| Path | Answer |
|---|---|
| `/interop/http/1.0.0/hello`, `/fail`, `/bytes/N` | a line, status 500, N made-up bytes |
| `/echo`, `/count` | the body of the request as it comes; its length and SHA-256 |
| `/slow`, `/abort` | three pieces 0.3 s apart; half an answer and then a reset |
| `/interop/private/1.0.0/who` | the peer ID of whoever asks |

| Option | Meaning |
|---|---|
| `--method`, `--target`, `--host` | the request; the host is by default what the implementation takes |
| `--find` | first look up the path of this protocol in the server's list, and ask for `--target` below that (Blood and go) |
| `--body`, `--bytes` | `none`, `whole`, `sized` (written piece by piece, with a length) or `pieces` (chunks) |
| `--login` | `1` logs in, `wrong` signs with a key other than the one it claims; for go's listener too |
| `--names`, `--token` | listener: host names to log in under, and seconds that a login lasts |
| `--count`, `--pause` | requests one after another, and the ms between them |
| `--peer https://HOST:PORT`, `--tls-ca` | ask over HTTPS, and trust this authority |
| `--listen …/tls/http`, `--tls-cert`, `--tls-key` | listen for HTTPS |
