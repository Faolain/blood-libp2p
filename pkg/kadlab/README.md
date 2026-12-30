# p2p.kadlab

One DHT node for the closed network of `interop/dht`, which compares this DHT with go's. It does the jobs that a file
lists and prints a JSON line for each; the comment in `main.blood` has the arguments. Go's side is
`interop/peers/go/cmd/kadlab`.

It believes any record of the form `NUMBER:text`, whoever sends it. Never let it into another network.
