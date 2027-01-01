# Cache Hits for BB

Show each thread's prompt-cache state in the thread header.

## Use

On the first recorded request, zero cache reads show as `cold start · 0% cached` on hover and in the popover.
With a known lifetime, the countdown and warnings start immediately. Otherwise the first zero read shows a muted dot.
Claude Code and Codex support caching. Other providers need evidence of cache reads or writes before the chip appears.
A provider without cache telemetry leaves the header clear.

The header chip counts down to cache expiry in whole minutes, with seconds in
the last two, then shows `cold`. Without a lifetime, as on Codex, it shows the
share of the last request read from cache. The dot follows time left (green over
50%, yellow over 20%, then red). Without a lifetime, as on Codex, it follows the
hit rate (green over 80%, yellow over 50%, then red). When time is nearly out (20% or
less while warm) or a no-lifetime hit rate drops to 50% or below, the chip uses
the danger tone so its value stays visible in narrow headers and compact
viewports; cold threads keep a neutral chip with a hollow ring.

Hover the chip for last read and write tokens, the thread-wide hit rate, and
the size and idle gap of the last miss.

Click the chip for the detail popover:

- A countdown with a draining meter and the clock time the cache goes cold.
- The tokens the next request rewrites if the cache goes cold, and the write
  price: 1.25× input for the 5-minute lifetime, 2× for the 1-hour one. Read
  prices vary by model, so the popover does not quote them.
- A thread-wide summary of cached share and total misses.
- One bar per request for the last 48 (shown from the second request onward):
  cached, written, re-sent on a miss (striped), and visible uncached input. The
  legend names only the parts the chart draws, including compaction when
  present. Use the request picker (keyboard or touch) or click a bar to inspect
  a request's cached share, tokens and miss cause; an outline marks any selected
  bar other than the latest, and it stays on that request as new ones arrive. A
  gap and vertical mark before a bar mark compaction.
- The chart shows the current hit streak in requests, the longest stable prefix in turns and miss counts by likely cause.
  These figures cover the requests shown. Unexplained misses include the idle gap in the detail.
- The four most recent misses with their cause.

Threads keep history from the first request after installation.

If loading a thread's cache state fails, the chip keeps what it last showed
and tries again after 2, 4, 8 and 16 seconds, then on the thread's next
request or when you open the popover. Until a load succeeds, the chip has a dashed border (warning-coloured unless
the reading is critical, which stays red), and the popover alerts with the time
and age of the figures, greys the lead, and stripes any remaining meter fill.

The same marks show when the server cannot sync a thread, such as when its host
is offline, the transcript is missing or the thread no longer names its session
or environment. The server keeps the last reading and
returns it with `stale: true` and `updatedAt`, the time a sync last saved it.
The next sync that succeeds clears the flag.

A `~` or `est.` marks a figure no provider reports: expiry, the size of the next
rewrite and re-sent tokens. Read, written and prompt tokens are provider counts.

## How it reads usage

```mermaid
flowchart LR
  E[experimental_thread.events / thread.idle] --> S[server: sync thread]
  S -->|Codex, Pi| B[BB usage events]
  S -->|Claude Code| H[host: read new transcript bytes]
  B --> F[fold per request]
  H --> F
  F --> K[plugin kv] --> C[header chip]
```

| Provider | Source | Prompt size | Lifetime |
| --- | --- | --- | --- |
| Codex | `thread/tokenUsage/updated` | `inputTokens` (includes cached tokens) | not reported |
| Pi | `thread/tokenUsage/updated`, last request of each turn | `inputTokens + cachedInputTokens` | not reported |
| Claude Code | `~/.claude/projects/*/<session>.jsonl` | `input + cache read + cache write` | `cache_creation.ephemeral_5m/1h` |

BB sums Claude Code usage per turn, so the plugin reads per-request usage from
Claude Code's own transcript instead. The host component reads only bytes added
since the last read. It finds the session from `thread/identity` and the
config directory from `CLAUDE_CONFIG_DIR` in `provider.env-resolved`. Claude
Code logs one line per content block, so each message id counts once. Subagent
entries and other entry types are skipped. The transcript format is internal
to Claude Code and can change in any release.

A request misses when `min(previous prompt, this prompt) - cache reads` is
over 1024 tokens and over 25% of that shared prefix. The token floor is Pi's
rule (`core/cache-stats.js`). The share drops partial hits: OpenAI often
serves part of a warm prefix, and Claude Code trims old tool results
mid-prefix. Without it, about 70% of Codex misses came within a minute of the
previous request and lost a median 6% of the prefix. Compaction and context
clears reset the baseline.

A hit reads cached tokens without triggering the miss rule. A zero read, miss or compaction breaks the streak.
The longest stable span includes the request that built the prefix and subsequent hits.
This estimates reuse from token counts. It cannot verify identical prompt text.
Turns come from BB event scopes or Claude Code user message IDs. Tool results do not start a turn.
If the chart includes requests without turn IDs, the span uses requests instead.

Each miss gets the likeliest cause, most certain first:

| Cause | Signal |
| --- | --- |
| model switched | the request's `message.model` differs from the previous one; each model has its own cache |
| expired | the idle gap is longer than the cache lifetime |
| account switched | the `invalidate` RPC, or a `credential_org` transcript attachment |
| tools, skills or MCP changed | `deferred_tools_delta`, `mcp_instructions_delta` or `skill_listing` attachments |
| prompt prefix changed | a `thinking_drop` attachment with reason `prefix_mismatch`, Claude Code's own detection |
| unexplained, after N idle | nothing else explains it |

Expiry outranks the transcript signals because a resumed session re-sends its
account and tool list whether or not the cache was warm. Over 300 real
transcripts (17k requests, 222 misses): 180 expired, 27 account, 5 tools, 5
model, 5 unexplained. Only Claude Code transcripts carry them; Codex and Pi
misses show the idle gap.

Anthropic keeps each account's prompt cache separate. After an account switch,
[Claude Profiles](../claude-profiles/README.md) calls this plugin's `invalidate`
RPC. The chip shows `cold` at once.

Expiry is the last request time plus its cache lifetime, because Anthropic
refreshes a cache entry each time a request reads it. The transcript stamps
the response, not the request start, so the countdown runs a few seconds long.
Anthropic can also evict an entry early, so the countdown is an estimate.

BB keeps only recent usage events, so Codex and Pi turns from before
installation are not counted.

BB emits Pi usage once per turn, at `agent_end`, from the turn's last
request only. Pi hit rates are exact for that request. Pi misses are
undercounted: a turn that starts cold rebuilds the cache on its first request,
so its last request reads cache again.

## Develop

```sh
pnpm test
pnpm typecheck
pnpm build && bb plugin reload cache-hits
```
