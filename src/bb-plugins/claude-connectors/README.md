# Claude Connectors

Use a Claude profile's claude.ai connectors (Slack, Snowflake, HubSpot, ...) from any
BB thread, whichever account or agent runs it. Pick the profile per thread or per
project, or turn it off.

## Use

1. Sign in to Claude Code in the `default` account (`~/.claude`) or a named profile
   (`~/.claude-profiles/code/<name>`).
2. Set a default: `bb claude-connectors default work`, or per project with
   `bb claude-connectors use work --project`, or per thread with
   `bb claude-connectors use work`.
3. Ask the agent to use Slack or Claude Code Artifacts. It calls `claude_connectors_list`
   and then `claude_connectors_call`.
4. Write tools default to `ask` and open an inline approval card in the composer with
   **Allow once**, **This thread**, **Always this tool**, **Always all `<connector>`**
   and **Deny**. Keys `1` to `4` and Esc answer it, unless you are typing, another dialog or
   a menu is open, or a key is held down. With several cards on screen, focus one first. You can also pre-configure a connector or tool from **Tools** (`t`) or
   the CLI:
   `bb claude-connectors mode "Claude Code Artifacts" allow-all`
   `bb claude-connectors allow Slack slack_send_message [--ask|--off]`

## Model

```mermaid
flowchart LR
  Thread[BB thread, any agent] --> Plugin[claude-connectors]
  Plugin -->|token from Keychain on macOS or .credentials.json on Linux| Proxy[Anthropic MCP proxy]
  Plugin -.->|claude mcp list renews the login| Claude[Claude Code binary]
  Proxy --> Connectors[Slack, Snowflake, ...]
```

- The profile resolves from the thread's choice, then its owner, then the project
  default, then the global default. Choices live in plugin storage.
- The token stays local. On macOS the plugin reads Claude Code's Keychain item; on
  Linux it reads `<profileDir>/.credentials.json` (`~/.claude/.credentials.json` for
  `default`). It never refreshes the token itself. When it nears expiry, the plugin
  runs `claude mcp list` in that profile so Claude Code renews it.
- On headless Linux (no `DISPLAY` or `WAYLAND_DISPLAY`), `Claude in Chrome` is omitted.
- Every thread gets `claude_connectors_list` and `claude_connectors_call`, and each
  call checks the thread's choice. A Codex thread keeps its start-time tool list for
  life, so a thread turned on later still has the tools.
- Read-only tools (MCP `readOnlyHint`) default to `allow`; write tools default to `ask`
  and escalate through an inline composer approval card (`bb.ui.requestInput`). Each
  connector also has a profile-level mode (`allow-all`, `ask-writes`, `read-only`, `off`).
  Thread-scoped approvals persist in plugin KV (`grant:<threadId>`) and clear when the
  thread is archived, deleted, switches profiles, or after 14 days. A 401 renews the
  login and retries once; other failures are never retried.
- The connector list and the MCP proxy are undocumented Anthropic endpoints. They can
  change without notice. Anthropic's credential policy covers OAuth use outside Claude
  Code, so keep this personal and local.

## Workers

A thread started by another thread uses that thread's connectors, read-only. The
owner is the parent thread, or the origin thread of a BB workflow run. A worker gets
what its owner resolves to and never more. Write tools stay with the owner, even
when allowed for the profile. A pick made on the worker itself replaces this.

The popover of a thread narrows what it holds and passes on:

| Control | Effect |
| --- | --- |
| Connectors in this thread | Click a connector to turn it off for the thread. A new profile pick turns every connector on. |
| Share with subthreads, read-only, `w` | On by default. Off passes nothing to the threads this one starts. |

A connector also names its profile policy when that differs from the default: "read-only",
"allow all" or "off in Tools". One that is off in Tools exposes nothing, so it has no ✓
and the count on the chip and in the popover leaves it out.
Change the policy in **Tools** (`t`), where it applies to every thread using the profile.
An inherited thread shows only "off in Tools", because its writes stay blocked anyway.

A worker takes its owner's connector list. A new-thread draft has neither control
until its first message.

```mermaid
flowchart LR
  Owner[Owner thread: work] -->|read-only| Worker[BB workflow worker or child thread]
  Worker -->|read-only| Next[Its own workers]
  Off[Owner thread: off] --> None[Worker: off]
```

The tools answer only during a thread's own turn. A Claude Code background sub-agent
or built-in Workflow worker shares its parent's thread, so its calls fail once that
turn ends. The agent instruction says to call connectors in the turn, or to use a BB
workflow. See [SDK frictions](../docs/sdk-frictions.md).

Unit tests cannot reach the worker wiring: owner lookup, the inherited profile and
turn routing. After changing it, run the live check from a thread that has a profile
picked. It starts a one-worker BB workflow that calls one read-only tool, and it exits
non-zero unless the worker sees the tool allowed and the call succeeds:

```bash
pnpm selftest Slack slack_search_emojis '{"query":"tada"}'
```

## Claude Code artefacts

The `Claude Code Artifacts` connector exposes the available native artefact tools
through the selected profile's `claude mcp serve`. These can include `Artifact`,
`ArtifactComments` and `ArtifactData`. Some native configurations combine them in `Artifact`.
Claude Code handles authentication and account policy. No model request is made.

```sh
bb claude-connectors tools "Claude Code Artifacts"
bb claude-connectors mode "Claude Code Artifacts" allow-all
bb claude-connectors allow "Claude Code Artifacts" Artifact
```

Each tool combines read and write actions, so each starts in `ask` mode and prompts
inline on first use. Allow the connector or individual tools when you want writes to
run without prompting.
Use `claude_connectors_list` with this connector to read the native input schemas.
Publish inputs use local file paths on the BB server's machine. Native calls run
in the thread's local workspace directory (falling back to a temp directory when
no local workspace exists) so multi-file `files` and in-workspace `root` publishes
work.

```mermaid
flowchart LR
  Agent[BB agent] --> Policy[Connector access controls]
  Policy --> Native[Claude Code MCP server]
  Native --> Profile[Selected profile]
```

Each request starts and closes its own native process. Background watches and
comment notifications do not persist between calls. Calls time out after two minutes.
The adapter allows only these artefact tool names, even when the native server lists other tools.

The adapter uses the undocumented `CLAUDE_CODE_ARTIFACT=1` switch.
Claude Code settings and account restrictions still apply. Native tool names
and schemas depend on the installed Claude Code version.

## Claude in Chrome

The `Claude in Chrome` connector drives the selected profile's connected Chrome
extension through `claude --claude-in-chrome-mcp`. `CLAUDE_CONFIG_DIR` selects a
named Claude profile (or stays unset for `default`), so each profile reaches its
own connected Chrome browser.

```sh
bb claude-connectors tools "Claude in Chrome"
bb claude-connectors allow "Claude in Chrome" navigate
bb claude-connectors allow "Claude in Chrome" computer
```

Inspection tools (`list_connected_browsers`, `tabs_context_mcp`, `read_page`,
`find`, `get_page_text`, `read_console_messages`, `read_network_requests`) are
allowed by default. Inherited read-only threads block `createIfEmpty: true` on
`tabs_context_mcp` and `clear: true` on console and network readers. Interactive
and mutating tools (`computer`, `navigate`, `javascript_tool`, `form_input`,
`browser_batch`, `tabs_create_mcp`, `tabs_close_mcp`, `resize_window`,
`file_upload`, `upload_image`, `gif_creator`, `select_browser`,
`switch_browser`) default to `ask` until allowed per connector or tool.

The plugin keeps one stdio process per profile so Chrome tab groups,
screenshots and browser selection survive across calls. Idle sessions close
after ten minutes and plugin reloads terminate active processes. Screenshot
image blocks pass through to the agent intact rather than as truncated text.

## Organisation skills

When a thread uses a Claude profile and **Org skills** is on, the plugin
syncs that profile's enabled organisation marketplace plugins and custom claude.ai
skills into `~/.cache/bb-claude-connectors/skills/<profile>/`, keeping only small
sync metadata in `bb.storage.database()`. Generic Anthropic built-in skills
(`pdf`, `docx`, `xlsx`, `pptx`, `morning`, ...) are excluded.

- **Global default (On):** Settings → Claude Connectors includes an **Include profile
  org skills** toggle (`bb claude-connectors skills-default on|off`). When connectors
  are off, profile skills are always off.
- **Per-thread and draft toggle (`s`):** Flip **Org skills** in the popover
  or with `bb claude-connectors skills-toggle <on|off|inherit>`. Subthreads and BB
  workflow workers inherit the thread's skills state when sharing (`w`) is on.
- **Discovery and reads:** When enabled at session start, `bb.agents.configure`
  injects the profile's skill index with full frontmatter descriptions and real
  on-disk `SKILL.md` paths so local agents can read relative `../sibling/` skills,
  run bundled scripts, and open media assets directly. Agents on remote hosts or
  restricted sandboxes fall back to `claude_skills_list` and `claude_skills_read`
  (which also resolves `../<sibling>/...` inside the plugin's `skills/` directory).
- **Composer autocomplete (`$` and `@`):** Type `$` followed by part of a skill name
  (for example `$pr-`) for an org-skills-only menu, or `@` alongside files and `skl`.
  Picking a skill inserts a pill that resolves `SKILL.md` plus its on-disk directory
  and bundled reference paths as agent-only context at send time. Shows nothing when
  connectors or org skills are off.
- **Versioned sync:** Sync reuses the profile's Keychain OAuth token (`user:plugins`
  scope), extracts bundles atomically with zip-slip checks, and only re-downloads
  archives whose version or timestamp changed (or if `~/.cache` is cleared). Cached
  archives stay separate from Claude Code's `synced/` folders.
- **On-demand org catalog discovery:** Unenabled organisation marketplace plugins
  and org-library standalone skills never enter `bb.agents.configure`, system prompts,
  composer mentions, or `~/.cache/bb-claude-connectors/skills/`. Discover and inspect
  them passively in memory (bounded LRU cache) via `bb claude-connectors catalog` /
  `inspect` or optional `scope: "org"`, `query`, and `plugin` parameters on
  `claude_skills_list` and `claude_skills_read`. On-demand lookups work whenever a
  Claude profile is active on the thread, even when **Org skills** (`s`) is off to
  omit the auto-injected skill index from the system prompt. Only organisation
  marketplaces and org-library items are admitted; public Anthropic directory plugins
  are refused.

```sh
bb claude-connectors skills --profile work --refresh
bb claude-connectors skills-toggle off
bb claude-connectors skills-default on
bb claude-connectors catalog [query] --profile work [--unenabled] [--json]
bb claude-connectors inspect <plugin-id|url|name> --profile work [--skill <name>] [--file <path>]
```
