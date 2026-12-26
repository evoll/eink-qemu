import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';

async function boot(machine, panel, turbo = false, wifi = false, search = '') {
    const listeners = {}, scripts = [];
    const window = {addEventListener: (name, fn) => { listeners[name] = fn; }};
    const parent = {location: {search}, postMessage() {}};
    const context = vm.createContext({window, parent, TextDecoder, URLSearchParams, performance, clearTimeout() {}, clearInterval() {},
        location: {origin: 'http://localhost'},
        document: {querySelector: () => ({}), addEventListener() {},
            createElement: () => ({}), body: {append: script => scripts.push(script.src)}}});
    vm.runInContext(readFileSync(new URL('./runtime.js', import.meta.url), 'utf8'), context);
    await listeners.message({source: parent, origin: 'http://localhost',
        data: {type: 'boot', machine, panel, turbo, wifi}});
    return {args: Array.from(window.Module.arguments), scripts};
}

test('panel selection reaches QEMU without changing CPU or input machine', async () => {
    for (const machine of ['x3', 'x4', 'x4pro', 'x4classic', 'picco']) {
        for (const panel of [undefined, 'uc8179', 'uc8279-68', ...(machine === 'x4classic' ? ['ssd1677'] : [])]) {
            const {args, scripts} = await boot(machine, panel);
            const expected = machine === 'x4pro' || machine === 'x4classic' ? `${machine},panel=${panel || 'uc8279-68'}` : machine;
            assert.equal(args[args.indexOf('-machine') + 1], expected);
            assert.ok(args.includes(`shift=${machine === 'picco' ? 2 : 0},sleep=on`));
            assert.equal(scripts[0], `qemu-system-${['x3', 'x4'].includes(machine) ? 'riscv32' : 'xtensa'}.js`);
        }
    }
});

test('turbo overrides measured panel power and refresh waits', async () => {
    const {args} = await boot('x4pro', 'uc8279-68', true);
    assert.ok(args.includes('dwc_sdmmc.timing=off'));
    for (const name of ['pon-ms', 'pof-ms', 'busy-ms']) assert.ok(args.includes(`uc8179.${name}=1`));
});

test('new pixels on the canvas tell the page; repaints and blank frames do not', async () => {
    const sent = [], timers = [], canvas = {};
    class CanvasRenderingContext2D { putImageData() {} }
    const context = vm.createContext({window: {addEventListener() {}}, TextDecoder, TextEncoder, URLSearchParams,
        parent: {location: {search: ''}, postMessage: message => sent.push(message.type === 'screen' ? `screen:${message.blank ? 'blank' : 'drawn'}` : message.type)},
        location: {origin: 'http://localhost'}, CanvasRenderingContext2D, Uint32Array,
        setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout: id => { if (id) timers[id - 1] = () => {}; },
        document: {querySelector: () => canvas, addEventListener() {}, createElement: () => ({}), body: {append() {}}}});
    vm.runInContext(readFileSync(new URL('./runtime.js', import.meta.url), 'utf8'), context);
    const ctx = Object.assign(new CanvasRenderingContext2D(), {canvas});
    const frame = (fill, ink = fill) => { const data = new Uint8ClampedArray(64).fill(fill); data.fill(ink, 0, 4); return {data}; };
    const flush = () => timers.splice(0).forEach(fn => fn());
    const screens = () => sent.filter(type => type === 'screen:drawn').length;
    ctx.putImageData(frame(255), 0, 0); flush();
    assert.equal(screens(), 0, 'the blank panel before the firmware draws');
    ctx.putImageData(frame(255, 0), 0, 0); flush();
    ctx.putImageData(frame(255, 0), 0, 0); flush();
    assert.equal(screens(), 1);
    // Another canvas is not the panel.
    CanvasRenderingContext2D.prototype.putImageData.call({canvas: {}}, frame(255, 7), 0, 0); flush();
    ctx.putImageData(frame(0), 0, 0); flush();
    ctx.putImageData(frame(255, 9), 0, 0); flush();
    assert.equal(screens(), 2);
    // A blank frame is said at once and cancels a drawn notice still pending.
    sent.length = 0;
    ctx.putImageData(frame(255, 1), 0, 0);
    ctx.putImageData(frame(0), 0, 0); flush();
    assert.deepEqual(sent.filter(t => t.startsWith('screen')), ['screen:blank']);
    // A new boot forgets the last frame: its first draw counts even when it
    // repeats the last boot's image.
    ctx.putImageData(frame(255, 5), 0, 0); flush();
    const drawn = screens();
    ctx.putImageData(frame(255, 5), 0, 0); flush();
    assert.equal(screens(), drawn);
    context.output('ESP-ROM:esp32s3-20210327');
    ctx.putImageData(frame(255, 5), 0, 0); flush();
    assert.equal(screens(), drawn + 1);
});

test('turbo SPI card timings go only to the boards with an SPI card', async () => {
    for (const machine of ['x3', 'x4', 'x4pro', 'x4classic', 'picco']) {
        const {args} = await boot(machine, undefined, true);
        assert.equal(args.includes('ssi-sd.read-access-us=0'), machine === 'x3' || machine === 'x4', machine);
    }
});

test('Wi-Fi off keeps the radio with no access points', async () => {
    const {args} = await boot('x3', undefined, false, false);
    assert.equal(args[args.indexOf('-nic') + 1], 'hubport,hubid=0,model=esp32_wifi');
    assert.ok(args.includes('esp32_wifi.access-points=off'));
});

test('RTC has a UTC reference before the guest starts', async () => {
    const before = Date.now();
    const {args} = await boot('x4classic', undefined, true);
    const rtc = args[args.indexOf('-rtc') + 1];
    assert.match(rtc, /^base=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d,clock=host$/);
    const time = Date.parse(rtc.slice(5, rtc.indexOf(',')) + 'Z');
    assert.ok(time <= Date.now() && time >= before - 1000);
    assert.ok(args.indexOf('-rtc') < args.indexOf('-nic'));
});

test('X4 Classic SSD1677 selection does not receive UC8179 ghosting globals', async () => {
    const {args} = await boot('x4classic', 'ssd1677', true);
    assert.equal(args[args.indexOf('-machine') + 1], 'x4classic,panel=ssd1677');
    assert.ok(!args.some(arg => arg.startsWith('uc8179.ghosting=')));
    assert.ok(!args.some(arg => arg.startsWith('ssd1677.ghosting=')));
});

test('heap memory requests reject invalid or oversized ranges before pausing QEMU', async () => {
    const listeners = {}, sent = [];
    const parent = {location: {search: ''}, postMessage: message => sent.push(message)};
    const context = vm.createContext({window: {addEventListener: (name, fn) => { listeners[name] = fn; }},
        parent, TextDecoder, URLSearchParams, location: {origin: 'http://localhost'},
        document: {querySelector: () => ({}), addEventListener() {}, createElement: () => ({}), body: {append() {}}}});
    vm.runInContext(readFileSync(new URL('./runtime.js', import.meta.url), 'utf8'), context);
    await listeners.message({source: parent, origin: 'http://localhost', data: {type: 'heap-read', id: 7, addr: 0x3fc80000, size: 32 * 1024 * 1024 + 1}});
    await listeners.message({source: parent, origin: 'http://localhost', data: {type: 'heap-read', id: 8, addr: -1, size: 16}});
    assert.deepEqual(sent.filter(message => message.type === 'heap-read-result').map(message => [message.id, message.ok, message.error.code]), [
        [7, false, 'EINVAL'], [8, false, 'EINVAL'],
    ]);
});


test('empty pause queue is a no-op after the last paused action', () => {
    const source = readFileSync(new URL('./runtime.js', import.meta.url), 'utf8') +
        '\nglobalThis.__testNextPause = nextPause;';
    const context = vm.createContext({window: {addEventListener() {}}, TextDecoder, TextEncoder, URLSearchParams,
        parent: {location: {search: ''}, postMessage() {}}, location: {origin: 'http://localhost'},
        document: {querySelector: () => ({}), addEventListener() {}, createElement: () => ({}), body: {append() {}}}});
    vm.runInContext(source, context);
    assert.doesNotThrow(() => context.__testNextPause());
});


test('heap reads use the direct QEMU physical-memory bridge without HMP or host files', () => {
    const source = readFileSync(new URL('./runtime.js', import.meta.url), 'utf8') +
        '\nglobalThis.__testHeapRead = heapRead; globalThis.__testMonitorLine = monitorLine; globalThis.__testMonitorInput = monitorInput;';
    const sent = [], monitor = [];
    const memory = new Uint8Array(256);
    let freed = false, called = null;
    const context = vm.createContext({window: {addEventListener() {}}, TextDecoder, TextEncoder, URLSearchParams,
        parent: {location: {search: ''}, postMessage: message => sent.push(message)}, location: {origin: 'http://localhost'},
        document: {querySelector: () => ({}), addEventListener() {}, createElement: () => ({}), body: {append() {}}}});
    context.Module = {
        FS: {lookupPath: () => ({node: {notifyListeners() {}}})},
        HEAPU8: memory,
        _malloc: size => size === 16 ? 32 : 0,
        _free: pointer => { assert.equal(pointer, 32n); freed = true; },
        _qemu_browser_read_physical_memory: (addr, pointer, size) => {
            assert.equal(typeof pointer, 'bigint');
            called = [addr, pointer, size];
            const offset = Number(pointer);
            for (let i = 0; i < size; i++) memory[offset + i] = (i + 1) & 0xff;
            return 0;
        },
    };
    vm.runInContext(source, context);
    context.__testHeapRead({id: 42, addr: 0x3fc88000, size: 16});
    context.__testMonitorLine('VM status: paused');
    assert.deepEqual(called, [0x3fc88000, 32n, 16]);
    assert.equal(freed, true);
    const result = sent.find(message => message.type === 'heap-read-result');
    assert.equal(result.ok, true);
    assert.deepEqual(Array.from(result.bytes), Array.from({length: 16}, (_, i) => i + 1));
    const commands = new TextDecoder().decode(Uint8Array.from(context.__testMonitorInput));
    assert.doesNotMatch(commands, /pmemsave|\bxp \//);
});

test('heap read reports a missing direct bridge explicitly and does not use HMP fallback', () => {
    const source = readFileSync(new URL('./runtime.js', import.meta.url), 'utf8') +
        '\nglobalThis.__testHeapRead = heapRead; globalThis.__testMonitorLine = monitorLine;';
    const sent = [], context = vm.createContext({window: {addEventListener() {}}, TextDecoder, TextEncoder, URLSearchParams,
        parent: {location: {search: ''}, postMessage: message => sent.push(message)}, location: {origin: 'http://localhost'},
        document: {querySelector: () => ({}), addEventListener() {}, createElement: () => ({}), body: {append() {}}}});
    context.Module = {FS: {lookupPath: () => ({node: {notifyListeners() {}}})}, _malloc() { return 8; }, _free() {}, HEAPU8: new Uint8Array(32)};
    vm.runInContext(source, context);
    context.__testHeapRead({id: 43, addr: 0x3fc88000, size: 8});
    context.__testMonitorLine('VM status: paused');
    const result = sent.find(message => message.type === 'heap-read-result');
    assert.equal(result.ok, false);
    assert.match(result.error.message, /direct QEMU physical-memory bridge is not exported/);
});

test('a pending Stop is released after an active Heap transaction ends', () => {
    const source = readFileSync(new URL('./runtime.js', import.meta.url), 'utf8') +
        '\nglobalThis.__testHeapBegin = heapBegin; globalThis.__testHeapEnd = heapEnd; globalThis.__testSnapshot = snapshot; globalThis.__testMonitorLine = monitorLine;';
    const sent = [], context = vm.createContext({window: {addEventListener() {}}, TextDecoder, TextEncoder, URLSearchParams,
        parent: {location: {search: ''}, postMessage: message => sent.push(message)}, location: {origin: 'http://localhost'},
        document: {querySelector: () => ({}), addEventListener() {}, createElement: () => ({}), body: {append() {}}}});
    const fs = {lookupPath: () => ({node: {notifyListeners() {}}}), readFile: path => new Uint8Array(path === '/flash.bin' ? [4, 5, 6] : [1, 2, 3]), unlink() {}};
    context.Module = {FS: fs};
    vm.runInContext(source, context);
    context.__testHeapBegin({id: 1});
    context.__testMonitorLine('VM status: paused');
    context.__testSnapshot('stop');
    context.__testHeapEnd({id: 2});
    context.__testMonitorLine('VM status: paused');
    context.__testMonitorLine('VM status: paused');
    assert.ok(sent.some(message => message.type === 'heap-control-result' && message.id === 2 && message.ok));
    const saved = sent.find(message => message.type === 'snapshot' && message.action === 'stop');
    assert.deepEqual(Array.from(saved.bytes), [1, 2, 3]);
    assert.deepEqual(Array.from(saved.flash), [4, 5, 6]);
});

test('browser backend permits heap-end while a Stop request is pending', () => {
    const source = readFileSync(new URL('../../desktop/src/backend-browser.ts', import.meta.url), 'utf8');
    assert.match(source, /type === 'heap-end' && session\.state === 'stopping'/);
});



test('heap reads support BigInt pointers from native Memory64 builds', () => {
    const source = readFileSync(new URL('./runtime.js', import.meta.url), 'utf8') +
        '\nglobalThis.__testHeapRead = heapRead; globalThis.__testMonitorLine = monitorLine;';
    const sent = [], memory = new Uint8Array(128);
    let passedPointer = null, freedPointer = null;
    const context = vm.createContext({window: {addEventListener() {}}, TextDecoder, TextEncoder, URLSearchParams,
        parent: {location: {search: ''}, postMessage: message => sent.push(message)}, location: {origin: 'http://localhost'},
        document: {querySelector: () => ({}), addEventListener() {}, createElement: () => ({}), body: {append() {}}}});
    context.Module = {
        FS: {lookupPath: () => ({node: {notifyListeners() {}}})},
        HEAPU8: memory,
        _malloc: () => 16n,
        _free: pointer => { freedPointer = pointer; },
        _qemu_browser_read_physical_memory: (_addr, pointer, size) => {
            passedPointer = pointer;
            memory.set(new Uint8Array(size).fill(0x5a), Number(pointer));
            return 0;
        },
    };
    vm.runInContext(source, context);
    context.__testHeapRead({id: 44, addr: 0x3fc88000, size: 8});
    context.__testMonitorLine('VM status: paused');
    assert.equal(passedPointer, 16n);
    assert.equal(freedPointer, 16n);
    const result = sent.find(message => message.type === 'heap-read-result');
    assert.equal(result.ok, true);
    assert.deepEqual(Array.from(result.bytes), Array(8).fill(0x5a));
});

test('browser controls use board properties once per transition and release on reset', () => {
    const commands = [];
    const fs = {lookupPath: () => ({node: {notifyListeners() {}}})};
    const module = {FS: fs};
    const context = vm.createContext({window: {Module: module}, Module: module, TextDecoder, TextEncoder,
        document: {querySelector: () => ({}), addEventListener() {}},
        windowAddEventListener() {}, parent: {postMessage() {}}, location: {origin: 'http://localhost'}});
    context.window.addEventListener = () => {};
    vm.runInContext(readFileSync(new URL('./runtime.js', import.meta.url), 'utf8'), context);
    const run = text => vm.runInContext(text, context);
    assert.deepEqual(Array.from(run("deviceKeyTarget('x4classic', 'Enter')")), ['/machine/x4classic-keys', 'confirm']);
    assert.equal(run("deviceKeyTarget('picco', 'Enter')"), null);
    assert.deepEqual(Array.from(run("deviceKeyTarget('x4pro', 'Home')")), ['/machine/gt911', 'home']);
    run("machineType = 'x4classic'; setDeviceKey('ArrowUp', true); setDeviceKey('ArrowUp', true);");
    commands.push(run("monitorInput.map(x => String.fromCharCode(x)).join('')"));
    run("releaseDeviceKeys(); setDeviceKey('ArrowUp', false);");
    assert.equal(commands[0], 'qom-set /machine/x4classic-keys up true\n');
    assert.equal(run("monitorInput.map(x => String.fromCharCode(x)).join('')"),
        'qom-set /machine/x4classic-keys up true\nqom-set /machine/x4classic-keys up false\n');
});

test('turbo uses unpaced time on X4 while Picco retains paced time', async () => {
    for (const machine of ['x4pro', 'x4classic', 'picco']) {
        const {args} = await boot(machine, undefined, true);
        assert.ok(args.some(arg => arg.endsWith(`,sleep=${machine === 'picco' ? 'on' : 'off'}`)), machine);
    }
});

test('explicit sleep selection overrides turbo pacing', async () => {
    for (const [turbo, mode] of [[true, 'on'], [false, 'off']]) {
        const {args} = await boot('x4pro', undefined, turbo, false, `?sleep=${mode}`);
        assert.ok(args.includes(`shift=0,sleep=${mode}`));
    }
});

test('Classic pulse filter is isolated and diagnostic overrides are opt-in', async () => {
    const normal = (await boot('x4classic', undefined, true)).args;
    assert.ok(normal.includes('x4classic-keys.min-tap-ms=60'));
    assert.ok(normal.includes('x4classic-keys.min-back-ms=100'));
    assert.ok(normal.includes('x4classic-keys.min-gap-ms=40'));
    assert.ok(normal.includes('x4classic-keys.trace-boot=on'));
    assert.ok(!normal.some(arg => arg.includes('power-boot-ms=') || arg.includes('initial-offset-minutes=')));
    const debug = (await boot('x4classic', undefined, true, false,
        '?powerBootMs=1500&rtcOffsetMinutes=180')).args;
    assert.ok(debug.includes('x4classic-keys.power-boot-ms=1500'));
    assert.ok(debug.includes('bm8563.initial-offset-minutes=180'));
    const invalid = (await boot('x4classic', undefined, true, false,
        '?powerBootMs=6000&rtcOffsetMinutes=841')).args;
    assert.ok(!invalid.some(arg => arg.includes('power-boot-ms=') || arg.includes('initial-offset-minutes=')));
    const pro = (await boot('x4pro', undefined, true)).args;
    assert.ok(!pro.some(arg => arg.includes('x4classic-keys.')));
});

test('stock preflight releases only the synthetic hold after a complete decision', () => {
    const sent = [], window = {addEventListener() {}, Module: {FS: {lookupPath: () => ({node: {notifyListeners() {}}})}}};
    const context = vm.createContext({window, Module: window.Module, TextDecoder, TextEncoder, URLSearchParams,
        parent: {location: {search: ''}, postMessage: message => sent.push(message)}, location: {origin: 'http://localhost'},
        document: {querySelector: () => ({}), addEventListener() {}}, clearTimeout() {}});
    vm.runInContext(readFileSync(new URL('./runtime.js', import.meta.url), 'utf8'), context);
    const run = text => vm.runInContext(text, context);
    run("adaptivePower = true");
    context.output('I (1200) boot-preflight: source=1 validation=2');
    assert.equal(run('monitorInput.length'), 0);
    const decision = 'I (1300) boot-preflight: source=1 validation=2 gate=0 configured=1000ms effective=600ms hold=608ms decision=0 reason=11';
    context.output(decision);
    context.output(decision);
    assert.equal(run("monitorInput.map(x => String.fromCharCode(x)).join('')"), 'qom-set /machine/x4classic-keys boot-hold false\n');
    run('monitorInput.length = 0; adaptivePower = false; preflightReleased = false');
    context.output(decision);
    assert.equal(run('monitorInput.length'), 0);
});

test('Back aliases and modifier changes cannot release or stick a guest key', () => {
    const listeners = {};
    const fs = {lookupPath: () => ({node: {notifyListeners() {}}})};
    const module = {FS: fs};
    const context = vm.createContext({window: {Module: module, addEventListener() {}}, Module: module,
        TextDecoder, TextEncoder, document: {querySelector: () => ({}),
        addEventListener(type, fn) { (listeners[type] ??= []).push(fn); }},
        parent: {postMessage() {}}, location: {origin: 'http://localhost'}});
    vm.runInContext(readFileSync(new URL('./runtime.js', import.meta.url), 'utf8'), context);
    const run = text => vm.runInContext(text, context);
    run("machineType = 'x4classic'; setDeviceKey('Escape', true); setDeviceKey('Backspace', true); setDeviceKey('Escape', false);");
    const result = () => run("monitorInput.map(x => String.fromCharCode(x)).join('')");
    assert.equal(result(), 'qom-set /machine/x4classic-keys back true\n');
    run("setDeviceKey('Backspace', false);");
    assert.equal(result(), 'qom-set /machine/x4classic-keys back true\nqom-set /machine/x4classic-keys back false\n');
    function event(type, code, ctrlKey) {
        for (const fn of listeners[type]) fn({code, ctrlKey, preventDefault() {}, stopImmediatePropagation() {}});
    }
    event('keydown', 'Enter', false);
    event('keyup', 'Enter', true);
    assert.ok(result().endsWith('qom-set /machine/x4classic-keys confirm true\nqom-set /machine/x4classic-keys confirm false\n'));
});
