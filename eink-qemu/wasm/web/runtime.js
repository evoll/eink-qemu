/* A fresh iframe owns each Emscripten instance and its pthread workers. */
'use strict';
// Monitor (HMP) traffic uses its own character device, /dev/hmp, so its echo
// and terminal escapes never interleave with the firmware's USB serial log.
const monitorInput = [];
let monitorOutput = '';
const monitorDecoder = new TextDecoder();
let machineType, homeHeld = false, heapHold = false;
let adaptivePower = false, preflightReleased = false;
// Actions that need the VM stopped (snapshots, SD card operations), FIFO.
// Each one runs on the 'VM status: paused' line of its own 'info status'.
const pauses = [];
let paused = null;
const canvas = document.querySelector('canvas');
// The iframe and workers are discarded on navigation. SDL's unload callback
// cannot finish a guest shutdown here, and its wasm64 string return currently
// trips Emscripten's BigInt-to-string conversion. Saves happen before unload.
window.addEventListener('beforeunload', event => event.stopImmediatePropagation(), {capture: true});
const send = (type, extra = {}) => parent.postMessage({type, ...extra}, location.origin);
// The page decides that firmware without a profile has booted once its
// screen stays quiet, so it hears when the panel shows something new. SDL's
// software renderer presents each frame with putImageData on this canvas; a
// fingerprint of the pixels skips repaints of an unchanged frame. A blank
// frame (one value throughout: the panel before the firmware draws, a
// refresh's flash) is reported at once, so the page drops a quiet-screen
// verdict it was about to reach; a drawn one at most every 100 ms. A new
// boot (reset, or the ROM's banner) forgets the fingerprint, so its first
// draw counts even when it repeats the last boot's image.
let screenPrint = 0, screenTimer = 0;
function screenChanged(blank) {
    if (blank) {
        clearTimeout(screenTimer);
        screenTimer = 0;
        send('screen', {blank: true});
    } else {
        screenTimer ||= setTimeout(() => { screenTimer = 0; send('screen', {blank: false}); }, 100);
    }
}
function newBoot() {
    screenPrint = 0;
    clearTimeout(screenTimer);
    screenTimer = 0;
}
if (typeof CanvasRenderingContext2D === 'function') {
    const putImageData = CanvasRenderingContext2D.prototype.putImageData;
    CanvasRenderingContext2D.prototype.putImageData = function (image, ...rest) {
        if (this.canvas === canvas && image?.data) {
            const words = new Uint32Array(image.data.buffer, image.data.byteOffset, image.data.byteLength >> 2);
            let hash = 2166136261, blank = true;
            for (let i = 0; i < words.length; i++) {
                hash = Math.imul(hash ^ words[i], 16777619);
                blank &&= words[i] === words[0];
            }
            if (hash !== screenPrint) {
                screenPrint = hash;
                screenChanged(blank);
            }
        }
        return putImageData.call(this, image, ...rest);
    };
}
// Home is a capacitive key on the GT911, separate from the GPIO buttons.
// Handle both forwarded page controls and keys typed with the canvas focused.
function homeKey(down) {
    if (machineType !== 'x4pro' || !window.Module?.FS || homeHeld === down) return;
    homeHeld = down;
    command(`qom-set /machine/gt911 home ${down}`);
}
// Track physical codes, not only their shared guest destination: Escape and
// Backspace can both be held, and the last release must lift Back.
const deviceKeys = new Map();
function deviceKeyTarget(machine, code) {
    const keys = {Backspace: 'back', Escape: 'back', Enter: 'confirm',
        ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', KeyP: 'power'};
    if (machine === 'x4pro' && code === 'Home') return ['/machine/gt911', 'home'];
    const boards = {
        x3: ['x3-keys', Object.values(keys)], x4: ['x3-keys', Object.values(keys)],
        x4classic: ['x4classic-keys', Object.values(keys)],
        x4pro: ['x4pro-keys', ['up', 'down', 'power']],
        picco: ['picco-keys', ['up', 'down', 'power']],
    };
    const board = boards[machine], key = keys[code];
    return board && key && board[1].includes(key) ? ['/machine/' + board[0], key] : null;
}
function setDeviceKey(code, down) {
    const target = deviceKeyTarget(machineType, code);
    if (!target || !window.Module?.FS) return;
    if (deviceKeys.has(code) === down) return;
    const id = target.join('/');
    const wasDown = [...deviceKeys.values()].includes(id);
    if (down) deviceKeys.set(code, id); else deviceKeys.delete(code);
    const isDown = [...deviceKeys.values()].includes(id);
    if (wasDown === isDown) return;
    if (target[1] === 'home') { homeKey(isDown); return; }
    command(`qom-set ${target[0]} ${target[1]} ${isDown}`);
}
function releaseDeviceKeys() {
    for (const id of new Set(deviceKeys.values())) {
        const split = id.lastIndexOf('/');
        if (id.slice(split + 1) !== 'home') {
            command(`qom-set ${id.slice(0, split)} ${id.slice(split + 1)} false`);
        }
    }
    deviceKeys.clear();
    homeKey(false);
}
// A modifier pressed after a guest keydown must not suppress the release.
// Leave browser shortcuts alone unless we actually own the pressed key.
for (const type of ['keydown', 'keyup']) document.addEventListener(type, event => {
    const ownedRelease = type === 'keyup' && deviceKeys.has(event.code);
    if (!deviceKeyTarget(machineType, event.code) ||
        (!ownedRelease && (event.ctrlKey || event.metaKey || event.altKey))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (type === 'keyup' || !event.repeat) setDeviceKey(event.code, type === 'keydown');
}, {capture: true});
window.addEventListener('blur', releaseDeviceKeys);
// Keep these overrides in sync with eink-qemu/turbo-args.sh.
function turboProperties(machine, panel) {
    const properties = [
        // The X4 Pro and Picco cards sit on the S3's SDMMC host, not on SPI.
        ...(machine === 'x4pro' || machine === 'x4classic' || machine === 'picco' ? [] : ['read-access-us', 'read-seq-access-us', 'read-repeat-us', 'read-next-us',
            'write-busy-us', 'write-random-busy-us', 'write-repeat-busy-us',
            'write-block-busy-us', 'write-stop-busy-us', 'write-stop-decrement-us',
            'write-stop-random-extra-us'].map(name => `ssi-sd.${name}=0`)),
        ...['transaction-overhead-us', 'transaction-overhead-ns', 'buffer-overhead-ns']
            .map(name => `driver=ssi.esp32s3.gpspi,property=${name},value=0`),
        'driver=ssi.esp32s3.gpspi,property=zero-wire-time,value=on',
        ...(['x4pro', 'picco'].includes(machine) ? ['dwc_sdmmc.timing=off'] : []),
        'esp32_wifi.rx-frame-us=500',
        ...(machine === 'x3' ?
            [...['frame-us', 'refresh-overhead-us'].map(name => `uc8279.${name}=0`),
                ...['pon-ms', 'pof-ms', 'busy-ms'].map(name => `uc8279.${name}=1`)] :
            (machine === 'x4' || machine === 'picco' || panel === 'ssd1677') ? ['ssd1677.busy-ms=1'] :
            ['uc8179.frame-us=1', ...['pon-ms', 'pof-ms', 'busy-ms'].map(name => `uc8179.${name}=1`)])
    ];
    return properties.flatMap(property => ['-global', property]);
}
function output(line) {
    if (line.startsWith('ESP-ROM:')) {
        newBoot();
        preflightReleased = false;
    }
    // Port x4emu's verified stock boot gate: release after the complete
    // decision, not a guessed duration. Silent firmware retains the 3 s
    // virtual-time fallback implemented in the board.
    if (adaptivePower && !preflightReleased && window.Module?.FS &&
        /\bboot-preflight:\s+source=\d+.*\bdecision=\d+\s+reason=\d+\b/.test(line)) {
        preflightReleased = true;
        command('qom-set /machine/x4classic-keys boot-hold false');
    }
    send('log', {line});
}
// Lines the monitor prints: prompts, echo of the page's own commands and
// their answers. Only the 'VM status' answer drives the page; nothing is logged.
function monitorLine(line) {
    if (paused && line.includes('VM status: paused')) {
        const action = paused;
        const resume = action();
        if (resume === 'reset') {
            window.Module?.browserNetwork?.reset();
            command('system_reset\ncont');
        } else if (resume === 'cont') command('cont');
        nextPause();
    }
}
function whilePaused(action, heapSafe = false) {
    pauses.push({action, heapSafe});
    if (!paused) nextPause();
}
function nextPause() {
    // An action commonly drains the queue. Do not splice index 0 from an
    // empty queue: that returns undefined and used to throw while reading
    // `.action`, aborting the browser runtime before firmware boot.
    if (!pauses.length) { paused = null; return; }
    // While a Heap snapshot owns the stop, defer SD/save operations. Reads
    // and heapEnd are marked heapSafe and may continue within that pause.
    const index = heapHold ? pauses.findIndex(item => item.heapSafe) : 0;
    if (index < 0) { paused = null; return; }
    const next = pauses.splice(index, 1)[0];
    if (!next || typeof next.action !== 'function') { paused = null; return; }
    paused = next.action;
    command('stop\ninfo status');
}
function snapshot(action) {
    whilePaused(() => {
        if (action === 'stop') Module.browserNetwork?.close();
        const bytes = Module.FS.readFile('/sd.img');
        // QEMU's vm_stop drains and flushes block devices before reporting
        // paused. Preserve the completed SPI flash writes on a graceful Stop.
        let flash = null;
        if (action === 'stop') {
            try { flash = Module.FS.readFile('/flash.bin'); }
            catch (err) { send('log', {line: `SPI flash snapshot failed: ${err.message}`}); }
        }
        parent.postMessage({type: 'snapshot', action, bytes, flash}, location.origin,
            flash ? [bytes.buffer, flash.buffer] : [bytes.buffer]);
        return action === 'stop' ? null : 'cont';
    });
}
// The card image QEMU reads and writes, in place (writeFile(canOwn) adopted it).
function sdBytes() {
    const node = Module.FS.lookupPath('/sd.img').node;
    return node.contents.subarray(0, node.usedBytes);
}
function heapRead({id, addr, size}) {
    if (!Number.isSafeInteger(id) || !Number.isInteger(addr) || addr < 0 || addr > 0xffffffff ||
        !Number.isInteger(size) || size < 1 || size > 32 * 1024 * 1024 || addr + size > 0x100000000) {
        send('heap-read-result', {id, ok: false, error: {code: 'EINVAL', message: 'Invalid guest-memory range.'}});
        return;
    }
    whilePaused(() => {
        const fail = detail => send('heap-read-result', {id, ok: false, error: {
            code: 'EIO', message: `Cannot read guest physical memory at 0x${addr.toString(16)}: ${detail}`
        }});
        const complete = bytes => parent.postMessage(
            {type: 'heap-read-result', id, ok: true, bytes}, location.origin, [bytes.buffer]);
        let pointer = 0;
        let wasmPointer = 0n;
        try {
            // This direct bridge reads QEMU's AddressSpace while the VM is
            // paused. It deliberately avoids pmemsave/xp and host-side files.
            if (typeof Module._qemu_browser_read_physical_memory !== 'function') {
                throw new Error('The direct QEMU physical-memory bridge is not exported by this WASM build.');
            }
            if (typeof Module._malloc !== 'function' || typeof Module._free !== 'function' ||
                !Module.HEAPU8 || typeof Module.HEAPU8.slice !== 'function') {
                throw new Error('The WASM heap buffer or allocation functions are not exported.');
            }
            pointer = Module._malloc(size);
            if (pointer === 0 || pointer === 0n) throw new Error(`WASM could not allocate ${size} bytes for the memory snapshot.`);
            const offset = typeof pointer === 'bigint' ? Number(pointer) : pointer;
            if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('WASM returned an invalid heap pointer.');
            // MEMORY64 uses i64 for C pointers at the raw Wasm export boundary.
            // _malloc may return a JS Number for a 32-bit-limited allocation,
            // so normalize before calling the custom C bridge and _free.
            wasmPointer = typeof pointer === 'bigint' ? pointer : BigInt(pointer);
            const status = Module._qemu_browser_read_physical_memory(addr, wasmPointer, size);
            if (status !== 0) throw new Error(`QEMU AddressSpace read failed with status ${status}.`);
            const bytes = Module.HEAPU8.slice(offset, offset + size);
            if (bytes.length !== size) throw new Error(`WASM returned ${bytes.length} of ${size} requested bytes.`);
            complete(bytes);
        } catch (error) {
            fail(error instanceof Error ? error.message : String(error));
        } finally {
            if (pointer && typeof Module._free === 'function') Module._free(wasmPointer);
        }
        return heapHold ? undefined : 'cont';
    }, true);
}

function heapBegin({id}) {
    if (heapHold) {
        send('heap-control-result', {id, ok: false, error: {code: 'EBUSY', message: 'A Heap memory transaction is already active.'}});
        return;
    }
    whilePaused(() => {
        heapHold = true;
        send('heap-control-result', {id, ok: true});
        // Keep the VM stopped until heapEnd; subsequent reads share this pause.
        return undefined;
    });
}
function heapEnd({id}) {
    if (!heapHold) {
        send('heap-control-result', {id, ok: true});
        return;
    }
    whilePaused(() => {
        heapHold = false;
        send('heap-control-result', {id, ok: true});
        return 'cont';
    }, true);
}
function sdOperation({id, op, args}) {
    whilePaused(() => {
        const reply = {type: 'sd-result', id, ok: true, reset: false};
        const transfer = [];
        try {
            const image = sdBytes();
            reply.result = sdExecute(image, op, args);
            if (reply.result.bytes) {
                // Transfer only a buffer that holds nothing but the file.
                const {bytes} = reply.result;
                if (bytes.buffer === image.buffer || bytes.byteOffset || bytes.byteLength !== bytes.buffer.byteLength) {
                    reply.result.bytes = bytes.slice();
                }
                transfer.push(reply.result.bytes.buffer);
            }
            reply.reset = sdMutates(op);
        } catch (error) {
            reply.ok = false;
            reply.error = {code: error.code || 'EIO', message: error.message};
            // Anything that may have touched a sector needs a remount.
            reply.reset = sdChanged(op, error);
        }
        if (reply.reset) {
            // Save the edited card before the reset lets firmware write again.
            reply.image = Module.FS.readFile('/sd.img');
            transfer.push(reply.image.buffer);
        }
        parent.postMessage(reply, location.origin, transfer);
        return reply.reset ? 'reset' : 'cont';
    });
}
function command(text) {
    monitorInput.push(...new TextEncoder().encode(text + '\n'));
    Module.FS.lookupPath('/dev/hmp').node.notifyListeners?.(1);
}
// Character device behind '-chardev file,path=/dev/hmp,input-path=/dev/hmp'.
// QEMU polls it like any other fd; reads report EAGAIN until a command is queued.
function monitorDevice(FS) {
    const POLLIN = 1, POLLOUT = 4, EAGAIN = 6;
    const device = FS.makedev(64, 0);
    FS.registerDevice(device, {
        // A character device is a stream: never seek, even for O_APPEND writes.
        open(stream) { stream.seekable = false; },
        read(stream, buffer, offset, length) {
            if (!monitorInput.length) throw new FS.ErrnoError(EAGAIN);
            const n = Math.min(length, monitorInput.length);
            buffer.set(monitorInput.splice(0, n), offset);
            return n;
        },
        write(stream, buffer, offset, length) {
            monitorOutput += monitorDecoder.decode(buffer.slice(offset, offset + length), {stream: true});
            const lines = monitorOutput.split('\n');
            monitorOutput = lines.pop();
            lines.forEach(monitorLine);
            return length;
        },
        poll: () => (monitorInput.length ? POLLIN : 0) | POLLOUT
    });
    FS.mkdev('/dev/hmp', device);
}
window.addEventListener('message', async ({source, origin, data}) => {
    if (source !== parent || origin !== location.origin) return;
    if (data.type === 'key') {
        setDeviceKey(data.code, data.down);
    } else if (data.type === 'reset') {
        releaseDeviceKeys();
        newBoot();
        window.Module?.browserNetwork?.reset();
        command('system_reset');
    } else if (data.type === 'download' || data.type === 'stop' || data.type === 'autosave') {
        snapshot(data.type);
    } else if (data.type === 'sd') {
        sdOperation(data);
    } else if (data.type === 'heap-read') {
        heapRead(data);
    } else if (data.type === 'heap-begin') {
        heapBegin(data);
    } else if (data.type === 'heap-end') {
        heapEnd(data);
    } else if (data.type === 'boot') {
        newBoot();
        const {machine, panel = 'uc8279-68', flash, sd, rom, wifi = true, turbo = false, ghosting = true} = data;
        machineType = machine;
        // Turbo skips idle clock pacing on X4. Use ?sleep=on when testing
        // firmware that requires wall-clock button hold durations.
        const options = new URLSearchParams(parent.location.search);
        const startedAt = performance.now();
        const sleepOption = options.get('sleep');
        const rtcOption = options.get('rtcOffsetMinutes');
        const rtcOffset = rtcOption !== null && /^-?\d+$/.test(rtcOption) &&
            Math.abs(Number(rtcOption)) <= 840 ? Number(rtcOption) : null;
        const powerOption = options.get('powerBootMs');
        const powerBootMs = powerOption !== null && /^\d+$/.test(powerOption) &&
            Number(powerOption) <= 5000 ? Number(powerOption) : null;
        adaptivePower = machine === 'x4classic' && powerBootMs === null;
        preflightReleased = false;
        const sleep = sleepOption === 'on' || sleepOption === 'off' ? sleepOption :
            turbo && machine !== 'picco' ? 'off' : 'on';
        let browserNetwork = null;
        try {
            if (wifi) {
                browserNetwork = await (await import('./browser-network.mjs')).createBrowserNetwork({
                    log: output,
                });
            }
        } catch (error) {
            // Return the card so a failed Wi-Fi startup can be retried without
            // losing a card preserved by Stop in the previous session.
            parent.postMessage({type: 'boot-error', message: String(error), sd}, location.origin, [sd]);
            return;
        }
        // Establish the board's UTC reference before the guest executes.
        // SNTP replies remain available whenever the guest requests them.
        const rtcNow = new Date();
        const rtcUtc = rtcNow.toISOString().slice(0, 19);
        output(`Browser RTC initialized from UTC ${rtcUtc}; browser local ${rtcNow.toString()}; guest SNTP is firmware-controlled`);
        window.Module = {
            browserNetwork,
            canvas,
            arguments: ['-L', '/', '-machine', (machine === 'x4pro' || machine === 'x4classic') ? `${machine},panel=${panel}` : machine,
                '-accel', 'tcg,tb-size=64',
                '-rtc', `base=${rtcUtc},clock=host`,
                ...(rtcOffset === null ? [] : ['-global', `bm8563.initial-offset-minutes=${rtcOffset}`]),
                '-icount', `shift=${machine === 'picco' ? 2 : 0},sleep=${sleep}`,
                ...(turbo ? turboProperties(machine, panel) : []),
                ...(machine === 'x4classic' ? ['-global', 'x4classic-keys.min-tap-ms=60',
                    '-global', 'x4classic-keys.min-back-ms=100', '-global', 'x4classic-keys.min-gap-ms=40',
                    '-global', 'x4classic-keys.trace-boot=on',
                    ...(powerBootMs === null ? [] : ['-global', `x4classic-keys.power-boot-ms=${powerBootMs}`])] : []),
                ...((machine === 'x4' || machine === 'picco' || panel === 'ssd1677') ? [] : ['-global', `${machine === 'x3' ? 'uc8279' : 'uc8179'}.ghosting=${ghosting ? 'on' : 'off'}`]),
                '-drive', 'file=/flash.bin,if=mtd,format=raw,cache.direct=off',
                '-drive', 'file=/sd.img,if=sd,format=raw,cache.direct=off',
                '-chardev', 'stdio,id=cdc', '-serial', 'null', '-parallel', 'none',
                '-global', 'driver=misc.esp32s3.usb_serial_jtag,property=chardev,value=cdc',
                '-chardev', 'file,id=hmp,path=/dev/hmp,input-path=/dev/hmp,append=on',
                '-object', 'monitor-hmp,id=hmp0,chardev=hmp', '-display', 'sdl,show-cursor=on',
                // With Wi-Fi off the radio stays, with no access points to find.
                '-nic', wifi ? 'browser,model=esp32_wifi' : 'hubport,hubid=0,model=esp32_wifi',
                ...(wifi ? [] : ['-global', 'esp32_wifi.access-points=off'])],
            print: output, printErr: output,
            onAbort: reason => send('error', {message: String(reason)}),
            onExit: status => send('exit', {status}),
            preRun: [() => {
                monitorDevice(Module.FS);
                Module.FS.writeFile('/flash.bin', new Uint8Array(flash), {canOwn: true});
                Module.FS.writeFile('/sd.img', new Uint8Array(sd), {canOwn: true});
                Module.FS.writeFile((machine === 'x3' || machine === 'x4') ? '/esp32c3-rom.bin' : '/esp32s3_rev0_rom.bin', new Uint8Array(rom));
            }],
            onRuntimeInitialized: () => {
                // Nothing is typed into the firmware's serial port: keep stdin quiet.
                Module.TTY.default_tty_ops.get_char = () => undefined;
                const stdin = Module.FS.getStream(0);
                stdin.stream_ops = {...stdin.stream_ops, poll: () => 0};
                output(`Browser WASM runtime initialized in ${((performance.now() - startedAt) / 1000).toFixed(2)} s (guest boot follows)`);
                send('running');
                canvas.focus({preventScroll: true});
            }
        };
        const script = document.createElement('script');
        script.src = `qemu-system-${(machine === 'x3' || machine === 'x4') ? 'riscv32' : 'xtensa'}.js`;
        script.onerror = () => send('error', {message: `Could not load the emulator (${script.src.split('/').pop()}). Reload the page to try again.` +
            (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ? ' Serving a checkout? Run package-web.sh first.' : '')});
        document.body.append(script);
    }
});
window.addEventListener('error', event => send('error', {message: event.message}));
window.addEventListener('pagehide', () => window.Module?.browserNetwork?.close());
send('ready');

window.addEventListener('unhandledrejection', event => send('error', {message: String(event.reason)}));
