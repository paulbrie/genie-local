#!/usr/bin/python3 -I
"""codex-box's egress filter: the box's only way out (README.md).

Runs on the host, one per job, started and stopped by the launcher. Listens on
a unix socket that is mounted into the box (the box has no network of its own)
and does one thing: HTTP CONNECT tunnels to port 443 of host names listed
exactly in the allowlist. For each tunnel it

  - refuses any method but CONNECT, any port but 443, IP literals, and names
    not in the list (before any DNS lookup, so names can't leak through DNS);
  - resolves the name itself (IPv4 only) and refuses if any address it gets is
    private, loopback, link-local (cloud metadata), shared, reserved or
    multicast, then connects to that checked address (no second lookup);
  - reads the TLS ClientHello and refuses unless its SNI is that same name
    (and refuses Encrypted ClientHello, which would hide it);
  - logs one line per decision: the name, never any content.

Standard library only. Usage:
  egress-proxy.py --socket PATH --allowlist FILE [--also-allow NAME ...]
"""

import argparse
import asyncio
import ipaddress
import os
import re
import signal
import socket
import sys
import time

PORT = 443
MAX_HEAD = 4096
HEAD_TIMEOUT = 10
DNS_TIMEOUT = 5
CONNECT_TIMEOUT = 10
HELLO_TIMEOUT = 10
MAX_HELLO = 65536
IDLE_TIMEOUT = 900
MAX_TUNNELS = 64
MAX_CONNECTIONS = 256
LOG_CAP = 4 << 20  # the box decides how often it asks: the log must not fill the disk

HOST_RE = re.compile(
    r"^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
IPV4_RE = re.compile(r"^[0-9.]+$")

# Refused after resolution, besides anything Python calls non-global.
BLOCKED = [
    ipaddress.ip_network(n)
    for n in (
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "192.88.99.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
    )
]


def public_v4(address):
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    return ip.version == 4 and ip.is_global and not any(ip in n for n in BLOCKED)


def clean(text, limit=100):
    """A target as the box sent it, safe for a log line."""
    if isinstance(text, bytes):
        text = text.decode("latin-1")
    return re.sub(r"[^A-Za-z0-9.:_\-\[\]]", "?", text[:limit])


logged = [0, 0]


def log(*parts):
    line = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) + " " + " ".join(str(p) for p in parts) + "\n"
    if logged[0] + len(line) > LOG_CAP:
        logged[1] += 1
        if logged[1] == 1:
            sys.stderr.write("LOG LIMIT REACHED: further lines are counted, not written\n")
            sys.stderr.flush()
        return
    logged[0] += len(line)
    sys.stderr.write(line)
    sys.stderr.flush()


def load_allowlist(path):
    names = set()
    with open(path, encoding="utf-8") as f:
        for number, line in enumerate(f, 1):
            name = line.split("#", 1)[0].strip()
            if not name:
                continue
            if not HOST_RE.match(name):
                raise SystemExit(f"{path}:{number}: not an exact host name: {name!r}")
            names.add(name)
    return names


def u16(data, at):
    if at + 2 > len(data):
        raise ValueError("short")
    return int.from_bytes(data[at : at + 2], "big")


def parse_client_hello(body):
    """The SNI host names and whether ECH is offered, from a ClientHello body."""
    p = 2 + 32  # legacy_version, random
    if p + 1 > len(body):
        raise ValueError("short")
    p += 1 + body[p]  # session id
    p += 2 + u16(body, p)  # cipher suites
    if p + 1 > len(body):
        raise ValueError("short")
    p += 1 + body[p]  # compression methods
    names, ech, seen = [], False, set()
    if p == len(body):
        return names, ech
    end = p + 2 + u16(body, p)
    p += 2
    if end != len(body):
        raise ValueError("bad extensions length")
    while p < end:
        kind, size = u16(body, p), u16(body, p + 2)
        data = body[p + 4 : p + 4 + size]
        if len(data) != size:
            raise ValueError("short extension")
        p += 4 + size
        if kind in seen:
            raise ValueError("repeated extension")
        seen.add(kind)
        if kind == 0xFE0D:
            ech = True
        elif kind == 0:
            q, list_end = 2, 2 + u16(data, 0)
            if list_end != len(data):
                raise ValueError("bad server_name length")
            while q < list_end:
                if q + 3 > list_end:
                    raise ValueError("short server_name")
                name_type, size = data[q], u16(data, q + 1)
                name = data[q + 3 : q + 3 + size]
                if len(name) != size:
                    raise ValueError("short server_name")
                q += 3 + size
                if name_type == 0:
                    names.append(name)
    return names, ech


def client_hello(buffer):
    """(names, ech) once the buffer holds a whole ClientHello, None if more is needed."""
    handshake = bytearray()
    i = 0
    while i + 5 <= len(buffer):
        kind, major, size = buffer[i], buffer[i + 1], u16(buffer, i + 3)
        if kind != 22 or major != 3 or size == 0 or size > 16384 + 256:
            raise ValueError("not a TLS handshake")
        if i + 5 + size > len(buffer):
            return None
        handshake += buffer[i + 5 : i + 5 + size]
        i += 5 + size
        if len(handshake) >= 4:
            if handshake[0] != 1:
                raise ValueError("not a ClientHello")
            length = int.from_bytes(handshake[1:4], "big")
            if length > MAX_HELLO:
                raise ValueError("ClientHello too long")
            if len(handshake) >= 4 + length:
                return parse_client_hello(bytes(handshake[4 : 4 + length]))
    return None


class Proxy:
    def __init__(self, allowed):
        self.allowed = allowed
        self.slots = asyncio.Semaphore(MAX_TUNNELS)
        self.connections = 0

    async def refuse(self, writer, status, target, reason):
        log("DENY", target, reason)
        try:
            writer.write(f"HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
            await asyncio.wait_for(writer.drain(), 5)
        except Exception:
            pass
        writer.close()

    async def handle(self, reader, writer):
        if self.connections >= MAX_CONNECTIONS:
            writer.close()
            return
        self.connections += 1
        try:
            await self.tunnel(reader, writer)
        except Exception as error:  # one tunnel's failure never stops the proxy
            log("ERROR", type(error).__name__)
            writer.close()
        finally:
            self.connections -= 1

    async def tunnel(self, reader, writer):
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), HEAD_TIMEOUT)
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            return await self.refuse(writer, "400 Bad Request", "-", "no-request-head")
        if len(head) > MAX_HEAD:
            return await self.refuse(writer, "400 Bad Request", "-", "head-too-long")
        line = head.split(b"\r\n", 1)[0]
        parts = line.split(b" ")
        if len(parts) != 3 or not parts[2].startswith(b"HTTP/1."):
            return await self.refuse(writer, "400 Bad Request", clean(line), "bad-request-line")
        method, target = parts[0], parts[1]
        if method != b"CONNECT":
            return await self.refuse(writer, "405 Method Not Allowed", clean(target), f"method-{clean(method, 10)}")
        try:
            text = target.decode("ascii")
            host, port = text.rsplit(":", 1)
        except (UnicodeDecodeError, ValueError):
            return await self.refuse(writer, "400 Bad Request", clean(target), "bad-target")
        host = host.lower().rstrip(".")
        shown = clean(f"{host}:{port}")
        if port != str(PORT):
            return await self.refuse(writer, "403 Forbidden", shown, "port-not-443")
        if host.startswith("[") or IPV4_RE.match(host) or not HOST_RE.match(host):
            return await self.refuse(writer, "403 Forbidden", shown, "not-a-host-name")
        if host not in self.allowed:
            return await self.refuse(writer, "403 Forbidden", shown, "not-in-allowlist")

        loop = asyncio.get_running_loop()
        try:
            infos = await asyncio.wait_for(
                loop.getaddrinfo(host, PORT, family=socket.AF_INET, type=socket.SOCK_STREAM), DNS_TIMEOUT
            )
        except (OSError, asyncio.TimeoutError):
            return await self.refuse(writer, "502 Bad Gateway", shown, "dns-failed")
        addresses = list(dict.fromkeys(info[4][0] for info in infos))
        if not addresses:
            return await self.refuse(writer, "502 Bad Gateway", shown, "no-address")
        bad = [a for a in addresses if not public_v4(a)]
        if bad:
            return await self.refuse(writer, "403 Forbidden", shown, "resolves-to-non-public-address")

        if self.slots.locked():
            return await self.refuse(writer, "503 Service Unavailable", shown, "too-many-tunnels")
        async with self.slots:
            upstream = None
            for address in addresses:
                try:
                    upstream = await asyncio.wait_for(asyncio.open_connection(address, PORT), CONNECT_TIMEOUT)
                    break
                except (OSError, asyncio.TimeoutError):
                    continue
            if upstream is None:
                return await self.refuse(writer, "502 Bad Gateway", shown, "connect-failed")
            up_reader, up_writer = upstream
            try:
                writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
                await writer.drain()
                hello = await self.read_hello(reader, writer, host, shown)
                if hello is None:
                    return
                log("ALLOW", shown, f"ip={address}")
                up_writer.write(hello)
                await up_writer.drain()
                started = time.monotonic()
                sent, received = await self.pipe(reader, writer, up_reader, up_writer)
                log("END", shown, f"sent={sent + len(hello)} received={received} seconds={int(time.monotonic() - started)}")
            finally:
                up_writer.close()
                writer.close()

    async def read_hello(self, reader, writer, host, shown):
        buffer = bytearray()
        deadline = time.monotonic() + HELLO_TIMEOUT
        while True:
            try:
                parsed = client_hello(buffer)
            except ValueError as error:
                log("DENY", shown, "bad-client-hello", clean(str(error), 40))
                writer.close()
                return None
            if parsed is not None:
                break
            if len(buffer) > MAX_HELLO + 4096:
                log("DENY", shown, "client-hello-too-long")
                writer.close()
                return None
            left = deadline - time.monotonic()
            try:
                chunk = await asyncio.wait_for(reader.read(16384), max(left, 0.01))
            except asyncio.TimeoutError:
                chunk = b""
            if not chunk:
                log("DENY", shown, "no-client-hello")
                writer.close()
                return None
            buffer += chunk
        names, ech = parsed
        if ech:
            log("DENY", shown, "encrypted-client-hello")
        elif len(names) != 1:
            log("DENY", shown, "sni-missing" if not names else "sni-several")
        elif names[0].decode("latin-1").lower().rstrip(".") != host:
            log("DENY", shown, "sni-differs", f"sni={clean(names[0])}")
        else:
            return bytes(buffer)
        writer.close()
        return None

    async def pipe(self, reader, writer, up_reader, up_writer):
        counts = [0, 0]
        last = [time.monotonic()]

        async def pump(source, sink, index):
            while True:
                data = await source.read(65536)
                if not data:
                    return
                last[0] = time.monotonic()
                counts[index] += len(data)
                sink.write(data)
                await sink.drain()

        async def idle():
            while time.monotonic() - last[0] < IDLE_TIMEOUT:
                await asyncio.sleep(15)

        tasks = [
            asyncio.ensure_future(pump(reader, up_writer, 0)),
            asyncio.ensure_future(pump(up_reader, writer, 1)),
            asyncio.ensure_future(idle()),
        ]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        return counts[0], counts[1]


async def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--socket", required=True)
    parser.add_argument("--allowlist", required=True)
    parser.add_argument("--also-allow", action="append", default=[], help="an extra exact name (the break-out tests)")
    args = parser.parse_args()
    allowed = load_allowlist(args.allowlist)
    for name in args.also_allow:
        if not HOST_RE.match(name):
            raise SystemExit(f"not an exact host name: {name!r}")
        allowed.add(name)
    proxy = Proxy(allowed)
    old = os.umask(0o111)
    try:
        server = await asyncio.start_unix_server(proxy.handle, path=args.socket, limit=MAX_HEAD)
    finally:
        os.umask(old)
    os.chmod(args.socket, 0o666)  # the box's user (uid 61000) connects; the folder above it is the host's 0700
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    log("START", f"names={len(allowed)}")
    async with server:
        await stop.wait()
    if logged[1]:
        sys.stderr.write(f"LOG LIMIT: {logged[1]} lines not written\n")
    try:
        os.unlink(args.socket)
    except OSError:
        pass
    log("STOP")


if __name__ == "__main__":
    asyncio.run(main())
