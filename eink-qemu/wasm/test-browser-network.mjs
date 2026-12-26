/* Build with build-browser-net.sh, then node --test this file. No host sockets. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Duplex} from 'node:stream';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import {createHash} from 'node:crypto';
const {createBrowserNetwork, replyDatagram, parseRequest, resolveCorsRedirect, browserFetchTarget, browserRequestHeaders, stockXotaName, readStockXota, stockBridgeTarget, clientHelloServerName, localDownloadResponse, readStockBridgeImage} = await import(
    new URL('../../build-wasm-deps/browser-net/build/browser-network.mjs', import.meta.url));
const {loadBrowserAssetIndex} = await import(
    new URL('../../build-wasm-deps/browser-net/build/browser-network.mjs', import.meta.url));
const assets = new URL('../../build-wasm-deps/wifi-assets/', import.meta.url);
const requests = [];
const localFetch = async (url, options) => {
    requests.push(String(url));
    assert.equal(new URL(url).protocol, 'file:', 'no network access is allowed in this test');
    if (String(url).endsWith('fail.cpfont')) throw new Error('simulated fetch failure');
    try { const data = await readFile(url); return new Response(data, {headers: {'Content-Length': String(data.length)}}); }
    catch { return new Response('missing', {status: 404}); }
};
function checksum(data) {
    let sum = 0;
    for (let i = 0; i < data.length; i += 2) sum += (data[i] << 8) | (data[i + 1] || 0);
    while (sum >>> 16) sum = (sum & 65535) + (sum >>> 16);
    return ~sum & 65535;
}
const mac = Buffer.from([0x52, 0x54, 0, 1, 2, 3]);
const gatewayMac = Buffer.from([0x52, 0x55, 0, 0x12, 0x34, 0x02]);
const ip = Buffer.from([10, 0, 2, 15]), gateway = Buffer.from([10, 0, 2, 2]);
// Minimal lossless Ethernet test peer. Production TCP is entirely in lwIP.
class Guest extends Duplex {
    constructor(network, port, {pollMs = 2, stallAfter = Infinity, stallMs = 100} = {}) {
        super(); this.network = network; this.port = port; this.seq = 1000; this.ack = 0;
        this.received = 0; this.stallAfter = stallAfter; this.stallMs = stallMs; this.stalledUntil = 0;
        const arp = Buffer.alloc(42);
        gatewayMac.copy(arp); mac.copy(arp, 6); arp.writeUInt16BE(0x806, 12);
        arp.writeUInt16BE(1, 14); arp.writeUInt16BE(0x800, 16); arp[18] = 6; arp[19] = 4;
        arp.writeUInt16BE(1, 20); mac.copy(arp, 22); ip.copy(arp, 28); gateway.copy(arp, 38);
        network.send(arp);
        this.packet(2); this.seq++;
        this.poller = setInterval(() => this.drain(), pollMs);
    }
    setTimeout() { return this; }
    setNoDelay() { return this; }
    setKeepAlive() { return this; }
    _read() {}
    _write(data, encoding, callback) {
        for (let offset = 0; offset < data.length; offset += 1460) {
            const part = data.subarray(offset, offset + 1460);
            this.packet(0x18, part); this.seq += part.length;
        }
        callback();
    }
    _destroy(error, callback) { clearInterval(this.poller); callback(error); }
    packet(flags, data = Buffer.alloc(0)) {
        const p = Buffer.alloc(54 + data.length);
        gatewayMac.copy(p); mac.copy(p, 6); p.writeUInt16BE(0x800, 12);
        p[14] = 0x45; p.writeUInt16BE(p.length - 14, 16); p[22] = 64; p[23] = 6;
        ip.copy(p, 26); gateway.copy(p, 30); p.writeUInt16BE(checksum(p.subarray(14, 34)), 24);
        p.writeUInt16BE(40000, 34); p.writeUInt16BE(this.port, 36);
        p.writeUInt32BE(this.seq >>> 0, 38); p.writeUInt32BE(this.ack >>> 0, 42);
        p[46] = 0x50; p[47] = flags; p.writeUInt16BE(32768, 48); data.copy(p, 54);
        const pseudo = Buffer.concat([ip, gateway, Buffer.from([0, 6, (20 + data.length) >> 8, (20 + data.length) & 255]), p.subarray(34)]);
        p.writeUInt16BE(checksum(pseudo), 50);
        this.network.send(Buffer.concat([p, Buffer.alloc(22)]));
    }
    drain() {
        if (performance.now() < this.stalledUntil) return;
        let frame;
        while ((frame = this.network.take())) {
            const p = Buffer.from(frame);
            if (p.readUInt16BE(12) !== 0x800 || p[23] !== 6) continue;
            const tcp = 14 + (p[14] & 15) * 4;
            const flags = p[tcp + 13], sequence = p.readUInt32BE(tcp + 4);
            if (flags & 4) { this.destroy(new Error('TCP reset')); return; }
            if (flags & 2) {
                this.ack = sequence + 1; this.packet(0x10); this.emit('connect'); continue;
            }
            const payload = p.subarray(tcp + (p[tcp + 12] >> 4) * 4, 14 + p.readUInt16BE(16));
            const skip = this.ack - sequence;
            if (payload.length && skip >= 0 && skip < payload.length) {
                this.ack += payload.length - skip;
                this.received += payload.length - skip;
                this.push(payload.subarray(skip));
            }
            if (flags & 1) { this.ack++; this.push(null); }
            if (payload.length || flags & 1) this.packet(0x10);
            if (this.received >= this.stallAfter) {
                this.stallAfter = Infinity;
                this.stalledUntil = performance.now() + this.stallMs;
                return;
            }
        }
    }
}
async function requestFont(secure, path, options = {}, fetchResource = localFetch, guestOptions,
    host = 'github.com', headers = {}, networkOptions = {}) {
    const network = await createBrowserNetwork({assets, fetchResource, log() {}, ...networkOptions});
    const guest = new Guest(network, secure ? 443 : 80, guestOptions);
    const agent = secure ? new https.Agent() : new http.Agent();
    agent.createConnection = () => secure ? tls.connect({socket: guest, rejectUnauthorized: false,
        servername: host, ...options}) : guest;
    try {
        await new Promise(resolve => guest.once('connect', resolve));
        return await new Promise((resolve, reject) => {
            const request = (secure ? https : http).get({host, path, agent, headers}, response => {
                const chunks = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('error', reject);
                response.on('end', () => resolve({status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks)}));
            });
            request.on('error', reject);
            request.setTimeout(15000, () => request.destroy(new Error('HTTP timeout')));
        });
    } finally { agent.destroy(); guest.destroy(); network.close(); }
}
const base = '/crosspoint-reader/crosspoint-fonts/releases/download/sd-fonts-m1-b4/';
for (const secure of [false, true]) {
    test(`real ${secure ? 'TLS' : 'TCP'} font stream has exact bytes, without sockets`, {timeout: 20000}, async () => {
        const response = await requestFont(secure, base + 'Alef_12.cpfont');
        assert.equal(response.status, 200);
        const expected = await readFile(new URL('Alef_12.cpfont', assets));
        assert.equal(createHash('sha256').update(response.body).digest('hex'), createHash('sha256').update(expected).digest('hex'));
    });
}
test('raw HTTP client half-close still receives complete response', {timeout: 20000}, async () => {
    const payload = Buffer.from('HTTP response after the guest sends FIN');
    const network = await createBrowserNetwork({assets, log() {},
        fetchResource: async url => String(url).endsWith('index.json') ?
            new Response('{}', {status: 404}) : new Response(payload, {headers: {'content-length': String(payload.length)}})});
    const guest = new Guest(network, 80);
    try {
        await new Promise(resolve => guest.once('connect', resolve));
        const response = new Promise((resolve, reject) => {
            const chunks = [];
            guest.on('data', chunk => chunks.push(chunk));
            guest.on('end', () => resolve(Buffer.concat(chunks).toString()));
            guest.on('error', reject);
        });
        guest.write(Buffer.from('GET /file HTTP/1.1\r\nHost: example.org\r\n\r\n'));
        guest.packet(0x11); guest.seq++;
        const wire = await response;
        assert.match(wire, /^HTTP\/1\.1 200/);
        assert.ok(wire.endsWith(payload.toString()));
    } finally { guest.destroy(); network.close(); }
});

test('TLS 1.2 firmware compatibility', {timeout: 20000}, async () => {
    const response = await requestFont(true, base + 'fonts.json', {maxVersion: 'TLSv1.2'});
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).version, 1);
});
test('a live GitHub release request is tried before its checksum-pinned CORS fallback', {timeout: 20000}, async () => {
    const source = 'https://github.com/crosspoint-reader/crosspoint-reader/releases/download/2.1.0/crosspoint-2.1.0-x4pro.bin';
    const body = Buffer.from('official release bytes');
    const digest = createHash('sha256').update(body).digest('hex');
    const calls = [];
    const fallbackFetch = async (url) => {
        calls.push(String(url));
        if (String(url).endsWith('/index.json')) {
            return new Response(JSON.stringify({urls: {}, fallbacks: {
                [source]: {file: 'crosspoint-2.1.0-x4pro.bin', sha256: digest}
            }}), {headers: {'Content-Type': 'application/json'}});
        }
        if (String(url) === source) throw new TypeError('CORS blocked release-assets redirect');
        if (String(url).endsWith('/crosspoint-2.1.0-x4pro.bin')) return new Response(body);
        throw new Error(`unexpected fetch ${url}`);
    };
    const response = await requestFont(true,
        '/crosspoint-reader/crosspoint-reader/releases/download/2.1.0/crosspoint-2.1.0-x4pro.bin',
        {}, fallbackFetch, undefined, 'github.com');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, body);
    assert.equal(calls.filter(url => url === source).length, 3, 'live request retries first');
    assert.ok(calls.at(-1).endsWith('/crosspoint-2.1.0-x4pro.bin'), 'pinned fallback follows live failure');
});
test('guest that validates server certificates rejects the local TLS endpoint', {timeout: 20000}, async () => {
    await assert.rejects(requestFont(true, base + 'fonts.json', {rejectUnauthorized: true}), /self-signed certificate/);
});
test('DNS answers A locally, returns no AAAA, and rejects malformed labels', () => {
    const q = Buffer.from('12340100000100000000000003666f6f03636f6d0000010001', 'hex');
    const answer = replyDatagram(1, q);
    assert.deepEqual([...answer.slice(-4)], [...gateway]);
    q[q.length - 3] = 28;
    assert.equal(replyDatagram(1, q).length, q.length);
    q[12] = 200;
    assert.equal(replyDatagram(1, q), null);
});
test('DHCP offer/ACK and browser clock NTP', () => {
    const q = Buffer.alloc(244); q.set([1, 1, 6]); q.writeUInt32BE(0x63825363, 236); q.set([53, 1, 1, 255], 240);
    const offer = replyDatagram(0, q);
    assert.deepEqual([...offer.slice(16, 20)], [...ip]);
    assert.equal(offer[242], 2);
    const options = new Map();
    for (let i = 240; offer[i] !== 255;) {
        const tag = offer[i++], length = offer[i++];
        options.set(tag, [...offer.subarray(i, i + length)]);
        i += length;
    }
    assert.deepEqual(options.get(42), [...gateway], 'local NTP server advertised by DHCP');
    q[242] = 3; assert.equal(replyDatagram(0, q)[242], 5);
    const ntp = Buffer.alloc(48); ntp[0] = 0x23; ntp.fill(42, 40);
    const reply = replyDatagram(2, ntp, 1700000000000);
    assert.deepEqual([...reply.slice(24, 32)], [...ntp.slice(40)]);
    assert.equal(new DataView(reply.buffer).getUint32(40), 3908988800);
    ntp[0] = 0x1b; // v3 client
    assert.equal(replyDatagram(2, ntp, 1700000000000)[0], 0x1c);
    ntp[0] = 0x2b; // unknown v5
    assert.equal(replyDatagram(2, ntp), null);
});
test('optional asset catalog cannot block boot', async () => {
    let signal;
    const missing = await loadBrowserAssetIndex('https://example.test/index.json', (_, options) => {
        signal = options.signal;
        return new Promise(() => {});
    }, 10);
    assert.equal(missing, null);
    assert.equal(signal.aborted, true);
    assert.equal(await loadBrowserAssetIndex('x', async () => new Response('<html>', {
        headers: {'content-type': 'text/html'}
    })), null);
    assert.deepEqual(await loadBrowserAssetIndex('x', async () => Response.json({urls: {a: 'b'}})),
        {urls: {a: 'b'}});
});
test('a pending optional catalog does not delay network initialization', async () => {
    let finishCatalog, started = false, logMissing;
    const logged = new Promise(resolve => { logMissing = resolve; });
    const initializing = createBrowserNetwork({
        fetchResource: () => new Promise(resolve => { finishCatalog = resolve; }),
        log: line => { if (line.includes('no bundled static files')) logMissing(); },
        stackFactory: async () => {
            started = true;
            return {_malloc: () => 1, _net_init: () => 0, _net_tick() {}, _free() {}, _net_abort() {}};
        }
    });
    try {
        // Give the initializer a turn, but do not finish the catalog fetch.
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(started, true);
        const network = await initializing;
        assert.equal(network.connected, true);
        finishCatalog(new Response('', {status: 404}));
        await logged;
        network.close();
    } finally {
        finishCatalog?.(new Response('', {status: 404}));
        (await initializing).close();
    }
});
test('SNTP diagnostics report replies without claiming guest synchronization', async () => {
    let callbacks;
    const logs = [];
    const network = await createBrowserNetwork({
        fetchResource: async () => new Response('', {status: 404}),
        log: line => logs.push(line),
        stackFactory: async cb => {
            callbacks = cb;
            return {_malloc: () => 1, _net_init: () => 0, _net_tick() {}, _free() {}, _net_abort() {}};
        }
    });
    try {
        const request = new Uint8Array(48);
        request[0] = 0x23;
        callbacks.onDatagram(2, request);
        callbacks.onDatagram(2, request);
        assert.equal(logs.filter(line => line.includes('SNTP reply')).length, 1);
        assert.match(logs.at(-1), /guest sync not confirmed/);
        network.reset();
        callbacks.onDatagram(2, request);
        assert.equal(logs.filter(line => line.includes('SNTP reply')).length, 2);
    } finally { network.close(); }
});
test('HTTP parser rejects ambiguous requests and unsupported uploads', () => {
    assert.equal(parseRequest('GET /fonts.json HTTP/1.1\r\nHost: github.com', true).url.href, 'https://github.com/fonts.json');
    for (const request of ['TRACE / HTTP/1.1\r\nHost: x', 'GET / HTTP/1.1\r\nHost: x\r\nHost: y',
        'GET / HTTP/1.1\r\nHost: x@y', 'GET / HTTP/1.1\r\nHost: x\r\nContent-Length: 4']) {
        assert.throws(() => parseRequest(request, true));
    }
});
test('Plugin Hub CORS redirect resolves to its allowlisted raw GitHub files', () => {
    assert.equal(resolveCorsRedirect('https://pluginhub.crosspointreader.com/manifest.json').href,
        'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/stable/manifest.json');
    assert.equal(resolveCorsRedirect('https://pluginhub.crosspointreader.com/device.json?lang=en').href,
        'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/stable/device.json?lang=en');
    assert.equal(resolveCorsRedirect('https://pluginhub.crosspointreader.com/other.bin').href,
        'https://pluginhub.crosspointreader.com/other.bin');
});
test('Plugin Hub manifest can be downloaded without following its non-CORS redirect', {timeout: 20000}, async () => {
    const targets = [];
    const fetchResource = async (url, options) => {
        if (new URL(url).protocol === 'file:') return localFetch(url, options);
        targets.push(new URL(url).href);
        return new Response('{"name":"pluginhub"}', {headers: {'content-type': 'application/json'}});
    };
    const response = await requestFont(true, '/manifest.json', {}, fetchResource, undefined,
        'pluginhub.crosspointreader.com');
    assert.equal(response.status, 200);
    assert.equal(response.body.toString(), '{"name":"pluginhub"}');
    assert.ok(targets.includes('https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/stable/manifest.json'));
});
test('a CORS-enabled download from an arbitrary host uses direct browser fetch', {timeout: 20000}, async () => {
    const image = Buffer.from('firmware from an unrelated update server');
    const requests = [];
    const fetchResource = async (url, options) => {
        if (new URL(url).protocol === 'file:') return localFetch(url, options);
        const target = new URL(url);
        requests.push({target, options});
        assert.equal(target.href, 'https://updates.example/releases/latest.bin');
        assert.equal(options.method, 'GET');
        assert.equal(options.mode, 'cors');
        assert.equal(options.credentials, 'omit');
        return new Response(image, {headers: {'content-type': 'application/octet-stream'}});
    };
    const response = await requestFont(true, '/releases/latest.bin', {}, fetchResource, undefined,
        'updates.example');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, image);
    assert.equal(requests.length, 1);
});
test('OPDS feed and book payload stream from CORS-enabled catalog and file hosts', {timeout: 30000}, async () => {
    const feed = Buffer.from('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Fixture</title></entry></feed>');
    const book = Buffer.from('PK\x03\x04fixture-epub-payload');
    const requested = [];
    const fetchResource = async (url, options) => {
        if (new URL(url).protocol === 'file:') return localFetch(url, options);
        const target = new URL(url);
        requested.push(target.href);
        assert.equal(options.mode, 'cors');
        assert.equal(options.credentials, 'omit');
        if (target.hostname === 'catalog.example' && target.pathname === '/opds/search') {
            assert.equal(target.searchParams.get('searchTerm'), 'fixture');
            return new Response(feed, {headers: {'content-type': 'application/atom+xml'}});
        }
        if (target.hostname === 'books.example' && target.pathname === '/books/fixture.epub') {
            return new Response(book, {headers: {'content-type': 'application/epub+zip'}});
        }
        throw new Error(`unexpected OPDS fixture request ${target.href}`);
    };
    const catalog = await requestFont(true, '/opds/search?searchTerm=fixture', {},
        fetchResource, undefined, 'catalog.example');
    assert.equal(catalog.status, 200);
    assert.deepEqual(catalog.body, feed);
    const download = await requestFont(true, '/books/fixture.epub', {},
        fetchResource, undefined, 'books.example');
    assert.equal(download.status, 200);
    assert.deepEqual(download.body, book);
    assert.equal(requested.length, 2);
});
test('a binary download exposes its decoded size for OTA', {timeout: 20000}, async () => {
    const body = Buffer.alloc(512 * 1024);
    for (let i = 0; i < body.length; i++) body[i] = (i * 17 + (i >> 8)) & 255;
    const fetchResource = async (url, options) => {
        if (new URL(url).protocol === 'file:') return localFetch(url, options);
        assert.equal(new URL(url).href, 'https://updates.example/latest.bin');
        assert.equal(options.redirect, 'follow');
        // Browsers can expose a compressed Content-Length while returning
        // decoded bytes. The guest must receive the actual decoded size.
        return new Response(body, {headers: {'content-type': 'application/octet-stream',
            'content-length': '12345'}});
    };
    const response = await requestFont(true, '/latest.bin', {}, fetchResource, undefined,
        'updates.example');
    assert.equal(response.status, 200);
    assert.equal(Number(response.headers['content-length']), body.length);
    assert.equal(response.headers['transfer-encoding'], undefined);
    assert.deepEqual(response.body, body);
});
test('a binary OTA response without Content-Length is measured before guest headers', {timeout: 20000}, async () => {
    const body = Buffer.alloc(512 * 1024, 0x6a);
    const fetchResource = async (url, options) => {
        if (new URL(url).protocol === 'file:') return localFetch(url, options);
        return new Response(body, {headers: {'content-type': 'application/octet-stream'}});
    };
    const response = await requestFont(true, '/latest.bin', {}, fetchResource, undefined,
        'updates.example');
    assert.equal(response.status, 200);
    assert.equal(Number(response.headers['content-length']), body.length);
    assert.equal(response.headers['transfer-encoding'], undefined);
    assert.deepEqual(response.body, body);
});

test('browser fetch bridge measures unknown binary length with injected stack', {timeout: 10000}, async () => {
    const body = Uint8Array.from({length: 4097}, (_, i) => i & 255);
    let callbacks, finish, parts = [];
    const network = await createBrowserNetwork({
        log() {},
        fetchResource: async url => String(url).endsWith('index.json') ?
            new Response('', {status: 404}) :
            new Response(body, {headers: {'content-type': 'application/octet-stream'}}),
        stackFactory: async cb => {
            callbacks = cb;
            return {_malloc: () => 1, _net_init: () => 0, _net_tick() {}, _free() {}, _net_abort() {},
                HEAPU8: new Uint8Array(8192),
                _net_write(id, ptr, len) { parts.push(Buffer.from(this.HEAPU8.slice(ptr, ptr + len))); return len; },
                _net_end() { finish(); }};
        }
    });
    try {
        const done = new Promise(resolve => { finish = resolve; });
        callbacks.onOpen(1, true);
        callbacks.onData(1, new TextEncoder().encode('GET /latest.bin HTTP/1.1\r\nHost: updates.example\r\n\r\n'));
        await done;
        const response = Buffer.concat(parts);
        const boundary = response.indexOf('\r\n\r\n');
        assert.match(response.subarray(0, boundary).toString(), /Content-Length: 4097/i);
        assert.doesNotMatch(response.subarray(0, boundary).toString(), /Transfer-Encoding/i);
        assert.deepEqual(response.subarray(boundary + 4), Buffer.from(body));
    } finally { network.close(); }
});

test('verified local download supports bounded and suffix ranges and invalid offsets', async () => {
    const body = Uint8Array.from([0, 1, 2, 3, 4, 5]);
    for (const [range, status, contentRange, expected] of [
        ['bytes=2-4', 206, 'bytes 2-4/6', [2,3,4]],
        ['bytes=4-', 206, 'bytes 4-5/6', [4,5]],
        ['bytes=-2', 206, 'bytes 4-5/6', [4,5]],
        ['bytes=6-', 416, 'bytes */6', []],
        ['bytes=5-3', 416, 'bytes */6', []],
        ['bytes=-0', 416, 'bytes */6', []],
        ['bytes=1-2,4-5', 200, null, [...body]],
    ]) {
        const response = localDownloadResponse(body, {method: 'GET', headers: new Headers({range})},
            {'content-encoding': 'gzip', 'etag': '"upstream"', 'content-length': '100'});
        assert.equal(response.status, status);
        assert.equal(response.headers.get('content-range'), contentRange);
        assert.equal(response.headers.get('content-length'), String(expected.length));
        assert.equal(response.headers.get('content-encoding'), null);
        assert.equal(response.headers.get('etag'), null);
        assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], expected);
    }
    const conditional = localDownloadResponse(body, {method: 'GET',
        headers: new Headers({range: 'bytes=2-', 'if-range': '"unknown"'})});
    assert.equal(conditional.status, 200);
    assert.deepEqual([...new Uint8Array(await conditional.arrayBuffer())], [...body]);
});

test('a CORS-blocked arbitrary host fails visibly after direct retries', {timeout: 20000}, async () => {
    let attempts = 0;
    const fetchResource = async (url, options) => {
        if (new URL(url).protocol === 'file:') return localFetch(url, options);
        attempts++;
        throw new TypeError('Failed to fetch');
    };
    const response = await requestFont(true, '/releases/latest.bin', {}, fetchResource, undefined,
        'updates.example');
    assert.equal(response.status, 502);
    assert.equal(attempts, 3);
    assert.match(response.body.toString(), /Download unavailable/);
});
test('DHCP discover from 0.0.0.0 traverses Ethernet/IP/UDP and gets an offer', async () => {
    const network = await createBrowserNetwork({assets, fetchResource: localFetch, log() {}});
    try {
        const p = Buffer.alloc(42 + 244);
        p.fill(255, 0, 6); mac.copy(p, 6); p.writeUInt16BE(0x800, 12);
        p[14] = 0x45; p.writeUInt16BE(p.length - 14, 16); p[22] = 64; p[23] = 17;
        p.fill(255, 30, 34); p.writeUInt16BE(checksum(p.subarray(14, 34)), 24);
        p.writeUInt16BE(68, 34); p.writeUInt16BE(67, 36); p.writeUInt16BE(p.length - 34, 38);
        p.set([1, 1, 6], 42); mac.copy(p, 70);
        p.writeUInt32BE(0x63825363, 278); p.set([53, 1, 1, 255], 282);
        network.send(p);
        const frames = [];
        let frame;
        while ((frame = network.take())) frames.push(Buffer.from(frame));
        const reply = frames.find(p => p.readUInt16BE(12) === 0x800 && p[23] === 17);
        assert.ok(reply, 'DHCP server must accept a zero source IP');
        assert.equal(reply.readUInt16BE(36), 68);
        assert.deepEqual([...reply.subarray(58, 62)], [...ip]);
        assert.equal(reply[284], 2);
    } finally { network.close(); }
});
test('Wi-Fi starts without bundled static files, and downloads go to the browser', async () => {
    const empty = new URL('./no-such-assets/', assets);
    let resolveLog;
    const logged = new Promise(resolve => { resolveLog = resolve; });
    const network = await createBrowserNetwork({assets: empty, fetchResource: localFetch,
        log: line => { if (/no bundled static files/.test(line)) resolveLog(); }});
    try { await logged; } finally { network.close(); }
});
test('an HTML answer from a development server for a missing catalog counts as no catalog', async () => {
    let resolveLog;
    const logged = new Promise(resolve => { resolveLog = resolve; });
    const html = async url => String(url).endsWith('index.json')
        ? new Response('<!doctype html><title>app</title>', {status: 200, headers: {'content-type': 'text/html'}})
        : localFetch(url);
    const network = await createBrowserNetwork({assets, fetchResource: html,
        log: line => { if (/no bundled static files/.test(line)) resolveLog(); }});
    try { await logged; } finally { network.close(); }
});
test('a blocked download returns HTTP failure rather than an empty successful file', {timeout: 20000}, async () => {
    const response = await requestFont(true, base + 'Alef_12.cpfont', {}, async (url, options) => {
        if (String(url).endsWith('.cpfont')) throw new Error('CORS blocked');
        return localFetch(url, options);
    });
    assert.equal(response.status, 502);
    assert.match(response.body.toString(), /Download unavailable/);
});
test('transient browser fetch failures retry and then complete the guest download', {timeout: 20000}, async () => {
    let attempts = 0;
    const data = await readFile(new URL('Alef_12.cpfont', assets));
    const fetchResource = async (url, options) => {
        if (new URL(url).protocol === 'file:') return localFetch(url, options);
        attempts++;
        if (attempts === 1) throw new TypeError('Failed to fetch');
        return new Response(data, {headers: {'Content-Length': String(data.length)}});
    };
    const response = await requestFont(true, base + 'retry.cpfont', {}, fetchResource);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, data);
    assert.equal(attempts, 2);
});
test('persistent upstream gateway errors are retried and preserved', {timeout: 20000}, async () => {
    let attempts = 0;
    const fetchResource = async (url, options) => {
        if (new URL(url).protocol === 'file:') return localFetch(url, options);
        attempts++;
        return new Response('upstream unavailable', {status: 502});
    };
    const response = await requestFont(true, base + 'unavailable.cpfont', {}, fetchResource);
    assert.equal(response.status, 502);
    assert.match(response.body.toString(), /upstream unavailable/);
    assert.equal(attempts, 3);
});
test('stream failure aborts a partial response', {timeout: 20000}, async () => {
    await assert.rejects(requestFont(true, base + 'Alef_12.cpfont', {}, async (url, options) => {
        if (!String(url).endsWith('.cpfont')) return localFetch(url, options);
        return new Response(new ReadableStream({start(controller) {
            controller.enqueue(new Uint8Array(8192));
            setTimeout(() => controller.error(new Error('truncated source')), 100);
        }}));
    }), /reset|aborted|hang up/i);
});
test('closing the runtime aborts an outstanding fetch and clears queued frames', {timeout: 10000}, async () => {
    let started;
    const fetching = new Promise(resolve => { started = resolve; });
    let signal;
    const network = await createBrowserNetwork({assets, log() {}, fetchResource: (url, options) => {
        if (!String(url).endsWith('.cpfont')) return localFetch(url, options);
        signal = options.signal;
        started();
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), {once: true}));
    }});
    const guest = new Guest(network, 80);
    try {
        await new Promise(resolve => guest.once('connect', resolve));
        guest.write(`GET ${base}Alef_12.cpfont HTTP/1.1\r\nHost: github.com\r\n\r\n`);
        await fetching;
        network.close();
        assert.equal(signal.aborted, true);
        assert.equal(network.connected, false);
        assert.equal(network.take(), undefined);
        network.close(); // idempotent
    } finally { guest.destroy(); network.close(); }
});
test('unknown-length responses stream with valid chunk framing', {timeout: 20000}, async () => {
    const response = await requestFont(true, base + 'Alef_12.cpfont', {}, async (url, options) => {
        const original = await localFetch(url, options);
        return String(url).endsWith('.cpfont') ? new Response(original.body) : original;
    });
    assert.deepEqual(response.body, await readFile(new URL('Alef_12.cpfont', assets)));
});
test('TLS download resumes intact after the guest stops acknowledging packets', {timeout: 20000}, async () => {
    const response = await requestFont(true, base + 'Alef_12.cpfont', {}, localFetch,
        {stallAfter: 65536, stallMs: 150});
    assert.deepEqual(response.body, await readFile(new URL('Alef_12.cpfont', assets)));
});
test('network throughput benchmark', {skip: !process.env.BENCH_NETWORK, timeout: 60000}, async t => {
    const expected = Buffer.alloc(2 * 1024 * 1024);
    for (let i = 0; i < expected.length; i++) expected[i] = (i * 31 + (i >> 8)) & 255;
    const fetchResource = (url, options) => String(url).endsWith('.cpfont') ?
        new Response(expected, {headers: {'Content-Length': String(expected.length)}}) : localFetch(url, options);
    for (const secure of [false, true]) {
        const samples = [];
        for (let i = 0; i < 2; i++) {
            const start = performance.now();
            const response = await requestFont(secure, base + 'Alef_12.cpfont', {}, fetchResource, {pollMs: 10});
            const seconds = (performance.now() - start) / 1000;
            assert.deepEqual(response.body, expected);
            samples.push({seconds, mibPerSecond: expected.length / 1048576 / seconds});
        }
        t.diagnostic(JSON.stringify({protocol: secure ? 'TLS' : 'TCP', bytes: expected.length, pollMs: 10, samples}));
    }
});

test('stock update over HTTP uses HTTPS transport on a secure page and preserves device headers', {timeout: 20000}, async () => {
    let calls = 0;
    const fetchResource = async (url, options) => {
        if (new URL(url).protocol === 'file:') return localFetch(url, options);
        calls++;
        assert.equal(String(url), 'https://api-prod.xteink.cc/api/v1/check-update?current_version=V7.2.5');
        assert.equal(options.headers.get('device_id'), 'synthetic-test-id');
        assert.equal(options.headers.get('device_type'), 'test-model');
        assert.equal(options.headers.get('device_version'), 'V7.2.5');
        assert.equal(options.headers.get('request_source'), 'eink');
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        return new Response('{"code":0}', {headers: {'content-type': 'application/json'}});
    };
    const response = await requestFont(false, '/api/v1/check-update?current_version=V7.2.5',
        {}, fetchResource, undefined, 'api-prod.xteink.cc',
        {device_id: 'synthetic-test-id', device_type: 'test-model',
            device_version: 'V7.2.5', request_source: 'eink'}, {securePage: true});
    assert.equal(response.status, 200);
    assert.equal(response.body.toString(), '{"code":0}');
    assert.equal(calls, 1);
});

test('device headers stay on the original update API and never go to mirrors', () => {
    const request = parseRequest('GET /api/v1/check-update HTTP/1.1\r\nHost: api-prod.xteink.cc\r\ndevice_id: synthetic-test-id', false);
    const target = browserFetchTarget(request.url, true);
    assert.equal(target.protocol, 'https:');
    assert.equal(browserFetchTarget(request.url, false).protocol, 'http:');
    assert.equal(browserRequestHeaders(request, target).get('device_id'), 'synthetic-test-id');
    assert.equal(browserRequestHeaders(request, new URL('https://mirror.example/')).has('device_id'), false);
    assert.equal(browserRequestHeaders(request, target, true).has('device_id'), false);
});

test('stock CDN fallback accepts only matching local XOTA images', async () => {
    const url = 'https://overseas-cdn-file.xteink.com/firmware/encrypted/model/update.xota';
    assert.equal(stockXotaName(url), 'update.xota');
    assert.equal(stockXotaName(url.replace('https:', 'http:')), null);
    assert.equal(stockXotaName(url.replace('xteink.com', 'xteink.com.example.org')), null);
    assert.equal(stockXotaName(url.replace('/encrypted/', '/other/')), null);
    const bytes = new Uint8Array(32);
    bytes.set([88, 79, 84, 65]);
    const file = new File([bytes], 'update.xota');
    assert.equal((await readStockXota(file, 'update.xota')).byteLength, 32);
    await assert.rejects(readStockXota(file, 'other.xota'));
    await assert.rejects(readStockXota(new File([new Uint8Array(32)], 'update.xota'), 'update.xota'));
});

test('user-selected XOTA is returned on the next guest retry', {timeout: 10000}, async () => {
    let callbacks, select, finish, parts = [], attempts = 0;
    const url = 'https://overseas-cdn-file.xteink.com/firmware/encrypted/model/update.xota';
    const network = await createBrowserNetwork({
        log() {},
        fetchResource: async target => {
            if (String(target).endsWith('index.json')) return new Response('', {status: 404});
            attempts++;
            throw new TypeError('CORS blocked');
        },
        onStockDownload(target, name, onFile) {
            assert.equal(target.href, url);
            assert.equal(name, 'update.xota');
            select = onFile;
        },
        stackFactory: async cb => {
            callbacks = cb;
            return {_malloc: () => 1, _net_init: () => 0, _net_tick() {}, _free() {}, _net_abort() {},
                HEAPU8: new Uint8Array(8192),
                _net_write(id, ptr, len) { parts.push(Buffer.from(this.HEAPU8.slice(ptr, ptr + len))); return len; },
                _net_end() { finish(); }};
        }
    });
    async function request(id, range = '') {
        parts = [];
        const done = new Promise(resolve => { finish = resolve; });
        callbacks.onOpen(id, true);
        callbacks.onData(id, new TextEncoder().encode(
            'GET /firmware/encrypted/model/update.xota HTTP/1.1\r\nHost: overseas-cdn-file.xteink.com\r\n' +
            (range ? 'Range: ' + range + '\r\n' : '') + '\r\n'));
        await done;
        return Buffer.concat(parts);
    }
    try {
        assert.match((await request(1)).toString(), /HTTP\/1.1 502/);
        assert.equal(attempts, 3);
        assert.equal(typeof select, 'function');
        const image = new Uint8Array(32);
        image.set([88, 79, 84, 65]);
        select(await readStockXota(new File([image], 'update.xota'), 'update.xota'));
        const response = await request(2);
        assert.match(response.toString(), /HTTP\/1.1 200/);
        assert.match(response.toString(), /Content-Length: 32/i);
        assert.deepEqual(response.subarray(-32), Buffer.from(image));
        const resumed = await request(3, 'bytes=20-');
        assert.match(resumed.toString(), /HTTP\/1.1 206/);
        assert.match(resumed.toString(), /Content-Range: bytes 20-31\/32/i);
        assert.deepEqual(resumed.subarray(-12), Buffer.from(image.subarray(20)));
        assert.equal(attempts, 3);
    } finally { network.close(); }
});

test('stock bridge is restricted to official XOTA resources', () => {
    const source = 'https://overseas-cdn-file.xteink.com/firmware/encrypted/ESP32S3_X4_CLA_Licorice/id/ota_type_1/update.xota?token=test';
    const bridge = 'https://crs-proxy.awg-home.ru';
    assert.equal(stockBridgeTarget(source, bridge).href, bridge + '/' + source);
    assert.equal(stockBridgeTarget(source.replace('xteink.com', 'xteink.com.example.org'), bridge), null);
    assert.equal(stockBridgeTarget(source, 'http://proxy.example'), null);
    assert.equal(stockBridgeTarget(source.replace('ota_type_1', 'other'), bridge), null);
});

test('stock bridge rejects partial, oversized, truncated and non-XOTA responses', async () => {
    const image = new Uint8Array(32);
    image.set([88, 79, 84, 65]);
    assert.deepEqual(new Uint8Array(await readStockBridgeImage(new Response(image))), image);
    await assert.rejects(readStockBridgeImage(new Response(image, {status: 206})), /returned 206/);
    await assert.rejects(readStockBridgeImage(new Response(image, {
        headers: {'content-length': '33554433'}
    })), /exceeds/);
    await assert.rejects(readStockBridgeImage(new Response(image, {
        headers: {'content-length': '33'}
    })), /Incomplete/);
    await assert.rejects(readStockBridgeImage(new Response(new Uint8Array(32))), /not return an XOTA/);
    let cancelled = false;
    const stream = new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(17 * 1024 * 1024)); },
        cancel() { cancelled = true; }
    });
    await assert.rejects(readStockBridgeImage(new Response(stream)), /exceeds/);
    assert.equal(cancelled, true);
});

test('blocked stock CDN is downloaded automatically through the project bridge', {timeout: 10000}, async () => {
    const source = 'https://overseas-cdn-file.xteink.com/firmware/encrypted/ESP32S3_X4_CLA_Licorice/id/ota_type_1/update.xota';
    let callbacks, finish, parts = [], direct = 0, proxied = 0, prompts = 0;
    const image = Uint8Array.from({length: 32}, (_, i) => i);
    image.set([88, 79, 84, 65]);
    const network = await createBrowserNetwork({
        log() {}, stockBridge: 'https://crs-proxy.awg-home.ru',
        onStockDownload() { prompts++; },
        fetchResource: async (target, options) => {
            const url = String(target);
            if (url.endsWith('index.json')) return new Response('', {status: 404});
            if (url === source) { direct++; throw new TypeError('CORS blocked'); }
            assert.equal(url, 'https://crs-proxy.awg-home.ru/' + source);
            assert.equal(options.credentials, 'omit');
            proxied++;
            return new Response(image, {headers: {'content-length': String(image.length)}});
        },
        stackFactory: async cb => {
            callbacks = cb;
            return {_malloc: () => 1, _net_init: () => 0, _net_tick() {}, _free() {}, _net_abort() {},
                HEAPU8: new Uint8Array(8192),
                _net_write(id, ptr, len) { parts.push(Buffer.from(this.HEAPU8.slice(ptr, ptr + len))); return len; },
                _net_end() { finish(); }};
        }
    });
    async function request(id, range = null) {
        parts = [];
        const done = new Promise(resolve => { finish = resolve; });
        callbacks.onOpen(id, true);
        callbacks.onData(id, new TextEncoder().encode(
            'GET /firmware/encrypted/ESP32S3_X4_CLA_Licorice/id/ota_type_1/update.xota HTTP/1.1\r\nHost: overseas-cdn-file.xteink.com\r\n' +
            (range ? 'Range: ' + range + '\r\n' : '') + '\r\n'));
        await done;
        return Buffer.concat(parts);
    }
    try {
        const response = await request(1);
        assert.equal(direct, 1);
        assert.equal(proxied, 1);
        assert.equal(prompts, 0);
        assert.match(response.toString(), /HTTP\/1.1 200/);
        assert.deepEqual(response.subarray(-image.length), Buffer.from(image));
        const resumed = await request(2, 'bytes=20-');
        assert.match(resumed.toString(), /HTTP\/1.1 206/);
        assert.match(resumed.toString(), /Content-Range: bytes 20-31\/32/i);
        assert.deepEqual(resumed.subarray(-12), Buffer.from(image.subarray(20)));
        assert.equal(proxied, 1, 'same verified image should not be downloaded again');
        const invalid = await request(3, 'bytes=32-');
        assert.match(invalid.toString(), /HTTP\/1.1 416/);
        assert.equal(prompts, 0);
    } finally { network.close(); }
});

test('HTTP uploads preserve binary bodies across TCP fragments without retrying mutations', {timeout: 10000}, async () => {
    let callbacks, finish, parts = [], calls = 0;
    const body = Uint8Array.from([0, 255, 13, 10, 128, 42]);
    const network = await createBrowserNetwork({
        log() {},
        fetchResource: async (target, options) => {
            if (String(target).endsWith('index.json')) return new Response('', {status: 404});
            calls++;
            assert.equal(String(target), 'https://example.org/api');
            assert.equal(options.method, 'POST');
            assert.equal(options.redirect, 'error');
            assert.equal(options.headers.get('content-type'), 'application/octet-stream');
            assert.deepEqual(options.body, body);
            return new Response('ok', {headers: {'content-length': '2'}});
        },
        stackFactory: async cb => {
            callbacks = cb;
            return {_malloc: () => 1, _net_init: () => 0, _net_tick() {}, _free() {}, _net_abort() {},
                HEAPU8: new Uint8Array(8192),
                _net_write(id, ptr, len) { parts.push(Buffer.from(this.HEAPU8.slice(ptr, ptr + len))); return len; },
                _net_end() { finish(); }};
        }
    });
    try {
        const done = new Promise(resolve => { finish = resolve; });
        callbacks.onOpen(1, true);
        const header = new TextEncoder().encode('POST /api HTTP/1.1\r\nHost: example.org\r\nContent-Type: application/octet-stream\r\nContent-Length: 6\r\n\r\n');
        callbacks.onData(1, header.subarray(0, header.length - 2));
        callbacks.onData(1, Uint8Array.from([...header.subarray(header.length - 2), ...body.subarray(0, 2)]));
        callbacks.onData(1, body.subarray(2));
        await done;
        assert.equal(calls, 1);
        assert.match(Buffer.concat(parts).toString(), /HTTP\/1.1 200/);
    } finally { network.close(); }
});

test('HTTP uploads reject unsupported framing and excessive lengths', () => {
    assert.equal(parseRequest('POST / HTTP/1.1\r\nHost: example.org\r\nContent-Length: 6', true).bodyLength, 6);
    for (const header of ['Content-Length: 1048577', 'Content-Length: -1', 'Transfer-Encoding: chunked']) {
        assert.throws(() => parseRequest('POST / HTTP/1.1\r\nHost: example.org\r\n' + header, true));
    }
});

test('TLS relay reads SNI across records and TCP fragments', () => {
    const host = Buffer.from('api-prod.xteink.cc');
    const u16 = n => Buffer.from([n >> 8, n & 255]);
    const entry = Buffer.concat([Buffer.from([0]), u16(host.length), host]);
    const sni = Buffer.concat([u16(entry.length), entry]);
    const extension = Buffer.concat([u16(0), u16(sni.length), sni]);
    const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0]),
        u16(2), Buffer.from([0x13, 1, 1, 0]), u16(extension.length), extension]);
    const hello = Buffer.concat([Buffer.from([1, 0, body.length >> 8, body.length & 255]), body]);
    const record = part => Buffer.concat([Buffer.from([22, 3, 3]), u16(part.length), part]);
    const wire = Buffer.concat([record(hello.subarray(0, 9)), record(hello.subarray(9))]);
    for (let i = 0; i < wire.length; i++) assert.equal(clientHelloServerName(wire.subarray(0, i)), null);
    assert.equal(clientHelloServerName(wire), host.toString());
    assert.throws(() => clientHelloServerName(Buffer.from([23, 3, 3, 0, 0])), /Invalid TLS/);
});

test('configured TLS relay forwards encrypted bytes without terminating TLS', async () => {
    const original = globalThis.WebSocket;
    let callbacks, socket, written = [], ended = false, aborted = [];
    class FakeSocket {
        constructor(url) { this.url = url; this.readyState = 0; this.sent = []; socket = this; }
        send(data) { this.sent.push(typeof data === 'string' ? data : Uint8Array.from(data)); }
        close() { this.readyState = 3; }
    }
    globalThis.WebSocket = FakeSocket;
    let network;
    try {
        network = await createBrowserNetwork({
            tlsRelay: {url: 'wss://relay.example/ws', token: 'test-token'}, relayReadyTimeoutMs: 100,
            log() {}, fetchResource: async () => new Response('', {status: 404}),
            stackFactory: async cb => {
                callbacks = cb;
                return {_malloc: () => 1, _net_init(mode) { assert.equal(mode, 1); return 0; },
                    _net_tick() {}, _free() {}, _net_abort(id) { aborted.push(id); callbacks.onClose(id); }, HEAPU8: new Uint8Array(8192),
                    _net_write(id, ptr, len) { written.push(this.HEAPU8.slice(ptr, ptr + len)); return len; },
                    _net_end(id) { ended = true; callbacks.onClose(id); }};
            }
        });
        const host = Buffer.from('example.org'), u16 = n => Buffer.from([n >> 8, n & 255]);
        const entry = Buffer.concat([Buffer.from([0]), u16(host.length), host]);
        const ext = Buffer.concat([u16(0), u16(entry.length + 2), u16(entry.length), entry]);
        const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0]),
            u16(2), Buffer.from([0x13, 1, 1, 0]), u16(ext.length), ext]);
        const hello = Buffer.concat([Buffer.from([1, 0, body.length >> 8, body.length & 255]), body]);
        const wire = Buffer.concat([Buffer.from([22, 3, 3]), u16(hello.length), hello]);
        callbacks.onOpen(1, 2);
        callbacks.onData(1, wire.subarray(0, 7));
        assert.equal(socket, undefined);
        callbacks.onData(1, wire.subarray(7));
        assert.equal(socket.url, 'wss://relay.example/ws');
        socket.readyState = 1; socket.onopen();
        assert.deepEqual(JSON.parse(socket.sent[0]), {host: 'example.org', token: 'test-token', flow: 1});
        socket.onmessage({data: '{"ready":true,"flow":1}'});
        assert.deepEqual(Buffer.concat(socket.sent.slice(1)), wire);
        socket.onmessage({data: Uint8Array.from([22, 3, 3, 0, 1, 42]).buffer});
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(Buffer.concat(written), Buffer.from([22, 3, 3, 0, 1, 42]));
        assert.equal(socket.sent.at(-1), '{"ack":1}');
        socket.onclose({wasClean: true, code: 1000});
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(ended, true);
        ended = false;
        callbacks.onOpen(2, 2);
        callbacks.onData(2, wire);
        socket.readyState = 1; socket.onopen();
        socket.onclose({wasClean: true, code: 1008});
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(aborted, [2], 'rejected relay must reset TCP, not report EOF');
        assert.equal(ended, false);
        callbacks.onOpen(3, 2);
        callbacks.onData(3, wire);
        socket.readyState = 1; socket.onopen();
        socket.onmessage({data: '{"ready":true,"flow":1}'});
        socket.onclose({wasClean: false, code: 1006});
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(aborted, [2, 3], 'interrupted relay must reset TCP');
        assert.equal(ended, false);
        callbacks.onOpen(4, 2);
        callbacks.onData(4, wire);
        socket.readyState = 1; socket.onopen();
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.deepEqual(aborted, [2, 3, 4], 'unresponsive relay must reset TCP');
        assert.equal(ended, false);
        assert.equal(socket.readyState, 3);
        callbacks.onOpen(5, 2);
        callbacks.onData(5, wire.subarray(0, 7));
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.deepEqual(aborted, [2, 3, 4, 5], 'incomplete ClientHello must time out');

    } finally { network?.close(); globalThis.WebSocket = original; }
});
