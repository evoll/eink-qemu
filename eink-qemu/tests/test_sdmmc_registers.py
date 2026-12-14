"""Regression coverage for the ESP32-S3 DesignWare SDMMC registers."""
import importlib
import tempfile

boot = importlib.import_module('eink-qemu.tests.test_x4pro_boot')


class SdmmcRegisterBase(boot.StockBootHarness):
    machine = 'x4classic'
    base = 0x60028000

    def r(self, offset):
        return self.read(self.base + offset)

    def w(self, offset, value):
        self.write(self.base + offset, value)


class SdmmcRegistersWithoutCard(SdmmcRegisterBase):
    def test_reset_defaults_and_configuration_readback(self):
        defaults = {
            0x14: 0xFFFFFF40,  # TMOUT
            0x74: 0,            # UHS_REG
            0x80: 0,            # BMOD
            0x100: 0,           # CARDTHRCTL
            0x10C: 0,           # EMMC_DDR_REG
        }
        values = {
            0x14: 0x12345678,
            0x74: 0x87654321,
            0x80: 0xA4,
            0x100: 0xA5A55A5A,
            0x10C: 0xFEDCBA98,
        }
        for offset, value in values.items():
            with self.subTest(register=offset):
                self.w(offset, value)
                self.assertEqual(self.r(offset), value)

        # CTRL.RST resets the SDMMC controller itself.  QMP system_reset is
        # not a reliable substitute under the qtest accelerator.
        self.w(0x00, 0x1)
        for offset, expected in defaults.items():
            with self.subTest(register=offset, after_controller_reset=True):
                self.assertEqual(self.r(offset), expected)

    def test_idmac_software_reset_bit_self_clears(self):
        self.w(0x80, 0x5)
        self.assertEqual(self.r(0x80), 0x4)
        self.w(0x80, 0x1)
        self.assertEqual(self.r(0x80), 0)

    def test_empty_slot_status(self):
        self.assertEqual(self.r(0x50), 0x3)  # CDETECT, active-low
        self.assertEqual(self.r(0x54), 0)    # WRTPRT, writable/absent default


class SdmmcRegistersWithCard(SdmmcRegisterBase):
    def setUp(self):
        self.card = tempfile.NamedTemporaryFile()
        self.addCleanup(self.card.close)
        self.card.truncate(32 * 1024 * 1024)
        self.card.flush()
        self.extra_qemu_args = [
            '-drive', f'file={self.card.name},if=sd,format=raw,auto-read-only=off',
        ]
        super().setUp()


class SdmmcRegistersWithWritableCard(SdmmcRegistersWithCard):
    def test_inserted_writable_card_status(self):
        self.assertEqual(self.r(0x50), 0)  # CDETECT, active-low
        self.assertEqual(self.r(0x54), 0)  # WRTPRT
