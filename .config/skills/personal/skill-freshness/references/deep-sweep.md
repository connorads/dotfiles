# Deep Multi-Skill Sweep

Use this workflow when auditing three or more authored skills in one ad-hoc pass. For a single skill or a scheduled `--next` run, stay on the single-skill flow in `SKILL.md`.

## Wave 0 - Mechanical baseline

Run local structural and test gates once before spawning workers so agents do not waste turns reporting syntax errors:

- `writing-skills/scripts/check.sh <skill-dir>` on every target skill.
- Colocated skill tests (`pytest`, `bats`) for every target skill that ships a `tests/` directory.

## Wave 1 - Parallel claim verification

Split targets into independent worker batches (1 to 3 skills per worker depending on size) so claim tables never share one context window. Each worker reads `SKILL.md`, `references/`, `scripts/` and `assets/` for its assigned skills and checks every verifiable claim against a live source:

- Local tool flags, subcommands, schemas and exit codes via `--help` or dry runs.
- Upstream versions, deprecations and defaults via live web docs or registries.
- Quoted attributions and citations against primary sources.

Every finding must cite the exact file path, line or section, observed live evidence and verdict (`confirmed`, `drifted`, `broken`, `unchecked`). Skip pure taste or trade-off stances with no external ground truth.

## Wave 2 - Disposable executable spikes

Collect every standalone drop-in config, script, hook template or fragile command flagged in Wave 1 (plus any untested drop-in under `assets/` or `scripts/`). Execute each in an isolated `mktemp -d` folder against the real installed binaries:

- Config drop-ins (`ruff.toml`, `ast-grep` rules, `hk.pkl`, `cargo-deny.toml`, `oxlintrc.json`) tested against a minimal failing fixture AND a passing fixture to catch fail-open gates.
- Shell scripts checked with `zsh -n` / `bash -n` / `shellcheck` and executed against synthetic inputs.
- Remove temp folders before finishing; never install dependencies into the home tree.

## Wave 3 - Meta-audit and adversarial challenge

Before editing any file, run a fresh-context challenger over the candidate findings (and a cross-skill consistency check across neighbouring skills):

- Uphold a finding only when the live evidence directly proves the current text or asset is false, fail-open or outdated.
- Reject speculative style nits, unverified memory claims and findings without a live check.
- Flag cross-skill contradictions (for example, conflicting default tools or routing targets) as judgement proposals rather than factual fixes.

## Wave 4 - Two-lane delivery

Deliver upheld findings in two lanes:

1. **Direct commits.** Group verified factual drift and broken drop-ins into atomic commits (one commit per skill or coherent pass), verifying every edit with `check.sh`, live spikes and repo commit hooks (`dhk check`).
2. **Proposed diffs.** Write judgement changes (stances, scope boundaries, trigger rewrites, retirements) to unified diff files or a short report and wait for user approval before applying them.

Record all audited skills in the freshness ledger via `scripts/queue.py record` so scheduled runs do not immediately re-audit freshly swept skills.
