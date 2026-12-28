# Code Mode (`bb-codemode`)

Run QuickJS code-mode scripts inside BB to compose local workspace I/O, MCP/Executor tools, heterogeneous parallel agents, isolated git worktree sessions, and stateless `llm()` synthesis across any BB provider.

An agent calls one `bb_code` tool with an async JavaScript body. Intermediate noise stays inside the sandbox, and the parent thread receives a compact structured digest (up to **8 KiB** inline; larger payloads spill to thread storage with a truncated preview).

## Architecture

```mermaid
flowchart LR
  Origin[Origin thread] -->|bb_code| Server[server.ts · Effect service]
  Server --> QJS[QuickJS sandbox]
  QJS -->|workspace.*| Host[host.ts · Host RPC]
  QJS -->|mcp.*| Exec[Executor / MCP bridge]
  QJS -->|agent / session| Workers[BB worker threads & worktrees]
  QJS -->|llm / llm.map| Synth[Stateless synth adapter]
  Server --> Ledger[(SQLite run ledger)]
  Server -->|bb-codemode-changed + RPC| Card[app.tsx · Live run card]
```

- **Pure core** ([src/core.ts](src/core.ts), [src/schema.ts](src/schema.ts)) - Plain TypeScript with no Effect or BB SDK imports. Owns permission clamping, `provider/model#effort` parsing, disjoint file ownership checks, provider/model circuit breakers, `// @input:` heredoc extraction, 8 KiB return budgeting, ReDoS-safe JSON Schema compilation, and the run/call journal reducer.
- **Effect services and ports** ([src/ports.ts](src/ports.ts), [src/errors.ts](src/errors.ts)) - Typed `Context.Service` boundaries (`Workers`, `WorkspaceHost`, `Synth`, `McpBridge`, `Ledger`) and `Schema.TaggedError` error hierarchy.
- **Host runner** ([host.ts](host.ts)) - Executes `exec`, `grep`, `writeFile`, and `diff` on the workspace host via `hostContract`.
- **Live run card** ([app.tsx](app.tsx), [app.css](app.css)) - Renders `::bb-codemode-run{id="<runId>"}` directives in chat with live elapsed and quiet timers, active phase, Stop action, per-call rows (provider/model/reasoning, `clamped: full` and `breaker` warnings, worktree branch chips, thread deep-links), return byte count or spilled path, and collapsible logs.

## Use

Ask any agent in BB to run a multi-step script, parallel review, or worktree edit-test-fix loop. It follows the bundled [bb-codemode skill](skills/bb-codemode/SKILL.md).

| Surface | Role |
| --- | --- |
| `bb_code` tool | Executes an async QuickJS script with `agent`, `session`, `llm`, `llm.map`, `workspace`, `mcp`, `parallel`, `pipeline`, `phase`, `log`, `args`, and `inputs`. |
| `bb_code_result` tool | Internal structured-output tool exposed only to schema-constrained workers. |
| `::bb-codemode-run{id="<runId>"}` | Inline chat directive rendering the live run card backed by `rpcContract` and `bb-codemode-changed`. |

## Settings

Configure defaults under **Settings -> Code Mode** (plugin settings):

| Setting | Purpose |
| --- | --- |
| Synth provider / model | Default cheap stateless model used by `llm()` and `llm.map()` when a script omits `model`. |
| Model aliases | Map short names (for example `fast`, `judge`) to `provider/model#effort` specs. |
| Inline return budget | Maximum UTF-8 JSON bytes returned inline before spilling to thread storage (default **8192 B**). |
| Default concurrency | Bound for `parallel()` and `llm.map()` when not specified by the script. |
| Foreground wait / timeout | Duration to wait before backgrounding long runs and notifying the origin thread on completion. |
| Max nesting depth | Caps recursive `bb_code` invocations from worker threads. |

## CLI commands

Inspect and manage runs from a shell using the plugin's CLI commands:

```zsh
bb codemode list                              # list recent runs for a thread
bb codemode status <runId>                    # inspect status, phase, calls and return metadata
bb codemode history <runId> --cursor 0        # print paged JSONL journal history (or --seq <n> for full call result)
bb codemode validate --script '<js>'          # parse-only syntax and meta check
bb codemode resume <runId> --script '<js>'    # resume from cached prefix (blocks unknown mutations)
bb codemode stop <runId>                      # stop an active run and tear down workers
```

## Safety and reliability

- **Permission ceiling.** Workers never escalate above the origin thread's permission mode (`accept-edits` < `auto` < `full`). Providers lacking sandboxed `auto` (such as ACP) clamp `auto` to `full` and surface a `clamped: full` badge on the call row.
- **Disjoint ownership.** Concurrent shared-workspace writers declare workspace-relative `owns` globs for a fail-fast pre-launch overlap lock (`Codemode.OwnershipConflict`) and an injected cooperative write-scope prompt contract; use `session({ isolation: 'worktree' })` for hard git isolation.
- **Circuit breakers.** Rate-limited provider/model pairs open a cooldown breaker (`Codemode.BreakerOpen`) so unaffected branches continue.
- **Stateless synthesis.** `llm()` rejects tool invocations (`Codemode.SynthToolUse`) and validates JSON Schema outputs (`Codemode.SchemaInvalid`) after stripping `pattern` and `patternProperties`.
- **Crash-safe ledger.** Interrupted runs mark in-flight `read` and `agent` calls as `cancelled` and in-flight `mutation` calls as `unknown` (`Codemode.UnknownMutationOutcome`), blocking blind auto-resume when a side effect's outcome is uncertain.

## Develop

```zsh
pnpm test        # unit, Effect service, and fast-check state-machine tests
pnpm typecheck   # strict TypeScript check across server, host, core, and app
pnpm build       # bundle plugin via bb plugin build
```

| File | Role |
| --- | --- |
| [contracts.ts](contracts.ts) | Shared Zod schemas, `hostContract`, `rpcContract`, and channel/directive names |
| [src/errors.ts](src/errors.ts) | `Schema.TaggedError` domain errors |
| [src/ports.ts](src/ports.ts) | Effect `Context.Service` ports (`Workers`, `WorkspaceHost`, `Synth`, `McpBridge`, `Ledger`) |
| [src/core.ts](src/core.ts) | Pure TypeScript domain logic and run-journal state machine |
| [src/schema.ts](src/schema.ts) | ReDoS-safe Ajv structured-output schema compilation |
| [host.ts](host.ts) | Workspace host RPC handlers (`exec`, `grep`, `writeFile`, `diff`) |
| [server.ts](server.ts) | BB plugin server wiring: `bb_code` tool, QuickJS runtime, Effect layers, RPC, and CLI |
| [app.tsx](app.tsx) / [app.css](app.css) | Live `bb-codemode-run` chat directive card |
| [skills/bb-codemode/SKILL.md](skills/bb-codemode/SKILL.md) | Bundled agent skill with canonical orchestration recipes |

## Deletion condition

Remove `bb-codemode` when BB ships a native, provider-agnostic code-mode runtime with first-class worktree sessions, stateless `llm()` synthesis, Executor/MCP bridging, and live run cards, and all local skills and workflows have migrated off `bb_code`.
