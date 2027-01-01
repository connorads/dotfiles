---
name: ci-perf
description: >-
  Diagnoses and fixes slow or expensive CI pipelines, test suites, builds, and
  runner configurations across GitHub Actions and local inner loops. Use when
  CI runs are slow, billed minutes or runner costs are climbing, caching is
  thrashing or hitting size caps, stacked PRs double-fire workflows, E2E or
  unit suites drag on 2-vCPU runners, or when auditing a repo or org for CI
  speed and cost wins. Not for route first-load performance (web-perf), test
  strategy or mocking design (testing), linter or hook selection
  (mechanical-enforcement), or standalone empirical claim audits (prove-it).
---

# CI Performance and Cost

> **Where is wall-clock or real cash actually spent - and what security,
> isolation, or correctness invariant breaks if we cut it?**

Every CI optimisation trades off speed, compute pool burn, cash spend, and
safety. Measure the real bottleneck first, verify every premise against live
config and billing data, and prove speedups without weakening test or
security coverage.

## Boundaries

This skill owns CI workflows, runner sizing, caching, job packing, and test or
build execution speed. Hand off adjacent work:

- **Route first-load performance** (LCP, CLS, fonts, hydration) -> `web-perf`
- **Test layer architecture or mocking policy** -> `testing`
- **Linter, typechecker, or git-hook selection** -> `mechanical-enforcement`
- **Standalone factual or root-cause claim audits** -> `prove-it`

## The loop

Run these five stages in order. Never skip directly from reading YAML to
editing workflows.

### 1. Measure real cash, pool burn, and two clocks

Establish three separate numbers before recommending any change:

- **Net cash spend vs included compute pool.** Check whether GitHub Actions
  minutes are actually billed as cash or absorbed inside an Enterprise/Team
  monthly pool. Moving $0-net-cash workloads to third-party or self-hosted
  runners creates new cash spend (the **included-pool illusion**). Check
  non-Actions CI cash too - overlapping AI review bots, cloud preview
  databases, and external SaaS runners often dominate real cash spend.
- **Clock 1 (CI feedback latency).** Median and p90 wall-clock from push to
  green checks on the critical path, plus per-step setup, install, cache, and
  test shares. For each large job category, calculate push-to-green time if
  that category cost zero so you do not optimise parallel work off the critical
  path.
- **Clock 2 (PR delivery latency).** Ready-for-review to first human review
  and merge. If human review takes 8+ working hours, cutting 20s from a
  background lint job does not speed up delivery; focus on repos where CI sits
  directly on the critical path or blocks fast merges.
- **Failure history and flake cost.** Check recent failed runs for what caught
  each break, how long it took, and the earliest stage that could have caught
  it. Move cheap, frequently failing checks earlier; flag tests that merely
  scan source files as lint candidates (`mechanical-enforcement`); rank flakes
  by `failure rate x rerun cost` (any quarantine needs an owner and deadline).

Verify your telemetry channel before trusting totals: read
[references/github-actions-traps.md](references/github-actions-traps.md) when
querying GitHub Actions billing, reruns, or cache storage.

### 2. Audit premises and safety invariants first

Treat every hypothesis - including recommendations from blog posts, audit
summaries, or earlier turns - as unverified until checked against the repo's
live code and workflows. Record a hard **do-not-do list** before editing:

- **Secret boundaries.** Never remote-cache build outputs that inline server
  secrets (such as SvelteKit `$env/static/private` or Next.js build-time
  secrets) into build artifacts. Never pack multi-environment deploy jobs into
  one VM if that collapses GitHub Environment secret isolation.
- **Concurrency and locking.** Never put workflow-level
  `cancel-in-progress: true` on workflows that run locking `terraform plan`,
  shared-sandbox `.serial` E2E tests, or `labeled` triggers (where an
  unrelated label cancels an active run).
- **Security and coverage gates.** Never weaken fetch-depth or credential
  hygiene on secret scanners, lower password-hash iterations when tests or
  framework validators enforce minimums, or drop coverage thresholds or
  access-control assertions to buy speed.
- **Architecture and cache hygiene.** Never pilot ARM64 or switch runner OS
  without `-${{ runner.arch }}` in every cache key and checking for host-native
  build outputs (for example `pip` compiling native wheels for x86_64 Lambdas).

### 3. Benchmark sequentially under a lock

Local timings lie whenever parallel work contends for CPU or disk (the
**un-locked benchmark mirage**).

- Serialise every timed baseline and post-change run behind a file lock (one
  timed command at a time on a quiet host) and run paired before/after
  measurements on the same commit base.
- Report cold and warm timings separately alongside file counts, test counts,
  and coverage percentages so regressions cannot hide behind faster runs.
- Calibrate for **2-vCPU CI runners**, not a 10-core laptop: test framework
  worker defaults, timeouts, and memory caps behave differently at 2 vCPU.
  Read [references/test-and-build-speedups.md](references/test-and-build-speedups.md)
  before changing test pools, isolation flags, Playwright workers, or build
  caches.

### 4. Implement in risk-isolated layers and prove correctness

Keep functional bug fixes, destructive infrastructure rewrites, and
team-decision developer hooks separate from pure speed optimisations so
reviewers can merge low-risk wins independently.

For every speed change that touches test execution, isolation, or selection:

- **Shuffled-seed check.** Run changed suites across at least 3 shuffled seeds
  (for example `--sequence.shuffle` or `pytest-randomly`) to catch hidden
  cross-test state leaks when disabling isolation or sharing fixtures.
- **Negative fault-injection control.** Plant a deliberate defect in a covered
  code path (such as breaking an access-control or redirect rule) and confirm
  the sped-up suite still fails loudly. When removing or replacing a test, have
  a separate agent plant hidden bugs so author blind spots do not slip through.
  Revert every planted defect immediately.
- **Partial-selection honesty.** Whenever test selection skips tests, print
  what was skipped and fail on zero selected tests so an empty selection never
  passes green.
- **Workflow static validation.** Run the repo's workflow linters (`arbitre`,
  `actionlint`, `yamllint`, `zizmor` where available) and audit secret/env
  mappings 1:1 after refactoring reusable workflows or composite actions.

### 5. Verify on live CI runners and update claims

Local benchmarks establish what *could* speed up; live CI runs establish what
*did*.

- Run the changes on a draft PR against real CI runners and record actual job
  and step durations alongside the `main` baseline.
- Test draft-skipped workflows (such as `Deploy Preview`) at least once on a
  ready-for-review or opted-in run before merging.
- Label every number honestly: **measured locally**, **measured on live CI**,
  or **projected (post-merge only)** for `main`-only deploy and cache-seeding
  steps. Never leave pre-CI placeholders in PR descriptions once live runs
  finish.

## Rationalisations to reject

| You will think... | But actually... |
|---|---|
| "Actions minutes are high, migrate to Blacksmith or self-hosted runners" | Check net cash first. Inside an included monthly compute pool, third-party runners turn $0 compute into real monthly cash spend. |
| "All tests passed once with `isolate: false`, so it is safe" | Single-order passes hide shared-state coupling. Run 3+ shuffled seeds and one planted fault before trusting shared isolation. |
| "My laptop showed a 65% speedup, so CI will match" | 2-vCPU runners hit worker defaults, cold caches, `NODE_OPTIONS` differences, and tighter timeouts. Verify on a live CI run before claiming CI numbers. |
| "Putting `cancel-in-progress: true` at the top of the workflow is cleaner" | On `labeled` triggers an unrelated label cancels an active deploy; on locking Terraform or `.serial` E2E it corrupts shared state. Scope concurrency to the safe job. |
| "`git diff --name-only` is enough for path gating" | Default rename detection hides deleted source paths, and default quoting breaks non-ASCII paths. Always pass `--no-renames --name-only -z` with NUL reads. |
| "This optimisation PR can also bundle the broken cleanup and hook scripts" | Mixing destructive fixes or team-policy hooks into speed work stalls review. Split by risk and sign-off with zero file overlap. |

## References

| When the task involves... | Read |
|---|---|
| GitHub Actions billing math, rerun deduplication, cache caps, concurrency, path classifiers, or runner/arch sizing | [references/github-actions-traps.md](references/github-actions-traps.md) |
| Speeding up Vitest, Playwright E2E, Next.js/SvelteKit/Turbo builds, Docker, test databases, Python/LocalStack/Floci suites, or running shuffled/fault-injection proofs | [references/test-and-build-speedups.md](references/test-and-build-speedups.md) |

`evals/` holds realistic test prompts and assertions for evaluating this skill.
