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
- **Obsidian Markdown AST.** Renders YAML frontmatter as a collapsible Properties bar, `[[wikilinks]]` (path, bare name, `|alias`, `#heading` scroll, broken-link dimming, disambiguation picker, hover previews), `![[embeds]]` (images with dimensions, audio/video, and note transclusions), typed foldable callouts, `==highlights==`, `%%comments%%` stripping, inline `#tags`, GFM tables (including wikilink aliases), BB-native `experimental_SourceCode`, Mermaid, and KaTeX math.
- **Reading companions inside the note tab.** Outline drawer, inline interactive 1-hop / 2-hop **Local Graph** colour-coded by frontmatter `type`, collapsible **Linked mentions** (backlinks) footer, and **Obsidian ↗** (`obsidian://open`) handoff.
- **Vault `navPanel`.** Full-bleed interactive Canvas vault graph (`Core` / `Linked` / `All` scopes, `type` and `#tag` filters, Barnes-Hut force layout, collision-avoided labels, pan/zoom/drag) with a searchable vault sidebar. Clicking any node opens that note beside the graph in BB's right-hand panel.
- **Quick Switcher.** Press `Alt+O` (`⌥O`, or run **Obsidian: Quick Switcher** from the command palette) to search and jump to any note, alias, or `#tag` in the active vault.
- **Non-vault compatibility.** Files outside `.obsidian/` vaults and `#L` line-range opens delegate to BB's `<Original />` with [file-links](../file-links/README.md) missing-link and thread-capture recovery preserved.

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
