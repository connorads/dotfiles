# Obsidian

Read-first Obsidian vault preview, wikilinks, backlinks, and interactive graphs inside BB.

```mermaid
flowchart LR
  Open[".md opened in BB"] --> Vault{Inside .obsidian/ vault?}
  Vault -->|No or #L range| Orig["BB Original + file-links recovery"]
  Vault -->|Yes| Preview["experimental_FilePreview\n(BB header, Raw, file-history)"]
  Preview --> AST["Obsidian AST renderer\nProperties, [[links]], ![[embeds]],\ncallouts, ==marks==, backlinks, local graph"]
  AST <--> DB["WAL SQLite vault index\n(read-only + fs.watch)"]
  Nav["Vault navPanel\nFull Canvas graph + sidebar"] <--> DB
```

## Features

- **Native BB file frame.** Uses `experimental_FilePreview` so BB's header, Raw toggle, Add-to-chat, Open in editor, Refresh, and [file-history](../file-history/README.md) Back/Forward buttons stay intact.
- **Obsidian Markdown AST.** Renders YAML frontmatter as a collapsible Properties bar, `[[wikilinks]]` (path, bare name, `|alias`, `#heading` scroll, broken-link dimming, disambiguation picker, hover previews), `![[embeds]]` (images with dimensions, audio/video, and note transclusions), typed foldable callouts, `==highlights==`, `%%comments%%` stripping, inline `#tags`, GFM tables (including wikilink aliases, with [Markdown Details](../markdown-details/README.md) aligning numeric columns when it is enabled), BB-native `experimental_SourceCode`, Mermaid, and KaTeX math.
- **Reading companions inside the note tab.** Outline drawer, inline interactive 1-hop / 2-hop **Local Graph** colour-coded by frontmatter `type`, collapsible **Linked mentions** (backlinks) footer, and **Obsidian ↗** (`obsidian://open`) handoff.
- **Quote to chat.** Select text in a note and a **Quote** button appears once the selection has held still for 150 ms. It closes while the selection changes. A click adds the quote and its source path to the composer and moves the caret there. `Alt+Click` adds the quote alone and leaves focus where it is. With no composer on screen the button reads **Copy quote** and uses the clipboard. `Escape` closes it for that selection. Text inside an embedded note names that note as its source. A selection that spans two notes is not offered.
- **Vault `navPanel`.** Full-bleed interactive Canvas vault graph (`Core` / `Linked` / `All` scopes, `type` and `#tag` filters, Barnes-Hut force layout, collision-avoided labels, pan/zoom/drag) with a searchable vault sidebar. Clicking any node opens that note beside the graph in BB's right-hand panel.
- **Graph controls.** Both graphs share the gestures and keys below.
- **Quick Switcher.** Press `Alt+O` (`⌥O`, or run **Obsidian: Quick Switcher** from the command palette) to search and jump to any note, alias, or `#tag` in the active vault.
- **Non-vault compatibility.** Files outside `.obsidian/` vaults and `#L` line-range opens delegate to BB's `<Original />` with built-in missing-link and thread-capture recovery preserved.

### Graph controls

These work on the Local Graph and the vault graph.

| Input | Action |
| --- | --- |
| Wheel or trackpad pinch | Zoom around the cursor, from 0.2x to 8x |
| Drag the background | Pan |
| `Shift+Arrow` | Pan |
| Double-click | Reset the view |
| `Escape` | Reset a moved view |
| `Escape` again, while the graph has focus | Close the Local Graph or clear the vault graph's focused note |

Keys work while the graph or its zoom buttons have focus.
They also work under the pointer unless you are typing, have text selected or have focus in the other graph.
Touch screens drag to pan and use the zoom buttons. A two-finger pinch on a touch screen does not zoom.
A page scroll that passes over a graph keeps scrolling the page.

## Settings

- **Additional vault paths:** Extra `.obsidian/` vault directories (one per line) in addition to auto-discovered BB projects and recently opened vaults.
- **Show YAML properties by default:** Start with the Properties strip expanded.
- **Expand local graph by default:** Start with the inline Local Graph expanded.

## Development

```sh
pnpm test
pnpm typecheck
pnpm build
bb plugin install path:~/src/bb-plugins/obsidian --yes
```
