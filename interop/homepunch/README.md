# Can two homes be joined directly?

A test for two people in different homes, or one person with a second computer on a phone's hotspot. Each runs one
command, and after a few minutes both read YES or NO.

## What you need

- Two computers, each on its own internet connection. Turn VPNs off. Two computers in one home prove
  nothing: many routers don't pass on what comes from inside to their own public address.
- A third machine that both can reach, for the relay: any rented server with a public IPv4 address and no router in
  front. TCP and UDP ports 4001, 4002 and 4003 must be open, for the two homes' addresses at least. It must not be in
  either home. A boat VM won't do by itself, as it has no public IPv4 address.
- The program `homepunch` on all three. In the root of the repository:

      tools/iso homepunch build pkg/homepunch -- --release -o "$PWD/homepunch"

  To run it on another computer of the same kind, copy the file. That computer needs the same libraries: on a Mac
  `brew install libngtcp2 openssl@4`, on Linux ngtcp2 with OpenSSL.

## Run it

1. On the server, with its own public address:

       ./homepunch relay 203.0.113.5:4001

   It prints the command for the first person.
2. The first person runs that, and sends the second person the command that it prints:

       ./homepunch wait 203.0.113.5:4001/12D3KooW...

3. The second person runs it:

       ./homepunch call 203.0.113.5:4001/12D3KooW.../12D3KooW...

If the computer asks whether `homepunch` may accept connections, say yes. If you can't, say no and go on: it often works
all the same.

## What it says

    YES: your two networks can be joined directly.
      QUIC: 6 of 6, usually after 640 ms
      TCP: 6 of 6, usually after 950 ms
      WebRTC: 6 of 6, usually after 1500 ms
      Your network, UDP: easy router (keeps the port), strangers are kept out
      ...

- **YES** means that at least one attempt sent 1 MB there and back without the relay. The numbers say how reliable each
  way is.
- **easy router**: it uses one port for everybody, so the other side can be told where to knock. Most homes have one.
- **strict router**: it takes a new port for each partner, so the other side can't be told where to knock. With one strict
  router it works only if the other router lets strangers in, and with two it doesn't work. Phone networks and offices
  tend to be strict.
- **unknown, or blocked**: nothing got through to the relay that way.

The exit code is 0 for yes, 1 for no and 2 if the test couldn't be made. Nobody's internet address is printed, except the
relay's, so the output can be passed on. `--addresses 1` prints them.

More options: `--count 10` for more attempts, `--only quic` for one way, both on the side that calls.
`--ports 4100-4199` uses only these ports on this computer.

The programs talk to the relay and to each other, and to nobody else. They change no settings and ask the router for
nothing.
