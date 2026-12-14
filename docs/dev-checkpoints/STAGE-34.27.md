# Stage 34.27 — reproduce stock flash initialization failure

Date: 2026-12-14
Repository: https://github.com/evoll/eink-qemu
Branch: `fix/sdmmc-register-compat`
Previous checkpoint: Stage 34.26

## Reconstructed test image

Recomposed the Stage 34.25 stock test image from the supplied X4 Classic application (`x4c-stock-en.bin`), the repository's standard ESP32-S3 bootloader, X4 Classic partition table, `hw_calib/screenType=2` NVS seed, and factory LittleFS seed. The resulting 16 MiB image SHA-256 is `c616427d4b0d03aba0e5a181afada29d8de4bd257856457fabb943a9c84ea4a9`, exactly matching Stage 34.25. The user-provided application and source assets were only read; each QEMU run used a separate copy because guest startup can write flash.

## TCG comparison

Both runs used QEMU 11.1.2 (`g5fa46269`), `-m 8M`, `-smp 2`, `-machine x4classic,panel=uc8279-68`, the same SD image, and the same pristine flash composition. The only changed option was `-accel tcg,thread=multi` versus `-accel tcg,thread=single`.

- Both runs reached bootloader entry `0x403c8898` and reproduced `assert failed: __esp_system_init_fn_init_flash ... (flash_ret == ESP_OK)`.
- The multi-thread run first asserted at 859 ms guest time; the single-thread run at 1,358 ms. Neither reached SDMMC initialization before the assertion.
- This rules out a TCG multi-thread ordering difference as the explanation on this x86_64 host. It does not evaluate weakly ordered ARM64-host behavior.
- A separate `-smp 1` probe exited with SIGSEGV before yielding useful guest output and is discarded; this result does not establish why that configuration failed.

Console captures are in `docs/dev-checkpoints/evidence/stage-34.27/`.

## SPI flash model review

The paired Stage 34.25 trace records the application retrying SFDP read opcode `0x5a`; the current QEMU `is25lp128` entry has no SFDP callback, so QEMU logs it as unknown. The official ISSI IS25LP128 datasheet documents the `RDSFDP (5Ah)` operation, but also says SFDP support is a special option (SPA# U1635A). The supplied application image does not identify whether the physical chip has that option. Therefore this observation is a candidate for further discrimination, not enough evidence to add one fixed SFDP table or attribute the assertion to this command.

Official reference: [ISSI IS25LP128 datasheet](https://www.issi.com/WW/pdf/IS25LP128.pdf), sections 5.2 and 8.29.

## Decision and next step

No QEMU code change is justified by this stage. The assertion remains reproducible with the available app-only firmware and composed test flash, before any SDMMC command. The highest-value next input is a verified full 16 MiB X4 Classic dump or an app image known to boot with the same firmware generation. If such an image becomes available, repeat the paired trace and inspect SFDP probe results before changing the ISSI model. Keep PR #4 open until its full matrix completes; no merge is performed by this checkpoint.
