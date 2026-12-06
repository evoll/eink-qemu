# Development checkpoint — Stage 34.20.3

Date: 2026-12-06
Repository: https://github.com/evoll/eink-qemu
Branch: `main`
Checkpoint commit: `2bca6a1edfb8b54536d800b4300dab5620f55b9c`
Previous checkpoint: `e81a56065a32883456832796572635115ab3ae8b` (Stage 34.20.2)

## Repository connection and baseline

The GitHub repository is accessible with read/write permissions. The default branch is `main`.
At the time of this checkpoint, the branch head is Stage 34.20.3. The repository has two branches: `main` and the older `0.9.4_test`.

Latest observed Actions run for the checkpoint commit:
- Run ID: `43938823326`
- Workflow: `.github/workflows/build.yml`
- Final conclusion: `success`
- Build, smoke, packaging, desktop frontend tests, resource preparation and WASM deployment jobs completed successfully.
- The current run used attempt 3; this checkpoint records the final successful attempt, not the initial attempt.

## Confirmed project state

### X4 Classic firmware composition
- Stock OTA image composition supports a 16 MiB ESP32-S3 flash layout.
- X4 Classic partition table uses:
  - NVS: `0x9000 + 0x5000`
  - otadata: `0xE000 + 0x2000`
  - app0: `0x10000 + 0x7E0000`
  - app1: `0x7F0000 + 0x7E0000`
  - `spiffs` label with LittleFS subtype: `0xFD0000 + 0x14000`
  - coredump: `0xFE4000 + 0x1C000`
- Factory LittleFS seed is included as `eink-qemu/boot/x4classic-stock-littlefs.bin`.
- Generic ESP32-S3 bootloader is selected for OTA composition; the factory bootloader resource remains in the tree and should be treated as an unused diagnostic artifact until explicitly audited/removed.
- TypeScript declaration for `normalizeX4ClassicLittlefs` is present in `eink-qemu/desktop/src/web.d.ts`.

### X4 Classic and SDMMC
- X4 Classic and X4 Pro share the ESP32-S3 DWC SDMMC controller model and the common SD-card bus setup.
- X4 Pro has a positive user test: CrossPoint firmware on X4 Classic also detects and mounts the SD card using the current emulator build.
- Stock X4 Classic firmware does not detect the SD card with the same virtual card image.
- The user's observed stock behavior:
  - universal bootloader: first boot asserts in `__esp_system_init_fn_init_flash`, then resets; subsequent manual emulator restart reaches the UI;
  - factory bootloader: reaches the UI after restart but does not restore SD-card detection;
  - stock LittleFS corruption disappears when factory LittleFS seed is composed into the flash.
- The stock firmware's first language-selection flow can stall; manual emulator restart allows the firmware to continue. This remains unresolved.
- Earlier GPIO6 hot-insert/power-gating experiment was reverted in Stage 34.20.2. The card remains attached as in the common SD bus path; do not reintroduce GPIO6 gating without trace evidence.
- Stage 34.20.3 adds command-level tracing to `hw/sd/dwc_sdmmc.c`, logging command index/argument, insertion state, CTYPE/CLKDIV/CLKENA/CLOCK, transfer sizes, response length/bytes, pending state and data phase.

## Important limits of the current diagnostics

- The SDMMC trace records commands submitted to the DWC controller and their responses from the QEMU SD bus. It does not by itself prove GPIO matrix routing, electrical pin configuration, or guest driver configuration.
- The trace is currently emitted at `LOG_GUEST_ERROR` for every instance of the shared DWC SDMMC model, not only X4 Classic. Keep this in mind when reading logs and avoid leaving high-volume diagnostics enabled permanently.
- Existing X4 Classic tests exercise keys, board status GPIOs and panel defaults, but do not boot stock firmware or assert successful SD initialization.
- Existing X4 Pro tests verify DWC SDMMC timing properties but do not perform a full card initialization transaction sequence.

## Next development tasks

1. Obtain paired SDMMC traces from the same emulator build and same SD image:
   - CrossPoint 2.0.0 on X4 Classic (known-working control);
   - stock X4 Classic V7.2.3 OTA composition (failing case).
2. Compare command order, arguments, response lengths and response bytes. Identify the first divergence; do not change GPIO wiring, card insertion semantics, DWC response handling, or clock timing before that point is known.
3. Review DWC command/response handling against the actual traces, especially:
   - response-length handling for short/long responses;
   - command timeout signaling;
   - CMD55/ACMD41 sequence;
   - controller clock state at command issue.
4. Add a deterministic QTest/unit test for the SD command/response sequence once the trace reveals a concrete compatibility issue.
5. Separately investigate the first-boot `__esp_system_init_fn_init_flash` assertion and Core Dump CRC mismatch. Do not conflate these with SD-card detection.
6. Revisit Task Watchdog only after the boot path is stable.

## Preservation rules

- Do not regress X4 Pro, X3, X4 or Picco.
- Do not change the generic OTA composition path globally to work around one stock X4 Classic firmware.
- Keep stock LittleFS seeding isolated to the Stock X4 Classic path.
- Keep the generic ESP32-S3 bootloader as the active default; factory bootloader stays diagnostic-only.
- Preserve CrossPoint X4 Classic as a passing control case.
