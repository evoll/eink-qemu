# Stage 34.21 — X4 Pro SSD1677 panel option

Date: 2026-12-06

## Changes

- Added `ssd1677` as an explicit X4 Pro e-paper controller selection.
- Preserved `uc8279-68` as the X4 Pro default and `uc8179` as an alternative.
- Reused the existing SSD1677 QEMU device model and the X4 Pro panel wiring.
- Initialized the SSD1677 active-high BUSY signal to its idle-low state; UC8179/UC8279 retain their idle-high BUSY_N state.
- Extended `tests/test_x4pro_panel.py` to cover SSD1677 selection and invalid panel values.

## Merge and CI

- Pull request: #1 — feat(x4pro): add SSD1677 panel option
- Merged with squash into `main`.
- Merge commit: `4f9d18bc1140360299b90d1c6214db5833d21ba9`
- CI workflow run: `47693668319`
- All non-skipped jobs completed successfully, including WASM, CLI, cross-build matrix, and desktop builds for Linux, Windows, and macOS.
- `deploy-wasm` and `Upload` were skipped by workflow conditions.

## Validation boundary

CI verifies the code builds across the listed targets and that automated panel-selection tests pass. It does not establish that a physical X4 Pro revision contains an SSD1677 controller. Real-device and stock-firmware validation remain outstanding.

## Follow-up

Continue the kyCube compatibility study by comparing controller command handling, waveform/refresh timing, RAM addressing, BUSY behavior, and test coverage against the existing QEMU SSD1677/UC8179/UC8279 device models. Treat upstream files individually for licensing: the kyCube repository root advertises MIT, while `models/epd_core.c` carries an explicit GPL-2.0-or-later notice. Do not copy code until the applicable licensing and provenance are resolved.
