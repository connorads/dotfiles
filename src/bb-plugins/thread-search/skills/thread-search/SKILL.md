---
name: thread-search
description: Search active and archived BB threads with hybrid semantic embeddings and SQLite FTS5 BM25 ranking using the thread_search agent tool or bb thread-search CLI. Use when locating prior conversations, archived decisions, or cross-project thread references by concept or exact terms.
---

# Thread Search

Search across active and archived BB threads using local hybrid retrieval (SQLite FTS5 BM25 plus local vector embeddings fused with Reciprocal Rank Fusion).

## Agent tool: `thread_search`

Call `thread_search` when you need to find earlier threads by topic, error message, symbol, or decision without manually browsing history.

| Parameter | Type | Default | Purpose |
| --- | --- | --- | --- |
| `query` | `string` | required | Natural-language or keyword query (up to 500 characters). Empty string returns recent matching threads. |
| `lifecycle` | `"all" \| "active" \| "archived"` | `"all"` | Filter by thread archive state. |
| `projectId` | `string \| null` | `null` | Restrict results to one BB project ID. |
| `limit` | `number` | `10` | Maximum hits to return (`1` to `50`). |

## CLI: `bb thread-search`

Run searches or inspect the index from a terminal:

```zsh
bb thread-search "rotating session keys" --lifecycle all --limit 10
bb thread-search "sqlite wal lock" --lifecycle archived --project proj_abc --json
bb thread-search --status --json
bb thread-search --reindex
bb thread-search --reindex --force
```

| Flag | Purpose |
| --- | --- |
| `--lifecycle <all\|active\|archived>` | Filter active, archived, or all visible threads (default `all`). |
| `--project <projectId>` | Restrict results to one project ID. |
| `--limit <1..50>` | Cap returned hits (default `20`). |
| `--status` | Print current index and embedder status. |
| `--reindex` | Start a background reindex pass. |
| `--force` | Rebuild stored chunks and embeddings for all visible threads with `--reindex`. |
| `--json` | Emit raw JSON matching the RPC contract. |

## JSON output shape

`thread_search` and `bb thread-search "<query>" --json` return:

```json
{
  "hits": [
    {
      "threadId": "thr_abc123",
      "projectId": "proj_xyz",
      "projectName": "Core Platform",
      "title": "Migrate auth middleware",
      "archived": false,
      "updatedAt": 1766958000000,
      "score": 0.94,
      "matchKind": "hybrid",
      "snippet": "Switched session cookie verification to rotating keys.",
      "highlightRanges": [{ "start": 9, "end": 16 }],
      "messageSeq": 12
    }
  ],
  "durationMs": 14,
  "mode": "hybrid",
  "status": {
    "indexedThreads": 2803,
    "totalVisibleThreads": 2803,
    "embeddedThreads": 2803,
    "totalChunks": 7400,
    "backfilling": false,
    "embedderState": "ready",
    "embedderDetail": null
  }
}
```

Reference returned threads in BB replies with `@thread:<threadId>` (or `@thread:<threadId>#msg=<messageSeq>` when `messageSeq` is non-null).

## Fallback behaviour

- **Hybrid (`mode: "hybrid"`).** Runs both BM25 lexical matching and local vector similarity, then fuses rankings with RRF.
- **BM25 fallback (`mode: "bm25"`).** Used automatically when the local embedding model or runtime is unavailable (`embedderState: "unavailable"` with reason in `embedderDetail`), or while vector backfill is still catching up. Search stays available with lexical snippets and highlights.
- **Recent listing (`mode: "recent"`).** Returned when `query` is blank, ordered by most recent update within the active filters.
