# Browser and live surface verification

Drive the running application like a user, pair visual captures with
independent state checks, and leave zero stray servers or browser sessions
behind.

## Contents

- [Choose the browser driver](#choose-the-browser-driver)
- [Server, port, and stale-build hygiene](#server-port-and-stale-build-hygiene)
- [Claim-to-observation matrix](#claim-to-observation-matrix)
- [Non-web surfaces](#non-web-surfaces)
- [Authorised remote and post-deploy smoke](#authorised-remote-and-post-deploy-smoke)

## Choose the browser driver

Reuse the project's existing browser runner first. For ad-hoc interactive
verification, pick by observable need (never copy full CLI syntax here - use
each tool's own skill or `--help`):

1. **Default: `playwright-cli` in a named session (`-s=<name>`).** Low upfront
   context cost, cross-browser (Chromium, Firefox, WebKit), mobile emulation,
   console/network inspection, traces, action-annotated video, and direct
   graduation to `@playwright/test` via `recording-start` and
   `generate-locator`. Close only your session (`playwright-cli -s=<name>
   close`); never run `close-all` on a shared machine because it kills other
   agents' sessions.
2. **Escape hatch - `agent-browser`:** pick for rapid Chromium-only
   exploration, compact delta snapshots (`snapshot --delta`), ARM64 system
   Chromium on Linux, or remote headless interactive login (`dashboard` /
   `state save`).
3. **Escape hatch - macOS Seatbelt / restricted sandbox:** if `playwright-cli`
   cannot bind its daemon socket (`listen EPERM` or `bootstrap_check_in`
   denied), fall back to a short single-process Playwright Node script
   (`--single-process`, one browser context, no `--enable-gpu`, explicit
   proxy).
4. **Browser MCP (`playwright-mcp`, `chrome-devtools-mcp`):** use only in
   MCP-only environments without shell execution; CLIs avoid upfront MCP schema
   bloat and keep large DOM snapshots out of conversation history.

Prefer accessibility snapshots and element references for driving actions and
console/network text for debugging. Capture screenshots or video selectively to
verify rendered states, and **open every image before citing it** to confirm it
actually shows the running candidate and the relevant state.

## Server, port, and stale-build hygiene

- **Bind explicitly to `127.0.0.1`.** Avoid relying on `localhost` alone (some
  preview servers such as `vite preview` bind IPv6 `::1` only, causing IPv4
  clients to hit an older listener or fail).
- **Verify port ownership before driving.** Check `lsof -nP -iTCP:<port>
  -sTCP:LISTEN` (or allocate an ephemeral port) so you never accidentally test
  a stale server left behind from an earlier build.
- **Rebuild and restart after edits.** Preview servers serving static or built
  bundles (`dist/`) can keep stale assets or worker code in memory. After any
  relevant edit, rebuild, restart the listener, and verify a served asset hash
  or marker matches the candidate build.
- **Clean up deterministically.** Launch background servers in their own
  process group (or with a bounded self-exit timeout) and terminate them in a
  `trap` / `finally` block so failed checks never orphan listeners.
- **Block or blank third-party telemetry.** Confirm local browser runs do not
  fire production analytics, error trackers, or third-party billing pixels.

## Claim-to-observation matrix

| Claim | How to exercise | Evidence that actually proves it | Common theatre to reject |
| --- | --- | --- | --- |
| Form / action persists data | Submit through the real UI or entry point, inspect matching network request, **reload (or restart server)**, and read back the rendered value or store | Request method + status + persisted value after reload/restart | HTTP 200 or `"Saved!"` toast without reload or independent read-back |
| Layout / responsive UI | Fix viewport (check mobile width first, e.g. `412x915`, then desktop `1440x900`), theme, fonts, and data; test `reducedMotion: "reduce"` and horizontal overflow | Opened before/after screenshots + DOM overflow/dimension check | Static desktop-only screenshot or uninspected image file |
| Interactive transition (scroll, resize, drag, animation) | Record trace or video while running the exact failing gesture; measure the target invariant before and after (e.g. element viewport drift in pixels) | Inspected clip/trace + numeric invariant against an explicit bound | Screenshot of the resting page before or after the gesture |
| Error states surface cleanly | Inject one controlled failure at the external boundary (404, 429, 503, timeout) and drive the real user action | Observed HTTP status, rendered recovery UI, and server/console log | Trusting Playwright's `requestfailed` listener alone - it fires on network aborts and **misses completed HTTP 404/503 responses** |
| Canvas / WebGL frame timing | Run on a real GPU (e.g. `--use-angle=metal` on macOS) with realistic scene load | Frame-time measurements on real GPU + visual capture | Software rendering (SwiftShader) cited for frame-rate or shader-perf claims |
| Offline / PWA / installability | Drive built output on HTTPS or localhost using domain-specific probes (see `pwa` and `web-perf` skills) | Observed offline reload + manifest/SW state | Testing in dev mode or trusting WebKit offline behaviour as Chromium parity |
| Rich-text / `contenteditable` editors | Drive real typing, selection, paste, and undo flows in the target browser; load common DOM-mutating extensions (such as Grammarly) when testing extension compatibility | Observed cursor, selection, and saved document state without unexpected mutations | Assuming a clean headless Playwright profile covers DOM-mutating browser extensions (Grammarly, password managers, auto-translators) - list them under `Not covered` unless tested with the extension loaded |

When recording video for human review (via `playwright-cli video-start` or
`agent-browser record start/stop`), **correlate server logs with the recording
timeline** (as workflow wrappers like `proofshot` do) so backend exceptions do
not hide behind a clean-looking UI, and insert brief `wait` pauses at key
transitions so the clip plays at human-watchable speed rather than agent speed.

## Non-web surfaces

Apply the same "real entry point + independent effect" discipline outside the
browser:

- **CLI and TUI / PTY apps:** execute the built binary as a black box against a
  real pseudo-terminal when behaviour depends on TTY detection, prompts, ANSI
  rendering, or scrollback; assert exit code, stdout/stderr, and filesystem
  effects.
- **MCP and protocol servers:** exercise protocol version negotiation across
  supported client eras, validate emitted tool JSON Schemas, check OAuth /
  client-metadata / JWKS discovery endpoints, send realistic edge-filtered
  `User-Agent` headers (such as `Claude-User`), and test character-budget or
  pagination boundaries on large tool responses.
- **Mobile apps:** drive an actual iOS Simulator or Android Emulator build
  (e.g. `xcrun simctl`, Maestro) rather than only unit-testing view models;
  name real-device blind spots (push notifications, camera, biometrics,
  background throttling).
- **Audio, 3D, shaders, and physical sensors:** check bit-exact audio across
  chunk boundaries, fixed-camera/fixed-seed contact sheets for rendered frames,
  or real loopback/hardware captures for latency claims - and always calibrate
  the sensor and clock offset before quoting a precise millisecond figure.

## Authorised remote and post-deploy smoke

Run remote checks only when explicitly authorised by the user (see
`cloudflare-workers-deployments` for Cloudflare deploy workflows):

1. Record the exact target URL, deployed commit SHA, and authorised scope
   (read-only smoke vs test-account write).
2. Account for edge/CDN propagation with bounded retries rather than assuming
   the first immediate request reflects the new deploy.
3. Verify served asset/bundle hashes against local build output (`dist/`) so
   you know the remote endpoint actually serves the candidate revision.
4. Never create uncleaned test records in production; use read-only routes,
   dedicated test accounts, or reversible checks.
5. Query live error traces after the deploy (for example `cf o11y` on
   Cloudflare, or the host's telemetry CLI) to confirm zero new unhandled
   errors.
