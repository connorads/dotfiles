# Evidence, reporting, and graduation

Produce evidence a sceptical reviewer can check quickly without re-deriving
your setup, and promote repeatable checks out of ad-hoc verification into
permanent automated homes.

## Contents

- [Compact inline report](#compact-inline-report)
- [Replayable CLI and API proof (`showboat`)](#replayable-cli-and-api-proof-showboat)
- [Visual and video PR evidence](#visual-and-video-pr-evidence)
- [Anti-theatre pre-flight check](#anti-theatre-pre-flight-check)
- [Graduation routes](#graduation-routes)

## Compact inline report

Use this compact structure at the end of a verification run (adapt fields to
fit; never drop status or blind spots):

```markdown
### Verification
- **Claim & surface:** <behaviour claimed> on <build/commit + runtime/port, local-only or authorised remote>
- **Checks:**
  - `<gate command>` - `passed` (<N files/tests matched>) | `failed` | `skipped (<reason>)`
  - `<behavioural probe>` - `passed` | `failed` | `blocked (<reason>)`
- **Negative / failure check:** <what broken build, seeded fault, or error input failed as expected>
- **Independent effect:** <persisted read-back, DB row, captured email/webhook, log line, or inspected capture + measured value>
- **Not covered:** <first real boundaries not exercised, e.g. IAM, live delivery, unchecked browsers, prompt quality>
```

Keep status labels exact:

- `passed` - command ran against the current candidate and observed the
  expected independent effect.
- `failed` - observed behaviour contradicted the claim or gate exited non-zero.
- `skipped (<reason>)` - check did not run, matched 0 files/tests, or lacked a
  prerequisite (name the missing tool or reason).
- `blocked (<reason>)` - could not proceed without user approval (e.g. cloud
  authority boundary) or broken external dependency.

## Replayable CLI and API proof (`showboat`)

Verified 2026-11-28 against `showboat` (`github.com/simonw/showboat`); check
`showboat --help` when installed.

Reach for `showboat` when a complex CLI, API, or migration change benefits from
a reviewer-replayable Markdown transcript:

1. Start a document: `showboat init demo.md "<claim title>"`.
2. Add short context notes (`showboat note`) and run real commands against the
   candidate (`showboat exec demo.md bash "<command>"`) so the exact command
   and verbatim output are captured together.
3. Normalise dynamic fields (timestamps, ephemeral ports, UUIDs) inside the
   command pipeline so `showboat verify demo.md` reproduces deterministically.
4. Run `showboat verify demo.md` once before sharing to confirm replay passes.
5. Remember what `showboat` does *not* prove: it only verifies the commands you
   chose to put in the document. State omitted cases in `Not covered`.

## Visual and video PR evidence

- **Match conditions strictly** for before/after comparisons: identical
  viewport, fixture data, theme, fonts, and interaction point.
- **Pair every capture with a behavioural or numeric check.** A screenshot
  proves rendered state at one instant; pair it with persisted state, network
  status, or a numeric bound (e.g. pixel drift <= 60 px across resize).
- **Open every file before attaching or citing it.** Verify it came from the
  real candidate application (never a synthetic mockup page) and contains no
  secrets or private user data.
- **Attach only within an authorised PR task** (for example via `gh pr edit
  --attach <file>` when editing a PR body). Keep scratch captures outside
  tracked repo directories.

## Anti-theatre pre-flight check

Before calling a change verified, answer yes to every applicable item:

1. Did the run happen **after** the last relevant edit on a fresh build and
   verified listener?
2. Did every cited gate select > 0 relevant files or tests?
3. Did you observe an **independent downstream effect** rather than only HTTP
   200, a toast, exit 0, or a clean IaC `apply`?
4. If an emulator or mock sat at the boundary, was **strict matching** enabled
   and did you verify the intended rule matched?
5. Have you seen the check **fail** on a broken state, error path, or negative
   case?
6. Did every command stay inside the authorised local/remote boundary with
   external sinks blanked?
7. Did you stop background servers and close named browser sessions?

## Graduation routes

Ad-hoc verification catches defects now; graduating them prevents repeats:

- **Repeatable bug or critical user journey -> `testing`:** turn the exact
  reproducer, fixture, and independent assertion into an automated unit,
  contract, scenario, or `@playwright/test` case (convert `playwright-cli`
  locators/recordings into deterministic tests). Route assertion adequacy and
  mutation checks to `test-coverage`.
- **Stable structural invariant -> `mechanical-enforcement` + `hk`:** when the
  root cause is machine-decidable (forbidden import, undeclared env var,
  config drift, unsafe API), encode a type/lint/AST rule using the caught
  defect as the red test case, then wire its glob into `hk` and verify the
  glob matches files.
- **Quantified protocol, concurrency, or conservation invariant ->
  `formal-verification`:** route TLA+/TLC, Kani, Lean 4, Dafny, or Bend 2 work
  there, then **bring any counterexample back here** to replay against the
  running implementation (and smoke the unmodelled wiring).
- **Contested causal, root-cause, telemetry, or recurrence claim ->
  `prove-it`:** hand off once you need rival-hypothesis weighting, channel
  validation, or quiet-period rate bounds (and return here if `prove-it` calls
  for a new comparable contrast run).
- **New standing boot/emulator/smoke recipe -> `.agents/skills/verify/SKILL.md`:**
  see `references/repo-verify-skill.md`.
