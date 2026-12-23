#!/usr/bin/env python3
"""Check one authorised SOCKS5 endpoint, including a real UDP DNS round trip."""
import argparse
import getpass
import ipaddress
import secrets
import socket
import struct
import sys


def receive(sock, length):
    data = b""
    while len(data) < length:
        chunk = sock.recv(length - len(data))
        if not chunk:
            raise OSError("SOCKS server closed the connection")
        data += chunk
    return data


def address(ip, port):
    return bytes([1 if ip.version == 4 else 4]) + ip.packed + struct.pack("!H", port)


def associate(control, username):
    method = 2 if username else 0
    control.sendall(bytes([5, 1, method]))
    if receive(control, 2) != bytes([5, method]):
        raise OSError("authentication method refused")
    if username:
        password = getpass.getpass("SOCKS5 password: ").encode()
        username = username.encode()
        if not (0 < len(username) <= 255 and 0 < len(password) <= 255):
            raise ValueError("invalid SOCKS5 credential length")
        control.sendall(bytes([1, len(username)]) + username + bytes([len(password)]) + password)
        if receive(control, 2) != b"\x01\x00":
            raise OSError("authentication failed")
    print("TCP and SOCKS5 negotiation OK")
    peer = ipaddress.ip_address(control.getpeername()[0])
    wildcard = ipaddress.ip_address("::" if peer.version == 6 else "0.0.0.0")
    control.sendall(b"\x05\x03\x00" + address(wildcard, 0))
    version, result, reserved, kind = receive(control, 4)
    if version != 5 or reserved or result:
        raise OSError(f"UDP ASSOCIATE refused (reply {result}, 7 = unsupported command)")
    if kind not in (1, 4):
        raise OSError("expected a numeric UDP relay endpoint")
    relay = ipaddress.ip_address(receive(control, 4 if kind == 1 else 16))
    port = struct.unpack("!H", receive(control, 2))[0]
    if relay.is_unspecified:
        relay = peer
    if not port or relay.is_multicast or (relay != peer and not relay.is_global):
        raise OSError("unexpected UDP relay address")
    print("UDP ASSOCIATE OK")
    return relay, port


def probe(args):
    with socket.create_connection((args.server, args.port), timeout=8) as control:
        relay, port = associate(control, args.username)
        header = b"\x00\x00\x00" + address(args.dns, 53)
        qid = secrets.token_bytes(2)
        query = qid + struct.pack("!5H", 0x0100, 1, 0, 0, 0) + b"\x07example\x03com\x00\x00\x01\x00\x01"
        family = socket.AF_INET if relay.version == 4 else socket.AF_INET6
        with socket.socket(family, socket.SOCK_DGRAM) as udp:
            udp.settimeout(5)
            udp.connect((str(relay), port))
            for _ in range(2):
                udp.send(header + query)
                try:
                    data = udp.recv(4096)
                except socket.timeout:
                    continue
                reply = data[len(header):]
                if not data.startswith(header) or len(reply) < 12 or reply[:2] != qid or not reply[2] & 0x80:
                    raise OSError("invalid encapsulated DNS reply")
                print(f"UDP round trip OK (DNS rcode {reply[3] & 15})")
                return
            raise OSError("no UDP reply from the relay. Verify UDP policy, firewall and DNS reachability")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server", help="SOCKS5 server IP")
    parser.add_argument("port", type=int)
    parser.add_argument("--dns", type=ipaddress.ip_address, default="1.1.1.1")
    parser.add_argument("--no-auth", action="store_true")
    args = parser.parse_args()
    args.username = "" if args.no_auth else input("SOCKS5 username: ")
    if not args.no_auth and not args.username:
        parser.error("use --no-auth if the server does not need authentication")
    try:
        probe(args)
    except (OSError, ValueError, OverflowError) as error:
        sys.exit(f"FAILED: {error}")
