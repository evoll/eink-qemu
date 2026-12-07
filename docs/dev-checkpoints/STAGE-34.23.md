# Stage 34.23 — X4 Pro panel selection in Web/Desktop

Date: 2026-12-07

## Changes
- PR #3 merged into `main`: https://github.com/evoll/eink-qemu/pull/3
- Merge commit: `dc58451f01f520fda78a26299dbc4b255f81da4a`
- The shared setup UI now exposes UC8279-68, UC8179 and SSD1677 for X4 Pro (and X4 Classic).
- Removed the X4 Pro SSD1677-to-UC8279-68 rewrite in panel selection.
- Added generation of `nvs-x4pro-ssd1677.bin` with `hw_calib/screenType=3`.
- Added regression coverage for UI visibility, panel preservation and generated resource configuration.

## CI validation
Workflow run `47715000351` completed. All required build/test jobs succeeded, including:
- desktop resource preparation
- browser/shared-front-end tests and WASM build
- CLI builds
- QEMU cross-build matrix
- desktop builds for Linux, Windows and macOS

Conditional `deploy-wasm` and artifact upload jobs were skipped for the branch push; this does not establish that GitHub Pages has deployed the merged version.

## Remaining validation
- Physical X4 Pro firmware/hardware validation has not been performed.
- Verify that the X4 Pro guest firmware interprets NVS `screenType=3` as SSD1677 on the actual device. The encoding follows the existing X4 Classic SSD1677 seed but remains a hardware/firmware validation item.
- Confirm the deployed Pages site after the main-branch deployment workflow completes.
