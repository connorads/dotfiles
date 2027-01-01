# Verifying Code Mode

Run checks from this plugin directory with the workspace dependencies installed.
Apply every matching row. Run the fast checks before committing.

| Changed files | Checks |
| --- | --- |
| TypeScript, tests, package scripts or Vitest configuration | `pnpm test` and `pnpm typecheck` |
| `src/engine.ts`, `src/ports.ts`, `src/adapters.ts`, `src/ledger.ts` or `src/journal.ts` | `pnpm verify:dst` |
| `scripts/verify-dst.test.ts` or `vitest.dst.config.ts` | `pnpm verify:dst` |
| `app.tsx`, `app.css`, `contracts.ts` or `scripts/verify-ui.mjs` | `pnpm build && pnpm verify:ui` |
| `server.ts`, `host.ts`, `contracts.ts`, runtime sources or plugin manifest | Build and reload before `pnpm verify:live` |
| `scripts/verify-live.mjs` | `pnpm verify:live` |

## Fast checks

`pnpm test` runs only `src/**/*.test.ts`. Target under five seconds.
Vitest isolates temporary files with the BB SDK global setup.
`pnpm typecheck` checks the plugin and its source tests.

## Crash recovery and concurrent runs

The suite snapshots the ledger with built-in `node:sqlite`, so it needs Node 24 or later and no native build.

Expect three SQLite crash-recovery tests and four seeded simulation profiles.
Each recovery test restores committed snapshots and reconciles each restart twice.
Each profile runs 32 schedules with seed `0x5eed`.
Re-run a failing profile with `pnpm verify:dst -t 'omit stop'`, substituting its name.

The SDK test host simulates worker turns, queue delivery and delayed worktree deletion.
The tests check external write counts, stored results, notification cancellation and resource cleanup.

## Browser and live checks

The browser check uses mise-installed Playwright and Chromium.
Set `CHROMIUM_PATH` to an installed Chromium executable to use a different local browser.
The check exercises the built app at 375 and 1280 pixels in both themes.
It verifies app input delivery, panel focus, draft retention and lazy patch requests.
A loopback endpoint receives a control request. The app's navigation to the same endpoint must be blocked.

For runtime changes, the coordinator runs these steps with BB running and the local plugin installed.

1. Build with `pnpm build`.
2. Reload with `bb plugin reload bb-codemode`.
3. Run `pnpm verify:live` with the BB CLI on PATH.

The live check inspects plugin status, lists runs for a synthetic thread and validates valid and invalid scripts.
It starts no runs, calls no models and never reloads the plugin.
