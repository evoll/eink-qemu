# Stage 34.24 — SDMMC register compatibility

Date: 2026-12-14
Repository: https://github.com/evoll/eink-qemu
Branch: `fix/sdmmc-register-compat`
Pull request: #4 — `fix(sdmmc): implement card status and configuration readback`

## Changes

- Added readback for card detect and write-protect status from the SD bus.
- Added storage/readback for `TMOUT`, `UHS_REG`, `BMOD`, `CARDTHRCTL` and `EMMC_DDR_REG`, with reset defaults.
- Preserved the IDMAC software-reset behavior and made `BMOD.SWR` self-clearing.
- Added QEMU integration regressions for controller reset/configuration readback, IDMAC software reset, and card status with no card or a writable card.
- Added the SDMMC regression module to the Linux Xtensa CI job.
- A read-only-card case is not supported by the current QEMU SD-card model: its realize path rejects read-only drives (`Cannot use read-only drive as SD card`).

## Validation boundary

- The Python test module compiles and `git diff --check` passes locally.
- The current checkout has no local `qemu-system-xtensa` build, so QEMU-backed cases ran in CI.
- Workflow run `49175803458` (run 138) passed the Linux x86_64 and ARM64 Xtensa build, smoke, and X4 Classic test steps. The remaining cross-platform jobs were still in progress at the time of this checkpoint update.
- No stock X4 Classic SD mount success is claimed. The code changes cover SDMMC register compatibility; they do not establish that the Stock firmware now detects or mounts the card.

## Next step

Compare SDMMC traces from CrossPoint and Stock X4 Classic using the same emulator build and SD image. Identify the first divergent command before changing GPIO, card-power or clock behavior. The earlier GPIO6 experiment was reverted; do not restore power gating without trace evidence.
