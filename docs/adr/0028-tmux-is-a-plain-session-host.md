# tmux is a plain session host

BB is the primary surface for coding agents. tmux keeps only a modest
[`tmux.conf`](../../.config/tmux/tmux.conf) - prefix, mouse, vi copy mode, one
status row, splits and pane navigation - plus the
[`tma`](../../.config/zsh/functions/tmux/tma) attach-or-create helper. Sessions
outlive a detach or a dropped SSH connection; they do not survive a reboot.

No agent writes state into tmux. Claude Code, Codex, pi and opencode carry no
tmux hooks; `.claude/settings.json` and `.codex/hooks.json` keep only the
agent-guard, telegram and hk hooks.

## Context

Agents run as BB threads, and BB shows each thread's state, keeps its
transcript and resumes it after a restart. A tmux layer that duplicates this
costs about 45,000 lines across 290 files:

- a state-dot layer fed by hooks in four agent CLIs, an `agent` CLI and a journal
- pane hibernation, teleport, codex-recover and claude-session-adopt
- tmux-resurrect and continuum, a launchd save job, save strategies and restore
  tooling
- three local render patches rebuilt on every tmux bump
- tmux-only hk lints and about 60 bats suites
- `handoff` and `xreview`, which move work between tmux panes

Every change to an agent CLI's hook format, or to tmux itself, has to keep all
of this green. None of it is on the path the work takes.

Three subsystems that grew inside `.config/tmux/scripts` still matter:
caffeine (lid-mode keep-awake), memwatch and vox. Their libs have their own
bats suites and no reader outside these dotfiles, so under
[0006](0006-source-in-src-config-in-config.md) they live in
[`src/caffeine`](../../src/caffeine/README.md),
[`src/memwatch`](../../src/memwatch/README.md) and
[`src/vox`](../../src/vox/README.md). The root memory-trace daemon lives in
[`src/memory-trace`](../../src/memory-trace/memory_trace.py). The BB caffeine,
machine-health and vox-recorder plugins are their surfaces.

## Decision

- tmux is a plain persistent-session host. Every bind carries a `-N` note, so
  `prefix ?` is the cheatsheet.
- No tmux plugins, no render patches, no resurrect. nixpkgs' tmux is used as
  built.
- The surviving shared libs are POSIX `sh`, and launchd runs
  `caffeine-reconcile.sh` with nix's bash. No script needs the bash 5 re-exec
  preamble.
- `cleanup` treats unarchived BB threads in `bb.db` as the live agents whose
  worktrees it must not touch. It fails closed when `bb.db` is unreadable.
- With `src/handoff` gone no tracked dir is a Python project with a
  `pyproject.toml`, so the project-level Python test gate is deleted. A
  `pyproject.toml` root needs a `py-typecheck-*` step, and a `pytest.ini` dir
  needs a `py-tests-dir` step; `gate-coverage` enforces both.

## Alternatives considered

- **Keep the dots and resurrect for occasional tmux use.** The hooks fire on
  every agent event in every CLI whether or not tmux is open, and resurrect needs
  its launchd job and strategies kept current. Occasional use does not pay for
  constant upkeep.
- **Keep the agent hooks, drop only the tmux UI.** The hooks write tmux options
  and a journal that only the tmux UI reads. Without the UI they are dead code
  that still runs on every tool call.
- **Keep resurrect for reboot survival.** tmux now hosts shells, not agents.
  BB resumes agent threads itself, and a shell is cheap to reopen.
- **Leave the caffeine, mem and vox libs in `.config/tmux/scripts`.** No tool
  outside these dotfiles reads that path, so 0006 puts them in `src/`. Leaving
  them would keep a tmux directory alive for code tmux no longer calls.
- **Keep the Python project gate dormant.** An hk step whose glob matches
  nothing passes silently, and an empty root list risks matching every file.
  A gate with nothing to gate is a trap, not a safeguard.

## Consequences

- A tmux server restart loses its sessions. `tma` or remobi reattach to
  whatever is still running.
- Agent state, hibernation and session moves are BB's job. The BB
  machine-health plugin hibernates an idle thread on request.
- The `tmux-` prefix stays on runtime names the libs share with BB plugins:
  `~/.cache/tmux-caffeinate.pid`, `tmux-caffeine.log`, `tmux-vox.state`,
  `tmux-vox.seen` and the `dev.connorads.tmux-caffeine-reconcile` launchd label.
  Renaming them is a stored-data change with no benefit.
- Supersedes [0001](0001-tmux-scripts-re-exec-under-bash-5.md),
  [0009](0009-hibernate-agent-panes-through-lifecycle-adapters.md),
  [0015](0015-claude-session-capture-reads-the-pid-marker.md) and
  [0017](0017-agent-hibernation-is-manual-only.md).
