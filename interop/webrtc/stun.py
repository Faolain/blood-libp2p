"""stun.py IP PORT: answers STUN binding requests (RFC 8489) with the address they came from, for the trials."""
import socket, struct, sys
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind((sys.argv[1], int(sys.argv[2])))
while True:
    b, (ip, port) = s.recvfrom(2048)
    if len(b) < 20 or b[:2] != b'\0\1' or b[4:8] != b'\x21\x12\xa4\x42': continue
    masked = bytes(x ^ y for x, y in zip(socket.inet_aton(ip), b[4:8]))
    s.sendto(b'\1\1\0\x0c' + b[4:20] + struct.pack('>HHBBH', 0x20, 8, 0, 1, port ^ 0x2112) + masked, (ip, port))
