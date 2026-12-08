# BB Bots Plugin (`bb-plugin-bots`)

Calm, persistent AI bots backed by dedicated BB threads, truthful Turn-1 source verification, watch-and-draft alerts, Executor account binding, seamless provider rotation, and policy-gated mobile alerts.

## Capabilities

- **Prompt-first creation & delegation:** Spawn bots from the native `NewThreadComposer` in the Bots panel, the CLI (`bb bots spawn`), or any ordinary BB thread via `bots_create`, `bots_list`, `bots_get`, `bots_update`, `bots_run`, and `bots_archive`.
- **Truthful handoff & verification:** Delegated bots inherit the origin project, concrete Executor account snapshot, and provider/model. New bots start in `checking` until Turn 1 proves source access via `bot_report({ outcome: 'ready' })`; unverified Turn-1 completions promote to `blocked`.
- **3-tool bot core:** Active bot threads expose `bot_report` (`ready | blocked | quiet | alert`), `bot_remember` (`state`, `statusSummary`, deadline `wakeAt`/`wakeLabel`), and human-turn-only `bot_configure` (rejected on unattended scheduled ticks).
- **Sleep-safe unified scheduling:** 5-field cron schedules in IANA timezones combined with one-shot deadline wakeups (`min(nextCron, earliestWakeup)`), single catch-up after sleep, 2-minute `skipped_busy` retries, and 5-run runaway auto-pause.
- **Seamless provider rotation:** Switch providers in place from the Info pane, CLI, or `bots_update` with a quoted handoff seed (agreement, memory JSON, last 8 runs), atomic `bot_threads` lineage swap, and generation-fenced tool isolation.
- **Chat-native attention & inline drafts:** Actionable `bot_report` alerts mark the bot unread in **Needs you**, dispatch native BB `push-notifications` (with optional quiet-hours deferral), and clear automatically when you open or reply in chat (with manual **Mark unread** in the header menu). Drafts render inline via `::bot-draft` message directives with one-click copy.
- **Calm native UI:** Deterministic inline SVG bot avatars with live expressions, 3-group sidebar (`Needs you`, `Watching`, `Paused & done`), 90/10 silence header and `ThreadChat` with docked exception bars only for blocked/completed bots, instant-save Inspector tab, `::bot-card` / `::bot-draft` message directives, and origin-thread linked bot slots.

## CLI

```bash
bb bots list [--all] [--json]
bb bots get <botId> [--json]
bb bots spawn [<name>] [--prompt <text>] [--agreement <text>] [--cron <expr>] [--tz <iana>] [--wake-at <iso|ms>] [--wake-label <text>] [--executor <id|off|default>] [--provider <id>] [--model <id>]
bb bots update <botId> [--name <text>] [--agreement <text>] [--cron <expr>] [--tz <iana>] [--push-on | --push-off] [--status watching|paused|done|archived] [--executor <id|off>] [--provider <id>] [--model <id>]
bb bots run <botId> [--json]
bb bots pause <botId>
bb bots resume <botId>
bb bots archive <botId>
bb bots test-notify [--bot <botId>]
```

## Local Verification

Run from this plugin directory:

```bash
pnpm test
pnpm typecheck
pnpm build
```
