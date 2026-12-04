# agent-guard

One policy core for the PreToolUse guards of Claude Code, Codex, Antigravity, OpenCode, Pi and Grok CLI.
It is erasable TypeScript with only `node:` built-ins, so the same files run in Bun and in Node 24 without a build step.

| Host | Entry | Ask support |
| --- | --- | --- |
| Claude Code | `agent-guard claude` | Native ask JSON |
| Codex | `agent-guard codex` | None: ask becomes exit 2 with approval guidance |
| Antigravity | `agent-guard antigravity` | None under ACP full mode: ask becomes `{"decision":"deny"}` with approval guidance |
| Grok CLI | `agent-guard grok` | Native `{"decision":"ask"}` (fails closed to exit 2 in `bypassPermissions`) |
| OpenCode | `evaluateOpenCode()` in-process | Native effect |
| Pi | `piDecision()` / `evaluatePi()` in-process | Interactive confirmation (`ctx.ui.confirm`); blocks headless |

`agent-guard eval` takes `{"kind":"shell","command":...}` or `{"kind":"path","path":...}`, with optional `agent` and `own`, and replies `{"decision","policy","reason"}`.

## Policies

| Policy | Decision | Bypass |
| --- | --- | --- |
| `secret_path` | deny | `SECRETS_OK=1` on the shell segment; none for file tools |
| `destructive` (force push, recursive force `rm`) | deny | none |
| `git_add_sweep` (`add -A`, `--all`, `.`) | deny | none |
| `git_hook_bypass` (`--no-verify`, `-n` on commit, `HK`/`HUSKY` skip env, `core.hooksPath` write, `commit-tree`) | deny | none |
| `worktree_wipe` (`reset --hard`/`--merge`, `clean -f`/`-x`, tree-wide `checkout`/`restore`, `stash drop`/`clear`; `dotfiles clean -f`/`-x` hard-denies) | ask | `WIPE_OK=1` (none for `dotfiles clean`) |
| `github_mutation` (explicit write) | deny | `MUTATE_OK=1` |
| `github_mutation` (implicit POST) | deny with retry guidance | none |
| `github_merge`, `github_protection` | deny | none |
| `prefer_pnpm` | deny | `NPM_OK=1` |
| `supply_chain_bypass` | ask | confirmation |
| `email_egress` (Claude, Codex) | deny | `EMAIL_OK=1` on Bash only |
| `policy_input` (unreadable call, nesting over 8 levels) | deny | none |

Precedence is deny > ask > pass across every segment and rule.
Among denials, one with no bypass wins, so the agent first sees the reason it cannot route around.

Claude runs `gh pr merge` and `gh stack merge` through its own `permissions.ask` rules, so the Claude profile does not deny them.
After every guard passes on a Claude Bash call, the adapter strips self-attribution (`updatedInput`) and auto-allows local-only `curl`.

## Shell model

`src/shell.ts` lexes typed tokens, so a quoted `;` stays a literal word.
It splits commands on `;`, `&&`, `||`, `|`, `&`, newlines and parentheses.
It separates `<` and `>` from words, so `cat<file` exposes the path.
It strips env prefixes and wrappers (`sudo`, `env`, `command`, `xargs`, `nice`, `timeout`, `exec`, shell keywords) and reads `/bin/rm` as `rm`.
These run as nested commands: `bash -c`, `eval`, `env -S`, `su -c`, `find -exec`, `$(...)`, backticks, `<(...)`, and a heredoc or here-string fed to a shell.

Heredoc bodies are opaque data, so a commit or PR body that mentions `rm -rf` passes.
A git/dotfiles commit segment skips the textual rules, so its message can mention guarded paths and flags.
The exemption covers that segment only: substitutions inside the message and later commands are still checked, and so is a `-F` file that names a secret path.

When a quote or substitution never closes, a real shell refuses the command.
The lexer then closes it at end of input and also runs raw-text scans for secret paths, `gh` writes and `=`-glued supply-chain flags.

## Live configuration

The secret list is `filesystem.denyRead` from `~/.config/srt/base.json` (override with `AGENT_GUARD_SRT_CONFIG`).
The index is cached against the file's mtime, size and inode, so long-lived OpenCode and Pi processes see edits on their next call.
A missing, unreadable, malformed or empty config falls back to `FALLBACK_SECRET_PATHS`.
A test checks that this list matches the live `denyRead` list.

Email egress reads `oauthAccount.emailAddress` from `~/.claude.json` and `~/.claude-profiles/*/*/.claude.json`.
Directory and file identity drive the cache, so new, changed and removed profiles take effect on the next call.
A config that fails to parse keeps its last known address and is read again on the next call.
Configs are read only when the tool input contains `@` or `%40`.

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
