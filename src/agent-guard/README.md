# agent-guard

One policy core for the PreToolUse guards of Claude Code, Codex, Antigravity, OpenCode, Pi and Grok CLI.
It is erasable TypeScript with only `node:` built-ins, so the same files run in Bun and in Node 24 without a build step.

| Host | Entry | Who answers an ask |
| --- | --- | --- |
| Claude Code | `agent-guard claude` | The user, through native ask JSON. In `bypassPermissions` under BB, only when `bb plugin config provider-claude-code` reports `fullAccessApprovalsEnabled`; otherwise nobody |
| Codex | `agent-guard codex` | Codex prompts through `~/.codex/rules/ask.rules`. Under BB (`BB_THREAD_ID`, `BB_SERVER_URL` or `BB_HOST_DAEMON_PORT` set) its automatic reviewer answers, so only tier 2 passes; nobody in `bypassPermissions` |
| Antigravity | `agent-guard antigravity` | The user through `{"decision":"force_ask"}`, when a `ps` walk of the hook's nearest five ancestors finds `agy` started without `--dangerously-skip-permissions`, `--print` or `-p`. Nobody under BB, whose ACP full mode auto-approves `force_ask` |
| Grok CLI | `agent-guard grok` | The user through `{"decision":"ask"}`; nobody in `bypassPermissions` |
| OpenCode | `evaluateOpenCode()` in-process | The user (`promptSignal` option, default `human`). The `security-policy` plugin passes `none` in an ACP session unless `OPENCODE_PERMISSION` sets `bash` to `ask`, because BB's `full` mode auto-approves |
| Pi | `piDecision()` / `evaluatePi()` in-process | The user through `ctx.ui.confirm` when a UI is attached (`promptSignal`); `evaluatePi` has nobody and blocks |

`agent-guard eval` takes `{"kind":"shell","command":...}` or `{"kind":"path","path":...}`, with optional `agent`, `own` and `cwd`, and replies `{"decision","policy","reason"}`.

## Policies

| Policy | Decision | Bypass |
| --- | --- | --- |
| `secret_path` (shell command) | ask, tier 3 | none |
| `secret_path` (file tool, `gh auth token`, `gh auth status --show-token`) | deny | none |
| `destructive` (force push including `--force-with-lease`, recursive force `rm`) | deny | none |
| `approval_bypass` (`bb thread interactions approve`/`grant`/`respond`, raw HTTP writes to `/api/v1/threads/*/interactions/*`) | deny | none |
| `aws_bypass` (`granted`, `assume`/`assumego` including `. assume`/`source assume`, `aws sso login`/`logout`, `aws configure`, `bb plugin rpc [call] aws setChoice`/`signIn`, raw HTTP writes to `/api/v1/plugins/aws/rpc/setChoice`/`signIn`; explicit help/version, ordinary AWS API calls and read-only `state`/`thread` RPCs pass) | deny | none |
| `whatsapp_bypass` (`bb plugin rpc [call] whatsapp` mutating/privileged RPCs and raw HTTP writes to `/api/v1/plugins/whatsapp/rpc/*`: `unlockChats`, `mintGrant`, `revokeGrant`, `openDraft`, `saveDraft`, `listDrafts`, `openWhatsAppApp`, `listAllGrants`, `revokeGrantById`; explicit `--help`/`-h`, `list`, `inspect` and read-only `gatewayHealth`/`threadState` RPCs pass) | deny | none |
| `cua_automation` (`cua-driver` live GUI calls, `test`, `permissions grant`/`vnc`, `mcp`, `serve`, `revoke`; `cua-driver stop` hard-denies with no bypass; read-only introspection, `call get_guide` and `call end_session` pass) | deny | `CUA_OK=1` (none for `cua-driver stop`) |
| `debugger_attach` (`lldb`, `rust-lldb`, `debugserver`, directly or through `xcrun`; a lone help, version or `-P` flag and `xcrun --find` pass) | deny | `DEBUGGER_OK=1` |
| `git_add_sweep` (`add -A`, `--all`, `.`) | deny | none |
| `git_hook_bypass` (`--no-verify`, `-n` on commit, `HK`/`HUSKY`/`LEFTHOOK`/`SKIP` hook-skip env, `core.hooksPath` flag/env/config mutation, `commit-tree`) | deny | none |
| `git_stale_base` (`git checkout -b`/`-B`, `git switch -c`/`-C`, `git branch <name>`, `git worktree add` when it creates a branch; from local `main`/`master`/`dev`/`worktrunk.default-branch` in a repo with remotes, unless the start-point is a remote ref or another commit, or the same command first updated the local branch; see [Stale bases](#stale-bases)) | deny | `STALE_BASE_OK=1` |
| `worktree_wipe` (`reset --hard`/`--merge`, `clean -f`/`-x`, tree-wide `checkout`/`restore`, `stash drop`/`clear`; `dotfiles clean -f`/`-x` hard-denies) | ask, tier 2 | `WIPE_OK=1` (none for `dotfiles clean`) |
| `github_pr_draft` (`gh pr create`/`new` without `--draft`/`-d`/`--web`/`--dry-run`, `gh stack submit --open`, `gh alias set` that expands to `pr create`/`new` or `stack submit`; `gh pr ready` passes) | deny | `READY_PR_OK=1` |
| `github_mutation` (explicit write) | deny | `MUTATE_OK=1` |
| `github_mutation` (implicit POST) | deny with retry guidance | none |
| `github_merge` (`gh pr merge`, `gh stack merge`) | ask, tier 3 | none |
| `github_merge`, `github_protection` (`bb pull-request merge`, `bb plugin rpc [call] bb--github-pr-status merge`, raw HTTP writes to `/api/v1/plugins/bb--github-pr-status/rpc/merge`, REST paths through `gh api` or a raw HTTP client unless a plain GET; GraphQL merge, auto-merge, enqueue, branch-protection and ruleset mutations; `gh alias set`/`import` that could hide `merge` or `api`, or that expands to only `pr` or `stack`) | deny | none |
| `exposure` (`gh repo edit`, `cloudflared tunnel --url`) | ask, tier 3 | none |
| `prefer_pnpm` | deny | `NPM_OK=1` |
| `bb_workflow_file` (`bb workflows validate`/`run --file` outside the workspace, such as `$BB_THREAD_STORAGE` or `/tmp`) | deny | `BB_WORKFLOW_FILE_OK=1` |
| `supply_chain_bypass` | ask, tier 3 | none |
| `email_egress` (Claude, Codex, Grok) | deny | `EMAIL_OK=1` on shell calls only |
| `self_attribution` (Claude/Anthropic `Co-Authored-By` in commits, `Generated with Claude` / `Claude Code` footers in `gh pr`/`issue` writes) | deny | none |
| `policy_input` (unreadable call, nesting over 8 levels, branch creation after too many conditional steps to follow) | deny | none |

Precedence is deny > ask > pass across every segment and rule.
Among denials, one with no bypass wins, so the agent first sees the reason it cannot route around.
Among asks, tier 3 beats tier 2.

After every guard passes on a Claude Bash call, the adapter auto-allows local-only `curl` (excluding BB `/api/v1/threads/*/interactions` and `/api/v1/plugins/*/rpc` paths).

## Approval tiers

Tier 1 is a deny: no prompt and no self-typeable bypass.
Tier 3 needs a human approver.
Tier 2 also accepts an automatic reviewer, such as Codex's guardian under BB.

`resolveAsk()` keeps an ask only when both conditions hold:

1. The command runs alone: no `;`, `&&`, `||`, `|`, `&`, newline, subshell, substitution, redirect, heredoc or nested command (`bash -c`, `eval`, `find -exec`, `xargs`). The prompt then shows exactly what runs.
2. The host's prompt reaches an approver the tier accepts.

Otherwise the ask becomes a denial that tells the agent to ask the user in chat.

Codex hooks cannot ask. When an ask survives, the command is a plain one that a `prefix_rule` in `~/.codex/rules/ask.rules` matches, and the live file matches the table, the hook stays silent and Codex prompts.
Any other ask denies with the canonical form to use.
`renderCodexAskRules()` in `src/codex-rules.ts` writes that file. Both a unit test and `secret-path-parity` check that the tracked file matches the table, and `codex execpolicy check` agrees with `matchesCodexPromptPrefix()`.

## Shell model

`src/shell.ts` lexes typed tokens, so a quoted `;` stays a literal word.
It splits commands on `;`, `&&`, `||`, `|`, `&`, newlines and parentheses.
It separates `<` and `>` from words, so `cat<file` exposes the path.
An unquoted `#` at a word boundary starts a comment that runs to the end of the line.
It strips env prefixes and wrappers (`sudo`, `env`, `command`, `nice`, `timeout`, `exec`, shell keywords) and reads `/bin/rm` as `rm`.
These run as nested commands: `bash -c`, `eval`, `env -S`, `su -c`, `find -exec`, `xargs`, `$(...)`, backticks, `<(...)`, and a heredoc, here-string or literal `echo`/`printf` output fed to a shell.

Heredoc bodies are opaque data, so a commit or PR body that mentions `rm -rf` passes.
A git/dotfiles commit segment skips the textual rules, so its message can mention guarded paths and flags.
The exemption covers that segment only: substitutions inside the message and later commands are still checked, and so is a `-F` file that names a secret path.

When a quote or substitution never closes, a real shell refuses the command.
The lexer then closes it at end of input and also runs raw-text scans for secret paths, `gh` writes and `=`-glued supply-chain flags.

## Stale bases

`git_stale_base` depends on what ran earlier, so `src/stale-base.ts` walks the control-flow tree from `src/shell-tree.ts`.
It follows every path the shell could take and denies when any of them creates a branch from a stale base.

A fetch updates remote refs and leaves local `main` where it was.
These commands update the local branch, and count only where they must have succeeded:

- `git pull`
- `git fetch origin main:main`
- `git merge`, `git rebase` or `git reset` onto the branch's remote ref

`git pull && git switch -c x` passes.
`git pull; git switch -c x`, `git pull | tail && ...` and `git pull || ...` deny.

The walk tracks `cd`, `-C`, `env -C`, `sudo -D`, `$PWD`, `$HOME`, subshells, functions and HEAD moves in each worktree.
It assumes an ignored `cd` succeeded.
A directory or branch held in any other variable is unknown, and an unknown directory passes.

`src/git-repo.ts` reads HEAD, config and refs directly, without starting git.
It opens only regular files up to 1 MiB, and never a path on the secret list.

## Live configuration

The secret list is `filesystem.denyRead` from `~/.config/srt/base.json` (override with `AGENT_GUARD_SRT_CONFIG`).
The index is cached against the file's mtime, size and inode, so long-lived OpenCode and Pi processes see edits on their next call.
A missing, unreadable, malformed or empty config falls back to `FALLBACK_SECRET_PATHS`.
A test checks that this list matches the live `denyRead` list.

Email egress reads `oauthAccount.emailAddress` from `~/.claude.json` and `~/.claude-profiles/*/*/.claude.json`.
Directory and file identity drive the cache, so new, changed and removed profiles take effect on the next call.
A config that fails to parse keeps its last known address and is read again on the next call.
Configs are read only when the tool input spells `@` in a form the check decodes: `@`, `%40`, `\x40`, `\u0040`, `\100`, `&#64;`, `&#x40;` or `&commat;`.

## CLI

`bin/agent-guard` resolves a direct `bun` and never a mise shim, which adds about 26 ms.
It checks the Nix per-user profile, then `~/.nix-profile`, then the newest mise install, then `bun` on `PATH`.
With no `bun`, it fails closed in the host's deny shape.

Stdin is capped at 4 MiB.
Oversize, unreadable or malformed input is denied in the host's shape.

Measured on Apple silicon (20-run median after warm-up, Claude contract):

| Invocation | Median |
| --- | --- |
| `bin/agent-guard claude` (macOS `/bin/sh`) | 11.8 ms |
| `/bin/dash bin/agent-guard claude` | 10.2 ms |
| `bun src/cli.ts claude` | 8.6 ms |

The wrapper's extra 3 ms is `/bin/sh` startup on macOS.

## Checks

```bash
pnpm test        # bun test, then node --test, on the same files
pnpm typecheck   # tsc 7, strict, erasableSyntaxOnly
```

`fixtures/policy-cases.json` is the shared corpus.
It holds cases from the Python hook suites, the C spike and the shell-model regressions.
Fixtures run with a synthetic home (`/home/fixture`) and the embedded secret list.
