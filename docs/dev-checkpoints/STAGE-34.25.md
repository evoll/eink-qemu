# Stage 34.25 — X4 Classic firmware trace attempt

Date: 2026-12-14
Repository: https://github.com/evoll/eink-qemu
Branch: `fix/sdmmc-register-compat`
Previous checkpoint: Stage 34.24

## Firmware inputs and setup

The supplied files are ESP32-S3 application images, not complete 16 MiB flash dumps:

| Firmware | Size | SHA-256 |
| --- | ---: | --- |
| Stock X4 Classic | 6,420,128 bytes | `607a6ea1943fd40b8204e1df5aeafeaaeb7011292697ef745fc6557ba6227f06` |
| CrossPoint 2.0.0 X4 Classic | 5,364,592 bytes | `4e33ec8fa161f43715d420ec76bf5aac9b5e6560bd2339a1c48ca88fb157a816` |

Both were composed into 16 MiB X4 Classic flash images with the repository's X4 Classic partition table, ESP32-S3 bootloader, and UC8279-68 `hw_calib/screenType=2` NVS seed. The stock image also received the bundled factory LittleFS seed. Both runs used separate copies of the same FAT32 SD image (SHA-256 `016269f52eb16ba06efbc0153b5113e7c75b6af0e0e760d70eb044c579e8cf56`) and the same QEMU 11.1.2 build (`g5fa46269`) with DWC SDMMC tracing enabled.

Composed flash hashes:

- Stock: `c616427d4b0d03aba0e5a181afada29d8de4bd257856457fabb943a9c84ea4a9`
- CrossPoint: `cd82552f6f9be98383cfefe60f7ce83eebeeb98c7eb6fb82b549d24c03ab8cd9`

## Observed result

- CrossPoint reaches its UI, reports `[SD] SDMMC card mounted`, and emits 72 DWC SDMMC trace records (36 command/response pairs) in the 20-second capture. This confirms the control setup reaches card initialization.
- Stock fails at 659 ms with `assert failed: __esp_system_init_fn_init_flash ... (flash_ret == ESP_OK)`, reboots, and leaves the panel blank. Its trace contains zero DWC SDMMC command records, so there is no stock command sequence to compare yet.
- Clearing the entire NVS partition in a second stock flash image did not change the failure. The assertion therefore reproduces with and without the seeded panel selector.
- The factory diagnostic bootloader was also tried in the earlier investigation; it did not provide a usable stock SD trace. Keep the standard ESP32-S3 bootloader as the composed-image default.

Raw captures are in `docs/dev-checkpoints/evidence/stage-34.25/`: the CrossPoint QEMU trace and the Stock USB-CDC startup log.

## Conclusion and next input

This run does **not** identify an SDMMC protocol divergence: stock does not reach SD initialization in this composition. Do not change DWC responses, clocks, GPIO routing, or card power based on these captures. The recorded stock failure is in flash initialization and is separate from SD-card detection.

To continue the paired trace, use a stock image that passes this startup path in the emulator or a complete 16 MiB X4 Classic ROM read containing its original bootloader, partition table, NVS, app slots, and filesystem data. Then repeat both traces with the same QEMU build and SD image.
