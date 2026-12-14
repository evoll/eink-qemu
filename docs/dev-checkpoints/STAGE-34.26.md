# Stage 34.26 — upstream stock firmware support review

Date: 2026-12-14
Repository: https://github.com/evoll/eink-qemu
Branch: `fix/sdmmc-register-compat`
Previous checkpoint: Stage 34.25

## Upstream comparison

Reviewed `kycube/x4pro-emu` at `7df1a46360e16ab9b1165f883572020dbf84b7c9` and its stock-boot notes, partition map, and QEMU patch series.

- Its stock validation uses full 16 MiB device dumps, preserving the original bootloader, partition table, `otadata`, NVS, app slots, and filesystem. The required images live in that project's ignored `images/` directory and are not present in the public checkout.
- The documented stock app baseline is `xteink_app` 7.2.4 (ESP-IDF 6.0.1), with later checks for 7.5.4 and 7.6.8. The supplied `x4c-stock-en.bin` is instead an application image for XT V7.2.3 (ESP-IDF 5.5.4); it is not the full image tested upstream.
- Upstream patch 0009 fixes the ESP32-S3 QIO dummy-cycle count. The equivalent fix is already in this repository; it must not be duplicated.
- Upstream patch 0016 stores and returns SDMMC configuration registers and exposes controller trace events. This repository's Stage 34.24 work already covers the relevant readback behavior, and Stage 34.25 verified card startup with CrossPoint.

## Additional SPI flash trace

The paired stock and CrossPoint runs use the same `is25lp128` QEMU model and return JEDEC ID `0x9d6018`. On the stock run, the trace records status-register reads, a write enabling QE (`0x40`), and subsequent status reads returning `0x40`; QIO `0xEB` reads then address the composed flash image, including NVS and the coredump partition. The observed reads do not show evidence that the existing QIO dummy-cycle fix is missing.

The stock trace contains 17,192 flash-byte reads. Compared with the post-run flash image, 24 byte values differ; all 24 are within the NVS partition (`0x9000`–`0xDFFF`), consistent with NVS being modified during startup. No mismatch was found outside NVS, including in the mapped application image. The model logs unsupported `0x5a` and `0x7a` commands during stock startup, but the trace alone does not establish that either causes the failure. Stock still asserts at 659 ms in `__esp_system_init_fn_init_flash`; no DWC SDMMC commands occur before that assertion. CrossPoint reaches the UI and mounts the card.

## Decision and next step

No QEMU flash or SDMMC change is justified by this evidence. The upstream project confirms that its successful stock boot depends on a complete device dump and a different, documented stock app baseline. Continue debugging only with a firmware image that matches a known-good full dump or with a documented equivalent; do not treat the current app-only 7.2.3 composition as proof of a flash-model regression or an SDMMC protocol mismatch.

Detailed earlier setup, hashes, and the raw stock/SD captures remain in Stage 34.25.
