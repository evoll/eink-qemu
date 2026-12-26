"""Exercise the native user-mode network through the emulated ESP32-S3 Wi-Fi DMA.

No external network is used. A synthetic station talks TCP to local HTTP/TLS
servers through QEMU's actual libslirp backend. Requires openssl on PATH.
"""
import hashlib
import importlib
import os
import socket
import ssl
import struct
import subprocess
import threading
import time
import unittest

wifi = importlib.import_module('eink-qemu.tests.test_wifi_dma')
STATION = bytes.fromhex('525400123456')
AP = bytes.fromhex('100100c40a56')
GATEWAY_MAC = bytes.fromhex('52550a000202')
GUEST_IP = socket.inet_aton('10.0.2.15')
HOST_IP = socket.inet_aton('10.0.2.2')


def checksum(data):
    if len(data) & 1:
        data += b'\0'
    total = sum(struct.unpack('!%dH' % (len(data) // 2), data))
    while total >> 16:
        total = (total & 65535) + (total >> 16)
    return (~total) & 65535


class NativeStation(wifi.WifiHarness):
    extra_qemu_args = ['-netdev', 'user,id=nat',
                       '-net', 'nic,netdev=nat,model=esp32_wifi',
                       '-d', 'guest_errors']

    def setUp(self):
        super().setUp()
        self.qmp("cont")
        self.write(0x6000e150, 12 << 20)
        self.post(b'\xb0\x00\x00\x00' + AP + STATION + AP + bytes(2) +
                  b'\x00\x00\x01\x00\x00\x00' + bytes(4))
        self.post(bytes(4) + AP + STATION + AP + bytes(2 + 4 + 4))
        # Consume authentication and association responses.
        for _ in range(2):
            self.receive_frame()
        arp = (b'\xff' * 6 + STATION + b'\x08\x06' +
               struct.pack('!HHBBH', 1, 0x800, 6, 4, 1) +
               STATION + GUEST_IP + bytes(6) + HOST_IP)
        self.send_ethernet(arp)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            frame = self.receive_frame(deadline)
            if frame[6:8] == b'\x08\x06' and frame[14:16] == b'\x00\x02':
                # Ethernet source and ARP sender hardware address must agree.
                # Rewriting the latter poisons the guest's gateway ARP cache.
                self.assertEqual(frame[8 + 8:8 + 14], GATEWAY_MAC)
                break
        else:
            self.fail('slirp did not answer ARP')

    def send_ethernet(self, packet):
        dst, src, proto = packet[:6], packet[6:12], packet[12:14]
        self.post(b'\x08\x01\x00\x00' + AP + src + dst + bytes(2) +
                  b'\xaa\xaa\x03\x00\x00\x00' + proto + packet[14:] + bytes(4))

    def receive_frame(self, deadline=None):
        deadline = deadline or time.monotonic() + 5
        desc, buf = wifi.DESC + 0x100, wifi.BUFFER + 0x2000
        self.write(desc, (1 << 31) | 2048)
        self.write(desc + 4, buf)
        self.write(desc + 8, 0)
        self.link_rx(desc)
        while time.monotonic() < deadline:
            self.command('clock_step 1000000')
            length = (self.read(desc) >> 12) & 0xfff
            if length:
                data = bytes.fromhex(self.command(f'read {buf:#x} {length}')[0][2:])
                return data[48 + 24:-4]  # LLC + EtherType + payload
            time.sleep(.001)
        self.fail('timed out receiving Wi-Fi frame')


class TcpPeer:
    def __init__(self, station, port, local_port):
        self.station, self.port, self.local_port = station, port, local_port
        self.seq, self.ack = 10000, 0
        self.pending = bytearray()

    def send(self, flags, payload=b''):
        tcp = struct.pack('!HHIIBBHHH', self.local_port, self.port, self.seq,
                          self.ack & 0xffffffff, 0x50, flags, 16384, 0, 0) + payload
        pseudo = GUEST_IP + HOST_IP + struct.pack('!BBH', 0, 6, len(tcp))
        tcp = tcp[:16] + struct.pack('!H', checksum(pseudo + tcp)) + tcp[18:]
        ip = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 20 + len(tcp), 0, 0x4000,
                         64, 6, 0, GUEST_IP, HOST_IP)
        ip = ip[:10] + struct.pack('!H', checksum(ip)) + ip[12:]
        self.station.send_ethernet(GATEWAY_MAC + STATION + b'\x08\x00' + ip + tcp)
        self.seq += len(payload) + bool(flags & 2) + bool(flags & 1)

    def receive(self):
        # The host stack may deliver segments out of order or retransmit them.
        # Keep future segments until the missing bytes arrive.
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            frame = self.station.receive_frame(deadline)
            if frame[6:8] != b'\x08\x00':
                continue
            ip = frame[8:]
            if len(ip) < 20 or ip[9] != 6:
                continue
            header_len = (ip[0] & 15) * 4
            total_len = struct.unpack('!H', ip[2:4])[0]
            tcp = ip[header_len:total_len]
            if len(tcp) < 20:
                continue
            src, dst, seq, ack, _, flags = struct.unpack('!HHIIBB', tcp[:14])
            if (src, dst) != (self.port, self.local_port):
                continue
            if flags & 4:
                raise AssertionError('TCP reset')
            if flags & 2:
                self.ack = seq + 1
                self.send(0x10)
                return b''
            seq = self.ack + ((seq - self.ack + (1 << 31)) % (1 << 32) - (1 << 31))
            payload = tcp[(tcp[12] >> 4) * 4:]
            if not hasattr(self, 'reorder'):
                self.reorder = {}
            if payload and seq + len(payload) > self.ack:
                self.reorder[seq] = payload
            ready = bytearray()
            while True:
                match = next((start for start, data in self.reorder.items()
                              if start <= self.ack < start + len(data)), None)
                if match is None:
                    break
                data = self.reorder.pop(match)
                part = data[self.ack - match:]
                ready.extend(part)
                self.ack += len(part)
            # Discard segments already covered by a longer retransmission.
            self.reorder = {start: data for start, data in self.reorder.items()
                            if start + len(data) > self.ack}
            if flags & 1 and seq + len(payload) == self.ack:
                self.ack += 1
                self.send(0x10)
                if not ready:
                    raise EOFError
            elif payload:
                self.send(0x10)
            if ready:
                return bytes(ready)
        raise TimeoutError('TCP receive')

    def connect(self):
        self.send(2)
        self.receive()

    def write(self, data):
        for offset in range(0, len(data), 1200):
            self.send(0x18, data[offset:offset + 1200])

    def read(self):
        while True:
            data = self.receive()
            if data:
                return data


class NativeNetwork(NativeStation):
    def test_redirect_to_tls_stream(self):
        if not __import__('shutil').which('openssl'):
            self.skipTest('openssl is required')
        root = self.directory.name
        cert, key = root + '/cert.pem', root + '/key.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                        '-keyout', key, '-out', cert, '-days', '1',
                        '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
                       check=True, capture_output=True)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        body = bytes(range(251)) * 22000
        errors = []
        with socket.socket() as tls_listener, socket.socket() as http_listener:
            for listener in (tls_listener, http_listener):
                listener.bind(('127.0.0.1', 0))
                listener.listen(1)
                listener.settimeout(120)
            tls_port = tls_listener.getsockname()[1]
            http_port = http_listener.getsockname()[1]

            def serve(listener, secure):
                try:
                    conn, _ = listener.accept()
                    with conn:
                        conn.settimeout(120)
                        if secure:
                            conn = context.wrap_socket(conn, server_side=True)
                        request = b''
                        while b'\r\n\r\n' not in request:
                            chunk = conn.recv(4096)
                            if not chunk:
                                raise EOFError('request truncated')
                            request += chunk
                        if secure:
                            self.assertIn(b'GET /firmware?', request)
                            response = (b'HTTP/1.1 200 OK\r\nContent-Length: ' +
                                        str(len(body)).encode() + b'\r\nConnection: close\r\n\r\n' + body)
                        else:
                            self.assertIn(b'GET /release', request)
                            response = (f'HTTP/1.1 302 Found\r\nLocation: https://10.0.2.2:{tls_port}'
                                        '/firmware?signature=generic\r\nContent-Length: 0\r\n'
                                        'Content-Security-Policy: ').encode() + b'x' * 4204 + (
                                        b'\r\nConnection: close\r\n\r\n')
                        conn.sendall(response)
                        if secure:
                            conn.close()
                except Exception as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=serve, args=(http_listener, False), daemon=True),
                       threading.Thread(target=serve, args=(tls_listener, True), daemon=True)]
            for thread in threads:
                thread.start()
            peer = TcpPeer(self, http_port, 40000)
            peer.connect()
            peer.write(b'GET /release HTTP/1.1\r\nHost: 10.0.2.2\r\nConnection: close\r\n\r\n')
            response = b''
            while b'\r\n\r\n' not in response:
                response += peer.read()
            self.assertIn(b'302 Found', response)
            self.assertIn(f'https://10.0.2.2:{tls_port}/firmware?signature=generic'.encode(), response)
            peer = TcpPeer(self, tls_port, 40001)
            peer.connect()
            incoming, outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
            # Exercise strict, end-to-end TLS: trust only the fixture origin
            # certificate and require its hostname. The emulated Wi-Fi/NAT
            # must carry the original TLS stream, not substitute a certificate.
            client_context = ssl.create_default_context(cafile=cert)
            tls = client_context.wrap_bio(incoming, outgoing, server_side=False,
                                          server_hostname="localhost")

            def exchange(operation):
                while True:
                    try:
                        result = operation()
                        if outgoing.pending:
                            peer.write(outgoing.read())
                        return result
                    except ssl.SSLWantReadError:
                        if outgoing.pending:
                            peer.write(outgoing.read())
                        incoming.write(peer.read())

            exchange(tls.do_handshake)
            exchange(lambda: tls.write(b'GET /firmware?signature=generic HTTP/1.1\r\n'
                                       b'Host: 10.0.2.2\r\nConnection: close\r\n\r\n'))
            received = bytearray()
            while b'\r\n\r\n' not in received or len(received.split(b'\r\n\r\n', 1)[1]) < len(body):
                received.extend(exchange(lambda: tls.read(4096)))
            headers, data = bytes(received).split(b'\r\n\r\n', 1)
            self.assertIn(b'200 OK', headers)
            self.assertEqual(hashlib.sha256(data).digest(), hashlib.sha256(body).digest())
            for thread in threads:
                thread.join(2)
            self.assertFalse(errors, errors)


# The base classes provide helpers; only run the concrete integration test.
