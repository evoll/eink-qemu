/* lwIP and TLS stay in this page; fetch supplies HTTP response bodies.
 * SPDX-License-Identifier: GPL-2.0-or-later */
import createStack from './browser-net.mjs';
const encoder = new TextEncoder();
const decoder = new TextDecoder('latin1');
const gateway = [10, 0, 2, 2];
const retryDelays = [250, 750];
const maxBufferedDownload = 16 * 1024 * 1024;
const maxRequestBody = 1024 * 1024;
const maxXotaDownload = 32 * 1024 * 1024;
const corsRedirects = {
    'pluginhub.crosspointreader.com': {
        '/manifest.json': 'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/stable/manifest.json',
        '/device.json': 'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/stable/device.json',
        '/plugin.js': 'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/stable/plugin.js',
        '/README.md': 'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/stable/README.md',
        '/DETAILS.md': 'https://raw.githubusercontent.com/crosspoint-reader/crosspoint-plugin-hub/stable/DETAILS.md'
    }
};

export function resolveCorsRedirect(input) {
    const url = new URL(input);
    const paths = Object.hasOwn(corsRedirects, url.hostname) ? corsRedirects[url.hostname] : null;
    const mirror = paths && Object.hasOwn(paths, url.pathname) ? paths[url.pathname] : null;
    if (!mirror) return url;
    const target = new URL(mirror);
    target.search = url.search;
    return target;
}

// A secure page cannot fetch an HTTP subresource. Upgrade the transport
// where possible while leaving the guest's HTTP response and URL unchanged.
export function browserFetchTarget(input, securePage) {
    const target = new URL(input);
    if (securePage && target.protocol === 'http:') target.protocol = 'https:';
    return target;
}

// These headers identify the device to the stock update service. Never
// forward them to mirrors or follow redirects with them to another origin.
export function browserRequestHeaders(request, target, isMirror = false) {
    const headers = new Headers();
    for (const name of ['range', 'accept']) {
        if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    }
    if (!isMirror && target.origin === request.url.origin) {
        const blocked = new Set(['host', 'connection', 'content-length', 'transfer-encoding',
            'keep-alive', 'te', 'trailer', 'upgrade', 'cookie', 'cookie2', 'origin',
            'referer', 'accept-encoding', 'accept-charset', 'user-agent', 'via', 'expect',
            'access-control-request-headers', 'access-control-request-method',
            'device_id', 'device_type', 'device_version', 'request_source']);
        for (const [name, value] of request.headers) {
            if (!blocked.has(name) && !name.startsWith('sec-') && !name.startsWith('proxy-')) {
                headers.set(name, value);
            }
        }
    }
    const stockApi = !isMirror &&
        ['api-prod.xteink.cc', 'api-prod.xteink.cn'].includes(request.url.hostname) &&
        target.origin === browserFetchTarget(request.url, target.protocol === 'https:').origin &&
        request.url.pathname === '/api/v1/check-update';
    if (stockApi) {
        for (const name of ['device_id', 'device_type', 'device_version', 'request_source']) {
            if (request.headers.has(name)) headers.set(name, request.headers.get(name));
        }
    }
    return headers;
}

// Some stock CDN responses omit CORS headers. A user can download the
// encrypted file directly and explicitly select it for the next guest retry.
const stockCdnHosts = new Set([
    'overseas-cdn-file.xteink.com',
    'overseas-static-file.xteink.com',
    'overseas-static-file.oss-ap-southeast-1.aliyuncs.com'
]);
export function stockXotaName(input) {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !stockCdnHosts.has(url.hostname) || !url.pathname.startsWith('/firmware/encrypted/')) return null;
    const name = url.pathname.split('/').pop();
    return /^[A-Za-z0-9_.-]+\.xota$/i.test(name) ? name : null;
}

// The project-owned bridge accepts only these official XOTA paths. It is
// used after direct browser fetch fails, never as a general network proxy.
export function stockBridgeTarget(input, bridgeBase) {
    if (!bridgeBase) return null;
    const url = new URL(input);
    if (!stockXotaName(url) || !['overseas-cdn-file.xteink.com',
        'overseas-static-file.oss-ap-southeast-1.aliyuncs.com'].includes(url.hostname) ||
        !/^\/firmware\/encrypted\/(ESP32S3_X4_TL_Licorice|ESP32S3_X4_CLA_Licorice|ESP32S3_X4_TL_SSD1677|ESP32S3_X4_CLA_SSD1677)\/[^/]+\/ota_type_[01]\/[^/]+\.xota$/.test(url.pathname)) return null;
    const base = new URL(bridgeBase);
    if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' ||
        base.search || base.hash) return null;
    return new URL(base.origin + '/' + url.href);
}

export async function readStockXota(file, expectedName) {
    if (!file || file.name !== expectedName || file.size < 20 || file.size > maxXotaDownload) {
        throw new Error('Select the matching .xota file (maximum 32 MiB).');
    }
    const body = await file.arrayBuffer();
    const magic = new Uint8Array(body, 0, 4);
    if (String.fromCharCode(...magic) !== 'XOTA') throw new Error('The selected file is not an XOTA image.');
    return body;
}

// The CDN bridge returns whole encrypted XOTA files, not a byte-range API.
// Read a bounded whole response once; the firmware still authenticates and
// installs the original image, and local ranges are slices of those bytes.
export async function readStockBridgeImage(response) {
    if (response.status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Stock CDN bridge returned ${response.status}`);
    }
    const reader = response.body.getReader();
    const parts = [];
    let size = 0;
    try {
        const declared = response.headers.get('content-length');
        if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxXotaDownload) {
            throw new Error('Stock CDN bridge image exceeds 32 MiB');
        }
        while (true) {
            const {done, value} = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxXotaDownload) throw new Error('Stock CDN bridge image exceeds 32 MiB');
            parts.push(value);
        }
        if (size < 20 || (declared !== null && /^\d+$/.test(declared) &&
            !response.headers.has('content-encoding') && Number(declared) !== size)) {
            throw new Error('Incomplete stock CDN bridge image');
        }
        const body = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { body.set(part, offset); offset += part.byteLength; }
        if (String.fromCharCode(...body.subarray(0, 4)) !== 'XOTA') {
            throw new Error('Stock CDN bridge did not return an XOTA image');
        }
        return body.buffer;
    } finally { await reader.cancel().catch(() => {}); }
}

// The local fallback is a complete verified resource, not a live HTTP
// origin. Honor single byte ranges so guest download retries can resume.
export function localDownloadResponse(body, request, headers = new Headers()) {
    const total = body.byteLength;
    const h = new Headers(headers);
    // The local bytes are decoded; these upstream fields no longer describe
    // them. A validator cannot be reused for a decoded representation.
    for (const name of ['content-encoding', 'content-range', 'etag', 'last-modified']) h.delete(name);
    h.set('accept-ranges', 'bytes');
    h.set('content-length', String(total));
    const range = request.method === 'GET' && !request.headers.has('if-range') ?
        request.headers.get('range') : null;
    const match = range && /^bytes=(\d*)-(\d*)$/i.exec(range);
    // Unsupported range syntax can be ignored (HTTP permits a full 200).
    if (!match || (!match[1] && !match[2])) return new Response(body, {headers: h});
    let start, end;
    if (match[1]) {
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    } else {
        const suffix = Number(match[2]);
        start = Math.max(0, total - suffix);
        end = total - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || start >= total || end < start) {
        h.set('content-range', 'bytes */' + total);
        h.set('content-length', '0');
        return new Response(null, {status: 416, headers: h});
    }
    h.set('content-range', `bytes ${start}-${end}/${total}`);
    h.set('content-length', String(end - start + 1));
    return new Response(body.slice(start, end + 1), {status: 206, headers: h});
}

function showStockDownload(url, name, onFile) {
    if (typeof document === 'undefined') return;
    let panel = document.getElementById('stock-download-panel');
    if (panel) return;
    panel = document.createElement('section');
    panel.id = 'stock-download-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Stock firmware download');
    Object.assign(panel.style, {position: 'fixed', bottom: '8px', left: '8px', right: '8px',
        zIndex: '10000', background: '#fff', color: '#222', border: '1px solid #888',
        borderRadius: '8px', padding: '12px', font: '14px system-ui', boxShadow: '0 2px 12px #0005'});
    const title = document.createElement('strong');
    title.textContent = 'Browser could not access the stock firmware CDN';
    const info = document.createElement('p');
    info.textContent = 'Download the file, select it here, then retry Update on the device. ' + name;
    const link = document.createElement('a');
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '1. Download from Xteink';
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.xota';
    input.setAttribute('aria-label', '2. Select downloaded XOTA file');
    input.style.display = 'block';
    input.style.marginTop = '8px';
    const status = document.createElement('p');
    status.setAttribute('aria-live', 'polite');
    input.onchange = async () => {
        if (!input.files?.[0]) return;
        try {
            const body = await readStockXota(input.files[0], name);
            onFile(body);
            status.textContent = 'File ready. Retry Update on the device.';
            input.disabled = true;
        } catch (error) { status.textContent = error.message; }
    };
    const close = document.createElement('button');
    close.textContent = 'Close';
    close.onclick = () => panel.remove();
    panel.append(title, info, link, input, status, close);
    document.body.append(panel);
}

export function replyDatagram(service, request, now = Date.now()) {
    const view = new DataView(request.buffer, request.byteOffset, request.byteLength);
    if (service === 0) {
        if (request.length < 240 || request[0] !== 1 || request[1] !== 1 || request[2] !== 6 ||
            view.getUint32(236) !== 0x63825363) return null;
        let type;
        for (let i = 240; i < request.length;) {
            const tag = request[i++];
            if (tag === 255) break;
            if (tag === 0) continue;
            const length = request[i++];
            if (length === undefined || i + length > request.length) return null;
            if (tag === 53 && length === 1) type = request[i];
            i += length;
        }
        if (type !== 1 && type !== 3) return null;
        const reply = new Uint8Array(300);
        reply.set(request.subarray(0, 44));
        reply[0] = 2;
        reply.set([0, 0, 0, 0], 12); // ciaddr
        reply.set([10, 0, 2, 15], 16);
        reply.set(gateway, 20);
        reply.set([99, 130, 83, 99, 53, 1, type === 1 ? 2 : 5,
            54, 4, ...gateway, 1, 4, 255, 255, 255, 0,
            3, 4, ...gateway, 6, 4, ...gateway, 42, 4, ...gateway,
            51, 4, 0, 1, 81, 128, 255], 236);
        return reply;
    }
    if (service === 1) {
        if (request.length < 17 || request[2] & 0x80 || view.getUint16(4) !== 1) return null;
        let end = 12;
        while (end < request.length && request[end]) {
            const length = request[end];
            if (length > 63 || end + length + 1 >= request.length) return null;
            end += length + 1;
        }
        end += 5;
        if (end > request.length) return null;
        const isA = view.getUint16(end - 4) === 1 && view.getUint16(end - 2) === 1;
        const reply = new Uint8Array(end + (isA ? 16 : 0));
        reply.set(request.subarray(0, end));
        reply[2] = 0x81; reply[3] = 0x80;
        reply.fill(0, 6, 12); reply[7] = isA ? 1 : 0;
        if (isA) reply.set([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...gateway], end);
        return reply;
    }
    if (service === 2) {
        if (request.length < 48 || (request[0] & 7) !== 3) return null;
        const version = (request[0] >> 3) & 7;
        if (version < 3 || version > 4) return null;
        const reply = new Uint8Array(48);
        // Echo the client's NTP version; some embedded SNTP clients reject
        // a different version. The browser clock is the local time source.
        reply.set([(version << 3) | 4, 1, 6, 0xec]);
        reply.set([76, 79, 67, 76], 12); // LOCL: browser clock, not an upstream NTP server.
        reply.set(request.subarray(40, 48), 24);
        const v = new DataView(reply.buffer);
        for (const offset of [16, 32, 40]) {
            v.setUint32(offset, Math.floor(now / 1000) + 2208988800);
            v.setUint32(offset + 4, (now % 1000) / 1000 * 4294967296);
        }
        return reply;
    }
    return null;
}

export function parseRequest(header, tls) {
    const [line, ...lines] = header.split('\r\n');
    const match = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (\/\S*) HTTP\/1\.[01]$/.exec(line);
    if (!match) throw new Error('Unsupported HTTP request method or target');
    const headers = new Headers();
    for (const line of lines) {
        if (!line) continue;
        const colon = line.indexOf(':');
        if (colon < 1) throw new Error('Malformed HTTP header');
        const name = line.slice(0, colon).toLowerCase();
        if (headers.has(name)) throw new Error('Duplicate HTTP header');
        headers.set(name, line.slice(colon + 1).trim());
    }
    const host = headers.get('host');
    const lengthText = headers.get('content-length') ?? '0';
    const bodyLength = Number(lengthText);
    if (!host || /[\s/@#?\\]/.test(host) || headers.has('transfer-encoding') ||
        !/^\d+$/.test(lengthText) || !Number.isSafeInteger(bodyLength) || bodyLength > maxRequestBody ||
        (['GET', 'HEAD'].includes(match[1]) && bodyLength !== 0)) {
        throw new Error('Invalid or oversized HTTP request');
    }
    const url = new URL(`${tls ? 'https' : 'http'}://${host}${match[2]}`);
    if (url.username || url.password || url.hash) throw new Error('Invalid download URL');
    return {url, method: match[1], headers, bodyLength};
}

// Return the SNI hostname once a complete ClientHello is available.
// TLS handshake messages may span records and TCP segments.
export function clientHelloServerName(bytes) {
    const fragments = [];
    let offset = 0, total = 0;
    while (offset + 5 <= bytes.length) {
        if (bytes[offset] !== 22 || bytes[offset + 1] !== 3) throw new Error('Invalid TLS record');
        const size = (bytes[offset + 3] << 8) | bytes[offset + 4];
        if (size > 18432) throw new Error('Oversized TLS record');
        if (offset + 5 + size > bytes.length) return null;
        fragments.push(bytes.subarray(offset + 5, offset + 5 + size));
        total += size;
        offset += 5 + size;
        if (total < 4) continue;
        const hello = new Uint8Array(total);
        let cursor = 0;
        for (const fragment of fragments) { hello.set(fragment, cursor); cursor += fragment.length; }
        if (hello[0] !== 1) throw new Error('Expected TLS ClientHello');
        const length = (hello[1] << 16) | (hello[2] << 8) | hello[3];
        if (total < length + 4) continue;
        const end = length + 4;
        let i = 4 + 2 + 32;
        function take8() { if (i >= end) throw new Error('Invalid ClientHello'); return hello[i++]; }
        function take16() { return (take8() << 8) | take8(); }
        const sessionBytes = take8(); i += sessionBytes;
        const cipherBytes = take16(); i += cipherBytes;
        const compressionBytes = take8(); i += compressionBytes;
        if (i === end) throw new Error('TLS SNI is required');
        const extensionsEnd = i + 2 + take16();
        if (extensionsEnd > end) throw new Error('Invalid TLS extensions');
        while (i + 4 <= extensionsEnd) {
            const type = take16(), size = take16(), next = i + size;
            if (next > extensionsEnd) throw new Error('Invalid TLS extension');
            if (type === 0) {
                const listEnd = i + 2 + take16();
                if (listEnd > next) throw new Error('Invalid TLS SNI');
                while (i + 3 <= listEnd) {
                    const kind = take8(), count = take16();
                    if (i + count > listEnd) throw new Error('Invalid TLS SNI name');
                    if (kind === 0) {
                        const host = new TextDecoder('ascii', {fatal: true}).decode(hello.subarray(i, i + count)).toLowerCase();
                        if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ||
                            host.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) {
                            throw new Error('Invalid TLS server name');
                        }
                        return host;
                    }
                    i += count;
                }
            }
            i = next;
        }
        throw new Error('TLS SNI is required');
    }
    return null;
}

function configuredRelay() {
    let hash;
    try { hash = globalThis.parent?.location.hash || globalThis.location?.hash; }
    catch { hash = globalThis.location?.hash; }
    if (!hash) return null;
    const params = new URLSearchParams(hash.slice(1));
    const endpoint = params.get('tlsRelay'), token = params.get('relayToken');
    if (!endpoint || !token) return null;
    try {
        const url = new URL(endpoint);
        if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) return null;
        return {url: url.href, token};
    } catch { return null; }
}

// The optional catalog must never block the guest's boot indefinitely.
export async function loadBrowserAssetIndex(url, fetchResource, timeoutMs = 2000) {
    const controller = new AbortController();
    let timer;
    try {
        return await Promise.race([
            (async () => {
                const response = await fetchResource(url, {signal: controller.signal});
                if (!response.ok || /html/i.test(response.headers?.get?.('content-type') ?? '')) return null;
                const index = await response.json();
                if (!index?.urls || typeof index.urls !== 'object' || Array.isArray(index.urls) ||
                    (index.fallbacks != null && (typeof index.fallbacks !== 'object' || Array.isArray(index.fallbacks)))) return null;
                return index;
            })(),
            new Promise(resolve => {
                timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs);
            })
        ]);
    } catch { return null; }
    finally { clearTimeout(timer); }
}

export async function createBrowserNetwork({assets = new URL('./wifi-assets/', import.meta.url),
    fetchResource = fetch, log = console.info, stackFactory = createStack,
    securePage = globalThis.location?.protocol === 'https:', onStockDownload = showStockDownload,
    stockBridge = globalThis.location?.origin === 'https://evoll.github.io' ? 'https://crs-proxy.awg-home.ru' : null,
    tlsRelay = configuredRelay(), relayReadyTimeoutMs = 30000} = {}) {
    const sessions = new Map(), frames = [];
    let bytes = 0, closed = false, stack, timer, stockFile = null, bridgeFile = null, lastClockReply = null;
    const assetBase = new URL(assets);
    // Static mirrors are optional: a package may bundle files (CrossPoint
    // Reader's font catalog, prepare-wifi-assets.py) that the guest's
    // requests for their upstream URLs are answered from. Without them every
    // download goes to the browser's fetch.
    // Catalog retrieval is independent of DHCP, DNS, NTP and guest boot.
    // Wait for it only when serving a request that may need a static mirror.
    let routes = {}, fallbacks = {};
    const catalogReady = loadBrowserAssetIndex(new URL('index.json', assetBase), fetchResource)
        .then(index => {
            if (closed) return;
            if (index) {
                routes = index.urls;
                fallbacks = index.fallbacks ?? {};
            } else {
                log('Browser Wi-Fi: no bundled static files; downloads go through the browser');
            }
        });
    function shutdownSession(id) {
        const session = sessions.get(id);
        if (!session) return;
        sessions.delete(id);
        clearTimeout(session.relayTimer);
        if (session.socket) {
            session.socket.onopen = session.socket.onmessage = session.socket.onerror = session.socket.onclose = null;
            session.socket.close();
        }
        session.abort.abort();
        session.wake?.();
    }
    stack = await stackFactory({
        printErr: line => log(String(line)),
        onFrame(frame) {
            if (!closed && bytes + frame.length <= 1024 * 1024) {
                frames.push(frame); bytes += frame.length;
            }
        },
        onOpen(id, tls) { sessions.set(id, {tls, header: '', started: false, abort: new AbortController()}); },
        onClose: shutdownSession,
        onData(id, data) {
            const session = sessions.get(id);
            if (!session) return;
            if (session.tls === 2) { relayData(id, session, data); return; }
            if (session.started) return;
            if (!session.request) {
                const previous = session.header.length;
                session.header += decoder.decode(data);
                const end = session.header.indexOf('\r\n\r\n');
                if (end < 0 && session.header.length <= 16384) return;
                try {
                    if (end < 0 || end > 16384) throw new Error('Headers too large');
                    session.request = parseRequest(session.header.slice(0, end), session.tls);
                    session.body = new Uint8Array(session.request.bodyLength);
                    session.bodyOffset = 0;
                    data = data.subarray(end + 4 - previous);
                    session.header = '';
                } catch {
                    session.started = true;
                    queueMicrotask(() => serve(id, session, -1));
                    return;
                }
            }
            const remaining = session.body.length - session.bodyOffset;
            const part = data.subarray(0, remaining);
            session.body.set(part, session.bodyOffset);
            session.bodyOffset += part.length;
            if (session.bodyOffset === session.body.length) {
                session.started = true;
                queueMicrotask(() => serve(id, session, 0));
            }
        },
        onDatagram(service, request) {
            const now = Date.now();
            stack.udpReply = replyDatagram(service, request, now);
            if (service === 2 && stack.udpReply && (lastClockReply === null || now - lastClockReply >= 60000 || now < lastClockReply)) {
                lastClockReply = now;
                log(`Browser Wi-Fi: SNTP reply from browser clock (${new Date(now).toISOString()}); guest sync not confirmed`);
            }
        }
    });
    const scratch = stack._malloc(4096);
    if (!scratch || stack._net_init(tlsRelay ? 1 : 0) !== 0) throw new Error('Could not initialize browser Wi-Fi');
    if (tlsRelay) log('Browser Wi-Fi: end-to-end TLS relay configured (connects on demand)');
    function pump() {
        if (closed) return;
        stack._net_tick();
        for (const session of sessions.values()) { session.wake?.(); session.wake = null; }
    }
    // ACKs and application writes drive progress; the timer only handles idle
    // timeouts/retransmissions. Defer input work until the stack has returned.
    let pumpQueued = false;
    function schedulePump() {
        if (pumpQueued || closed) return;
        pumpQueued = true;
        queueMicrotask(() => { pumpQueued = false; pump(); });
    }
    timer = setInterval(pump, 10);
    async function write(id, session, data) {
        for (let offset = 0; offset < data.length;) {
            if (!sessions.has(id) || closed) throw new Error('Connection closed');
            const part = data.subarray(offset, offset + 4096);
            stack.HEAPU8.set(part, scratch);
            const written = stack._net_write(id, scratch, part.length);
            if (written < 0) throw new Error('Connection closed');
            if (written) {
                offset += written;
                // Flush now so another block can fill available TCP capacity.
                // A full send buffer keeps the pending block and suspends us
                // until an ACK (or the maintenance timer) pumps it again.
                pump();
            } else await new Promise(resolve => { session.wake = resolve; });
        }
    }
    function failRelay(id, session, message) {
        if (sessions.get(id) !== session || session.relayFailed) return;
        session.relayFailed = true;
        clearTimeout(session.relayTimer);
        log('Browser Wi-Fi TLS relay: ' + message);
        queueMicrotask(() => { if (sessions.get(id) === session) stack._net_abort(id); });
    }
    function relayData(id, session, data) {
        if (session.relayFailed) return;
        if (!session.relayReady && session.relayTimer === undefined) {
            session.relayTimer = setTimeout(() => failRelay(id, session, 'relay handshake timed out'), relayReadyTimeoutMs);
        }
        try {
            if (session.socket) {
                if (session.socket.readyState === 1 && session.relayReady) {
                    if (session.socket.bufferedAmount > 4 * 1024 * 1024) throw new Error('send buffer exceeded');
                    session.socket.send(data);
                } else {
                    session.relayBytes += data.length;
                    if (session.relayBytes > 65536) throw new Error('ClientHello buffer exceeded');
                    session.relayParts.push(data.slice());
                }
                return;
            }
            session.relayParts ??= [];
            session.relayBytes ??= 0;
            session.relayParts.push(data.slice());
            session.relayBytes += data.length;
            if (session.relayBytes > 65536) throw new Error('ClientHello buffer exceeded');
            const hello = new Uint8Array(session.relayBytes);
            let offset = 0;
            for (const part of session.relayParts) { hello.set(part, offset); offset += part.length; }
            const host = clientHelloServerName(hello);
            if (!host) return;
            const socket = session.socket = new WebSocket(tlsRelay.url);
            socket.binaryType = 'arraybuffer';
            socket.onopen = () => socket.send(JSON.stringify({host, token: tlsRelay.token, flow: 1}));
            let incoming = Promise.resolve(), queued = 0;
            socket.onmessage = event => {
                if (session.relayFailed || sessions.get(id) !== session) return;
                if (typeof event.data === 'string') {
                    try {
                        const response = JSON.parse(event.data);
                        if (session.relayReady || response.ready !== true) throw new Error('connection rejected');
                        session.relayFlow = response.flow === 1;
                        session.relayReady = true;
                        clearTimeout(session.relayTimer);
                        for (const part of session.relayParts) socket.send(part);
                        session.relayParts = []; session.relayBytes = 0;
                        log('Browser Wi-Fi: end-to-end TLS via configured relay for ' + host);
                    } catch { failRelay(id, session, 'connection rejected'); }
                    return;
                }
                if (!session.relayReady || !(event.data instanceof ArrayBuffer)) {
                    failRelay(id, session, 'invalid relay response'); return;
                }
                const part = new Uint8Array(event.data);
                queued += part.length;
                if (queued > 4 * 1024 * 1024) { failRelay(id, session, 'receive buffer exceeded'); return; }
                incoming = incoming.then(() => write(id, session, part))
                    .then(() => {
                        queued -= part.length;
                        if (session.relayFlow && socket.readyState === 1 && sessions.get(id) === session) {
                            socket.send('{"ack":1}');
                        }
                    })
                    .catch(error => failRelay(id, session, error.message));
            };
            socket.onerror = () => failRelay(id, session, 'WebSocket connection failed');
            socket.onclose = event => {
                if (!session.relayReady || !event.wasClean || event.code !== 1000) {
                    failRelay(id, session, 'relay closed before a successful end of stream (code ' + event.code + ')');
                    return;
                }
                incoming.then(() => {
                    if (sessions.get(id) === session && !session.relayFailed) stack._net_end(id);
                });
            };
        } catch (error) { failRelay(id, session, error.message); }
    }
    async function waitBeforeRetry(delay, signal) {
        await new Promise((resolve, reject) => {
            if (signal.aborted) { reject(signal.reason); return; }
            const timer = setTimeout(done, delay);
            function done() {
                signal.removeEventListener('abort', abort);
                resolve();
            }
            function abort() {
                clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                reject(signal.reason);
            }
            signal.addEventListener('abort', abort, {once: true});
        });
    }
    async function fetchWithRetry(target, options, requestUrl, retryTypeErrors = true) {
        let lastResponse = null;
        for (let attempt = 0;; attempt++) {
            try {
                const response = await fetchResource(target, {...options, mode: 'cors'});
                if (!['GET', 'HEAD'].includes(options.method) || ![502, 503, 504].includes(response.status)) return response;
                if (attempt >= retryDelays.length) {
                    lastResponse = response;
                    break;
                }
                await response.body?.cancel().catch(() => {});
            } catch (error) {
                if (!retryTypeErrors || !['GET', 'HEAD'].includes(options.method) ||
                    options.signal.aborted || error?.name === 'AbortError' ||
                    !(error instanceof TypeError)) throw error;
                if (attempt >= retryDelays.length) throw error;
            }
            log(`Browser Wi-Fi: retry ${requestUrl.hostname}${requestUrl.pathname} (${attempt + 1}/${retryDelays.length})`);
            await waitBeforeRetry(retryDelays[attempt], options.signal);
        }
        return lastResponse;
    }
    async function readFallback(entry, options, request) {
        if (!entry || typeof entry.file !== 'string' ||
            !/^[A-Za-z0-9_.-]+$/.test(entry.file) || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
            throw new Error('Invalid pinned Wi-Fi fallback');
        }
        const target = new URL(entry.file, assetBase);
        if (target.origin !== assetBase.origin || !target.pathname.startsWith(assetBase.pathname)) {
            throw new Error('Wi-Fi fallback escapes the static asset directory');
        }
        const response = await fetchResource(target, {method: 'GET', mode: 'same-origin',
            credentials: 'omit', signal: options.signal});
        if (!response.ok) throw new Error(`Pinned Wi-Fi fallback returned ${response.status}`);
        const body = await response.arrayBuffer();
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', body))]
            .map(byte => byte.toString(16).padStart(2, '0')).join('');
        if (digest !== entry.sha256) throw new Error('Pinned Wi-Fi fallback checksum mismatch');
        return localDownloadResponse(body, request, response.headers);
    }
    async function serve(id, session, end) {
        let sentHeaders = false;
        try {
            if (end < 0 || !session.request) throw new Error('Invalid or oversized HTTP request');
            const request = session.request;
            await catalogReady;
            if (sessions.get(id) !== session || closed) return;
            // Static mirrors also cover firmware that downgrades redirects to HTTP.
            const key = new URL(request.url); key.protocol = 'https:';
            const route = Object.hasOwn(routes, key.href) ? routes[key.href] : null;
            const fallback = Object.hasOwn(fallbacks, key.href) ? fallbacks[key.href] : null;
            let target = request.url;
            if (route) {
                target = new URL(route, assetBase);
                if (target.origin !== assetBase.origin || !target.pathname.startsWith(assetBase.pathname)) {
                    throw new Error('Asset route escapes the static asset directory');
                }
            } else target = resolveCorsRedirect(target);
            const originalTarget = target;
            target = browserFetchTarget(target, securePage);
            const headers = browserRequestHeaders(request, target, Boolean(route));
            const hasDeviceHeaders = ['device_id', 'device_type', 'device_version', 'request_source']
                .some(name => headers.has(name));
            if (target.protocol !== originalTarget.protocol) {
                log(`Browser Wi-Fi: HTTPS transport for ${target.hostname}${target.pathname}`);
            }
            let response, fallbackUsed = false, manualUsed = false, bridgeUsed = false;
            const stockName = request.method === 'GET' ? stockXotaName(target) : null;
            const stockBridgeUrl = stockName ? stockBridgeTarget(target, stockBridge) : null;
            if (stockName && stockFile?.url === target.href) {
                response = localDownloadResponse(stockFile.body, request, {
                    'content-type': 'application/octet-stream'
                });
                manualUsed = true;
            } else if (stockBridgeUrl && bridgeFile?.url === target.href) {
                response = localDownloadResponse(bridgeFile.body, request, {
                    'content-type': 'application/octet-stream'
                });
                bridgeUsed = true;
            } else try {
                const sensitive = hasDeviceHeaders || [...headers.keys()].some(name => !['accept', 'range'].includes(name));
                const hasBody = !['GET', 'HEAD'].includes(request.method);
                response = await fetchWithRetry(target, {method: request.method, headers,
                    ...(hasBody && session.body.length ? {body: session.body} : {}),
                    signal: session.abort.signal, credentials: 'omit',
                    redirect: sensitive || hasBody ? 'error' : 'follow'}, request.url, !stockBridgeUrl);
            } catch (error) {
                if (session.abort.signal.aborted || !(error instanceof TypeError)) throw error;
                const bridge = stockBridgeUrl;
                if (bridge) {
                    try {
                        response = await fetchWithRetry(bridge, {method: 'GET', headers: new Headers(),
                            signal: session.abort.signal, credentials: 'omit', redirect: 'error'}, request.url);
                        const image = await readStockBridgeImage(response);
                        if (session.abort.signal.aborted) throw session.abort.signal.reason;
                        bridgeFile = {url: target.href, body: image};
                        response = localDownloadResponse(image, request, {
                            'content-type': 'application/octet-stream'
                        });
                        bridgeUsed = true;
                        log(`Browser Wi-Fi: official XOTA via project bridge: ${target.hostname}`);
                    } catch (bridgeError) {
                        if (session.abort.signal.aborted) throw bridgeError;
                        log(`Browser Wi-Fi: stock bridge unavailable: ${bridgeError.message}`);
                    }
                }
                if (!bridgeUsed) {
                    if (stockName) {
                        const url = new URL(target);
                        onStockDownload(url, stockName, body => { if (!closed) stockFile = {url: url.href, body}; });
                        log('Browser Wi-Fi: select the downloaded XOTA file, then retry Update');
                    }
                    if (!fallback) throw error;
                    response = await readFallback(fallback, {signal: session.abort.signal}, request);
                    fallbackUsed = true;
                }
            }
            if (fallback && [502, 503, 504].includes(response.status)) {
                await response.body?.cancel().catch(() => {});
                response = await readFallback(fallback, {signal: session.abort.signal}, request);
                fallbackUsed = true;
            }
            log(`Browser Wi-Fi: ${request.method} ${request.url.hostname}${request.url.pathname} → ${response.status}${route ? ' (static asset)' : manualUsed ? ' (user-selected XOTA)' : bridgeUsed ? ' (project bridge)' : fallbackUsed ? ' (verified CORS fallback)' : ''}`);
            const statusText = response.statusText.replace(/[\r\n]/g, '');
            let head = `HTTP/1.1 ${response.status} ${statusText}\r\nConnection: close\r\n`;
            for (const name of ['content-type', 'content-range', 'accept-ranges']) {
                const value = response.headers.get(name);
                if (value) head += `${name}: ${value.replace(/[\r\n]/g, '')}\r\n`;
            }
            const noBody = request.method === 'HEAD' || [204, 304].includes(response.status);
            const declared = response.headers.get('content-length');
            const declaredLength = declared !== null && /^\d+$/.test(declared) &&
                Number.isSafeInteger(Number(declared)) ? Number(declared) : null;
            // Fetch may decode a response while hiding Content-Encoding from
            // cross-origin callers. For bounded downloads, measure the decoded
            // body before sending a length to firmware that needs it for OTA.
            // For an explicitly binary download, also measure an unknown
            // size up to the same limit. Other unknown responses (e.g. live
            // streams) continue streaming without waiting for EOF.
            let length = (request.method === 'HEAD' || route || fallbackUsed || manualUsed || bridgeUsed) && !response.headers.has('content-encoding') ?
                declaredLength : null;
            let reader = !noBody ? response.body?.getReader() : null;
            let prefix = [];
            const binaryDownload = /^(application\/(octet-stream|zip|x-[\w.+-]+)|binary\/octet-stream)(?:\s*;|$)/i
                .test(response.headers.get('content-type') ?? '');
            if (reader && length === null &&
                (declaredLength !== null ? declaredLength <= maxBufferedDownload : binaryDownload)) {
                let buffered = 0;
                try {
                    while (true) {
                        const {done, value} = await reader.read();
                        if (done) {
                            length = buffered;
                            await reader.cancel().catch(() => {});
                            reader = null;
                            break;
                        }
                        if (!value.length) continue;
                        prefix.push(value);
                        buffered += value.length;
                        if (buffered > maxBufferedDownload) break;
                    }
                } catch (error) {
                    await reader.cancel().catch(() => {});
                    throw error;
                }
            }
            const chunked = !noBody && length === null;
            head += length !== null ? `Content-Length: ${length}\r\n\r\n` :
                chunked ? 'Transfer-Encoding: chunked\r\n\r\n' : '\r\n';
            let received = 0;
            async function writePart(value) {
                received += value.length;
                if (length !== null && received > length) throw new Error('Response exceeds Content-Length');
                if (chunked) await write(id, session, encoder.encode(value.length.toString(16) + '\r\n'));
                await write(id, session, value);
                if (chunked) await write(id, session, encoder.encode('\r\n'));
            }
            try {
                await write(id, session, encoder.encode(head));
                sentHeaders = true;
                for (const value of prefix) await writePart(value);
                if (reader) {
                    while (true) {
                        const {done, value} = await reader.read();
                        if (done) break;
                        if (value.length) await writePart(value);
                    }
                }
            } finally { if (reader) await reader.cancel().catch(() => {}); }
            if (!noBody && length !== null && received !== length) throw new Error('Truncated download');
            if (chunked) await write(id, session, encoder.encode('0\r\n\r\n'));
            stack._net_end(id);
        } catch (error) {
            if (!sessions.has(id) || closed) return;
            log(`Browser Wi-Fi download failed: ${error.message}`);
            if (sentHeaders) stack._net_abort(id);
            else {
                const body = encoder.encode('Download unavailable. Check static assets or the source server\'s CORS policy.\n');
                try {
                    await write(id, session, encoder.encode(`HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`));
                    await write(id, session, body);
                    stack._net_end(id);
                } catch { stack._net_abort(id); }
            }
        }
    }
    return {
        get connected() { return !closed; },
        send(frame) {
            if (closed || frame.length < 14 || frame.length > 2048) return;
            stack.HEAPU8.set(frame, scratch);
            stack._net_input(scratch, frame.length);
            schedulePump();
        },
        take() { const frame = frames.shift(); if (frame) bytes -= frame.length; return frame; },
        reset() {
            lastClockReply = null;
            bridgeFile = null;
            for (const id of [...sessions.keys()]) stack._net_abort(id);
            frames.length = 0; bytes = 0;
        },
        close() {
            if (closed) return;
            closed = true;
            stockFile = null; bridgeFile = null;
            if (typeof document !== 'undefined') document.getElementById('stock-download-panel')?.remove();
            clearInterval(timer);
            for (const id of [...sessions.keys()]) stack._net_abort(id);
            stack._free(scratch);
            frames.length = 0; bytes = 0;
        }
    };
}
