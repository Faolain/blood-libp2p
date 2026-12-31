# WebTransport with a certificate from an authority

In the VM only. `certs.sh` makes an authority and certificates, good ones and bad ones; `run.py` has the nodes dial each other with
them.

    cp -r $(go list -m -f '{{.Dir}}' github.com/libp2p/go-libp2p) go-libp2p && chmod -R u+w go-libp2p && python3 gopatch.py go-libp2p
    go mod edit -replace github.com/libp2p/go-libp2p=./go-libp2p   # in go/, with the go.mod of interop/peers/go
    npx esbuild authority.js --bundle --format=esm --target=es2022 --define:global=globalThis --outfile=authority.bundle.js   # in ../js, with page.js as authority.js
    python3 run.py PEERD GOPEER ../js 3

go-libp2p 0.55 refuses to dial or serve such an address, and js-libp2p 3.6 leaves it out before it dials. The trial has to change both a
little, so it shows that the TLS, HTTP/3 and Noise of both agree with ours, not that their releases connect.
