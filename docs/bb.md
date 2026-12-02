# BB

This guide owns local BB configuration rules and routes to plugin documentation.
Use BB's supplied skills and `bb guide` for platform commands and agent orchestration.

```mermaid
flowchart TD
  Root[Root AGENTS.md] --> Local[BB ownership and task routes]
  Local --> Preferences[Preferences guide]
  Local --> Plugins[Local plugin workspace]
  Local --> Platform[BB skills and CLI help]
```

## Settings ownership

Check whether a local plugin manages a setting before changing it through the UI or CLI.
File-managed settings are authoritative. Change their tracked file, then verify the live setting.
Do not disable reconciliation to make a settings edit persist.

## Agent usage

The custom **Agent Switcher** plugin (`claude-profiles`) owns the model and
account switcher, the usage badge and the `⌘⇧A` overlay. Read its
[guide](../src/bb-plugins/claude-profiles/README.md#switcher).

`⌘⇧M` opens the switcher and `Alt+1-9` select favourites.
[preferences.json](../.config/bb/preferences.json) unbinds BB's own
`modelPicker.*` shortcuts on mac and binds `⌘⇧M` to the switcher.
The built-in `bb--provider-usage` plugin collects quota sources for Agent
Switcher.

Before choosing files, check `bb plugin list --json` and
`bb settings keyboard list --json`. The usage command is
`plugin:claude-profiles/show-usage`.

Agents read quota for every provider, Codex included, with
`bb claude-profiles overview [--refresh]`. It prints the overlay data as JSON.

The **Cost** plugin estimates API-price spend per thread and over time from provider logs.
Read its [guide](../src/bb-plugins/cost/README.md).

## Antigravity

Mise pins `agy` to the version verified for isolated profiles.
The [telemetry module](./telemetry.md) sets `AGY_CLI_DISABLE_AUTO_UPDATE` for shells, launchd and BB.
BB's `PATH` reaches the install directory before mise shims, so a mise-only variable misses BB launches.
The managed `provider-acp.customAgents` setting registers `acp-antigravity`.
BB launches `agy acp --process-per-session` so client-supplied HTTP MCP servers work.
Default uses Antigravity's native login. Isolated accounts use private homes and native file-backed OAuth storage.

1. Run `mise install --locked agy` on the machine that runs the BB thread.
2. Install or update [Agent Switcher](../src/bb-plugins/README.md#setup), then run `bb-plugins apply` to register Antigravity.
3. Open **Agent Usage** with `⌘⇧A` and select **Sign in** beside Antigravity on that machine.
4. Open the Google link from the BB terminal and paste the returned code into that terminal.
5. Open Agent Switcher with `⌘⇧M`, search **Antigravity** and choose an available model.

The **Sign in** button appears when Antigravity reports that its account needs authentication.
Create isolated profiles using the account guide below before signing into them.

Agent Usage reads Antigravity's native `/usage` JSON without sending a model prompt.
The overlay shows each quota group, percentage used and reset time.
Successful readings are cached for two minutes. Refresh requests a fresh reading.
The thread badge omits exhaustion estimates because the CLI exposes no verified model-to-quota mapping.
Agent Switcher shows **Default** and each registered isolated account in its account row.
Choosing an account selects its ACP route. Account changes require an idle thread.
The selected route persists with the BB thread and its favourites.
Each account has separate model discovery and cached quota readings.

The [account guide](../src/bb-plugins/claude-profiles/README.md#antigravity-accounts) owns profile creation and sign-in.
Isolated profiles live under `~/.local/share/agy-profiles/`, outside Git.
The shared agent secret-file policies block reads and writes to that directory.
The launcher blocks Keychain access and uses the native file-storage fallback.
It supports macOS with the verified agy release and refuses other versions.
Its private `HOME` isolates credentials and Antigravity state while materialising shared `~/.agents/AGENTS.md`, `~/.agents/skills/` and the `PreToolUse` safety guard hook on launch.
The [ACP guide](https://antigravity.google/docs/ide/extensions/acp) documents transport and sign-in.

## Claude account connectors

BB's global machine environment sets `ENABLE_CLAUDEAI_MCP_SERVERS=false`.
This default applies across this BB server's machines and projects. It prevents
Claude Code from fetching connectors attached to the selected Claude account.
It leaves separately configured MCP servers and Executor connections available.

[Agent Switcher](../src/bb-plugins/claude-profiles/README.md#account-connectors)
owns saved-account preferences and thread restrictions. Its
provider environment contribution applies the combined policy over the machine
default. Accounts start off. If the plugin is unavailable or its contribution fails, a new
Claude process uses the global off value.

Provision the default on each BB server:

```sh
printf 'false\n' | bb machine env set ENABLE_CLAUDEAI_MCP_SERVERS \
  --note 'BB default: Claude account connectors off; Agent Switcher owns connector policy.'
```

Keep this variable outside the telemetry declaration, which also writes shell
exports. A project environment override can replace the global value. Removing
or overriding the default removes protection when Agent Switcher is unavailable.
Existing Claude processes keep their launch environment until restarted.

## Claude account org skills

BB's global machine environment sets `BB_CLAUDE_CODE_EXECUTABLE` to
`~/.local/bin/bb-claude-code` ([bb-claude-code](../.config/zsh/functions/agents/bb-claude-code)).
This wrapper merges `"syncClaudeAiSkills": false` and
`"syncClaudeAiPlugins": false` into Claude Code's `--settings` flag on every
BB session and slash-command discovery call.

Native `claude.ai` org skills and plugins stay hidden inside BB regardless of
which Claude account provides compute. Terminal `claude` and `ccp` runs and
on-disk `synced/` caches stay untouched. The
[claude-connectors](../src/bb-plugins/claude-connectors/README.md) plugin owns
profile org skills across all BB providers.

Provision the default on each BB server:

```sh
printf '%s\n' "$HOME/.local/bin/bb-claude-code" | bb machine env set BB_CLAUDE_CODE_EXECUTABLE \
  --note 'BB default: disable native claude.ai synced skills/plugins; claude-connectors owns org skills.'
```

Existing Claude processes keep their launch executable until restarted.

## Thread shortcuts

The Preferences plugin manages thread shortcuts from [preferences.json](../.config/bb/preferences.json).
Managed entries override UI and CLI edits. Other shortcuts remain unmanaged.
Read the [Preferences guide](../src/bb-plugins/preferences/README.md) for ownership, installation and removal rules.

1. Edit [preferences.json](../.config/bb/preferences.json) for the requested command and platform.
2. Run `bb preferences apply` to apply the tracked file.
3. Run `bb settings keyboard list --json` to verify the live overrides.

## Automation backups

[Automation Backup](../src/bb-plugins/automation-backup/README.md) exports live
automation definitions to a private Git repository and pushes changed snapshots.
Use `bb automation-backup run` after changing a task for an immediate backup.
Do not copy prompts or snapshots into public dotfiles. BB owns live task settings;
editing a snapshot does not change a task.

## Plugin setup

Desired plugin states live in [plugins.json](../.config/bb/plugins.json).
Desired plugin settings live in [plugin-config.json](../.config/bb/plugin-config.json), keyed by plugin ID then setting key.
The [workspace setup recipe](../src/bb-plugins/README.md#setup) installs enabled local plugins and applies these states and settings.
Run `bb-plugins check` to inspect differences and `bb-plugins apply` to apply them.
Unlisted plugins and settings retain their current values. Removing an entry stops managing it.
BB must be running. The command requires zsh and jq, and honours `BB_CLI`.
Exit codes are 0 for matching state, 1 for drift during check, and 2 for errors.
Apply validates every listed plugin and setting key before writing, skips unchanged values and verifies the result.
Changes are sequential. On failure, earlier changes remain applied; rerun to finish.
The command manages enablement and settings only; install missing plugins separately.

## Workflows

BB's built-in Workflows plugin supports provider-independent workflows, including Codex workers.
Its enabled state is managed by [plugins.json](../.config/bb/plugins.json).
Use the supplied `workflows` skill for authoring, validation, execution and inspection.
For source saved outside the origin workspace, pass its text through CLI `--script` or tool `script`.
`--file` and `scriptPath` require a path inside that workspace.
Open **Patches** from the command palette for read-only desktop file status.
The [Patches guide](../src/bb-plugins/patch-health/README.md) explains its evidence limits.
For local bundle changes, use the [patch registry and manager](../src/bb-plugins/workflows-patch/README.md).
For desktop-owned servers, inspect the explicit installation after native updates.
`up` performs read-only desktop reconciliation after Homebrew and macOS activation.
For a deployed user server, `up` prepares a private patched or stock package and leaves the desktop client untouched.
Follow [user-server deployments](remote-access.md#bb-user-server-deployments) for preparation and handover.
Desktop manager transactions admit disposable copies only. Server activation remains explicit.

## Local plugins

Use stock BB and local plugins by default. For a missing SDK capability, check
the installed implementation, [SDK frictions](../src/bb-plugins/docs/sdk-frictions.md)
and existing local patch records before choosing a delivery method.
The [bundle registry](../src/bb-plugins/workflows-patch/README.md) owns exact patch sets,
copied-candidate verification and disposable transaction recovery.
The earlier workflow activity prototype is historical evidence at
`~/.local/share/bb-bundle-patches/work-activity-0.46.1`, outside recipe discovery.

Do not build BB from source, recompile a bundled plugin, replace its server,
or maintain a BB fork without a new, explicit user decision. A request to fix
a BB bug does not authorise those routes. Build independent local plugins as
their guides require; patch bundled code by pinned bytes when that is the
chosen delivery route.
The discarded account-routing spike at `src/bb-plugins/spikes/bb-patched/` is
ignored historical research, not the running installation or an approved route.
Plugin content scripts may decorate BB's DOM without modifying its core.
Use the [DOM decoration method](../src/bb-plugins/docs/dom-decorations.md)
for additions like account badges, message times and link icons.

Plugin source lives in [src/bb-plugins](../src/bb-plugins/README.md), a shared pnpm workspace.
Read its guide and the affected plugin's README before changing source.
The workspace guide owns build, test, installation and reload procedures.
Record SDK gaps and workarounds in [SDK frictions](../src/bb-plugins/docs/sdk-frictions.md) as you find them.

[Handsfree](../src/bb-plugins/handsfree/README.md) owns Hex voice controls for the focused BB window.

## Global instructions and feedback

[Native global instructions](../.bb/AGENTS.md) supply personal rules to provider-backed sessions across projects.
BB reads `<dataDir>/AGENTS.md` when assembling a session. The local data directory is `~/.bb`.
Restoring the tracked `.bb/AGENTS.md` through dotfiles installs the instructions at BB's native path.
No plugin build, settings import or application restart is required for a newly assembled session.
Existing conversation text can retain earlier instructions.

Keep session-wide preferences in that file and maintenance procedures in this guide.
The Custom instructions plugin remains empty to avoid duplicate rules.
`bb instructions get` reads only that plugin's text, not the native file.
Use `bb guide agent-configuration` to inspect supported instruction locations.

The feedback log is [SDK frictions](../src/bb-plugins/docs/sdk-frictions.md).
It covers SDK gaps, app bugs, provider issues and CLI problems.
Global BB instructions point agents to this log. Search for a matching entry before adding feedback.
Keep private workspace metadata and security reports out of this public file.

## Platform operations

Use the supplied `bb-cli` skill for settings and state inspection.
Use the matching provider or plugin skill for its subsystem.
Check live command syntax with `bb <group> --help`.
Verify changes through live settings or behaviour before reporting success.

The Mini's system daemon uses local deployment pins. Follow [BB deployments](remote-access.md#bb-deployments-on-the-mini) for preparation, activation and recovery.
