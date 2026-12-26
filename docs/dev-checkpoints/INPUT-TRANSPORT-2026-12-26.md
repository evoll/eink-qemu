# WASM input ownership and TCP stream lifecycle

Baseline: `401b09c0b2ab0fbd5c0209a39f44e921665c7adc`.

- Keyboard input tracks physical key ownership. Escape and Backspace sharing
  Back must not release the guest key until the final owner releases it.
  Key-up for a held key is honored even if modifier state has changed.
- A rejected or accidentally closed WebSocket TLS relay aborts the guest TCP
  stream, rather than reporting a successful EOF. Event handlers are detached
  when the guest closes/reset the session. A clean, ready relay can finish
  after its queued data has drained.
- A raw TCP peer FIN does not discard an outstanding asynchronous response.
  Locally terminated TLS retains its previous closure behavior.

Local validation: 20 runtime tests and 6 injected browser transport tests
passed, including regression reproductions for input and relay closure.
The raw TCP half-close case is also covered by a new real-lwIP integration
test; its WASM execution requires the CI build (not run locally).

These changes do not replace the requirement for end-to-end TLS for firmware
which rejects the browser's local TLS certificate, nor prove factory OTA
success. No guest firmware, release tag, or build workflow was changed.
