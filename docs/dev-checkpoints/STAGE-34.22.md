# Stage 34.22 — Opt-in hardware protocol diagnostics

Date: 2026-12-07

## Changes

- Made SSD1677 refresh diagnostics conditional on the device `trace` property.
- Added the QOM boolean property `trace` to SSD1677, defaulting to `false`.
- Made DWC SDMMC command/response diagnostics conditional on its `trace` property.
- Added the QOM boolean property `trace` to DWC SDMMC, defaulting to `false`.
- Normal emulator output is quiet by default while targeted protocol tracing remains available.

## Merge and CI

- Pull request: #2 — fix: make hardware protocol traces opt-in
- Merged with squash into `main`.
- Merge commit: `d6f8bb6a50c0c1dc2407b36f619f649f25a9648f`
- CI workflow run: `47699139802`
- All 23 non-skipped jobs completed successfully; 2 conditional jobs were skipped.
- No local build or physical-device validation is claimed.

## Enabling diagnostics

QEMU global properties can enable tracing on instances of the relevant device types:

- `-global dwc_sdmmc.trace=on` — SDMMC command/response trace.
- `-global ssd1677.trace=on` — SSD1677 refresh trace.

Leave these switches disabled for normal runs.

## Validation boundary and follow-up

CI confirms the workflow build/test matrix passed. It does not resolve the Stock X4 Classic SD-card detection issue. The next diagnostic step remains collecting comparable Stock firmware and CrossPoint guest traces with the same emulator build and SD-card image, then identifying the first divergent SDMMC command.
