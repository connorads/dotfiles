# Mechanical Enforcement - Ratcheting a gate onto non-conforming code

The ratchet principle belongs to `SKILL.md` (Adding a new rule / Ratcheting),
which routes here for the per-tool mechanics: which tools ship a baseline
vehicle, the traps inside those vehicles, and the notes specific to complexity
gates.

## Vehicles

| Stack / tool | Baseline vehicle | Notes |
|---|---|---|
| ESLint | `eslint --suppress-all` → committed `eslint-suppressions.json` (v9.24+) | Counts per (file, rule), not per site, so deleting one violation and writing a fresh one of the same rule in the same file nets zero and passes. A new rule, a new file and a raised count still fail; `--prune-suppressions` as debt is paid. Verified 2026-09-03 against eslint 10.9.1. |
| dependency-cruiser | `depcruise-baseline` + `--ignore-known` | Makes graph/boundary rules adoptable on an already-tangled repo. Entries are module-precise (`from` module plus rule name), so moving or renaming a grandfathered module reads as a new violation. TypeScript < 7 only - see `references/architecture-boundaries.md`, Transitive architecture tests. |
| basedpyright | `--writebaseline` - the exemplar workflow in `references/python-typecheck.toml` | Count-aware per column. Prunes fixed entries only on an otherwise-clean run; with `CI=true` the mode defaults to lock and a stale baseline exits 3, so CI passes `--baselinemode=discard` on the command line (a `baselineMode` config key is rejected). pyrefly's baseline is not a vehicle because it is not count-aware; use `--suppress-errors` plus `--remove-unused-ignores` there. |
| mypy | `mypy \| mypy-baseline filter` | Single-maintainer wrapper; the only mypy ratchet that exists. |
| import-linter | exact-edge `ignored_imports` entries under `unmatched_ignored_imports_alerting = "error"` (2.18+; `ignore_imports` / `unmatched_ignore_imports_alerting` on <2.18) | No baseline file. Entries self-expire (a stale edge fails the run), which a dependency-cruiser baseline never does - but a wildcard edge silently absorbs every new violation it matches, so never wildcard an ignore. |
| ruff | `ruff check --select CODE --add-ignore`; expire stale ones with `--extend-select RUF100 --fix` | Bulk inline suppression, not a baseline file - scope per rule and prefer a reason on manually added suppressions. Requires Ruff 0.16+. |
| golangci-lint | `--new-from-merge-base` / `--new-from-rev` | Git-diff gating, so there is no baseline file to maintain; the flags and their CI wiring are under Complexity gates below. |
| lintcn | per-rule `// lintcn:severity warn`, shown only for files in `git diff` plus untracked | Diff-scoped severity, not a baseline: nothing is committed and nothing expires. Weaker than every vehicle above it - the set never shrinks, and reverting a file hides its violations again, so it cannot report debt or prove it is being paid. Adopt-as-you-touch only. |
| complexipy (Python) | `--snapshot-create` → committed `complexipy-snapshot.json`, then `--snapshot-ignore` to opt out | The only per-site Python complexity baseline, keyed by (path, file, function name), so fixing one function and adding another is still caught. A passing run rewrites the snapshot merged with current results, so it ratchets down by itself. Renaming or moving a grandfathered function reads as a new violation, and the file resolves against the invocation directory, so a run from a subdirectory silently drops grandfathering. |
| lizard | `lizard -i <today's count>` | Coarse: a bare warning **count**, not a per-site baseline, so fixing one function and adding another nets zero. Use only for languages with no linter baseline. |
| knip | per-issue-type severity in the `rules` key (`"error"` / `"warn"` / `"off"`) | No baseline file exists. `"warn"` keeps a type in the report and out of the exit code, so adopt type by type; `"off"` drops it from the report as well. `--max-issues N` counts what survives `--include` and `--production` filtering, so a per-category budget takes one scoped run each, and a number tuned in one mode does not hold in the other. The non-numeric `--max-issues` fail-open and its version floor: `references/typescript.md`, Dead code (knip). Verified 2026-09-03 against knip 6.33.0. |
| Coverage (Vitest) | `coverage.thresholds.autoUpdate: true` | Self-tightening: bumps thresholds up as coverage rises. Run where the config edit can be committed, not in a gated CI job. |
| oxlint JS plugins (mode-aware) | top-level `["error", { mode: "changed" }]` + clean-area `overrides` at `"error"` | Oxlint has no native baseline file, so brownfield ratcheting works area by area: enforce `mode: "changed"` globally for JS plugins that support diff-scoping (such as `K-Mistele/anti-slop`), count findings per directory or package, and graduate zero-finding areas to plain `"error"` inside `overrides`. Never commit a rule enablement for an area with remaining findings, and never lower counts by adding `ignorePatterns`, rule exclusions, or inline suppressions. |
| arbitre | `--baseline-write` → committed `.github/arbitre-baseline.json`, then `--baseline` (or `baseline: auto` in `.github/arbitre.yaml`) | Keyed by content fingerprint and context hash rather than line numbers, so unrelated edits keep grandfathered entries intact. `unused-baseline-entry` defaults to `info`, so failing on stale entries requires `--baseline-check --strict-exit` (or escalating `unused-baseline-entry` to `error` with `--baseline-check`); `--fix` still repairs baselined findings to pay debt down. Verified 2027-01-01 against arbitre 3.0.0. |
| Per-edit delta (slew), any metric | none: the gate scores each touched function before and after the edit | Fails an edit that raises a function's score by more than a set step, and always allows a score to hold or fall. interlinked-cli's steps are more than 2 cyclomatic or 4 cognitive in one edit. No linter here ships it, so it needs a harness that can score the pre-edit version, such as an agent edit hook or a diff-based CI script. It adds no baseline file, which makes it usable where the tool has none. On its own it never shrinks legacy debt, so pair it with a shrink-only baseline whose own gate rejects any edit that raises an entry. Then loosening a water-line is a blocked edit too. |

Biome, oxlint and `tsc` have no baseline mechanism at all (open proposals
only), so a strict compiler flag has no ratchet vehicle in TypeScript. For a
per-function metric rule, per-edit delta (above) is the one vehicle that
needs no baseline from the tool. The
ESLint and dependency-cruiser rows carry lint and graph rules rather than
compiler flags, and neither tool runs on TypeScript 7 without the side-by-side
TypeScript 6 alias (`references/typescript.md`, Type checking), so on an
all-oxc repo neither is reachable. Betterer, the generic snapshot-ratchet
wrapper, is dormant, so avoid it. Where no vehicle exists, fall back to
severity: gate at *warning* first, escalate to *error* after a grace window,
and tighten the number release by release.

Diff-scoping refines that fallback: show the warning only for files the current
change already touches (`git diff` plus untracked, as golangci-lint and lintcn
both do), so the noise a legacy tree would generate never reaches the author.
It is an adoption aid, not a ratchet. A ratchet produces a number that has to go
down and a run that fails when it goes up; diff-scoped severity produces
neither, so pair it with a reporting run over the whole tree if the debt has to
be tracked.

## Traps in the vehicles

- **ESLint's `--suppress-all` records only rules configured as `error`**, so
  the common adoption order (land the rule at `warn`, tighten later) silently
  writes an empty baseline.
- **`--suppressions-location` must be passed on *every* ESLint run**, not just
  when creating the file, or ESLint reads no suppressions and the gate fires on
  legacy code.
- **A partially paid entry exits `2`, not `1`.** Clearing one of two suppressed
  violations leaves the count stale, and ESLint reports "There are suppressions
  left that do not occur anymore" and exits 2 - so a CI step that reads 1 as
  "lint failed" and anything else as a crash misreports paid-down debt as
  tooling breakage. Re-run with `--prune-suppressions`.
- **Entries for deleted files never expire.** The unused-suppression check only
  sees files the run actually lints, so a suppressed file that is deleted leaves
  its entry behind at exit 0 and the baseline grows stale in silence. Prune on a
  schedule rather than waiting for a failure.
- **hk ignores SARIF suppressions in arbitre output.** When wiring a baselined `arbitre` step into `hk`, pass `--baseline --sarif-hide-baselined` on every `check` and `check_diff` command so baselined findings leave the SARIF log instead of failing the hook.
- **`oxlint -D <rule>` silently does nothing for JS plugin rules.** Enabling a
  JS-plugin rule from the CLI flag exits 0 with zero diagnostics. To count
  brownfield findings before ratcheting an area, run a temporary untracked
  `oxlint.ratchet.config.ts` (listed in `.git/info/exclude`, never committed)
  that enables the single rule at `"error"` and delete it before committing.

## Automated gardening loops

When burning down a ratcheted baseline with scheduled or event-driven agent PRs,
structure the loop as four explicit parts and keep each runnable locally before
wiring CI:

1. **Sensor** - queries the ratchet state (failing counts, stale baselines, or
   ungraduated areas) and exits cleanly when nothing needs work.
2. **Controller** - decides which single slice to fix next and passes a scoped
   task to the agent, loading any deterministic feedback memory file after the
   controller runs so past human review rejections stick.
3. **Actuator** - applies the fix, runs the repo's verification gates, and opens
   a narrow PR.
4. **Dampener** - enforces explicit **WIP limits (default: 1 open PR per loop)**,
   cooldowns, and shrink-only baselines so the loop cannot flood review queues
   or oscillate.

Audit every gardening loop against Goodhart and reward-hacking failure modes:
agents optimise around whatever gate is cheapest to satisfy, such as dodging
`CODEOWNERS` paths, splitting edits to game risk scores, or weakening tests and
suppressions instead of paying down debt. Review the first 5 to 10 loop PRs by
hand before loosening human oversight.

## Complexity gates

- **On the all-oxc stack** (no baseline, above) a complexity rule's levers are
  severity, glob scoping (`src/**` first, then widen) and the release-by-release
  tightening. Do not add an ESLint layer to a complexity rule purely to reach
  `--suppress-all`.
- **Ruff has no complexity baseline and no per-rule severity**, so adopting the
  family is all-or-nothing on a legacy tree. Compare a committed
  `ruff check --statistics` snapshot in CI, or carry the gate on complexipy,
  which does ship a baseline.
- **jscpd's clone baseline (`--baseline`, `--update-baseline`,
  `--fail-on-new-clones`) is absent at 5.1.0**, so the percentage threshold is
  the only lever. Read the installed package version, not `jscpd --version`,
  which self-reports `cpd 5.0.16` from the 5.1.0 package. Verified 2026-09-03;
  the release-age quarantine holds back 5.1.2, so recheck the flags there.
- **Go's git-diff filter in full**:
  `golangci-lint run --new-from-merge-base=origin/main --whole-files`.
  `--whole-files` matters because a complexity finding is reported at the
  function **signature** line, so editing the middle of a long function
  otherwise hides it; the flag help text claims it requires `--new-from-rev`,
  which is stale - no such validation exists in the code. `actions/checkout`
  defaults to `fetch-depth: 1`, which leaves no merge base and makes the filter
  silently see nothing, so set `fetch-depth: 0` and name a remote-tracking ref.
  Keep the filter on the CI command line rather than the committed config, so
  local runs still see the whole tree.
