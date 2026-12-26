# Release gates: 0.9.8 stabilization and 0.10.0 upstream parity

Decision (2026-12-27): stabilize the existing emulator first. Do not change
CI workflows, runner selection, the macOS universal package scheme or release
assembly order in this development track. Keep CLI packages separate from
desktop packages. No version bump until the corresponding gates are met.

## 0.9.8 — stabilization

| Gate | Evidence / status |
| --- | --- |
| WASM starts and processes keys, reset, SD and display | Automated CrossPoint profile smoke tests and targeted runtime regressions; real Licorice cold boot/idle still required |
| WASM HTTP(S) download: redirects, large bodies, byte ranges, cancellation | Real lwIP CI tests plus targeted Fetch/relay regressions; actual stock CDN and strict guest TLS still need live validation |
| Stock X4 Classic / Pro: OTA discovery, download, install, reboot | User previously confirmed manual XOTA retry install; automatic end-to-end update not yet demonstrated |
| Licorice: verified origin TLS independent of guest firmware patches | Strict TLS byte relay tests, host certificate probes; live reachable relay and real firmware run still required |
| Desktop NAT | Native Wi-Fi/libslirp redirect + multi-megabyte TLS test; actual Windows installed-app OTA for CrossPoint and stock firmware still required |
| Desktop bridged networking | Existing bridge data and setup contract tests; Windows physical adapter setup must be inspected without relaxing fail-safe restoration checks |
| RTC | Native RTC/NVRAM and browser SNTP regression tests; confirm actual guest date/time and timezone after cold boot and sync |
| Packages | Build/installation and executable dependencies on Windows/Linux/macOS; CI runner cancellation is not a successful build |
| Publication | WASM stays on Pages, desktop and CLI release artifacts remain separate; no tag or release replacement before the acceptance gates |

Do not treat a successful HTTP status, relay socket, CI packaging run, or
synthetic firmware test as proof that the stock firmware's OTA succeeded.

## 0.10.0 — feature parity

After stabilization, use [KYCUBE-2026-12-26](KYCUBE-2026-12-26.md) as the
per-patch comparison ledger. Maintain equivalent functionality without
blindly applying patches from different QEMU bases. Review changes in
kycube/x4pro-emu, serialx/eink-qemu, prokrypt/x4prosim and espressif/qemu
against the then-current main. Prioritize unported peripheral/register models,
SMP memory ordering tests, guest-time input acknowledgement, deterministic
record/replay, panel golden comparisons and CLI/MCP capabilities. Record
source commits, register-level tests, cross-platform status and real firmware
validation for each port. Preserve existing networking, heap and SD features.
