---
name: verification
description: >-
  Use before claiming a feature, fix, build, or local setup works. Produces
  falsifiable evidence on a realistic local surface, local stand-ins, and
  repo verify skills.
---

# Verification

> **Give me irrefutable evidence that this works - and name what your check
> could not see.**

Every line below serves that bar. A green lint hook, an HTTP 200, or a clean
`apply` proves the tool ran - not that the system did what the user needs.
When a repository has `.agents/skills/verify/SKILL.md`, read it first and
prefer its proven commands, while still holding every run to these rules.

## 1. Work at agent scale

Do verification work no human would have the patience to do by hand. The tools
in `references/` are vetted shortcuts for common boundaries, never a closed
menu - invent whatever probe, oracle, or sensor best settles the claim:

- **Build custom oracles.** Compare a rewrite differentially against an older
  build, simple reference, or peer implementation across hundreds or thousands
  of generated inputs; diff rendered output frame-by-frame; script `SIGKILL`
  crash loops; or capture real signals (timing, DOM geometry, audio, wire
  traces) when human-sized spot checks would miss the bug. Read
  `references/agent-scale-oracles.md` for record-and-replay tapes, N+1 voting,
  swarm testing, metamorphic invariants, and deterministic simulation.
- **Back-test against real corpora.** Synthetic fixtures share the author's
  blind spots. For parsers, schemas, mappers, or API/MCP adapters, replay a
  real public bulk dump, archive, or schema corpus against an independent
  oracle or invariant. Confirm network authority first, cap
  disk/download/runtime in scratch storage, and graduate each failure class as
  a minimal synthetic fixture. Read `references/agent-scale-oracles.md`.
- **Make the proof effortless for a human to judge.** When the user could see
  the change, show it: capture the real surface, look at the capture
  yourself, then show it inline in the reply. Pick the cheapest artefact
  that proves the point:
  - Static change: screenshots at phone and desktop width.
  - Something moves: a short video (`browser-video`).
  - A fix or redesign: before/after from base or live vs head (`ui-before-after`).
  - A PR: the same captures in the PR body (`pr-before-after`).
  - Backend, schema, or API change: a diff of the generated structural contract
    (OpenAPI spec, route table, DB schema, or MCP tool schemas) alongside the
    exercised request.
  Non-visual work gets a measured invariant or a replayable `showboat`
  transcript instead.
- **Separate building from checking on high-stakes work.** For risky fixes,
  autonomous loops, or contested claims, hand verification to a fresh
  read-only verifier given only requirements, run steps, and test diffs - never
  the writer's reasoning. Read `references/independent-verification.md`.

## 2. Verify a change

Use this path whenever someone asks "does this work?", "verify this fix", or
"smoke-test before I push":

1. **State the claim and one plausible failure first.** Name the user-visible
   or system behaviour and one concrete way it could still be broken. If your
   check would pass under both the working and broken builds, pick a sharper
   observation.
2. **Confirm authority before the first command.** Default authority is
   strictly local-only. Inspect where every script, emulator, and telemetry
   sink points before running it. Stop and ask before touching live cloud
   stages, remote bindings, production analytics, or paid vendor APIs.
3. **Run the native gate as hygiene, never as behavioural proof.** Run the
   repo's check command (`hk check`, typecheck, linter, unit tests) and report
   it on its own line. Check how many files or tests it selected: a gate that
   matches 0 files or runs 0 tests is `skipped`, never `passed`.
4. **Drive the real entry point on a production-equivalent surface.** Prefer
   the built artefact on its real runtime (e.g. built Worker on local
   `workerd`, built bundle on preview, real SDK against a local wire emulator,
   real database container, real browser) over dev servers or in-process mocks
   that skip the changed boundary. Read `references/local-emulation.md` when
   the check involves `emulate`, AI/SaaS stubs, Floci/Terraform, Workers, or
   Alchemy; read `references/browser-and-surfaces.md` when driving a web/UI or
   built preview surface. If the sandbox blocks binding a local port, report
   that step `blocked` and drop only to the closest real unblocked boundary.
   For a desktop app or daemon, drive its existing CLI, socket, or isolated
   headless runner (for example `--data-dir`, `--socket`, or structured state
   output) when it exercises the changed boundary; if missing isolation or
   state-read controls block local runs, add them per `architecture` →
   Verification hooks. Use OS-level clicking only for visual or input paths
   that interface cannot reach, and confirm state inspection leaves pending
   work and persisted data unchanged.
5. **Read back an independent effect.** Verify persisted state after a reload
   or restart, query the store from a separate connection, read captured
   emails/webhooks, inspect server logs, or open the captured screenshot/video
   and check a measured invariant. Never trust HTTP 200, a UI toast, or exit 0
   alone.
6. **Prove the check can fail.** For a bug fix, new probe, or newly wired
   check, watch it fail against the broken state, a negative/error input (404,
   429, duplicate webhook), or a seeded fault before trusting green. Re-run
   after the last relevant edit.
7. **Release every resource you started.** Stop background servers by process
   group and close disposable browser sessions by name before reporting.

## 3. Make a repo locally verifiable

When behaviour depends on cloud services, SaaS APIs, LLMs, or remote hardware
and no local path exists, build the local feedback loop *before* features:

1. **Pick one representative journey.** Name the normal entry point, input,
   downstream effect, and the first external dependency blocking a local run.
2. **Keep the real SDK and swap only the endpoint.** Default to stateful
   wire-level stand-ins (`vercel-labs/emulate` for supported SaaS/AI/Stripe/
   Resend APIs, Floci for AWS/Terraform, local `workerd` for Workers,
   Testcontainers for real database locks and migrations). Blank external
   error-reporting and analytics sinks. Read `references/local-emulation.md`.
3. **Qualify the harness twice from clean state.** Run the full journey from
   isolated state, inspect the downstream effect, trigger one controlled
   failure (e.g. HTTP 429 or invalid payload), tear down, and repeat from
   clean state. A harness that fails its second run or leaks state is not
   ready.
4. **Record the recipe in `.agents/skills/verify/SKILL.md`.** Keep only proven
   commands, expected observations, local boundaries, cleanup, and the first
   real boundary local runs cannot see. Read `references/repo-verify-skill.md`.

## 4. Anti-theatre rules

These rules use observable predicates. Never soften them for "small" edits or
time pressure.

- **No gate substitution.** Never cite types, lint, `hk check`, or a dev
  server (`vite dev`, `astro dev`) as proof of production routing, 404s,
  persistence, or rendered UI.
- **No silent zero-coverage passes.** Inspect selected test/file counts. A
  glob matching 0 files or a missing prerequisite is `skipped (<reason>)`,
  never `passed`.
- **No clean-apply theatre.** Local cloud emulators accept broken IaC that
  real clouds reject. Invoke every provisioned handler and read back its logs
  and side effect.
- **No permissive emulator fallbacks.** Default AI and HTTP emulators can
  return synthetic 200s on unmatched requests. Enable strict matching (`strict:
  true`), inspect recorded calls, and verify the intended failure rule
  actually fired. Always record under `Not covered` that a scripted AI emulator
  checks transport and retry plumbing only, never real-model output or prompt
  quality (which needs real-model evals).
- **No stale builds or orphaned listeners.** Rebuild before testing, restart
  the preview server, check who owns the loopback port on `127.0.0.1`, and
  re-run after the final edit.
- **No covert cloud calls or live sinks.** Inspect `package.json` scripts,
  IaC provider endpoints, and local config (`local.tfvars`, `.env`) for
  unblanked external telemetry or error sinks (Sentry DSNs, analytics,
  webhooks) before invoking them. Do not run `pnpm deploy --dry-run` (pnpm has
  a built-in `deploy` command, and project `deploy` scripts often publish
  live) or cloud-backed dev scripts (`dev:cloud`, live Alchemy stages) under a
  local-only request.
- **No grader tampering.** Never pass `--no-verify`, disable a lint/strictness
  check, lower a threshold, or overwrite a baseline screenshot to turn a run
  green. Report the check `failed` or `blocked` and let the user decide.
- **No invented defects.** When a candidate genuinely satisfies its checks,
  report it `passed` with its honest blind spots. Do not manufacture issues.

### Three audit checks

Before trusting a green CI job, local harness, or audit conclusion, verify:

1. **What actually ran?** Trace every expected suite from changed path through
   the CI matrix, runner file selection, target surface, and final job exit
   code. Distinguish required PR checks from scheduled, release, or manual
   jobs, and verify which revision each result covers. Look for silent
   selection gaps such as Cargo packages outside `default-members`, tests
   behind optional `--features`, `--lib` or `--bin` target filters, and files
   under `tests/` orphaned by `autotests = false` in `Cargo.toml`. Compare
   expected, selected, and executed tests per package (reporting skips and
   cache hits separately), and confirm wrappers propagate raw non-zero exit
   codes instead of grepping output for keywords.
2. **Which deployable artefact and network paths?** Exercise the actual
   packaged artefact on its target runtime and architecture (for example, the
   built deployment zip or container, not only mounted local source). Trace
   browser requests, server-side fetches, state backends, and CLI telemetry
   separately; for a local-only claim, actively deny unexpected egress and
   confirm the denial triggers.
3. **What did inspection vs execution establish?** When a check is source-only
   or partial, state explicitly what source/config inspection proved, what
   runtime paths stayed unexecuted, and which revision any cited prior receipt
   actually covers. Inspect config variable consumers without opening secret
   files.

## 5. What to report

Close every change with a hand-off the user can judge in a minute without
reading code:

- **Verdict:** one line - what changed, and whether it is done.
- **See it:** the inspected capture from §1, inline, with a one-line
  caption per image or clip. Omit only when nothing visible changed.
- **Diff:** a link that opens the change in the right checkout, or the
  verbatim text when the change is copy or config.
- **Claim & surface:** what behaviour was checked, which build/revision, and
  where it ran (local-only vs authorised remote).
- **Checks run:** each check with its scope/count and status - `passed`,
  `failed`, `skipped (<missing prerequisite or 0 matched>)`, or `blocked`.
- **Negative / failure check:** what broken case or error path proved the
  check can fail.
- **Independent effect:** exact persisted read-back, log line, captured
  request/email, or inspected capture + measured value.
- **Not covered:** what this surface cannot prove (e.g. real IAM, live email
  delivery, target hardware, unchecked browsers/viewports, prompt quality).
  Say "emulated" for phone-sized captures that never ran on a real device.

## 6. Graduate what should stay permanent

Verification proves *this* build. Once a check is repeatable or structural,
move it to its permanent owner so future regressions fail automatically:

| What you found or verified | Graduate to | Owner |
| --- | --- | --- |
| Repeatable behavioural bug or user journey | Automated regression or `@playwright/test` suite | `testing` (`test-coverage` for adequacy) |
| Stable structural rule (import boundary, config drift, undeclared env var) | Type, lint rule, or AST gate wired in hooks | `mechanical-enforcement` + `hk` |
| Proven local boot, stand-in, or smoke command | Standing repo recipe (never a PR changelog) | `.agents/skills/verify/SKILL.md` (`references/repo-verify-skill.md`) |
| Large interleaving or state-space invariant | Model check or proof; capture causally ordered JSONL traces at effect/commit boundaries and replay counterexamples in the app | `formal-verification` |
| Contested root-cause, telemetry, or incident-closure claim | Rival hypotheses, channel audit, recurrence bounds | `prove-it` |
| One-off release or PR proof | Replayable `showboat` transcript or matched video + metric | `references/evidence-and-graduation.md` |

## 7. Boundaries

- **Starts where `testing` ends:** `testing` designs and writes suites;
  `verification` drives the real system, builds local stand-ins, and grades
  whether this build actually works.
- **Pairs with `mechanical-enforcement` and `hk`:** verification proves it
  works now; `mechanical-enforcement` locks structural rules in statically and
  `hk` schedules them.
- **Hands off to `formal-verification` and `prove-it`:** route quantified
  protocol/concurrency proofs to `formal-verification` (capturing causally
  ordered JSONL traces at effect/commit boundaries against local stand-ins for
  conformance checks, and replaying counterexamples back here); route causal or
  telemetry-strength audits to `prove-it`.
- **Delegates tool syntax:** `playwright-cli`, `agent-browser`, `emulate`, and
  `cloudflare-workers-deployments` own their command references; this skill
  owns when to pick them and which traps to avoid.
- **Out of scope:** launching an app without a claim to verify (use the repo
  launcher), multi-round UI polishing (`ui-hill-climb`), and connected game
  playtesting (`game-playtesting`).

## 8. References

| When the task involves... | Read |
| --- | --- |
| Designing agent-scale custom oracles (real-corpus back-testing, record-and-replay tapes, reverse-engineered conformance suites, N+1 voting, `--resync` lockstep, delta-debugging, swarm testing, metamorphic relations, DST) | [references/agent-scale-oracles.md](references/agent-scale-oracles.md) |
| Independent/adversarial verification ("brief with no theory" fresh verifier, holdout/read-only tests, verifying the verifier, tree-bound receipts) | [references/independent-verification.md](references/independent-verification.md) |
| Standing up or debugging local stand-ins (`emulate`, Floci + Terraform, `workerd`/Miniflare, Testcontainers, Alchemy cloud boundary, MSW/Scenarist, real-model eval hygiene) | [references/local-emulation.md](references/local-emulation.md) |
| Driving web/UI or non-web surfaces (`playwright-cli` vs `agent-browser`, correlated video + server logs, sandbox fallbacks, port/stale-build hygiene, visual + numeric invariants, CLI/TUI/mobile/audio, post-deploy smoke) | [references/browser-and-surfaces.md](references/browser-and-surfaces.md) |
| Packaging PR/reviewer evidence (`showboat`, matched captures/video, verification ledgers) or graduating checks | [references/evidence-and-graduation.md](references/evidence-and-graduation.md) |
| Authoring, qualifying, or trimming a repo's `.agents/skills/verify/SKILL.md` | [references/repo-verify-skill.md](references/repo-verify-skill.md) |

`evals/` holds synthetic fixtures and evaluation cases for revising this skill.
