# Command reference

## Common Commands

Run `<cmd> --help` for flags and subcommands.

For local encrypted command credentials and fnox usage, see
[command credentials](credentials.md).

```bash
drs | hms | nrs        # rebuild: darwin (macOS) | home-manager (Linux) | nixos; add r (drsr...) to roll back
up                     # update everything: bump + commit mise.lock and flake.lock, brew/apt, rebuild
up -s                  # frozen rebuild; clean mise.lock required, dirty flake.lock allowed; no bumps/commit
nfu                    # nix flake update
lockfile-audit         # OSV sweep of tracked lockfiles; MAL-* blocks, CVEs report
pin-audit              # report pins/excludes to recheck and range pins the newest release outgrew
mise-npm-where [TOOL]  # installed package dir of an npm-backed mise tool (`mise which` for bins)
macup | macup-check    # install | report pending macOS updates
pedal-flash            # flash and verify the foot pedal mapping
dotfiles <git args>    # git for the dotfiles work-tree (add, status, commit...)
dhk check|fix|test     # hk checks, fixes, and the steps' own tests
git hooks status       # which hooks a repo declares vs what actually fires
mise run ts-checks     # typecheck + test all first-party TS
mise run py-checks     # lint + typecheck + test all first-party Python
mise run skill-checks  # colocated skill-script tests, all tiers
mise run zsh-tests     # the whole bats suite
prose [path...]        # lint markdown and code comments against the house rules, in any repo
telemetry-bb-sync      # apply Nix telemetry defaults to BB's global environment
bb-deploy <sub>         # Mini BB deployment: prepare, adopt, activate, status
ccp [-y] [<name>]      # launch Claude Code on an account (bare = picker); --mcp <bundle> adds MCP
claude-usage --all     # refresh usage for every Claude account
mcpz                   # MCP bundles: list, show, render, run per agent
agent <sub>            # live agent panes: ls, state, wait, prompt, name, pick, goto, hibernate, thaw, recover, auto, pin
atp                    # teleport a live Claude/Codex session to another host
handoff                # translate a session between Claude Code and Codex
shotpath [host]        # save or upload the clipboard image, copy its path
vox                    # record mic + system audio; `vox stop` transcribes locally
vox grab [5m]          # the live call so far, while recording (prefix + Alt+y copies it)
ts | tsp               # Tailscale wrapper | serve/funnel ports (see Tailscale)
svc <sub>              # agent services: ls, up, down, restart, ui
wt-add <branch>        # new worktree under ~/.trees, set up, print path (agent-callable)
wta <branch>           # wt-add + cd (human)
wt-status | wti        # worktree status; wti = --all
wt-publish             # push the worktree branch, optionally open a PR
wt-finish --mode local|pr  # merge locally and remove, or push and open a PR
wt-clean | wtc         # reap worktrees whose PR merged, and their branches
wt-remove [path]       # remove one managed worktree
wtu | wts              # worktree TUI | fzf switch
wt-prune | wt-repair   # fix stale or moved worktree metadata
gh-attach [-R repo] [--md] <file>...  # upload images/videos to GitHub user-attachments (`gh attach`)
ghcl [owner]           # fzf clone from GitHub
ghcl-org <org>         # bulk-clone or re-sync an org into cwd
ghfzf [pr|issue|run]   # fzf triage for PRs, issues and Actions runs
lazydocker             # container TUI
```

`agent recover on <target>` enables eight-hour Codex task recovery.
`agent recover status [<target>]` reports workers; `agent recover off <target>`
cancels pending recovery. See [task recovery](../src/codex-recover/README.md).

### ccp account config inheritance

`CLAUDE_CONFIG_DIR` fully relocates the user scope, so a `ccp` account would
otherwise read none of the shared `~/.claude` config. Each launch (resurrect
restore and BB [Agent Switcher](../src/bb-plugins/claude-profiles/README.md#design)
threads too) runs [`claude-profile-materialise`](../.config/zsh/functions/claude-profile-materialise),
which merges the shared `settings.json` (statusline, hooks, env, permissions)
over the profile's own - base winning, `model` stripped - and symlinks
`CLAUDE.md` at the shared memory. It also symlinks each shared skill (except
`synced`) and `commands` into the profile, but never over a real directory the
profile owns. So isolated accounts inherit the shared user config while keeping
their own auth/session, synced skills and per-account `model`/`theme`.
`settings.local.json` (the local permissions/sandbox scope) stays per-account.

### GitHub CLI auth

The desktop uses normal `gh auth` keyring auth. Remote agent hosts hold a
fine-grained PAT with Contents, Issues, Pull requests and Actions write and no
Administration, Workflows or Secrets, so agents cannot delete repos or change
rulesets. [repo-guard](https://github.com/connorads/repo-guard) keeps a ruleset
blocking force pushes and branch deletion on every repo.

### Agent command history (atuin)

No agent hook records shell commands. Claude Code, Codex and pi have no atuin
capture entry, so agent commands never reach `history.db` or the agent DB.
[`atuin-agent`](../.config/zsh/functions/agents/atuin-agent) is `atuin` with
`ATUIN_DB_PATH` and `ATUIN_RECORD_STORE_PATH` pointed at
`~/.local/share/atuin/agents.db` (records in `agents-records.db`). Use it to
query rows that earlier capture wrote:

```bash
atuin-agent search --author '$all-agent' -- 'wt-'    # what agents ran
atuin-agent search --author claude-code --format '{intent} | {command}' -- ''  # Bash description lands as intent
```

Do not run `atuin hook install <agent>`. It rewrites the whole agent config and
writes plain `atuin hook ...` commands, which log to `history.db`.

## Tracked Files

To list all tracked dotfiles:

```bash
dotfiles ls-files
```
