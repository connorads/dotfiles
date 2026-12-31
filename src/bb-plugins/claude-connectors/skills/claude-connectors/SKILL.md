---
name: claude-connectors
description: Choose which Claude profile's claude.ai connectors (Slack, Snowflake, HubSpot, ...) a BB thread or project uses, and allow write tools.
---

# Claude Connectors

The `claude_connectors_list` and `claude_connectors_call` tools reach one Claude
profile's claude.ai connectors. They work on any provider and account. The
profile resolves in this order: the thread's choice, its owner, the project's
default, then the global default.

A thread started by another thread, such as a BB workflow worker, uses its
owner's connectors read-only. The tools answer only during a thread's own turn.
Do not call them from a background sub-agent or a built-in Workflow worker.
Call them in the turn, or use a BB workflow for workers that need connectors.

| Command | Effect |
| --- | --- |
| `bb claude-connectors status` | Show the profile for this thread and where it comes from. |
| `bb claude-connectors use <profile\|off\|inherit>` | Set this thread. Add `--project` to set the project default. |
| `bb claude-connectors default <profile\|off>` | Set the global default. |
| `bb claude-connectors tools <connector>` | List tools with access: `✓` allowed, `·` off. |
| `bb claude-connectors allow <connector> <tool> [--off]` | Allow a write tool, or turn a tool off. |
| `bb claude-connectors skills [--profile <name>] [--refresh]` | List synced org skills for a profile. |
| `bb claude-connectors skills-toggle <on\|off\|inherit>` | Turn profile org skills on, off or inherit for this thread. |
| `bb claude-connectors skills-default <on\|off>` | Set the global default for including profile org skills. |
| `bb claude-connectors catalog [query] [--profile <name>] [--plugins\|--skills] [--unenabled] [--refresh] [--json]` | Search all org plugins and standalone org skills (enabled and unenabled) without auto-loading them. |
| `bb claude-connectors inspect <plugin-id\|url\|name\|skill-id> [--profile <name>] [--skill <name>] [--file <path>] [--json]` | Inspect or read files from an org plugin (including `https://claude.ai/plugins/id/plugin_...` links) or standalone skill in memory without enabling it. |

Read-only tools are allowed by default. Write tools are off until the person
allows them. Do not run `allow` yourself unless the person asks.
A thread that was off gets the tools from its next turn.
When profile org skills are on, the person can also mention them in the composer with `$` or `@` (for example `$pr-review`).
On-demand org plugin and skill inspection (`catalog` / `inspect`, or `plugin` / `scope: "org"` on `claude_skills_list` and `claude_skills_read`) works whenever a Claude profile is active, even with **Org skills** off; use it only when the person asks to search the org catalogue or shares a plugin link, ID, or name.

The profile must be signed in with a full claude.ai login in Claude Code.
The plugin runs `claude mcp list` in that profile to renew the login. That
command makes no model request.

For Claude Code artefacts, list the `Claude Code Artifacts` connector.
It exposes native `Artifact` tools through the Claude Code MCP server.
`ArtifactComments` and `ArtifactData` appear when the native server provides them.
Some native configurations combine their actions in `Artifact`.
Each tool combines reads and writes, so all start off.
Ask the person to allow the required tool. Read its native schema before calling.
Use absolute file paths for publishing. Calls make no model request.
Background watches and comment notifications do not persist between calls.
