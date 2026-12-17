# Claude Experiments for BB

Show a quiet thread-header chip whenever a Claude Code session logs a non-empty Anthropic `atis` experiment token.

## Use

- **Hidden by default:** Non-Claude threads and baseline Claude Code sessions (`"atis": ""`) render nothing.
- **Header chip:** Appears beside Cache Hits and Cost as `exp <short-hash>` with an amber dot when a session latches a non-empty `atis` value. If a later turn drops back to baseline, the chip stays muted as `was <short-hash>` with a hollow dot.
- **Popover:** Click the chip to inspect the full `atis` token, any matching `experimentKey` from `clientDataCacheSlots` in `.claude.json`, request and latch counts, public model and effort, and a one-click copy button for the `xhigh` effort-number probe.

## How it reads transcripts

```mermaid
flowchart LR
  E[experimental_thread.events / thread.idle / first open] --> S[server: sync thread]
  S -->|Claude Code| H[host: read new JSONL bytes + slot key]
  H --> F[fold atis-latch and turns]
  F --> K[plugin kv] --> C[header chip]
```

- Resolves the Claude Code session from `thread/identity` and `CLAUDE_CONFIG_DIR` from `provider.env-resolved`.
- Reads only appended bytes from `<config dir>/projects/*/<session>.jsonl` after the saved offset.
- Syncs lazily on first open so historical threads show past experiments immediately, then stays live on thread events and idle notifications.
- Reads only `clientDataCacheSlots[].data.atis` and `experimentKey` from `.claude.json` when a non-empty `atis` appears.

## Limits

- `atis-latch` is an undocumented Claude Code transcript field and can change or disappear in any release.
- A non-empty `atis` token proves Anthropic bucketed the session into an experiment, not whether that experiment swaps model weights versus prompt or behaviour tuning.

## Develop

```sh
pnpm test
pnpm typecheck
pnpm build && bb plugin reload claude-experiments
```
