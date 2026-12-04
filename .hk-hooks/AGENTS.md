# hk gates

What each dotfiles pre-commit gate does and why. Config: [`~/hk.pkl`](../hk.pkl).

Dotfiles commit hooks are tracked in `~/.hk-hooks/` and configured via:

```bash
dotfiles config core.hooksPath .hk-hooks
```

The pre-commit hook runs `hk run pre-commit -q` using `hk.pkl` at `~/hk.pkl`
(`-q`, hk >= 1.51.0: success is silent, step chatter only surfaces on failure).
The `amends`/`import` pin in `hk.pkl` and the mise-installed binary must name
the same version. The pin decides which builtins exist; the
binary decides what understands them, and a mismatch makes builtin steps fail
with `no command for test` rather than saying so. `pin-audit` FLAGs a mismatch.

There is no `.local` exclude. It would hide 128 tracked entries - 6 first-party
scripts on PATH plus the 122 `zfn-link` shims - from every gate, and the
untracked mise/pnpm trees under `.local/share` and `.local/state` are out of
scope anyway: `hk --all` selects tracked files, and the staged path sees only
what git tracks. What each gate covers, and the candidates that were rejected
with the evidence against them, is
[docs/adr/0007](../docs/adr/0007-what-hk-gates-and-what-it-does-not.md).

Builtin gates include `typos` (spell check, default locale so both en variants
pass; config + false-positive allow-list in `~/.typos.toml`), `actionlint` and
`zizmor` (GitHub workflow correctness + security; zizmor runs `--offline` at
commit time), `fix-smart-quotes` (curly quotes in prose; vendored mirrors and
summon's verbatim quote collections excluded), `deadnix` (dead code in the nix
tree - an unused binding or lambda argument evaluates fine, so `nix-eval` can
never see one), `check-symlinks` (the `.local/bin` shims: renaming a function
without re-running `zfn-link` leaves a dangling one on PATH, and interactive
autoload keeps working so nothing says so), `check-case-conflict` (two paths
differing only in case are one file on macOS and two on the four Linux hosts),
plus the formatters/linters (shfmt, shellcheck, rumdl for markdown lint,
`rumdl-format` for its formatting half, nixfmt...).

The `hk-test` step runs the steps' own `tests {}` blocks whenever `hk.pkl` or
a script or config those blocks exercise is staged. Gates fail **open** here - a glob matching nothing exits 0 - so
`gate-coverage.py` asserts the wiring still points at real paths and this
asserts the checkers still reject what they exist to reject. It strips
`GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`: `Builtins.actionlint`'s bundled tests run
`before = "git init"`, and with the bare-repo split exported that addresses
`~/git/dotfiles` itself. The index variable also makes fixture queries read the
real index after the directory variables are stripped. `dhk test` strips all three too.

The `vale` step gates the house prose rules that a regex can express (config
`~/.vale.ini`, style `.config/vale/styles/Connorads`). It runs `--no-global` so
only the tracked style can block a commit, and it drops the builtin's
`vale sync`: that fetches remote style packages, which would put a network call
in the pre-commit path. Vale skips fenced blocks and code spans natively, so a
dash in a command or a diagram is never touched. `prose` is the advisory twin,
callable from any repo.

The style is named `Connorads`, not `House`, so it cannot shadow a client repo's
own `House` style through the global styles dir. Every rule carries
`level: error`; without it the rule is a silent no-op under
`MinAlertLevel = error`.

Scope is markdown **and code comments**: `~/.vale.ini` carries two format
sections, and both are `BasedOnStyles = Connorads`, so the same rules apply to a
comment as to a doc. `.py .ts .tsx .js .jsx .rs .go .rb .lua` are the source
half, and that extension list is Vale's, not a preference - for anything else
Vale lints the whole file as prose, so a string literal would be gated as
English. Three limits worth knowing: `.mjs`/`.cjs`/`.mts`/`.cts` cannot be
brought in (`[formats] mjs = js` parses and then reports zero findings, a silent
fail-open); neither can shell, which leaves the tree's largest comment corpus
ungated; and Vale extracts Python `#` comments but not docstrings. Only
`Connorads` is based on - adding the built-in `Vale` style would bring its
error-level Spelling rule, which reads an identifier in a comment as a typo.

Custom steps include `nix-eval` (`~/.hk-hooks/nix-eval.sh`: evaluates every
host configuration's `.drvPath`, discovered from the flake, whenever Nix files
or `flake.lock` under `.config/nix/` are staged, so a config authored on one host
can't silently break another; ~25s, skippable with `HK_SKIP_STEPS=nix-eval`), `statix`
(`~/.hk-hooks/statix.sh`: nix anti-patterns, one staged file per call because
statix takes a single target; `--config .hk-hooks/statix.toml` keeps it a gate
config rather than the global default, and `repeated_keys` is disabled there -
it wants flat nix-darwin/home-manager attributes collapsed into nested sets,
which buries the option name the manual uses), `link-check`
(`~/.hk-hooks/link-check.sh`: lychee `--offline` over tracked markdown, ~0.1s
whole-tree; **globless on purpose** - link rot comes from deleting a target, and
hk never runs a globbed step when the only staged change is a deletion),
`zsh-fn-header` (shell-function header + shebang/`# zsh-only:` conventions),
`skills-no-local-paths` (`~/.hk-hooks/skills-no-local-paths.sh`: the authored
skill tiers `skills/` and `.config/skills/personal/` are public, so no file in
them may name a path on this machine - `~/git/<repo>`, `/Users/<user>/`;
angle-bracket placeholders and the generic users me/you/alice/bob pass; a
worked example is embedded, never pointed at),
`adr-unique-number` (`~/.hk-hooks/adr-unique-number.sh`: a staged ADR fails
when its dir already holds another record with the same `NNNN-` prefix; links
cite the number, so a repeat makes the citation ambiguous),
`no-gitlinks` (`~/.hk-hooks/no-gitlinks.sh`: globless, fails when the index
holds a mode-160000 gitlink; `$HOME` contains other git checkouts, and an add
that reaches one records a content-free pointer),
`no-home-fnox-toml` (`~/.hk-hooks/no-home-fnox-toml.sh`: globless, fails when
`fnox.toml`, `.fnox.toml`, `fnox.local.toml` or `.fnox.local.toml` exists in
`$HOME`; global credentials belong in `~/.config/fnox/config.toml` via `fnox set -g`),
`private-terms` (`~/.hk-hooks/private-terms.py`: globless, scans staged paths
and added lines against case-insensitive regexes - one per line, ignoring blanks
and `#` comments - in the untracked local file `~/.config/hk/private-terms.txt`,
overridable with `HK_PRIVATE_TERMS_FILE`; warns and skips when the local file is
absent, blocks staging `.config/hk/` even under `add -f`, and reports file and
line numbers without echoing matched terms),
`oxlint`
(first-party JS/TS, correctness **and type-aware** rules, `--deny-warnings`;
vendored skills and eval-fixture/reference snippets excluded - see the
type-aware section below), `ruff-check` +
`ruff-format` (first-party Python lint + format, rule set `E,F,UP,B,SIM,I,RUF`;
config `.hk-hooks/ruff.toml` passed with `--config` so it gates without becoming
the global XDG default; same vendored/fixture exclude set as oxlint;
`ruff-format` runs after `ruff-check` so import fixes land before the final
formatter pass), `quarantine-drift`
(`~/.hk-hooks/quarantine-drift.py`: the 4-day quarantine is hand-spelled in
nine config files across four time units; the checker normalises each to days
and blocks the commit on disagreement, with warn-only staleness checks on the
docs that cite literal values), `agy-pin-lockstep`
(`~/.hk-hooks/agy-pin-lockstep.py`: mise's `agy` pin must equal the
`verifiedAgyVersion` the isolated-profile launcher accepts, so a pin bump
without an isolation check fails at commit, not at launch), and `tmux-bind-lint`
(`~/.hk-hooks/tmux-bind-lint.py`: statically parses `.config/tmux/tmux.conf` and
blocks a key bound twice in one key-table, or both members of a terminal-alias
pair, i.e. a self-collision that silently kills the earlier bind - the
commit-time complement to the edit-time `tmux-freekeys` advisor).

`link-check` validates local file destinations, including hidden first-party
Markdown. It does not check external URLs, heading anchors or factual claims.
It excludes vendored skills and `.codex/skills/`. It skips symlinked Markdown aliases, whose
targets it already checks. Locally, unavailable lychee warns and skips.
CI installs the pinned lychee and requires `lychee --version` to pass before
`hk check --all`. Run `dhk test --step link-check` with lychee installed to test
valid and broken links, hidden files, symlinked aliases, exclusions and the unavailable-tool path.

The `bash5-preamble` step (`~/.hk-hooks/bash5-preamble.py`) keeps the tmux
shell glue from depending on which bash the caller's PATH supplies - macOS
hands `run-shell` the 2007-era `/bin/bash`, with no `mapfile` and no
`declare -A`. Three assertions over `.config/tmux/{scripts,strategies,save_command_strategies}`:
an executable `env bash` entry point must carry the re-exec preamble, anything
under `scripts/lib/` must carry the `bash >= 5` assert instead (you cannot
`exec` a sourced file), and an `sh`-shebang file must carry neither. It keys on
the **shebang, not the `.sh` extension**. Rationale and rejected alternatives:
[docs/adr/0001](../docs/adr/0001-tmux-scripts-re-exec-under-bash-5.md); the
subsystem contract is in [.config/tmux/AGENTS.md](../.config/tmux/AGENTS.md).

The `skill-tests` step runs colocated skill-script tests (pytest via uv /
bats under `<skill>/tests/`) for whichever authored skills the staged files
touch; the shared `~/.hk-hooks/skill-tests.sh` warns and exits 0 when a
runner is absent, and `mise run skill-checks` runs every suite across all
tiers (private included).

The `ts-typecheck-*` steps gate first-party TS projects (skl, pin-audit,
xreview, agent-guard, opencode-plugins, bb-plugins, `.config/opencode`, `.config/hex`, pi goal / workflows /
pi-palette / agent-guard, and the small pi extensions) with
the global `tsc` (typescript 7),
glob-scoped so only staged-project changes pay the cost. The shared
`~/.hk-hooks/ts-typecheck.sh` warns and exits 0 when a project's
`node_modules` is absent (fresh/offline machines); `mise run ts-checks`
installs deps and runs typecheck + tests across all of them.

bb-plugins packages import each other (`@bb-plugins/chip` through
`workspace:*`) and share one pnpm catalog that pins the SDK, so a staged file
there can break a package it does not touch. `~/.hk-hooks/bb-plugins-scope.sh`
maps staged files to their own packages plus every workspace dependant,
transitively. A staged `pnpm-workspace.yaml`, `pnpm-lock.yaml` or
root `package.json` selects every package. A package is a top-level dir with a
`package.json`, so `spikes/` stays out. Both `ts-typecheck-bb-plugins` and
`ts-tests-scoped` use it.

OpenCode and the pi `agent-guard` extension load the `src/agent-guard` policy
core in-process. A staged core file therefore also typechecks
`src/opencode-plugins` and the pi extension, and `ts-tests.sh` also runs the
`src/opencode-plugins`, `.config/opencode` and pi `agent-guard` suites. The
`secret-path-parity` step checks agent-guard's fallback secret list against
srt `denyRead`, Codex's `ask.rules` parity, and its wiring into Claude Code,
Codex, Grok CLI, pi and OpenCode.
`permission-parity` checks that `agent-guard claude` covers Bash in
`.claude/settings.json`.

`.config/opencode` is a bun project for the OpenCode 2 local plugins.
Its `test` script runs the V2 adapter suite in `src/opencode-plugins/tests`.
The suite checks permission decisions, async event delivery and plugin cleanup.
The `ts-tests-scoped` and `ts-typecheck-opencode` steps cover plugin changes.
The adapters declare the small API contracts they use and need no runtime SDK dependency.

Type-aware oxlint is configured in **`~/.oxlintrc.json`**, the tree's only
oxlint config, which therefore governs every oxlint run in the work-tree
(nested discovery stays on, so a per-project config would merge over it).
`options.typeAware` is used rather than the `--type-aware` flag so the rules
hold for the editor and for any wrapper that drops argv. The rules live in a
separate binary oxlint shells out to - `npm:oxlint-tsgolint`, whose bin is named
`tsgolint`, so `mise which oxlint-tsgolint` errors while `mise which tsgolint`
resolves. oxlint and tsgolint are a **drift pair**: pinned independently, bumped
independently by `up`, and tsgolint's version line tracks typescript-go rather
than oxlint, so the majors never agree and a skew turns the rules off rather
than failing loudly.

A type-aware rule needs project membership and **degrades silently without it**:
a file inside a tsconfig `include` catches an unawaited `writeFile()`, and the
same file outside one misses it with no error and no warning. So the cost of an
unrooted first-party dir is false negatives, which is why every first-party TS
dir carries a tsconfig. `skills/**/*.mjs` stays unrooted (plain JS, where
type-aware buys little) - and there the declaration-form JSDoc
`/** @type {...} */` above a `const` is **ignored**, while the inline-cast form
`= /** @type {...} */ (value)` is honoured. Use the inline form in any file that
belongs to no tsconfig.

`no-floating-promises` carries `allowForKnownSafeCalls` for `test`/`it`/
`describe` from `node:test`: the runner awaits its own `test(...)` promise, so
flagging those calls is noise. The rule stays live inside test
bodies, where an unawaited promise is a real bug.

The `ts-tests-scoped` step runs those projects' test suites at commit time,
via `~/.hk-hooks/ts-tests.sh`. It is one **discovering** step rather than one
per project: each staged file resolves to its nearest `package.json`, and that
project's `test` script runs under the package manager its lockfile names
(`bun.lock` → `bun run test`, `pnpm-lock.yaml` → `pnpm run test`), so
`node --test`, `vitest` and `bun test` all dispatch through one gate and a new
project is covered the day it exists; a per-project list leaves any project
missing from it ungated. Latency is affordable because the gate assumes
`node_modules` is present - the slow half of `mise run ts-checks` is its
frozen-lockfile installs, not the tests. Missing `jq`, runner or `node_modules`
warns and exits 0, same never-brick posture as `ts-typecheck.sh`;
`bash ~/.hk-hooks/ts-tests.sh --all` (what `ts-checks` calls) is the full run,
and `~/.config/zsh/tests/ts-tests.bats` pins the gate's own contract. The
discovery roots are spelled in both `hk.pkl`'s glob and the script; the
`gate-coverage` step asserts the two agree.

The `py-typecheck-*` steps are the Python analogue: `pyrefly` (`preset =
"strict"`, invoked with `-c`) gates the four script dirs (`.claude/hooks`,
`.hk-hooks`, `.config/vox`, `.config/tmux`) and `src/handoff` and
`src/codex-recover`, one glob-scoped
step per root with a per-root `pyrefly.toml` (each root its own project so
intra-package imports resolve). What is gated is decided by import
resolvability, not by directory: a file importing an uninstalled third-party
dep would be `missing-import` noise, so most tmux and skill scripts stay out,
and in `.config/tmux` the `pyrefly.toml` names
[`fzf_link_paths.py`](../.config/tmux/fzf_link_paths.py) alone - its adapter
`user_schemes.py` imports `tmux_fzf_links`, which resolves only beside the
gitignored plugin checkout. That split is why the path logic lives in a
plugin-free file at all. The shared `~/.hk-hooks/py-typecheck.sh` warns and
exits 0 when `pyrefly` is absent.

The `py-tests-scoped` step is the Python `ts-tests-scoped`: each staged file
resolves to its nearest `pyproject.toml` and `~/.hk-hooks/py-tests.sh` runs that
project's pytest under its own uv env with `-c pyproject.toml` (a stray
`tests/pytest.ini` would otherwise become the config and silently drop every
`strict_*` key), then `lint-imports --no-cache` and `deptry` where the
pyproject declares them. `gate-coverage` distinguishes a packaged project
(`pyproject.toml`) from a flat script dir (`pyrefly.toml` only): the former must
be in this step's glob and the script's `ROOTS`, both need a `py-typecheck-*`
step. The script dirs carry a `pytest.ini` with the plugin-free strictness
(`strict_markers`, `strict_config`, `strict_xfail`, `empty_parameter_set_mark`,
`filterwarnings = error`) and run from `mise run py-checks`, which also calls
`py-tests.sh --all`. Missing `uv` warns and exits 0; the gate's own contract is
`~/.config/zsh/tests/py-tests.bats`.

A flat script dir has no `pyproject.toml` for that step to discover, so its
suite is reached by naming the dir instead: `py-tests-dir.sh <root>` runs
`uv run --with pytest python -m pytest` there, the same invocation `py-checks`
uses. Each flat script dir has one step wired to it. `py-tests-tmux` covers
the fzf-links path core, which decides which file `prefix + u` opens and, being
pure, needs nothing but `uv`. `py-tests-hk-hooks` runs the checkers' own suites
when a checker changes. `py-tests-claude-hooks` runs the agent guard suites when
a guard changes, and `py-tests-vox` runs the vox suite. `gate-coverage` fails a
tracked dir with a `pytest.ini` that no `py-tests-dir.sh` step names, unless
`UNGATED` gives a reason.

The `bats-scoped` step (pre-commit) gates the zsh bats suite
(`~/.config/zsh/tests`, 115 files) via `~/.hk-hooks/bats-tests.sh`, running only
the suites the staged files touch - a staged `*.bats` runs itself, a staged
script under `.config/zsh/functions/**` or `.config/tmux/scripts/**` runs the
suite named after it plus any suite that names it. The exact
`.config/zsh/functions/nix/up` path selects only `up.bats`; add genuine
dependants to that route when they appear. `bats` absent warns and exits
0, same never-brick posture as `ts-typecheck.sh`. CI is PR-only and
commits land through the hook, so without this gate nothing runs the suite. Conventions and the meaning of the
`integration` tag: [.config/zsh/tests/AGENTS.md](../.config/zsh/tests/AGENTS.md).

**There is deliberately no pre-push gate.** `git push` opens the connection and
fetches remote refs *before* running `pre-push` (the hook needs them on stdin),
so a whole-suite run holds that connection idle for its full duration and GitHub
closes it - the push then fails with `Connection to github.com closed by remote
host`, and `--no-verify` is the only way through. The suite is ~2min idle but
several times that under load, which is exactly when a push is likeliest to be
attempted. Run the whole suite by hand with `mise run zsh-tests`.

CI (`.github/workflows/check.yml`) is PR-only: one ubuntu job runs
`hk check --all` - the same gate as the hook, full-tree - plus manual dispatch.
Nothing runs on push; local commits are already gated by pre-commit.
`.github/dependabot.yml` bumps the SHA-pinned actions weekly with a 7-day
cooldown (the Actions arm of the release-age quarantine).

## Git Identity Guard

Every repo on this machine runs one global pre-commit hook: the identity guard at
`~/.config/git/hooks/identity-guard`, generated by
[home-shared.nix](../.config/nix/modules/home-shared.nix). It blocks a commit whose
author email is not a `@users.noreply.github.com` address, so a personal address can't
be baked into commit metadata by a stray `git config user.email`.

It is wired as a **config hook** (`hook.identity-guard.command` + `.event`, git >= 2.54),
not a file in `.git/hooks`. Two consequences worth knowing:

- Config hooks run *in addition to* directory hooks, so the guard covers repos that set
  `core.hooksPath` (every `.hk-hooks` repo) - a `.git/hooks` hook does not.
- Nothing is copied into a repo at clone time, so there is one copy to improve and no
  repo can hold a stale one. `drs`/`hms` re-point the path every switch.

Per-repo opt-out, for a repo that genuinely needs another identity:

```bash
git config guard.allowNonGithubEmail true
```

Requires git >= 2.54; older git silently ignores the `hook.*` keys, so `git hooks status`
is how you check what actually fires.

### Force-push guard

`push.useForceIfIncludes = true` (same nix module) adds `--force-if-includes` to
every `--force-with-lease`, which is what lazygit's "branch has diverged" prompt
sends. Git then requires the remote tip to appear in the local branch's reflog,
so a lease that matches only because `fetch` just ran no longer lets the push
discard commits never integrated locally. The rejection reads `[rejected] ...
(stale info)`. Integrate first (`git pull --rebase`) and the same push goes
through; fast-forwards, merges and rebased-branch force pushes are unaffected.
Plain `git push --force` or `--no-force-if-includes` is the typed escape hatch.

## BB bundle patch checks

The `workflows-patch` step runs standard-library registry, planning, transaction
and legacy compatibility tests for `src/bb-plugins/workflows-patch/**`.
Independent synthetic fixtures run without a desktop installation. The suite
validates tracked adapter and harness fingerprints. Copied-release behaviour
tests explicitly skip unless `BB_PATCH_RELEASE_APP` names a verified disposable
release copy. They also need Node with SQLite and installed workspace dependencies.
The [registry guide](../src/bb-plugins/workflows-patch/README.md) owns the full procedure.
