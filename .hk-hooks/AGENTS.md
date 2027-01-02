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

The hook checks and never fixes, and it never stashes, because other sessions'
unstaged edits share this work-tree. When a formatter or linter fails, run
`dhk fix <paths>`, stage the result and commit again. The hook stops after 180
seconds. `dotfiles commit` waits for any commit already running, so never wrap it
in `timeout`. Rationale:
[docs/adr/0029](../docs/adr/0029-commit-hook-checks-edited-files-without-a-stash.md).

There is no `.local` exclude. It would hide 128 tracked entries - 6 first-party
scripts on PATH plus the 122 `zfn-link` shims - from every gate, and the
untracked mise/pnpm trees under `.local/share` and `.local/state` are out of
scope anyway: `hk --all` selects tracked files, and the staged path sees only
what git tracks. What each gate covers, and the candidates that were rejected
with the evidence against them, is
[docs/adr/0007](../docs/adr/0007-what-hk-gates-and-what-it-does-not.md).

Builtin gates include `typos` (spell check, default locale so both en variants
pass; config + false-positive allow-list in `~/.typos.toml`), `actionlint` and
`zizmor` (GitHub workflow correctness + security; zizmor runs `--offline` everywhere), `fix-smart-quotes` (curly quotes in prose; vendored mirrors and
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
`skills-no-policy-fluff` (`~/.hk-hooks/skills-no-policy-fluff.sh`: blocks
unasked LLM ToS, copyright, disclaimer and anti-bot boilerplate in authored
skill Markdown; strips code spans and fences so quoted examples pass, and
honours `<!-- allow-policy-prose -->` for deliberate opt-outs),
`adr-unique-number` (`~/.hk-hooks/adr-unique-number.sh`: a staged ADR fails
when its dir already holds another record with the same `NNNN-` prefix; links
cite the number, so a repeat makes the citation ambiguous),
`bb-frictions-schema` (`src/bb-plugins/scripts/check-frictions.mjs`: enforces the 10-field
schema, enum values, section placement, unique headings, and relative links in
`src/bb-plugins/docs/sdk-frictions.md`),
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
(first-party JS/TS, correctness, **type-aware** rules, suppression hygiene, default-on `consistent-type-assertions` outside tests and legacy opt-outs, and metric caps, `--deny-warnings`;
vendored skills and eval-fixture/reference snippets excluded - see the
type-aware section below), `ruff-check` +
`ruff-format` (first-party Python lint + format, rule set `E,F,UP,B,SIM,I,RUF`;
config `.hk-hooks/ruff.toml` passed with `--config` so it gates without becoming
the global XDG default; same vendored/fixture exclude set as oxlint;
`ruff-format` runs after `ruff-check` so import fixes land before the final
formatter pass), `quarantine-drift`
(`~/.hk-hooks/quarantine-drift.py`: the 4-day quarantine is hand-spelled in
eleven config files across four time units; the checker normalises each to days
and blocks the commit on disagreement), `pnpm-policy-contract`
(`~/.hk-hooks/pnpm-policy-contract.py`: offline runtime contract against the
installed `pnpm` binary proving `blockExoticSubdeps`, `ignoreScripts` and
`minimumReleaseAge` hold whenever `.config/pnpm/config.yaml` or
`.config/mise/mise.lock` changes).

`link-check` validates local file destinations, including hidden first-party
Markdown. It does not check external URLs, heading anchors or factual claims.
It excludes vendored skills and `.codex/skills/`. It skips symlinked Markdown aliases, whose
targets it already checks. Locally, unavailable lychee warns and skips.
CI installs the pinned lychee and requires `lychee --version` to pass before
`hk check --all`. Run `dhk test --step link-check` with lychee installed to test
valid and broken links, hidden files, symlinked aliases, exclusions and the unavailable-tool path.

The `skill-tests` step runs colocated skill-script tests (pytest via uv /
bats under `<skill>/tests/`) for whichever authored skills the staged files
touch; the shared `~/.hk-hooks/skill-tests.sh` warns and exits 0 when a
runner is absent, and `mise run skill-checks` runs every suite across all
tiers (private included).

The `ts-typecheck-*` steps gate first-party TS projects (skl, pin-audit,
agent-guard, opencode-plugins, bb-plugins, `.config/opencode`, `.config/hex`, pi goal / workflows /
pi-palette / agent-guard, and the small pi extensions) with
the global `tsc` (typescript 7),
glob-scoped so only staged-project changes pay the cost. The shared
`~/.hk-hooks/ts-typecheck.sh` warns and exits 0 when a project's
`node_modules` is absent (fresh/offline machines); `mise run ts-checks`
installs deps and runs typecheck + tests across all of them.

`ts-typecheck-bb-plugins` and `ts-tests-scoped` check only the bb-plugins packages
with staged files. Plugins that import them, and lockfile or catalog changes,
select nothing. [src/bb-plugins/AGENTS.md](../src/bb-plugins/AGENTS.md) lists the
checks to run by hand after a shared change.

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
warns and exits 0, same never-brick posture as `ts-typecheck.sh`. Suites run three at
a time, or `TS_TESTS_JOBS`. Each stops
after 120 seconds, or `TS_TESTS_SUITE_SECONDS`, and fails the gate;
`bash ~/.hk-hooks/ts-tests.sh --all` (what `ts-checks` calls) is the full run,
and `~/.config/zsh/tests/ts-tests.bats` pins the gate's own contract. The
discovery roots are spelled in both `hk.pkl`'s glob and the script; the
`gate-coverage` step asserts the two agree.

The `py-typecheck-*` steps are the Python analogue: `pyrefly` (`preset =
"strict"`, invoked with `-c`) gates the script dirs (`.claude/hooks`,
`.hk-hooks`, `.config/vox`, `src/memory-trace`), one glob-scoped
step per root with a per-root `pyrefly.toml` (each root its own project so
intra-package imports resolve). What is gated is decided by import
resolvability, not by directory: a file importing an uninstalled third-party
dep would be `missing-import` noise, so most skill scripts stay out. The shared `~/.hk-hooks/py-typecheck.sh` warns and
exits 0 when `pyrefly` is absent.

`gate-coverage` requires a `py-typecheck-*` step for every root with a
`pyrefly.toml` or `pyproject.toml`. The script dirs carry a `pytest.ini` with
the plugin-free strictness (`strict_markers`, `strict_config`, `strict_xfail`,
`empty_parameter_set_mark`, `filterwarnings = error`) and run from
`mise run py-checks`.

Each script dir's suite is reached by naming the dir: `py-tests-dir.sh <root>`
runs `uv run --with pytest python -m pytest` there, the same invocation `py-checks`
uses. Each flat script dir has one step wired to it. `py-tests-memory-trace`
runs the memory-trace daemon's suite. `py-tests-hk-hooks` runs the checkers' own suites
when a checker changes. `py-tests-claude-hooks` runs the agent guard suites when
a guard changes, and `py-tests-vox` runs the vox suite. `gate-coverage` fails a
tracked dir with a `pytest.ini` that no `py-tests-dir.sh` step names, unless
`UNGATED` gives a reason.

The `bats-scoped` step (pre-commit) gates the zsh bats suite
(`~/.config/zsh/tests`, 94 files) via `~/.hk-hooks/bats-tests.sh`, running only
the suites the staged files touch - a staged `*.bats` runs itself, a staged
script under `.config/zsh/functions/**` or a `src/{caffeine,memwatch,vox}` lib runs the
suite named after it plus any suite that names it. The exact
`.config/zsh/functions/nix/up`, `.config/zsh/functions/git/dotfiles` and
`.config/zsh/functions/dhk` paths each select only the suite named after them;
add genuine dependants to those routes when they appear. Suites run four at a time when
`rush` is installed, and the long `up` and `cleanup` suites also run their own
tests in parallel. `bats` absent warns and exits
0, same never-brick posture as `ts-typecheck.sh`. CI is PR-only and
commits land through the hook, so without this gate nothing runs the suite. Conventions and the meaning of the
`integration` tag: [.config/zsh/tests/AGENTS.md](../.config/zsh/tests/AGENTS.md).

**There is deliberately no dotfiles `hk` pre-push test-suite gate.** `git push` opens the connection and
fetches remote refs *before* running `pre-push` (the hook needs them on stdin),
so a whole-suite run holds that connection idle for its full duration and GitHub
closes it - the push then fails with `Connection to github.com closed by remote
host`, and `--no-verify` is the only way through. The suite is ~2min idle but
several times that under load, which is exactly when a push is likeliest to be
attempted. Run the whole suite by hand with `mise run zsh-tests`. By contrast,
the global `base-conflict-guard` config hook below inspects only brand-new remote
branches and puts a deadline on its network work.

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

## Git Base Conflict Guard

Every repo on this machine also runs one global pre-push config hook:
`~/.config/git/hooks/base-conflict-guard`, generated by
[home-shared.nix](../.config/nix/modules/home-shared.nix) and wired via
`hook.base-conflict-guard.command` + `event = "pre-push"` (git >= 2.54).

It checks brand-new remote branch pushes (`refs/heads/*`, non-deletion,
excluding the default branch itself) for merge conflicts against the latest
remote default branch before the push creates the branch. Updates to existing
remote branches, branch deletions and tag pushes return immediately with zero
network work.

Base resolution and conflict check:

1. **Base remote**: uses `upstream` when pushing to `origin`, `fork` or
   `connorads` and `remote.upstream.url` is configured; otherwise uses the pushed
   remote.
2. **Default branch**: reads `refs/remotes/<base>/HEAD`, falls back to
   `worktrunk.default-branch`, then checks `refs/remotes/<base>/{main,master,dev}`.
3. **Fresh base**: runs one fetch per push into a private
   `refs/base-conflict-guard/<pid>` ref, deleted on exit. Single-branch refspecs
   still see the latest base, `FETCH_HEAD` stays untouched and `fetch.prune` never
   drops unrelated remote-tracking refs.
4. **In-memory merge check**: runs `git merge-tree --write-tree` without touching
   the working tree or index. Exit code 1 blocks the push and lists the
   conflicting files.

The advice names the checked base commit, because `origin/main` can be stale. It
prints a `git rebase` command only when the pushed source is the current checkout.

The fetch and the merge each stop after 15 seconds and never prompt for
credentials.

The hook fails open in these cases:

- the push goes to an unconfigured URL, or no default branch resolves
- the fetch fails or times out, which prints a `conflict check skipped` line
- the histories share no ancestor, including a shallow clone cut off before it
- `merge-tree` errors or times out

Escape hatches:

```bash
ALLOW_BASE_CONFLICT=1 git push ...         # one-off bypass
git config guard.allowBaseConflict true    # per-repo opt-out
```

Verify both global config hooks with `git hooks status` (or `--json`).
