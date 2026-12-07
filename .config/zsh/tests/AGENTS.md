# AGENTS.md - zsh BATS tests

Tests for shell functions (`../functions/**`), tmux scripts (`../../tmux/scripts/**`) and the shared shell libraries in `~/src/{caffeine,memwatch,vox}`.

## Running

```bash
mise run zsh-tests        # full parallel suite (-j, across files)
mise run zsh-tests-fast   # non-integration tests, also -j (--filter-tags '!integration')
bats .config/zsh/tests/<file>.bats   # one file - use this for scoped changes
bats --timing <file>.bats            # per-test durations (profiling)
```

**Timing.** Both suites take ~2min wall-clock, so an agent's default 2min command
timeout blows on them - run with a raised timeout or in the background, and use a single
file (or `--filter-tags`) for scoped iteration. `-j` roughly halves the fast suite
(serial ~230s, parallel ~122s) but no further because `--no-parallelize-within-files`
serialises each file's own tests: ~7 CPU-bound files dominate the critical path
(`status-right` ~31s, `up` ~22s, `cleanup` ~21s, `shotpath`+`shotpath-copy` ~28s,
`killport-pclose` ~13s, `mem-lib` ~11s, measured serially). Cutting real waits in those,
or opting the non-tmux ones into within-file parallelism, is the only lever left; adding
cores or `-j` is not. Beware measuring per-test cost with `-T` under `-j` - contention
inflates each figure several-fold; time files individually for true cost.

Conventions: isolate `$HOME`/`$PATH` via `setup_test_home` (`test_helper.bash`); assert
observable behaviour (args, exit status, stdout, fs/option effects) not internals; prefer
real infrastructure or fakes over mocks. The wider testing rules live in `~/CLAUDE.md`.

## Waiting: poll for a signal, never sleep for a duration

`test_helper.bash` exports **`wait_until`**, and asynchronous waits go through it:

```sh
wait_until -t 5 '[ -s "$pidfile" ]'                 # budget 5s, default interval 0.05
wait_until -d 'cat "$log"' 'grep -q ready "$log"'   # -d names what WAS observed on timeout
```

The predicate is a shell command string re-evaluated every poll, so **single-quote
it** - in double quotes a `$(...)` is expanded once at the call site and the poll
then re-tests that one frozen value until it times out.

A fixed `sleep` tuned on an idle machine is not a wait, it is a guess about
someone else's scheduling. Under `-j` the fork/exec chains behind a render or a
tmux round-trip inflate several-fold and the guess loses; the answer is never a
bigger number, because the number is also paid in full on every run where the
work took 10ms. A poll is both faster in the common case and stable in the bad
one. Three shapes to recognise:

- **Gate** - asserting state has *not* changed yet, relying on the racing work
  being slow. No timeout fixes this: the assertion *depends* on losing the race.
  Use a gate file the test owns and the fake blocks on, so the window is held
  open rather than hoped for (`shotpath-copy.bats` is the reference).
- **Handshake** - signalling a background process after a blind sleep. If startup
  overruns, the signal is missed *forever* (tmux never replays `%output` to a
  client that was not yet attached). Poll for an observable readiness signal
  first - `#{client_control_mode}` for control-mode clients.
- **Budget** - a sleep before asserting state *has* changed. Only ever a bigger
  guess; `wait_until` is the whole fix.

`BATS_TEST_RETRIES` is deliberately not used. Re-running until green hides the
defect and ships it. Bounded polling is the opposite: it waits on a genuinely
asynchronous result and still fails if it never arrives. `BATS_TEST_TIMEOUT` *is*
a hang backstop rather than a synchronisation budget.

### The rule is enforced, not remembered

The `bats-lint` hk step runs three `ast-grep` rules (`~/.hk-hooks/bats-lint/`) over
this directory:

- **`no-hard-wait`** blocks a fixed `sleep`. It does not flag a sleep in a loop
  body (a poll's own interval), a backgrounded `sleep 100 &` (a keep-alive that
  delays nothing), or a sleep inside a backgrounded subshell (a fixture producing
  the condition under test). Where none of those apply and there is genuinely no
  observable - a tmux overlay draw, a popup teardown, fzf keystroke pacing - waive
  it one line at a time and say why:

  ```sh
  # ast-grep-ignore: no-hard-wait - display-panes' own -d 200 overlay has no completion event
  sleep 0.5
  ```

- **`no-embedded-script`** blocks multi-line shell inside a quoted string
  (`run bash -c '…'`). Such a blob is a string to every AST tool, so it hides
  sleeps from the rule above, and it is how plain `bash` - Apple's 3.2 - slips
  past the `$BASH5` contract. Lift the body into a helper function and `run <fn>`
  it, remembering that `run` disables errexit, so a `set -e` the blob leaned on
  becomes explicit `|| return 1` per step.

- **`no-orphan-socket`** blocks a bare `kill-server`, which stops the server but
  leaves its socket file behind - see the tmux section above. Call
  `stop_private_server` instead. It looks for `kill-server` as an argument
  *word*, so naming it in a test title or a `grep` is not a match, and it is
  scoped to `*.bats` so `test_helper.bash` can hold the one real call. The two
  shapes that waive it, one line at a time and with a reason, are a mid-test
  kill that *simulates* the server dying (`agent-sweep.bats`) and a suite whose
  socket sits in a private `TMUX_TMPDIR` it removes wholesale.

`bats-lint.bats` gates the rules themselves: the real tree is clean today, and
each rule demonstrably fires. Static analysis cannot see a *semantic* race - an
assertion placed before its own `wait` needs no `sleep` at all - so
`mise run zsh-tests-stress` runs the real gate repeatedly and reports anything
short of 100% stable. The decision and what lost:
[`docs/adr/0004`](../../../docs/adr/0004-bats-hard-wait-lint.md).

## What runs the suite

One hk gate, driving `~/.hk-hooks/bats-tests.sh`:

- **At commit** (`bats-scoped`, pre-commit): only the suites the staged files touch. A
  staged `*.bats` runs itself; a staged script under `../functions/**` or
  `../../tmux/scripts/**` runs the suite named after it, plus any suite that names it.
  The exact `../functions/nix/up` path selects only `up.bats`; add genuine
  dependants to that route when they appear.

`bats` absent warns and passes, so the gate never bricks a commit it can't evaluate.
CI (`.github/workflows/check.yml`) is PR-only and commits land through the hook, so
before this gate existed nothing ran the suite at all - four suites rotted with zero
signal, one of them never having passed since it was written.

**No pre-push gate, deliberately.** `git push` dials the remote and fetches refs
*before* `pre-push` runs, so a whole-suite run holds that connection idle until GitHub
closes it and the push fails outright. The whole suite is a manual `mise run zsh-tests`.

## The `integration` tag means slow or environment-coupled

Not "touches anything real". Tagging is what excludes a file from `zsh-tests-fast`, i.e.
from the inner loop, so the bar is cost, not purity: a suite that starts a bare tmux
server or reads a tracked file with `jq` runs in ~1s and belongs in the fast set. Reserve
the tag for suites that spend real wall-clock (sleeps, retry loops, `script(1)` TTY runs)
or depend on machine state a bare server can't stand in for. A suite that skips cleanly
when its dependency is missing is not thereby `integration`.

## The `setup_test_home` PATH contract

`setup_test_home` builds `$PATH` explicitly, in this order, keeping only dirs that
exist and dropping duplicates:

1. `$TEST_BIN` - the stub dir, so `write_stub` always wins.
2. The native host dirs: `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`.
3. Whichever nix profile bin dirs exist (`_nix_profile_bins` in `test_helper.bash`).

**Native-first is deliberate.** It mirrors production: in the tmux server's `PATH`,
`/bin` precedes the nix profiles. So a test sees the same Apple `bash`, `jq` and
`touch` the scripts see, and a macOS-only portability bug (GNU-only `touch -d`, a
duplicated `jq` flag) fails here rather than only in production. It is safe because
the tmux entry points re-exec themselves under bash >= 5 - see the interpreter
contract in [`../../tmux/AGENTS.md`](../../tmux/AGENTS.md).

Do not derive `$PATH` from where some tool happens to live (the old
`dirname $(command -v zsh)`): that made the set of visible tools depend on the
caller's environment.

### `$BASH5`

`test_helper.bash` exports **`BASH5`**, an absolute path to an interpreter that is
bash >= 5. Discovery walks the same candidate list, in the same order, as the
re-exec preamble the tmux scripts carry, falling back to the ambient `bash` on
hosts where that is already 5.x (Linux).

**A test that invokes bash directly must use `"$BASH5"`, never plain `bash` or
`command -v bash`** - on macOS those are Apple's 3.2, which cannot run the scripts'
`mapfile` / `declare -A`, so the test would exercise an interpreter production never
picks. Keeping the two candidate lists aligned is the point; if they drift, a test
can pass under a bash the scripts would never land on.

The one case that wants the *old* bash on purpose is the re-exec regression test in
`tmux-resurrect-post-save.bats`, which drives `/bin/bash` deliberately (and skips
when `/bin/bash` is already >= 5) to prove a re-exec'd parent does not suppress its
child's own re-exec.

## Answering a prompt: `run_on_pty`, never `script(1)`

`test_helper.bash` exports **`run_on_pty ANSWER CMD...`** - the only sanctioned way
to drive a command that reads a keystroke from a tty. It runs CMD on a pty the
driver owns, types ANSWER, and `run`s it, so `$status` is CMD's own exit status:

```sh
run_on_pty y zsh --no-rcs "$SOME_FN" --some-flag   # then assert $status / $output
```

**`script(1)` cannot do this, and neither of its failures says so.** Handed a FIFO
on stdin - the spelling that looks right - BSD `script` calls `tcgetattr` on its
own stdin and aborts with `tcgetattr/ioctl: Operation not supported on socket`,
so the child never runs - and it does so whenever bats is not itself on a terminal
(an agent's shell, CI), which is why `attach_pty_client` is a Python pty driver
rather than `script`: under `script`, every suite needing a client silently
skipped there.
Handed a heredoc it starts, but the pty reaches EOF before the child's `read`, so
the prompt sees `^D`, the answer parses as empty, and **every answer reads as
"no"**. An abort test then passes for entirely the wrong reason while its proceed
twin fails - `ghcl-org.bats` hit exactly that, and the passing half was passing
vacuously. `script`'s exit status is not reliably the child's either, so a
`script`-based test has to round-trip the code through a file.

**`run_in_tty` is the helper that looks right for this and is not.** It exists
only to give a command a tty so output gated on one (colour, an interactive
warning) can be asserted; it cannot answer a prompt. Its two callers
(`agent-streams.bats`, `cleanup.bats`) assert colour and dry-run output and never
prompt, which is why nothing broke before `ghcl-org.bats` tried.

The helper is cheap and does **not** earn the `integration` tag: the two pty tests
in `ghcl-org.bats` cost ~650ms and ~320ms, and that file is untagged. The tag's
mention of "`script(1)` TTY runs" as a qualifying cost is about suites that spend
real wall-clock in one, not about touching a pty at all.

The general rule, and the pty mechanics behind it, live in the `testing` skill
(`references/shell-testing.md`, `## Driving a TTY in tests`); the helper here is
that rule's instance.

## tmux tests: bare servers (`-f /dev/null`), never the real config

Tests that need a real tmux server (`agent-state`, `agent-sweep`, `*-agent-hooks`,
`*-agent-plugin`, `*-agent-extension`, `agent-popup`, `agent-glyphs`, `tmux-agent-tabs`)
start a throwaway private server on a unique socket and **must pass `-f /dev/null`** so it
loads no real config:

```sh
SOCK="<name>_${BATS_TEST_NUMBER}_$$"
"$TMUX_BIN" -L "$SOCK" -f /dev/null new-session -d -s s -x 80 -y 24
tx() { "$TMUX_BIN" -L "$SOCK" "$@"; }   # later commands; -f only matters at server start

teardown() { stop_private_server; }     # kills the server AND unlinks the socket
```

Two reasons for `-f /dev/null`:

- **Correctness (the real one).** `../../tmux/tmux.conf` registers focus hooks
  (`set-hook -ga after-select-pane` / `session-window-changed`) that fire
  `agent-state.sh seen` as a side-effect. Tests do `split-window` / `new-window` /
  `select-pane`, so with the real config loaded those hooks can mutate the very
  `@agent_state` a test then asserts on - hidden, ordering-dependent flakiness. A bare
  server has no such hooks: the test's own explicit calls are the only thing that writes
  state.
- **Speed.** Parsing the full interactive config costs ~2.8s per server *start*. With one
  server per test that dominated wall-clock: `agent-state.bats` was ~88s, now ~2.8s (~31x).
  It is the suite's single biggest cost, not the visible `sleep`s.

This is safe because these scripts read only the `@agent_state` option they manage
themselves plus runtime values (`#{pane_id}`, `#{session_name}`, ...) - nothing the config
sets. The earlier `agent-popup.bats` / `agent-glyphs.bats` already did this; the rest were
brought into line.

**Deliberate exception:** `tmux-render-smoke.bats` loads the REAL config on its private
socket - its purpose is to drive the actual `tmux.conf` + local nix render patches through
the tty redraw path. It pays the config parse once via a shared `setup_file` server and
silences the config's journal side-effects with `AGENT_JOURNAL_DISABLE=1`; see its header
comment before copying the pattern.

### The teardown is half the pattern, not an afterthought

tmux does not unlink the socket file when the server exits, so a teardown that only ran
`kill-server` left one file behind per *test execution* - `/private/tmp/tmux-501` reached
15k entries that way, on the clean path, with no interrupted run involved.
`stop_private_server` (`test_helper.bash`) does both, taking `$TMUX_BIN`/`$SOCK` as its
implicit contract the same way `attach_pty_client` does. The `no-orphan-socket` rule
below keeps a bare `kill-server` out of `*.bats`, so the next suite cannot copy the gap.

`tmux -S <path>` under `$BATS_TEST_TMPDIR` is not an alternative: the ~104-char `AF_UNIX`
`sun_path` limit is blown by a macOS bats tmpdir path. Keep `-L`, unlink in teardown. A
suite that instead points `TMUX_TMPDIR` at a short private dir (`resurrect-keepalive`,
`tmux-resurrect-sessions`) owns that whole directory, and removes it in teardown.

### The discipline

- **A test sets/sources every tmux option its script-under-test depends on, explicitly.**
  Never rely on the dev's interactive `tmux.conf` being loaded. Tests run against tmux
  defaults. If a test genuinely needs config lines, extract just those onto the bare server
  - see `tmux-agent-tabs.bats`, which `grep`s the `@agent_dotfmt` mapping and the seen hooks
  out of the real `tmux.conf` into a curated `agent.conf` and `source-file`s only that. This
  keeps it testing the real wiring while staying isolated from everything else.
- **Assert via stable IDs, not indices.** Use `#{pane_id}` / `#{window_id}` (the `%N`/`@N`
  unique IDs), never `#{pane_index}` / `#{window_index}`, so `base-index` / `pane-base-index`
  config can never change a result.

## See also

- `../../tmux/AGENTS.md` - tmux rules and the index of subsystem docs under `../../tmux/docs/`.
- `~/CLAUDE.md` (project) and `~/.claude/CLAUDE.md` (Testing/Verification) - global rules.
