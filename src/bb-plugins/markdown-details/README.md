# Markdown Details

Styles native `<details>` / `<summary>` blocks inside BB chat and file Markdown previews with a quiet, borderless Notion-like toggle layout, and makes GFM tables easier to read.

## Behaviour

- **Native HTML only** - Targets `[data-markdown-preview] details` via a content script stylesheet; no custom Markdown syntax or AST rewrites.
- **Continuous indent rail** - Uses `details[open]::details-content` so paragraphs, bullet/ordered lists, blockquotes, code blocks and nested disclosures keep their native padding and borders under one unbroken vertical guide.
- **Shift+Click** - Toggles all direct sibling `<details>` in the same container together.
- **Scroll anchoring** - Pins the toggled `<summary>` at its pre-toggle viewport position across BB `positionKeeper` scroll reconciliations, detaching cleanly from bottom-attached chat viewports and yielding immediately on manual scroll input.
- **Scroll-eviction memory** - Remembers explicit open/closed toggles per message row across BB timeline virtualisation remounts (bounded in-memory LRU).
- **Clean disposal** - Removes its `<style>` elements, listeners, observers and table edits when disabled or reloaded.

### Tables

- **Numeric columns** - Right-aligns a column and its header, with tabular figures, when at least 65% of its filled cells are figures. Placeholders such as `n/a` and `-` do not count. Dates, versions and commit IDs read as text.
- **Author alignment wins** - A column with an explicit `:---`, `:---:` or `---:` keeps it. So does an HTML cell or row with an `align` attribute.
- **Units** - Puts a no-break space between a figure and its unit, as in `224 MB`, `1.21 s` and `98.5 %`. Code and links stay as written.
- **Short headers** - Keeps headers of 16 characters or fewer on one line.
- **Streaming** - Re-reads a table as its rows arrive. Tables with merged cells are not aligned.
- **Reversible** - A table that leaves the preview returns to its original text. No-break spaces the author typed stay.
- **Other plugins** - A plugin that draws Markdown itself opts a table in with the `data-bb-md-table` attribute. [Obsidian](../obsidian/README.md) does this.

## Verification

```sh
pnpm test
pnpm typecheck
pnpm build
```
