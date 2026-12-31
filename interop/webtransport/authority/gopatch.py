"""gopatch.py GO_LIBP2P_DIR: lets a copy of go-libp2p 0.55.0 use WebTransport with a certificate from an authority.

go-libp2p has the code for both sides, but refuses to run it: "can't dial webtransport without certhashes" and
"static TLS config not supported on WebTransport". This takes the two refusals out of a copy, in the VM only, and adds an
option for the certificate. With `name`, the listener also names its certificate in the Noise handshake, as the spec demands and
the unused code doesn't do.
"""
import pathlib, sys

at = pathlib.Path(sys.argv[1]) / "p2p/transport/webtransport"


def change(name, *pairs):
    text = (at / name).read_text()
    for old, new in pairs:
        assert text.count(old) == 1, (name, old)
        text = text.replace(old, new)
    (at / name).write_text(text)


change("transport.go",
    ('\tif len(certHashes) == 0 {\n\t\treturn nil, errors.New("can\'t dial webtransport without certhashes")\n\t}\n', ""),
    (' else {\n\t\treturn nil, errors.New("static TLS config not supported on WebTransport")\n\t}', ""),
    ("type transport struct {", """func WithStaticTLS(c *tls.Config, leaf []byte, name bool) Option {
	return func(t *transport) error {
		t.staticTLSConf = c
		if name {
			h, err := multihash.Sum(leaf, multihash.SHA2_256, -1)
			if err != nil {
				return err
			}
			t.staticHashes = [][]byte{h}
		}
		return nil
	}
}

type transport struct {
	staticHashes [][]byte
"""))
change("listener.go", ("	if !l.isStaticTLSConf {", "	earlyData = l.transport.staticHashes\n	if !l.isStaticTLSConf {"))
