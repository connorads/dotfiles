---
name: skill-freshness
description: >-
  Audit and maintain the authored skill catalogue for truth decay, broken
  drop-in configs, tool drift, and model-capability bloat. Use when asked to
  check skills for staleness, run a freshness sweep, re-verify skill claims
  live, audit one or many skills, after a major model upgrade, or on a
  scheduled loop via `--next`. Not for vendored third-party skills
  (update-vendored-skills owns upstream mirrors) and not for craft linting
  (writing-skills' check.sh owns structure and phrasing).
disable-model-invocation: true
---

# Skill Freshness

One question governs every run: **does every checkable claim, command and drop-in config still hold against live tools and current models?**

Truth decays in the world, not the text - no static grep catches a renamed CLI flag, a fail-open config drop-in, or a workaround the latest model no longer needs.

Scope is the authored catalogue only: `~/skills` (public), `~/.config/skills/personal`, and `~/.config/skills/private` (a standalone repo - commit private fixes inside that repo, never via dotfiles). Never rewrite vendored third-party skills here.

## Modes and target selection

- **Ad-hoc single skill or small set.** Audit the named skill(s) directly using steps 1 to 5 below.
- **Ad-hoc deep sweep (3+ skills or full catalogue).** Read [references/deep-sweep.md](references/deep-sweep.md) for the multi-wave workflow (parallel claim workers, disposable spikes and an adversarial challenger).
- **Scheduled loop (`--next`).** Run `python3 scripts/queue.py next --only-due --json` (EXECUTE, relative to this skill directory; pass `--dream-ledger <path>` when a dream ledger is in scope). If `due` is empty, stop silently without editing files. Otherwise audit the single returned skill and record the outcome at step 5.

`scripts/queue.py` ranks due skills by per-skill cadence (45d for skills with scripts/assets, snapshot banners or 2+ tracked `mise.lock` tools; 90d for skills with references or 1 tool; 180d for lean prose), bumps skills immediately on `mise.lock` tool version changes or open dream-ledger friction, and doubles a skill's interval after three consecutive `no_change` runs. State lives outside Git at `~/.local/state/skill-freshness/ledger.json` by default.

## 1 - Inventory checkable claims

Read `SKILL.md` and every bundled file under `references/`, `scripts/` and `assets/`. Collect every verifiable claim:

- Dated snapshot anchors (`current as of`, `as of`, `last verified`, `verified against`).
- CLI commands, flags, exit codes, version literals, rule counts, API fields and URLs.
- Standalone drop-in configs and scripts (`assets/`, `scripts/`).
- Cross-skill pointers and tool picks that could drift from neighbouring skills.

Skip pure judgement stances with no external ground truth.

## 2 - Verify live and run disposable spikes

Never verify tool behaviour or versions from memory. Check each claim against a live source:

- **Installed tools.** Run `--help`, `<tool> builtins`, version checks, or dry runs directly.
- **Standalone drop-ins and fragile snippets.** Run them in a disposable `mktemp -d` folder against real installed binaries with both a failing fixture (proving the gate does not fail open) and a passing fixture. Remove the temp folder before finishing.
- **Upstream tools, docs and URLs.** Fetch the live release or docs page; treat a redirect to a new canonical home or a renamed default as drift.
- **Missing prerequisites.** Record `unchecked` only after `command -v <tool>` fails or auth/OS blocks verification; never mark unchecked claims as passing.

## 3 - Subtraction and model-baseline check

Every pass must look for content to delete or shrink, not only lines to add:

- Check whether a repo hook, lint rule or baseline model capability already covers guidance that used to need prose.
- Prefer fixes that eliminate a rot class over refreshing a stale literal - a live-query pointer (`hk builtins`, `<tool> --help`) beats an updated static count, and a dated `verified YYYY-MM-DD` caveat beats an undated claim.
- For skills with `evals/`, optionally re-run prompts without the skill in a fresh context after major model upgrades to flag content the model already handles unaided.

## 4 - External-evidence gate and two-lane authority

Do not edit a skill without falsifiable evidence (a failing local spike, a verified live upstream delta, or a logged friction event). If every checked claim holds, record `no_change` and exit cleanly without touching the repo.

When verified changes exist, split them by authority:

- **Auto-commit lane (factual drift and broken drop-ins).** Apply directly when the fix is a verified fact (broken drop-in config, renamed flag, version/default drift, moved URL, broken command or typo). Re-run the failing spike to prove it passes, run `writing-skills/scripts/check.sh <skill-dir>`, run colocated `tests/` if present, and commit with explicit paths (`dotfiles commit -F - -- <paths>` for public/personal skills so the dotfiles commit-queue lock serialises concurrent sessions; plain `git commit` inside the private skills repo). Push finished commits on `main`/`master` per repo rules.
- **Propose-only lane (judgement calls).** Never auto-apply stance edits, trigger/description rewrites, cross-skill scope moves, structural refactors or section retirements. Present a concise unified diff and wait for explicit approval.

Never sweep unrelated working-tree changes (`add -A`, `add .`) and never bypass commit hooks.

## 5 - Record outcome and report

After every scheduled or ad-hoc run, record the result so future queues stay accurate:

```sh
python3 scripts/queue.py record <tier/name> \
  --outcome <no_change|auto_fixed|proposed|skipped> \
  --summary "<short one-line summary>"
```

Keep the final report brief: skill checked, trigger reason, claims verified vs unchecked, commit SHA (if auto-committed), proposed diffs (if any), and ledger update. On a scheduled `no_change` run, emit one quiet summary line and stop.

`tests/test_queue.py` covers the `scripts/queue.py` CLI contract; run `pytest` after changing `scripts/queue.py`.
