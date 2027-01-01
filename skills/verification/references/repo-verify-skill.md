# Per-repo verify skills

Shared verification principles live in this public skill; exact runnable
commands, fixtures, and repo-specific traps live inside each repository's own
`.agents/skills/verify/SKILL.md`.

## Contents

- [Design rules](#design-rules)
- [Canonical template](#canonical-template)
- [Qualification bar before committing](#qualification-bar-before-committing)
- [Maintenance and anti-drift rules](#maintenance-and-anti-drift-rules)

## Design rules

- **Name it `verify`, never `verification`.** Project skills use `verify` so
  they never collide with this shared catalogue skill (and mirror Claude Code's
  `.claude/skills/verify/SKILL.md` verification convention; app launchers use
  `.claude/skills/run-<name>/`).
- **Standalone and short (target 40-80 lines).** The repo recipe must work
  even when the shared `verification` skill is not installed. Put long
  multi-step scripts in `scripts/` or automated test files and link them from
  the table.
- **Record only commands you ran live.** Never copy unverified commands from a
  README or invent npm/pnpm script names.
- **Standing state only.** Describe how to verify the repo *today*. Never turn
  the skill into a per-PR changelog of past bugs or dated run logs (move
  regressions into automated tests and dated evidence into PRs or docs).
- **Include launch words when the repo has no separate launcher**, so agents
  asked to boot and smoke the app find the right command without touching
  live cloud scripts.

## Canonical template

Replace every placeholder with verified repo facts and delete unused lines:

````markdown
---
name: verify
description: >-
  Verifies changes in <app-name> locally across <surfaces, e.g. API, built
  Worker, browser UI>. Use after editing <key directories/configs>, before
  committing, or when checking that <app-name> boots and works locally.
---

# Verify <app-name>

## Native gate (hygiene)

```bash
<exact gate command, e.g. hk check --all or pnpm check && pnpm test>
```

Check that the gate selected files/tests (> 0). A clean gate alone does not
prove runtime behaviour.

## Change-to-check table

| Changed surface | Run locally | Expected independent observation |
| --- | --- | --- |
| `<e.g. Worker routing / assets>` | `<build + local preview on 127.0.0.1:PORT>` | `<200 on /about, 404 on /missing, served hash matches dist/>` |
| `<e.g. API / persistence>` | `<boot command + curl or scenario test>` | `<write survives restart / DB read-back matches>` |
| `<e.g. UI / layout>` | `<start command + playwright-cli -s=verify>` | `<zero console/5xx errors, mobile + desktop inspected, state persists on reload>` |

## Local stand-ins and state

- **Start / seed:** `<exact local emulator or sandbox command, isolated state path>`
- **Cleanup:** `<stop process group, close playwright-cli -s=verify, remove temp state>`

## Authority boundary and non-evidence

- **Local-only:** never run `<cloud scripts, e.g. dev:cloud, deploy>` under a
  local verification request. External sinks (`<Sentry/analytics>`) must stay
  blanked locally.
- **Not evidence alone:** `<e.g. dev server for 404 routing, clean terraform
  apply without invoking handlers, HTTP 200 without reload>`.

## Not covered locally

- `<First real boundary local runs cannot see, e.g. real IAM policies, live
  email delivery, production Access OTP, target hardware confinement>`
````

Choose the lightest shape that fits the repo:

- **Change-to-command table (default):** fits web apps, APIs, Workers, and
  fullstack repos.
- **Gate + risk smoke (20-35 lines):** fits small libraries or CLIs with no
  external services (native gate + cold install or packed consumer smoke).
- **Surface-first handle:** fits desktop, mobile, or native apps where launch
  and observation mechanics are non-obvious (exact build target, simulator/
  emulator flag, log stream command).

## Qualification bar before committing

Before committing a new or revised `.agents/skills/verify/SKILL.md`:

1. Start from clean, isolated state (no leftover server, temp DB, or cached
   session from your drafting work).
2. Follow the written commands verbatim from top to bottom.
3. Observe the expected independent downstream effect **and** confirm at least
   one negative/failure path fails as described.
4. Tear down using the cleanup command and confirm no listening port or named
   browser session remains.
5. Run the recipe a **second time** from clean state to confirm idempotency and
   state isolation.

## Maintenance and anti-drift rules

- Update `.agents/skills/verify/SKILL.md` in the same change whenever you
  rename scripts, switch ports, change runtimes, add an external dependency, or
  change `AGENTS.md` authority rules.
- Reconcile contradictions immediately: if `AGENTS.md` forbids a cloud command
  locally, the `verify` skill must never suggest it as a local check.
- When a manual check in the table gets repeated across multiple changes,
  graduate it into an automated test (`testing`) or static rule
  (`mechanical-enforcement`) and replace the manual steps in the table with the
  automated command.
