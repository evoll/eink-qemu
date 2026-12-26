"""Exercise stock-firmware boot peripherals without proprietary firmware.

Build qemu-system-xtensa first, then run:
    python3 -m unittest eink-qemu.tests.test_x4pro_boot
"""
import os
import json
from pathlib import Path
import re
import select
import socket
import subprocess
import tempfile
import unittest
import zlib

ROOT = Path(__file__).resolve().parents[2]
QEMU = Path(os.environ.get('QEMU_XTENSA', ROOT / 'build/qemu-system-xtensa'))


class SocketLines:
    """Unbuffered line I/O so select also observes consecutive QMP events."""
    def __init__(self, sock):
        self.sock = sock

    def fileno(self):
        return self.sock.fileno()

    def write(self, text):
        self.sock.sendall(text.encode())

    def flush(self):
        pass

    def readline(self):
        data = bytearray()
        while not data.endswith(b'\n'):
            available = self.sock.recv(4096, socket.MSG_PEEK)
            count = available.find(b'\n') + 1
            part = self.sock.recv(count or len(available)) if available else b''
            if not part:
                break
            data.extend(part)
        return data.decode()


@unittest.skipUnless(QEMU.exists(), 'build qemu-system-xtensa first')
class StockBootHarness(unittest.TestCase):
    nvs_tz_min = None
    nvs_dst = None

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        flash = Path(self.directory.name) / 'flash.bin'
        data = bytearray(b'\xff' * 0x1000000)
        data[0x10000:0x10008] = bytes.fromhex('123456789abcdef0')
        nvs_tz_min = getattr(self, 'nvs_tz_min', None)
        nvs_dst = getattr(self, 'nvs_dst', None)
        if nvs_tz_min is not None:
            page = memoryview(data)[0x9000:0xa000]
            page[:4] = (0xfffffffe).to_bytes(4, 'little')
            page[4:8] = (0).to_bytes(4, 'little')
            page[8] = 0xfe
            page[28:32] = (zlib.crc32(page[4:28], 0xffffffff) & 0xffffffff).to_bytes(4, 'little')

            def put_entry(index, namespace, key, kind, value):
                off = 64 + index * 32
                page[off] = namespace
                page[off + 1] = kind
                page[off + 2] = 1
                page[off + 3] = 0xff
                page[off + 8:off + 24] = key.ljust(16, b'\0')
                page[off + 24:off + 24 + len(value)] = value
                checksum = zlib.crc32(page[off:off + 4].tobytes() +
                                      page[off + 8:off + 32].tobytes(),
                                      0xffffffff) & 0xffffffff
                page[off + 4:off + 8] = checksum.to_bytes(4, 'little')
                bitmap = 32 + index // 4
                shift = (index % 4) * 2
                page[bitmap] = (page[bitmap] & ~(3 << shift)) | (2 << shift)

            put_entry(0, 0, b'fw', 0x01, b'\x01')
            put_entry(1, 1, b'tz_min', 0x14,
                      int(nvs_tz_min).to_bytes(4, 'little', signed=True))
            if nvs_dst is not None:
                put_entry(2, 1, b'dst', 0x01, bytes([int(nvs_dst)]))
        prepare_flash = getattr(self, "prepare_flash", None)
        if prepare_flash is not None:
            prepare_flash(data)
        flash.write_bytes(data)
        self.err = tempfile.TemporaryFile()
        self.addCleanup(self.err.close)
        if os.environ.get('QTEST_TCP') == '1':
            # Windows has no POSIX FIFOs and select() only accepts sockets.
            listeners = []
            for _ in range(2):
                listener = socket.socket()
                self.addCleanup(listener.close)
                listener.settimeout(10)
                listener.bind(('127.0.0.1', 0))
                listener.listen(1)
                listeners.append(listener)
            qtest_port, qmp_port = [s.getsockname()[1] for s in listeners]
            self.proc = subprocess.Popen([
                str(QEMU), '-machine', getattr(self, 'machine', 'x4pro'),
                '-accel', 'qtest', '-display', 'none', '-monitor', 'none',
                '-serial', 'none', '-nic', 'none',
                '-qtest', f'tcp:127.0.0.1:{qtest_port}',
                '-chardev', f'socket,id=qmp,host=127.0.0.1,port={qmp_port}',
                '-mon', 'chardev=qmp,mode=control',
                '-drive', f'file={flash},if=mtd,format=raw',
                *getattr(self, 'extra_qemu_args', []),
            ], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=self.err)
            self.addCleanup(self.stop)
            qtest, _ = listeners[0].accept()
            self.addCleanup(qtest.close)
            qtest.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            qmp, _ = listeners[1].accept()
            self.addCleanup(qmp.close)
            qmp.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            self.qtest_io = SocketLines(qtest)
            self.qmp_in = self.qmp_out = SocketLines(qmp)
        else:
            StockBootHarness.setup_fifo(self, flash)
        self.assertTrue(select.select([self.qmp_out], [], [], 5)[0])
        self.assertIn('QMP', json.loads(self.qmp_out.readline()))
        self.qmp('qmp_capabilities')

    def setup_fifo(self, flash):
        monitor = Path(self.directory.name) / 'qmp'
        for suffix in ['in', 'out']:
            os.mkfifo(f'{monitor}.{suffix}')
        self.qmp_in = os.fdopen(os.open(f'{monitor}.in', os.O_RDWR), 'w')
        # Keep select() and readline() on the same buffer: RESET events and
        # their command reply can arrive together in a single pipe write.
        self.qmp_out = os.fdopen(os.open(f'{monitor}.out', os.O_RDWR), 'rb', buffering=0)
        self.addCleanup(self.qmp_in.close)
        self.addCleanup(self.qmp_out.close)
        self.proc = subprocess.Popen([
            str(QEMU), '-machine', getattr(self, 'machine', 'x4pro'), '-accel', 'qtest',
            '-display', 'none', '-monitor', 'none', '-serial', 'none',
            '-nic', 'none', '-qtest', 'stdio',
            '-chardev', f'pipe,id=qmp,path={monitor}',
            '-mon', 'chardev=qmp,mode=control',
            '-drive', f'file={flash},if=mtd,format=raw',
            *getattr(self, 'extra_qemu_args', []),
        ], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.err,
            text=True, bufsize=1)
        self.addCleanup(self.stop)

    def qmp(self, command, **arguments):
        self.qmp_in.write(json.dumps({'execute': command,
                                     'arguments': arguments}) + '\n')
        self.qmp_in.flush()
        while True:
            self.assertTrue(select.select([self.qmp_out], [], [], 5)[0])
            reply = json.loads(self.qmp_out.readline())
            if 'event' not in reply:
                self.assertIn('return', reply)
                return reply['return']

    def cpu_interrupts(self):
        regs = self.qmp('human-monitor-command',
                        **{'command-line': 'info registers'})
        return int(re.search(r'INTERRUPT=([0-9a-f]+)', regs)[1], 16)

    def stop(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        if self.proc.stdin:
            self.proc.stdin.close()
        if self.proc.stdout:
            self.proc.stdout.close()

    def command(self, command):
        if hasattr(self, 'qtest_io'):
            self.qtest_io.write(command + '\n')
            self.assertTrue(select.select([self.qtest_io], [], [], 5)[0], command)
            response = self.qtest_io.readline().strip()
            self.assertTrue(response.startswith('OK'), (command, response))
            return response.split()[1:]
        self.proc.stdin.write(command + '\n')
        self.proc.stdin.flush()
        self.assertTrue(select.select([self.proc.stdout], [], [], 5)[0], command)
        response = self.proc.stdout.readline().strip()
        self.assertTrue(response.startswith('OK'), (command, response))
        return response.split()[1:]

    def read(self, addr):
        return int(self.command(f'readl {addr:#x}')[0], 0)

    def write(self, addr, value):
        self.command(f'writel {addr:#x} {value:#x}')

    def systimer_value(self):
        self.write(0x60023004, 1 << 30)
        return self.read(0x60023044) | (self.read(0x60023040) << 32)


class StockBootPeripherals(StockBootHarness):
    def test_bm8563_defaults_to_utc_without_licorice_nvs(self):
        self.assertEqual(self.qmp('qom-get', path='/machine/bm8563',
                                  property='utc-offset-minutes'), 0)

    def rtc_i2c(self, data, count=0):
        base = 0x60013000
        self.write(base + 0x18, 3 << 12)
        self.write(base + 0x18, 0)
        self.write(base + 0x24, 0xffffffff)
        for byte in [0xa2, *data]:
            self.write(base + 0x1c, byte)
        cmds = [6 << 11, (1 << 11) | (1 << 8) | (len(data) + 1)]
        if count:
            self.write(base + 0x1c, 0xa3)
            cmds += [6 << 11, (1 << 11) | (1 << 8) | 1,
                     (3 << 11) | (1 << 10) | count]
        cmds += [2 << 11]
        for index, cmd in enumerate(cmds):
            self.write(base + 0x58 + index * 4, cmd)
        self.write(base + 4, 1 << 5)
        self.assertEqual(self.read(base + 0x20) & ((1 << 10) | (1 << 7)), 1 << 7)
        return bytes(self.read(base + 0x1c) for _ in range(count))

    def test_rtc_write_survives_repeated_start(self):
        # Program a valid date/time, then issue a repeated START without a
        # STOP. The old model relatched the previous clock before committing.
        self.rtc_i2c([2, 0x10, 0x25, 0x14, 0x17, 0x04, 0x10, 0x24], 1)
        result = self.rtc_i2c([2], 7)
        self.assertEqual(result[1:], bytes([0x25, 0x14, 0x17, 0x04, 0x10, 0x24]))
        self.assertIn(result[0], (0x10, 0x11))

    def test_s3_reports_bbpll_calibration_complete(self):
        self.assertEqual(self.read(0x6000E040), 1 << 24)

    def test_x4pro_charger_status_defaults_to_not_charging(self):
        # GPIO21 is the X4 Pro's active-high charger STAT input. A connected
        # host USB serial port alone does not mean the battery is charging.
        self.assertEqual(self.read(0x6000403C) & (1 << 21), 0)

    def test_systimer_polling_preserves_fractional_ticks(self):
        for _ in range(100):
            self.command('clock_step 32')
            self.systimer_value()
        self.assertEqual(self.systimer_value(), 51)
        self.command('clock_step 50')
        self.assertEqual(self.systimer_value(), 52)

    def test_systimer_stopped_time_is_excluded(self):
        self.command('clock_step 125')
        self.write(0x60023000, 0)
        self.command('clock_step 10000')
        self.assertEqual(self.systimer_value(), 2)
        self.write(0x60023000, 1 << 30)
        self.command('clock_step 125')
        self.assertEqual(self.systimer_value(), 4)

    def test_systimer_alarm_keeps_submicrosecond_precision(self):
        self.command('clock_step 32')
        self.write(0x60023020, 1)
        self.write(0x60023050, 1)
        self.write(0x60023000, (1 << 30) | (1 << 24))
        self.assertEqual(self.read(0x60023068), 0)
        self.command('clock_step 30')
        self.assertEqual(self.read(0x60023068), 0)
        self.command('clock_step 1')
        self.assertEqual(self.read(0x60023068), 1)
        self.assertEqual(self.systimer_value(), 1)

    def test_systimer_reset_restarts_counter(self):
        self.command('clock_step 1000000')
        self.assertEqual(self.systimer_value(), 16000)
        self.qmp('system_reset')
        self.assertEqual(self.systimer_value(), 0)
        self.command('clock_step 125')
        self.assertEqual(self.systimer_value(), 2)

    def test_cache_occupy_completes(self):
        reg = 0x600C4034
        self.assertEqual(self.read(reg), 2)
        for _ in range(2):
            self.write(reg, 1)
            self.assertEqual(self.read(reg), 2)
            self.assertEqual(self.read(reg), 2)

    def test_bluetooth_low_power_clock(self):
        div, source = 0x600C0028, 0x600C002C
        self.assertEqual(self.read(div), 255)
        self.assertEqual(self.read(source), 0x02001001)
        # The controller verifies clock selection and divider by reading back.
        for bit in [26, 24, 27, 25]:
            self.write(source, (self.read(source) & 0xFFF000) | (1 << bit))
            self.assertEqual(self.read(source), 0x1000 | (1 << bit))
        self.write(div, 40)
        self.assertEqual(self.read(div), 40)
        self.write(div, 0xFFFFFFFF)
        self.write(source, 0xFFFFFFFF)
        self.assertEqual(self.read(div), 0xFFF)
        self.assertEqual(self.read(source), 0x1FFFFFFF)

    def test_cpu_clock_registers(self):
        for value in (2, 1, 0, 7, 0xFFFFFFFF):
            self.write(0x600C0010, value)
            self.assertEqual(self.read(0x600C0010), value & 0xFF)
        for value in (40 << 12, (40 << 12) | 1, 0xFFFFFFFF):
            self.write(0x600C0060, value)
            self.assertEqual(self.read(0x600C0060), value & 0xFFFFF)

    def test_measured_board_defaults(self):
        path = self.qmp('query-cpus-fast')[0]['qom-path']
        for prop,value in [('cost-sram-ns',4),('cost-div',47),('cost-fma',16),
                           ('cost-clock-scaling',True)]:
            self.assertEqual(self.qmp('qom-get',path=path,property=prop),value)
        self.assertTrue(self.qmp('qom-get',path='/machine/soc/sdmmc',property='timing'))

    def test_pll_calibration_completes(self):
        self.write(0x6000E040, 8)
        self.assertEqual(self.read(0x6000E040), (1 << 24) | 8)
        self.write(0x6000E040, 4)
        self.assertEqual(self.read(0x6000E040), (1 << 24) | 4)

    def test_second_core_gate(self):
        self.assertEqual(self.read(0x600C0000), 4)
        for value in (6, 2, 3, 0, 4):
            self.write(0x600C0000, value)
            self.assertEqual(self.read(0x600C0000), value)

    def test_bluetooth_exchange_memory(self):
        for addr, value in [(0x3FC00000, 0xA55A0123),
                            (0x3FC00100, 0x06040200),
                            (0x3FC0FFFC, 0x89ABCDEF)]:
            self.write(addr, value)
            self.assertEqual(self.read(addr), value)
        # EMI table entries encode offsets into the exchange-memory bank.
        self.write(0x60031204, 0x1000 << 16)
        self.assertEqual((self.read(0x60031204) >> 18) << 2, 0x1000)

    def test_bluetooth_identity_and_reset_completion(self):
        control, version = 0x60031000, 0x60031004
        self.assertEqual(self.read(version), 0x09001B00)
        self.write(version, 0)
        self.assertEqual(self.read(version), 0x09001B00)
        self.write(control, (1 << 31) | 0x100)
        self.assertEqual(self.read(control), 0x100)
        self.qmp('system_reset')
        self.assertEqual(self.read(control), 0)
        self.assertEqual(self.read(version), 0x09001B00)

    def test_bluetooth_clock_sample(self):
        coarse, fine = 0x6003101C, 0x60031020

        def sample(expected_coarse, expected_fine):
            self.write(coarse, 1 << 31)
            self.assertEqual(self.read(coarse), expected_coarse)
            self.assertEqual(self.read(fine), expected_fine)

        sample(0, 624)
        self.command('clock_step 500')
        sample(0, 623)
        self.command('clock_step 312000')
        # Sampling latches both counters until the next request.
        self.assertEqual(self.read(coarse), 0)
        self.assertEqual(self.read(fine), 623)
        sample(1, 624)

    def test_flash_read_dummy_bus_width(self):
        spi = 0x60002000
        for opcode, width_bit, dummy in [(3, 0, 0), (0x0B, 0, 8),
                                         (0xBB, 1 << 23, 4),
                                         (0xEB, 1 << 24, 6)]:
            with self.subTest(opcode=opcode):
                self.write(spi + 0x04, 0x10000)
                self.write(spi + 0x08, width_bit)
                self.write(spi + 0x18, 0xD0000000 | (bool(dummy) << 29))
                self.write(spi + 0x1C, (23 << 26) | max(dummy - 1, 0))
                self.write(spi + 0x20, (7 << 28) | opcode)
                self.write(spi + 0x28, 63)
                self.write(spi, 1 << 18)
                self.assertEqual(self.read(spi + 0x58), 0x78563412)
                self.assertEqual(self.read(spi + 0x5C), 0xF0DEBC9A)

    def flash_transfer(self, opcode, address=None, tx=b'', rx_bytes=0):
        spi = 0x60002000
        user = 1 << 31  # command phase
        if address is not None:
            user |= 1 << 30
            self.write(spi + 0x04, address)
            self.write(spi + 0x1C, 23 << 26)
        if tx:
            user |= 1 << 27
            self.write(spi + 0x24, len(tx) * 8 - 1)
            for offset in range(0, len(tx), 4):
                word = tx[offset:offset + 4].ljust(4, b'\0')
                self.write(spi + 0x58 + offset, int.from_bytes(word, 'little'))
        if rx_bytes:
            user |= 1 << 28
            self.write(spi + 0x28, rx_bytes * 8 - 1)
        self.write(spi + 0x20, (7 << 28) | opcode)
        self.write(spi + 0x18, user)
        self.write(spi, 1 << 18)
        if not rx_bytes:
            return b''
        result = bytearray()
        for offset in range(0, rx_bytes, 4):
            result.extend(self.read(spi + 0x58 + offset).to_bytes(4, 'little'))
        return bytes(result[:rx_bytes])

    def test_flash_write_enable_latch_clears_after_program_and_erase(self):
        # A bootloader erases/programs OTA metadata before app startup. The
        # flash's WEL must be clear when ESP-IDF reads status to enable QIO.
        self.flash_transfer(0x06)  # WREN
        self.assertEqual(self.flash_transfer(0x05, rx_bytes=1), b'\x02')
        self.flash_transfer(0x20, address=0x10000)  # 4 KiB sector erase
        self.assertEqual(self.flash_transfer(0x05, rx_bytes=1), b'\x00')

        self.flash_transfer(0x06)  # WREN
        self.flash_transfer(0x02, address=0x10000, tx=b'\x7f')
        self.assertEqual(self.flash_transfer(0x05, rx_bytes=1), b'\x00')

        self.flash_transfer(0x06)  # WREN
        self.flash_transfer(0x01, tx=b'\x40')  # ISSI QE bit
        self.assertEqual(self.flash_transfer(0x05, rx_bytes=1), b'\x40')

    def test_panel_hardware_spi_identity(self):
        gpio, spi = 0x60004000, 0x60024000
        pins = (1 << 13) | (1 << 14) | (1 << 18)
        self.write(gpio + 0x04, pins)
        self.write(gpio + 0x20, pins)
        self.write(gpio + 0x0C, (1 << 13) | (1 << 18))
        self.write(spi + 0x98, 0x70)
        self.write(spi + 0x1C, 7)
        self.write(spi, 1 << 24)
        self.command('clock_step 1000000')
        self.write(gpio + 0x08, 1 << 18)
        self.write(spi + 0x1C, 39)
        self.write(spi, 1 << 24)
        self.command('clock_step 1000000')
        self.assertEqual(self.read(spi + 0x98), 0x01680F00)
        self.assertEqual(self.read(spi + 0x9C) & 0xFF, 0x00)

    def test_power_held_then_released(self):
        gpio_in = 0x6000403C
        self.assertEqual(self.qmp('qom-get', path='/machine/x4pro-keys',
                                  property='power-boot-ms'), 2800)
        self.assertEqual(self.read(gpio_in) & 8, 0)
        self.command('clock_step 2799000000')
        self.assertEqual(self.read(gpio_in) & 8, 0)
        self.command('clock_step 1000000')
        self.assertEqual(self.read(gpio_in) & 8, 8)

    def test_gpspi_measured_setup_and_wire_deadline(self):
        spi = 0x60024000
        for divider in (8, 16, 32):
            self.write(spi + 0x38, 1 << 12)
            self.write(spi + 0xc, (divider - 1) << 12)
            self.write(spi + 0x1c, 7)
            self.write(spi, 1 << 24)
            deadline = (8 + 2) * divider * 1000 // 80 + 650
            self.command(f'clock_step {deadline-1}')
            self.assertTrue(self.read(spi) & (1 << 24))
            self.assertFalse(self.read(spi + 0x3c) & (1 << 12))
            self.command('clock_step 1')
            self.assertFalse(self.read(spi) & (1 << 24))
            self.assertTrue(self.read(spi + 0x3c) & (1 << 12))

    def test_pending_interrupt_follows_routing(self):
        spi, matrix = 0x60024000, 0x600C2000
        self.write(spi + 0x44, 1 << 12)
        self.write(spi + 0x34, 1 << 12)
        self.assertEqual(self.cpu_interrupts() & 3, 0)
        self.write(matrix + 21 * 4, 0)
        self.assertEqual(self.cpu_interrupts() & 3, 1)
        self.write(matrix + 21 * 4, 1)
        self.assertEqual(self.cpu_interrupts() & 3, 2)
        self.write(matrix + 21 * 4, 6)
        self.assertEqual(self.cpu_interrupts() & 3, 0)

    def test_shared_interrupt_stays_asserted(self):
        matrix = 0x600C2000
        # Drive two interrupt-matrix inputs directly, independent of devices.
        path = '/machine/soc/intmatrix'
        for source in [21, 22]:
            self.write(matrix + source * 4, 0)
            self.command(f'set_irq_in {path} unnamed-gpio-in {source} 1')
        self.assertEqual(self.cpu_interrupts() & 1, 1)
        self.command(f'set_irq_in {path} unnamed-gpio-in 21 0')
        self.assertEqual(self.cpu_interrupts() & 1, 1)
        self.command(f'set_irq_in {path} unnamed-gpio-in 22 0')
        self.assertEqual(self.cpu_interrupts() & 1, 0)

    def test_repeated_interrupt_level_preserves_shared_line_and_routing(self):
        matrix = 0x600C2000
        path = '/machine/soc/intmatrix'
        for source in (21, 22):
            self.write(matrix + source * 4, 0)
            for _ in range(8):
                self.command(f'set_irq_in {path} unnamed-gpio-in {source} 1')
        self.assertEqual(self.cpu_interrupts() & 3, 1)
        self.write(matrix + 21 * 4, 1)
        self.assertEqual(self.cpu_interrupts() & 3, 3)
        for _ in range(8):
            self.command(f'set_irq_in {path} unnamed-gpio-in 21 0')
        self.assertEqual(self.cpu_interrupts() & 3, 1)
        self.command(f'set_irq_in {path} unnamed-gpio-in 22 0')
        self.assertEqual(self.cpu_interrupts() & 3, 0)

    def test_gpio_high_pin_interrupt_modes(self):
        gpio = 0x60004000
        pin = 47
        bit = 1 << (pin - 32)
        config = gpio + 0x74 + 4 * pin
        status, clear, enabled = gpio + 0x50, gpio + 0x58, gpio + 0x68

        def drive(level):
            self.command(f'set_irq_in /machine/soc/gpio pin-in {pin} {level}')

        drive(0)
        self.write(config, 1 << 7)  # rising, IRQ disabled
        drive(1)
        self.assertEqual(self.read(status) & bit, bit)
        self.assertEqual(self.read(enabled) & bit, 0)
        self.write(config, (1 << 7) | (1 << 13))
        self.assertEqual(self.read(enabled) & bit, bit)
        self.write(clear, bit)
        drive(0)
        self.assertEqual(self.read(status) & bit, 0)
        self.write(config, (2 << 7) | (1 << 13))  # falling
        drive(1)
        self.assertEqual(self.read(status) & bit, 0)
        drive(0)
        self.assertEqual(self.read(status) & bit, bit)
        self.write(clear, bit)
        self.write(config, (5 << 7) | (1 << 13))  # high
        drive(1)
        self.assertEqual(self.read(status) & bit, bit)
        self.write(clear, bit)
        self.assertEqual(self.read(status) & bit, bit)  # active level relatches
        drive(0)
        self.write(clear, bit)
        self.assertEqual(self.read(status) & bit, 0)
        self.write(config, (4 << 7) | (1 << 13))  # low
        self.assertEqual(self.read(status) & bit, bit)
        self.qmp('system_reset')
        self.assertEqual(self.read(config), 0)
        self.assertEqual(self.read(enabled) & bit, 0)

    def test_panel_dma_descriptor_chain(self):
        gpio, spi, dma = 0x60004000, 0x60024000, 0x6003F000
        desc, payload = 0x3FC90000, 0x3FC90100
        pins = (1 << 13) | (1 << 14) | (1 << 18)
        self.write(gpio + 0x04, pins)
        self.write(gpio + 0x20, pins)
        self.write(gpio + 0x0C, (1 << 13) | (1 << 18))
        # The final command is beyond the PIO buffer's 64-byte limit.
        for offset in range(0, 80, 4):
            self.write(payload + offset, 0x70000000 if offset == 76 else 0)
        for offset in [0, 12]:
            self.write(desc + offset, (1 << 31) | (40 << 12) | 40 |
                       ((1 << 30) if offset else 0))
            self.write(desc + offset + 4, payload + (40 if offset else 0))
            self.write(desc + offset + 8, 0 if offset else desc + 12)
        self.write(dma + 0x60 + 0x48, 0)  # SPI2 TX on channel 0
        self.write(dma + 0x60 + 0x20, (desc & 0xFFFFF) | (1 << 21))
        self.write(spi + 0x30, 1 << 28)
        self.write(spi + 0x10, 1 << 27)  # MOSI data phase
        self.write(spi + 0x1C, 80 * 8 - 1)
        self.write(spi, 1 << 24)
        self.command('clock_step 1000000')
        self.assertEqual(self.read(dma + 0x68) & 0xF, 0xB)
        # Read back 80 bytes through RX DMA, including the identity and tail.
        self.write(gpio + 0x08, 1 << 18)
        self.write(desc, (1 << 31) | 80)
        self.write(desc + 4, payload)
        self.write(desc + 8, 0)
        self.write(dma + 0x48, 0)
        self.write(dma + 0x20, (desc & 0xFFFFF) | (1 << 22))
        self.write(spi + 0x30, 1 << 27)
        self.write(spi + 0x10, 1 << 28)  # MISO data phase
        self.write(spi, 1 << 24)
        self.command('clock_step 1000000')
        self.assertEqual(self.read(payload), 0x01680F00)
        self.assertEqual(self.read(payload + 76), 0)
        self.assertEqual((self.read(desc) >> 12) & 0xFFF, 80)
        self.assertEqual(self.read(desc) >> 31, 0)

    def test_spi_inactive_dma_phase_preserves_descriptor_and_buffer(self):
        spi, dma, desc, payload = 0x60024000, 0x6003F000, 0x3FC90000, 0x3FC90100
        # A previous DMA transaction can leave a channel enabled and pointing
        # at memory the driver has since freed. The opposite phase must not
        # reuse it, even when descriptor owner checking is disabled.
        for rx in (True, False):
            with self.subTest(rx=rx):
                channel = dma if rx else dma + 0x60
                config = (1 << 31) | (4 << 12) | 4 | (1 << 30)
                self.write(desc, config)
                self.write(desc + 4, payload)
                self.write(desc + 8, 0)
                self.write(payload, 0x3FCE9724)
                self.write(channel + 0x48, 0)
                self.write(channel + 0x20, (desc & 0xFFFFF) | (1 << (22 if rx else 21)))
                self.write(spi + 0x30, 1 << (27 if rx else 28))
                self.write(spi + 0x10, 1 << (27 if rx else 28))
                self.write(spi + 0x1C, 7)
                self.write(spi, 1 << 24)
                self.command('clock_step 1000000')
                self.assertEqual(self.read(payload), 0x3FCE9724)
                self.assertEqual(self.read(desc), config)


class LicoriceClockBoot(StockBootHarness):
    nvs_tz_min = -300
    nvs_dst = 1

    def test_bm8563_uses_timezone_and_dst_from_nvs(self):
        self.assertEqual(self.qmp('qom-get', path='/machine/bm8563',
                                  property='utc-offset-minutes'), -240)


class CorruptLicoriceClockBoot(LicoriceClockBoot):
    def prepare_flash(self, data):
        # Change a valid tz_min payload without updating its CRC.
        data[0x9000 + 64 + 32 + 24] ^= 0x10

    def test_bm8563_uses_timezone_and_dst_from_nvs(self):
        self.assertEqual(self.qmp('qom-get', path='/machine/bm8563',
                                  property='utc-offset-minutes'), 0)


class CorruptLicoricePageBoot(LicoriceClockBoot):
    def prepare_flash(self, data):
        data[0x9000 + 28] ^= 1  # corrupted page header CRC

    def test_bm8563_uses_timezone_and_dst_from_nvs(self):
        self.assertEqual(self.qmp('qom-get', path='/machine/bm8563',
                                  property='utc-offset-minutes'), 0)


class LegacyPanelPeripherals(StockBootHarness):
    machine = "x4pro,panel=uc8179"

    def test_panel_scan_directions(self):
        gpio, spi = 0x60004000, 0x60024000
        pins = (1 << 13) | (1 << 14) | (1 << 18)
        self.write(gpio + 0x04, pins)
        self.write(gpio + 0x20, pins)
        self.write(gpio + 0x0C, 1 << 13)

        def send(value, data=False):
            self.write(gpio + (0x08 if data else 0x0C), 1 << 18)
            self.write(spi + 0x98, value)
            self.write(spi + 0x1C, 7)
            self.write(spi, 1 << 24)
            self.command('clock_step 1000000')

        send(0x13)
        send(0x7F, True)  # One black pixel, all other RAM remains white.
        corners = [(0, 0), (0, 799), (479, 0), (479, 799)]
        for psr, expected in zip([0x1F, 0x1B, 0x17, 0x13], corners):
            with self.subTest(psr=psr):
                send(0)
                send(psr, True)
                send(0x12)
                self.command('clock_step 2000000000')
                screenshot = Path(self.directory.name) / 'panel.ppm'
                self.qmp('screendump', filename=str(screenshot), format='ppm')
                header, size, maximum, pixels = screenshot.read_bytes().split(b'\n', 3)
                self.assertEqual((header, size, maximum), (b'P6', b'480 800', b'255'))
                for x, y in corners:
                    shade = pixels[(y * 480 + x) * 3]
                    if (x, y) == expected:
                        self.assertLess(shade, 80)
                    else:
                        self.assertGreater(shade, 180)
