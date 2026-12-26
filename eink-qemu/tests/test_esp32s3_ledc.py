"""LEDC hardware fade and interrupt semantics on ESP32-S3 profiles."""
import importlib

boot = importlib.import_module('eink-qemu.tests.test_x4pro_boot')
LEDC = 0x60019000
INT_RAW = 0xc0
INT_ST = 0xc4
INT_ENA = 0xc8
INT_CLR = 0xcc
INT_STATUS = 0x600c2000 + 100 * 4
IRQ = 1 << (35 - 32)
START = 1 << 31
INC = 1 << 30


class LEDCModel(boot.StockBootHarness):
    def reg(self, offset, value=None):
        if value is None:
            return self.read(LEDC + offset)
        self.write(LEDC + offset, value)

    def step(self, ns):
        self.command(f'clock_step {ns}')

    def setup_timer(self):
        # 80 MHz / 1 (divisor 256 in Q8) / 1024 = 78125 Hz.
        self.reg(0xd0, 1)
        self.reg(0xa0, (256 << 4) | 10 | (1 << 25))
        self.assertEqual(self.reg(0xa0), (256 << 4) | 10)
        self.reg(0, 4)

    def test_decrementing_fade_finishes_after_last_pwm_period(self):
        self.setup_timer()
        self.reg(INT_ENA, 1 << 4)
        self.reg(8, 255 << 4)
        # 255 steps, 24 periods, one count per step: 78.336 ms.
        self.reg(0xc, START | (255 << 20) | (24 << 10) | 1)
        self.assertEqual(self.reg(0x10), 255 << 4)
        self.assertEqual(self.reg(INT_ST), 0)
        self.step(307200 * 100)
        self.assertEqual(self.reg(0x10), 155 << 4)
        self.assertEqual(self.reg(INT_RAW), 0)
        self.step(307200 * 155 - 1)
        self.assertEqual(self.reg(0x10), 1 << 4)
        self.assertEqual(self.reg(INT_ST), 0)
        self.step(1)
        self.assertEqual(self.reg(0x10), 0)
        self.assertEqual(self.reg(INT_ST), 1 << 4)
        self.assertTrue(self.read(INT_STATUS) & IRQ)
        self.reg(INT_CLR, 1 << 4)
        self.assertEqual(self.reg(INT_ST), 0)
        self.assertFalse(self.read(INT_STATUS) & IRQ)

    def test_independent_channels_and_masking(self):
        self.setup_timer()
        self.reg(8, 10 << 4)
        self.reg(0xc, START | INC | (3 << 20) | (1 << 10) | 2)
        self.reg(0x14, 4)
        self.reg(0x1c, 48 << 4)
        self.reg(0x20, START)
        self.assertEqual(self.reg(0x24), 48 << 4)
        self.assertEqual(self.reg(INT_RAW), 1 << 5)
        self.assertEqual(self.reg(INT_ST), 0)
        self.reg(INT_ENA, 1 << 5)
        self.assertTrue(self.read(INT_STATUS) & IRQ)
        self.step(38400)
        self.assertEqual(self.reg(0x10), 16 << 4)
        self.assertEqual(self.reg(INT_RAW), 0x30)
        self.reg(INT_CLR, 1 << 5)
        self.assertFalse(self.read(INT_STATUS) & IRQ)
        self.reg(INT_ENA, 1 << 4)
        self.assertTrue(self.read(INT_STATUS) & IRQ)

    def test_reset_cancels_pending_fade(self):
        self.setup_timer()
        self.reg(INT_ENA, 1 << 4)
        self.reg(8, 42 << 4)
        self.reg(0xc, START | INC | (100 << 20) | (50 << 10) | 2)
        self.qmp('system_reset')
        self.assertEqual(self.reg(0x10), 0)
        self.step(100000000)
        self.assertEqual(self.reg(INT_RAW), 0)
        self.assertEqual(self.reg(INT_ENA), 0)
        self.assertFalse(self.read(INT_STATUS) & IRQ)


class ClassicLEDC(LEDCModel):
    machine = 'x4classic'


class PiccoLEDC(LEDCModel):
    machine = 'picco'
