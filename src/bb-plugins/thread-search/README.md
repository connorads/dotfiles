# Thread Search

Hybrid semantic and BM25 search across active and archived BB threads, exposed as a keyboard-first palette overlay, a `bb thread-search` CLI, and a `thread_search` agent tool.

## Use

Open Thread Search from any surface:

- **Desktop shortcut.** Press `Cmd+Shift+K` (`Ctrl+Shift+K` on Linux and Windows) or run **Search threads (semantic)** from the command palette to toggle the floating search overlay.
- **Left rail.** Select **Semantic search** in the sidebar navigation rail to open the full-screen search page (`/plugins/thread-search/search`), or Cmd-click to open it in a split pane.
- **Composer `+` menu.** Choose **Mention thread** in any composer `+` menu to search and insert `@thread:<id>` straight into your draft.
- Filter by lifecycle (**All**, **Active**, or **Archived**) and by project from the top filter bar.
- Check the footer status pill for index state (`Hybrid · N threads`, `BM25 · indexing X/Y`, or `BM25 only` with a tooltip if the local embedding model is unavailable).
- Run `bb thread-search "<query>"` (or `bb thread-search --status --json`) from a terminal, or let agents call the `thread_search` tool documented in [skills/thread-search/SKILL.md](skills/thread-search/SKILL.md).

## Shortcuts

| Shortcut | Action |
| --- | --- |
| `Cmd+Shift+K` (`Ctrl+Shift+K`) | Toggle the thread search overlay (rebind in **Settings -> Keyboard**) |
| `ArrowUp` / `ArrowDown` | Move through search results |
| `Enter` | Open the selected thread at its matching message and close |
| `Cmd+Enter` / `Ctrl+Enter` | Open the selected thread in a split pane and close |
| `Tab` | Insert `@thread:<id>` with a trailing space into the active composer and focus it, or copy `@thread:<id>` to the clipboard when no composer is active |
| `Esc` | Close the overlay |

## Design

```mermaid
flowchart LR
  Overlay[app.tsx · SearchOverlay] -- RPC --> Server[server.ts · RPC / CLI / Tool]
  CLI[bb thread-search] --> Server
  Agent[thread_search tool] --> Server
  Server --> Service[src/service.ts · Indexer & Query]
  Service --> Core[src/core · Chunking, RRF & Snippets]
  Service --> SQLite[(SQLite FTS5 + Vectors)]
  Service --> Embedder[Local Embedder Adapter]
  Service --> Threads[BB Thread Source Adapter]
```

- **Shared contract ([contracts.ts](contracts.ts)).** Zod schemas validate RPC inputs and outputs (`search`, `status`, `projects`, `reindex`).
- **Pure core (`src/core/`).** Handles turn chunking, hybrid Reciprocal Rank Fusion, and highlighted snippet extraction without I/O.
- **Graceful fallback.** When the local embedding runtime or model is unavailable, searches automatically fall back to SQLite FTS5 BM25 lexical ranking and surface `BM25 only` in the overlay status pill.
- **Overlay UI ([src/ui/overlay.tsx](src/ui/overlay.tsx), [src/ui/store.ts](src/ui/store.ts)).** Uses an external store with `useSyncExternalStore`, 80 ms debounced typing queries, immediate filter queries, and monotonic request IDs so stale responses never overwrite newer results.

## Verification

Run the checks from this directory:

```zsh
pnpm test
pnpm typecheck
pnpm lint
pnpm build
```

After loading the plugin in BB, press `Cmd+Shift+K`, search for an archived thread, confirm highlights and the `Archived` badge render, and verify `Enter`, `Cmd+Enter`, `Tab`, and `Esc`.
