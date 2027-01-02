# BB plugins

One pnpm workspace with one directory per BB plugin. Each plugin keeps its own
`package.json`, tests and SDK pin. The workspace shares one lockfile and the
pnpm quarantine settings. Decisions that span plugins are recorded in
[docs/adr/](docs/adr/).

## Setup

[plugins.json](../../.config/bb/plugins.json) declares the selected plugins and their enabled states.
Enabled entries with a local `package.json` select plugins for installation from this workspace.
Other entries refer to installed plugins, including BB's built-in plugins.
[plugin-config.json](../../.config/bb/plugin-config.json) declares managed plugin settings; `bb-plugins apply` applies both files.
Local plugins that require a specific OS declare `"os": ["darwin"]` in their `package.json`; `bb-plugins` and the setup recipe below automatically skip plugins whose `os` excludes the current platform, so one `plugins.json` works on both macOS and Linux.
Unlisted plugins keep their current state. Focus, Vox Recorder, Automation Backup and prototypes require separate selection and setup.

```mermaid
flowchart LR
  Config[Tracked plugin states] --> Build[Build enabled local plugins]
  Build --> Install[Install local plugins]
  Install --> Apply[Apply and verify enablement]
```

1. In zsh, resolve installed runtimes and the BB CLI. BB must be running.
   `mise which` resolves installed paths without installing missing tools.
   If a tool is missing, install that named tool before continuing.
   `mise exec` and `mise env` can install unrelated configured tools.

   ```zsh
   node_bin=$(mise which node) || exit
   pnpm_bin=$(mise which pnpm) || exit
   bb_cli=${BB_CLI:-$(mise which bb)}
   test -x "$bb_cli" || exit 1
   export BB_CLI="$bb_cli"
   export PATH="${node_bin:h}:${pnpm_bin:h}:${bb_cli:h}:$HOME/.local/bin:$PATH"
   ```

2. With those paths loaded, install workspace dependencies and selected local plugins.
   Stop on the first failure. Repeating installation reloads existing plugins and keeps their configuration.

   ```zsh
   (
     set -e
     cd "$HOME/src/bb-plugins"
     platform=$(uname -s | tr '[:upper:]' '[:lower:]')
     pnpm install --frozen-lockfile
     while IFS= read -r plugin; do
       if [[ -f "$plugin/package.json" ]] && jq -e --arg os "$platform" '(has("os") | not) or (.os | index($os) != null)' "$plugin/package.json" >/dev/null; then
         pnpm --dir "$plugin" build
         "$BB_CLI" plugin install "path:$PWD/$plugin" --yes
       fi
     done < <(jq -r 'to_entries[] | select(.value) | .key' "$HOME/.config/bb/plugins.json")
     bb-plugins apply
     bb-plugins check
     "$BB_CLI" preferences apply
   )
   ```

3. Verify live plugin status with `"$BB_CLI" plugin list` and inspect any reported errors.
   Install missing non-local plugins separately before rerunning the recipe.

## Add a plugin

1. Run `bb plugin new <name>` here. Rename `bb-plugin-<name>/` to `<name>/`.
   Delete any lockfile or `pnpm-workspace.yaml` it creates.
2. Run `pnpm install` in this directory.
3. Run `pnpm build` in `<name>/`.
4. Install it: `bb plugin install path:~/src/bb-plugins/<name>`.

After an edit, run `pnpm build` and `bb plugin reload <id>`. Or run `pnpm dev`
to rebuild and reload on save.

## SDK frictions

Record each BB SDK gap and its workaround in [docs/sdk-frictions.md](docs/sdk-frictions.md)
when you find it. Each entry is a candidate BB feature request.

## Checks

- `pnpm -r test` and `pnpm -r typecheck` run every plugin.
- The `ts-tests-scoped` and `ts-typecheck-bb-plugins` hooks check only the plugins
  with staged files. [AGENTS.md](AGENTS.md) says what to run after a shared change.
- Each `tsconfig.json` must also pass the global `tsc` 7 that the hook runs.

## Header chips

Every thread-header action uses the shared [chip](chip/README.md) package. After a
change to `chip/`, run `pnpm build:chip` to check and rebuild each plugin that
depends on it, then reload them.
[ADR 0002](docs/adr/0002-shared-header-chip-package.md) records why. A chip's
pop-up uses the package's `ChipPopover`;
[ADR 0003](docs/adr/0003-shared-chip-popover.md) records why.

## Antigravity Swarm

[Antigravity Swarm](agy-swarm/README.md) adds a live Swarm Board side panel (`⌘⇧S`),
composer status card and `/swarm` launcher for Antigravity (`agy`) threads, covering
both Default and isolated Antigravity accounts.

## Captains

[Captains](captains/README.md) turns any BB thread into a long-lived orchestrator that dispatches isolated worktree crew threads, maintains a durable SQLite work ledger, coalesces sibling wakes, watches GitHub PRs safely via `gh`, and surfaces structured Decision Cards and relayed crew interactions in a Bridge side panel and Needs-You composer card.

## Swarm

[Swarm](swarm/README.md) lets agent threads from any provider coordinate through one shared
board. An agent starts one with the `swarm_add` tool, and `bb swarm` reads and posts from a shell.

## Agent Switcher

[Agent Switcher](claude-profiles/README.md) chooses the model, saved effort and
Claude or Antigravity account for a thread, and shows agent usage. Its plugin ID is
`claude-profiles`. [ADR 0001](docs/adr/0001-consolidate-agent-switcher.md)
records why it absorbs Model Favourites and Agent Usage.

## File-managed preferences

[Preferences](preferences/README.md) applies tracked keyboard settings from
`~/.config/bb/preferences.json`. Its guide covers installation and ownership.

## Clone repositories

[Clone Repository](clone-repository/README.md) opens from the palette or the
new-chat composer. It clones into an editable folder and switches the draft
to the repository's BB project.

## File navigation

[Audio Preview](audio-preview/README.md) previews audio files in BB's file
panel with waveform scrubbing, playback controls and same-folder take switching.

[Media Quick Look](media-quicklook/README.md) groups per-turn images, clips,
diagrams and HTML previews into bento grids and a By-Turn Media panel, with a
zero-restart video lightbox and Space-on-hover Mermaid Quick Look.

[Obsidian](obsidian/README.md) previews `.obsidian/` vault notes inside BB's file
panel with `[[wikilinks]]`, `![[embeds]]`, callouts, backlinks, an inline local
graph, a full-page Vault graph panel, and `Alt+O` Quick Switcher. Non-vault Markdown
files keep built-in missing-link and thread-capture recovery against the workspace
and project captures.

[Read Links](read-links/README.md) opens files from timeline read rows in the
side preview. Click the file name in "Read file", "Viewed image" or shell read rows.

[File History](file-history/README.md) adds Previous file and Next file controls
to thread file previews. Mouse Back and Forward use file history while the
pointer is over the file panel.

## Shortcut reference

[Shortcut Guide](shortcut-guide/README.md) opens with `Alt+/` or the keyboard
chip. It groups a curated selection of commands, shows their bindings and saves
personal favourites. Escape returns to the draft. It records no usage counts.

## Automation backups

[Automation Backup](automation-backup/README.md) exports live task definitions to a
private Git repository, commits changes and pushes every hour while enabled.
BB remains authoritative; snapshots never activate or modify scheduled work.

## Composer keys

[Composer Keys](composer-keys/README.md) gives BB's text fields terminal-style
keys. Alt+Enter adds a newline in the composer and question box, and Enter
submits a typed question answer. Escape stops the running agent. Escape twice
on an empty composer opens a picker that rewinds or forks from an earlier
message.

## Fork threads

[Fork](fork/README.md) forks a thread with its whole conversation. `Alt+B` opens
a 3-row menu to fork into a new chat or the thread's side panel, with an
optional model pick. Messages get a footer-only **Fork from here** button on
providers that support forks, and the thread menu and side panel **+** launcher
offer the same placements.

## Keep awake

[Caffeine](caffeine/README.md) keeps this Mac awake from BB: indefinitely, for a
set time, with the lid closed, or while agents run. Alt+K opens it. It drives the
[caffeine shell lib](../caffeine/README.md), so every surface reads one pidfile.

## Focus view

[Focus](focus/README.md) keeps named sets of sidebar projects and moves the rest
into More. `⌘⇧F` opens the switcher, a number chooses a set, and a second `⌘⇧F`
swaps between Off and your last set. Turning it off restores the sidebar.

## Recent threads

[Recent Threads](recent-threads/README.md) flips the sidebar between your
previous grouping (`project` or `machine`) and global recent threads
(`chronological`). Press `Alt+R` or click the sidebar footer clock button.

## Auto retitle

[Auto Retitle](auto-retitle/README.md) regenerates a thread's title once if you
have not renamed it: after the first user turn for visible forks, and after the
third user turn for normal user threads.

## Chat links

[External Links](external-links/README.md) adds an arrow beside chat web links.
The arrow opens the system browser. Link text follows BB's browser preference.
Default file links and inline preview headers show a side-panel icon.
Labelled browser and generic editor controls use distinct destination icons.

## Chat timestamps

[Chat Timestamps](chat-timestamps/README.md) shows muted gap markers after
ten-minute pauses, date changes and the confirmed start of a conversation.
Assistant times represent the message start.

## Markdown details

[Markdown Details](markdown-details/README.md) styles native `<details>`
disclosures in chat and file Markdown previews with borderless toggles,
`Shift+Click` / `Shift+Enter` sibling folding and scroll-eviction state memory.

## Draft cards

[Draft Cards](draft-cards/README.md) renders outgoing `draft.*` code fences
(`draft.linear`, `draft.pr`, `draft.slack`, `draft.email`, `draft.whatsapp`,
`draft.linkedin` and `draft`) as destination-aware preview cards with
format-specific copy, and wraps `markdown` and `md` prose fences with
`Preview | Wrapped | Raw` toggles.

UI decorations use [plugin content scripts](docs/dom-decorations.md) with stock BB.

## Workflow timers

[Workflow Timers](workflow-timers/README.md) shows live elapsed time on running
workflow agents and marks origin threads with a running workflow glyph in the
sidebar on stock BB. A `quiet Nm` label warns when an agent's thread records no
event for two minutes, and turns red at ten.

## Run commands from chat

[Run in Terminal](run-in-terminal/README.md) pastes shell commands from a chat
message into the thread's terminal. You press Enter to run them.

## Context inspection

[Context Inspector](context-inspector/README.md) shows recorded session usage,
current plugin capabilities and a future configuration patch preview.
It keeps session evidence separate from current inventory and changes no settings.

## Executor tools

[Executor](executor/README.md) gives threads the tools from your Executor scoped
connections. BB signs in once per connection, and each thread picks which
connection it uses, so no agent needs its own MCP config.

## Codex tool paths

[Nix Mise Environment](nix-mise-environment/README.md) gives Codex threads this
Mac's login-shell Nix setup and mise shims, so per-directory tool versions resolve.

## AWS profiles

[AWS](aws/README.md) picks the Granted profile a thread may use with `⌥W`. BB
serves that thread temporary credentials, so agents never sign in to AWS.

## WhatsApp

[WhatsApp](whatsapp/README.md) grants a thread Touch ID-scoped read or draft access to selected WhatsApp chats through local [wa-gateway](../wa-gateway/README.md). Press `⌥M` to unlock and scope chats; agents see opaque handles only and cannot send messages.

## Claude Experiments

[Claude Experiments](claude-experiments/README.md) stays hidden on normal threads and shows a quiet header chip (`exp <hash>`) whenever a Claude Code session logs a non-empty Anthropic `atis-latch` experiment token. Clicking the chip opens the full hash, turn counts, matched `experimentKey` from `.claude.json` and a copyable `xhigh` effort-number probe.

## Code Mode

[Code Mode](bb-codemode/README.md) runs QuickJS orchestration scripts inside BB
via `bb_code`, composing workspace I/O, Executor/MCP tools, parallel worker
threads, isolated worktrees and stateless `llm()` synthesis.

## Thread search

[Thread Search](thread-search/README.md) runs hybrid semantic and BM25 search
across active and archived BB threads through the `⌘K` overlay, `bb thread-search`,
and the `thread_search` agent tool.
