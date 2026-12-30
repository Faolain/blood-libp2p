"""Carries UDP over a TCP connection, so that a browser here can dial WebTransport peers in the VM. Loopback only on both sides.
  in the VM:   python3 tunnel.py far 8791
  here:        boat forward VM --remote 8791 --local 8791, the same for 8790, then python3 tunnel.py near 8791 47001 47002
A frame is the port (2 bytes), the number of the sender (4), the length (2) and the packet."""
import asyncio, struct, sys

HEAD = struct.Struct('>HIH')


async def frames(reader, use):
    try:
        while True:
            port, flow, size = HEAD.unpack(await reader.readexactly(HEAD.size))
            await use(port, flow, await reader.readexactly(size))
    except (asyncio.IncompleteReadError, ConnectionError):
        pass


class Udp(asyncio.DatagramProtocol):
    def __init__(self, got): self.got = got
    def datagram_received(self, data, addr): self.got(data, addr)
    def error_received(self, exc): pass


async def far(tcp):
    async def serve(reader, writer):
        loop, flows = asyncio.get_running_loop(), {}
        async def use(port, flow, data):
            if (port, flow) not in flows:
                back = lambda d, _: writer.write(HEAD.pack(port, flow, len(d)) + d)
                flows[port, flow], _ = await loop.create_datagram_endpoint(lambda: Udp(back), remote_addr=('127.0.0.1', port))
            flows[port, flow].sendto(data)
        await frames(reader, use)
        for t in flows.values(): t.close()
        writer.close()
    async with await asyncio.start_server(serve, '127.0.0.1', tcp) as s: await s.serve_forever()


async def near(tcp, ports):
    loop = asyncio.get_running_loop()
    reader, writer = await asyncio.open_connection('127.0.0.1', tcp)
    flows, names, out = {}, {}, {}
    for port in ports:
        def got(data, addr, port=port):
            flow = names.setdefault((port, addr), len(names))
            flows[flow] = addr
            writer.write(HEAD.pack(port, flow, len(data)) + data)
        out[port], _ = await loop.create_datagram_endpoint(lambda got=got: Udp(got), local_addr=('127.0.0.1', port))
    print('ready', flush=True)
    async def use(port, flow, data): out[port].sendto(data, flows[flow])
    await frames(reader, use)
    print('the connection to the VM ended', flush=True)


numbers = [int(x) for x in sys.argv[2:]]
asyncio.run(far(numbers[0]) if sys.argv[1] == 'far' else near(numbers[0], numbers[1:]))
