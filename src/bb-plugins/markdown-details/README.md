# Markdown Details

Styles native `<details>` / `<summary>` blocks inside BB chat and file Markdown previews with a quiet, borderless Notion-like toggle layout.

## Behaviour

- **Native HTML only** - Targets `[data-markdown-preview] details` via a content script stylesheet; no custom Markdown syntax or AST rewrites.
- **Continuous indent rail** - Uses `details[open]::details-content` so paragraphs, bullet/ordered lists, blockquotes, code blocks and nested disclosures keep their native padding and borders under one unbroken vertical guide.
- **Shift+Click** - Toggles all direct sibling `<details>` in the same container together.
- **Scroll anchoring** - Pins the toggled `<summary>` at its pre-toggle viewport position across BB `positionKeeper` scroll reconciliations, detaching cleanly from bottom-attached chat viewports and yielding immediately on manual scroll input.
- **Scroll-eviction memory** - Remembers explicit open/closed toggles per message row across BB timeline virtualisation remounts (bounded in-memory LRU).
- **Clean disposal** - Removes its `<style>` element, listeners and observer when disabled or reloaded.

## Verification

```sh
pnpm test
pnpm typecheck
pnpm build
```
