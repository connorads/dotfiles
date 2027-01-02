# Captains

Long-lived Captain orchestrators for BB: persistent lead threads managing isolated worktree crew threads, a durable external work ledger, structured Decision Cards, goals with guardrails, and prompt-injection-safe GitHub PR watching.

```mermaid
flowchart LR
  H[Human] <-->|Chat + Needs-You Card + Bridge| C[Captain thread]
  C -->|atomic workKey claim| L[(SQLite Ledger & Event Log)]
  C -->|worktree or reuse, parentNotifications=off| W[Crew threads]
  W -->|crew_report / thread events| L
  L -->|coalesced digest, urgent bypass| C
  W -.->|interaction.pending| H
  G[GitHub PRs via gh] -->|bodyless write-perm filter| W
```

## Design

Captains blends four proven orchestration patterns onto stock BB primitives:

- **Durable work ledger & atomic claims (Capy).** Every crew dispatch claims a unique `workKey` with `doneWhen` criteria in SQLite before spawning. Duplicate claims return the existing owner thread, and every wake digest re-lists active items so parallel work is never forgotten.
- **Coalesced wakes with urgent bypass (Capy + T3 Code).** Crew threads spawn with `parentNotifications: "off"` so Captains is the single wake channel. Routine sibling completions settle into one digest (`settleSeconds` / `maxHoldSeconds`), while failures, blockers, pending interactions, and human answers flush immediately in strict sequence order.
- **Unified Decision Cards & idempotent effect receipts (Infinitary + T3 Code).** Human decisions surface in a slot-locked `1 of N` Needs-You card above the composer alongside live relayed BB crew interactions. Host-executed effects (`merge_pr`, `settle_work`, `apply_rule`, `stop_work`) persist `intended -> executing -> succeeded | failed | unknown` receipts and never auto-retry an unknown non-idempotent effect after a crash.
- **Prompt-injection-safe PR watches & cache-safe rules (pi-roam-projects).** Crew-opened PRs poll every 2 minutes via `gh`, stripping comment bodies at the `jq` boundary, verifying live repository write permission, excluding bots and the PR author, capping automated CI/conflict wakes at 5, and escalating to a host Decision Card after 2 automated maintainer review rounds. `CAPTAIN.md` and `CREW.md` are separated and human-owned (`propose_rule` opens a Decision Card); bounded shared memory (12,000 chars) enforces exact-once edits and CAS concurrency checks.

## Tools

| Tool | Offered to | Purpose |
| --- | --- | --- |
| `captain` | Ordinary and Captain threads | Promote/demote, read/update status, dispatch worktree crew (non-blocking), adopt/release threads, settle standing, open/withdraw Decision Cards, manage goals, edit memory, and propose rule changes. |
| `crew_report` | Crew threads | Report completion, blockers, verification proof, PR URLs (auto-starts PR watching), or structured human decisions back to the Captain. |
| `crew_memory` | Crew threads | Read or update bounded shared memory without overriding `CREW.md`. |

## CLI

```sh
bb captains list
bb captains promote [--thread <id>] [--title "<name>"]
bb captains status [--captain <id>]
bb captains adopt <threadId> [--captain <id>]
bb captains poll
bb captains demote [--captain <id>]
```

## Develop

```sh
pnpm test
pnpm typecheck
pnpm build
```

| File | Role |
| --- | --- |
| [src/domain.ts](src/domain.ts) | Branded types, 3-region `WorkItem`, pure 7-state / 3-bucket standing projection, memory & guardrail rules |
| [src/engine.ts](src/engine.ts) | Pure wake coalescing, CAS decision planning, two-family goal nudges, quiet-crew detection |
| [src/store.ts](src/store.ts) | SQLite schema, append-only migrations, atomic claims, event cursor, effect receipts, dedupe keys |
| [src/pr-watcher.ts](src/pr-watcher.ts) | Pure bodyless PR delta evaluator and `gh` CLI adapter |
| [src/prompts.ts](src/prompts.ts) | Cache-safe Captain/Crew instructions and provenance-tagged wake digest renderer |
| [src/service.ts](src/service.ts) | Use cases uniting store, engine, BB ports, coalescer, PR poller, and boot reconciliation |
| [server.ts](server.ts) | BB plugin shell: tools, `configure`, events, RPC, CLI, background schedules |
| [details.ts](details.ts) | Live BB provider/model/reasoning/account enrichment |
| [app.tsx](app.tsx) | Captain Bridge panel, slot-locked Needs-You composer card, Worker Bar, Header Chip, chat card |
