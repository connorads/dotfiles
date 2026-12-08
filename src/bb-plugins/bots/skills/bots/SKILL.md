---
name: bots
description: Create, inspect, update, run, and archive persistent BB bots from ordinary BB threads.
---

# BB Bots

Use `bots_list`, `bots_get`, `bots_create`, `bots_update`, `bots_run`, and `bots_archive` when the user wants a persistent, scheduled watcher or follow-up bot in its own dedicated BB thread.

## Tools

- `bots_list` - list existing bots, status, schedule, and pending needs. Call this first to avoid duplicates.
- `bots_get` - inspect one bot's full agreement, state, blocker, attention state, and run history.
- `bots_create` - create a delegated bot inheriting this thread's model/provider, Executor account, and project provenance (runs in a lightweight personal workspace by default; pass `workspace: "project"` only when the bot needs local repo files).
- `bots_update` - update an existing bot in place (agreement, schedule, wakeups, push, status, same-provider model, cross-provider rotation, or Executor account) without wiping its chat.
- `bots_run` - trigger an immediate check.
- `bots_archive` - soft-archive a bot (reversible).

## Creating a bot (`bots_create`)

1. Write a self-contained `prompt` carrying every detail from this conversation: the goal, exact sources/tickets to inspect (for example `Acme Support Ticket #42`), what counts as quiet versus actionable, and desired timing or deadline wakeups. The bot runs in its own thread and cannot read this chat.
2. **Do not pass `executorConnectionId`** unless the user explicitly asks to bind a different Executor account or `"off"`. Omitting it automatically inherits and snapshots this thread's active Executor connection.
3. Omit `providerId` and `model` unless the user names a specific provider or model.
4. Pass `agreement`, `scheduleCron` (5-field cron), `timezone` (IANA, e.g. `Europe/London`), `wakeAt` (ISO-8601 or epoch ms), and `wakeLabel` when clear from context.
5. `bots_create` waits briefly for Turn-1 source verification (`waitForVerification` defaults to `true`). Report the actual returned status honestly (`watching`, `blocked` with blocker details, or still `checking`).
6. Include the returned `directive` (`::bot-card{id="<botId>"}`) **verbatim on its own line** in your reply so BB renders the live bot card, and link `panelPath` if helpful.
7. When creating a watcher bound to an Executor account, note honestly that the bot runs in watch-and-draft mode (no send or approval tool; drafts appear in BB for the user to send), while write-capable Executor accounts remain prompt-enforced.
