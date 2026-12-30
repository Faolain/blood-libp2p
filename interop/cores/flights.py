#!/usr/bin/env python3
"""flights.py FILE.pcap [SHOW]: the flights of QUIC handshakes made one after the other, from a capture of the loopback device.

Take it with `tcpdump -i lo -s 100 -w FILE.pcap udp`. For each connection the times between its flights, as medians in microseconds,
and with SHOW the packets of that many connections.
"""
import statistics, struct, sys

KINDS = {0: "Initial", 1: "0-RTT", 2: "Handshake", 3: "Retry"}


def packets(path):
    raw = open(path, "rb").read()
    nano = struct.unpack("<I", raw[:4])[0] == 0xA1B23C4D
    at = 24
    while at + 16 <= len(raw):
        s, f, got, _ = struct.unpack("<IIII", raw[at:at + 16])
        p = raw[at + 16:at + 16 + got]
        at += 16 + got
        if len(p) < 60 or p[12:14] != b"\x08\x00" or p[23] != 17:
            continue
        u = 14 + (p[14] & 15) * 4
        sport, dport, size = struct.unpack(">HHH", p[u:u + 6])
        q = p[u + 8:]
        kind = KINDS[q[0] >> 4 & 3] if q[0] & 0x80 else "short"
        dcid = scid = b""
        if q[0] & 0x80:
            dcid, rest = q[6:6 + q[5]], q[6 + q[5]:]
            scid = rest[1:1 + rest[0]]
        yield s * 1e6 + (f / 1e3 if nano else f), sport, dport, size - 8, kind, dcid, scid


def main(path, show):
    ps = list(packets(path))
    server = next(p[2] for p in ps if p[4] == "Initial" and p[3] >= 1200)
    hello, chosen, conns = set(), set(), []
    for p in ps:
        t, sport, dport, size, kind, dcid, scid = p
        if sport == server and kind in ("Initial", "Handshake"):
            chosen.add(scid)
        # A client's first packets go to an ID of its own making, all later ones to one that the server chose.
        if dport == server and kind == "Initial" and dcid not in chosen | hello:
            hello.add(dcid)
            conns.append({"hello": t, "packets": []})
        if not conns:
            continue
        c = conns[-1]
        c["packets"].append(p)
        if sport == server and kind in ("Initial", "Handshake") and "client" not in c:
            c.setdefault("server", t)
        if dport == server and "server" in c and (kind == "Handshake" or size >= 1200 and dcid not in hello):
            c.setdefault("client", t)
        if sport == server and "client" in c:
            c.setdefault("done", t)
    conns = conns[len(conns) // 10:]
    if show:
        for c in conns[5:5 + show]:
            for t, sport, dport, size, kind, *_ in c["packets"]:
                print(f"{t - c['hello']:>8.0f} {'listener' if sport == server else 'dialer  '} {size:>6} {kind}")
            print()

    def median(what, a, b):
        x = [q[b] - p[a] for p, q in (zip(conns, conns[1:]) if b == "hello" else zip(conns, conns)) if a in p and b in q]
        if x:
            print(f"{what:<62}{statistics.median(x):>7.0f}   {len(x)}")

    print(f"{len(conns)} connections")
    median("ClientHello sent to the server's first answer", "hello", "server")
    median("that to the client's certificate", "server", "client")
    median("that to the next ClientHello", "client", "hello")
    median("beside it: the client's certificate to the server's next packet", "client", "done")
    median("one ClientHello to the next", "hello", "hello")


if __name__ == "__main__":
    main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 0)
