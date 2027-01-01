# Cost

Cost estimates what Claude Code, Codex, Antigravity, OpenCode, Grok Build, Gemini CLI, Pi, omp and Hermes Agent requests would cost at API list prices.
Subscription plans do not bill these amounts. The figures show usage in API terms.

## Use

- The thread header chip totals API-price estimates for this thread and its sub-threads.
  Hover for the split by thread, token type and model. Amounts below one cent read `<$0.01`.
  With sub-thread spend, click for the breakdown and choose **Open Usage** for the thread's own requests.
  The thread card shows sub-thread cost or tokens separately, even when the parent has no requests.
  Otherwise, click to open Usage directly. A failed refresh keeps the last estimate, gives the chip a dashed border
  and adds when it last updated to the hover text and breakdown.
- The **Usage** page in the navigation rail shows the last 7, 30 or 90 days. Pick the period and measure (**Cost** or **Tokens**) in the page header.
  - **Cost** shows the API-price total, daily average across recorded history days, request count, token total and this month (with the plan multiple when plans are configured). When nothing in the period is priced, the hero reads `no price` and omits daily and plan figures. When some usage has no list price, a line under the total reads `Excludes N unpriced models`, with their share of tokens and names. A month total reads `(partial pricing)` when it excludes more than that line covers, such as a model last used before a seven-day period.
  - **Tokens** switches every view to total tokens (input, cache read, cache write and output), including unpriced models. The summary shows daily average, requests, prompt cache share with non-cached tokens, and monthly totals.
  - While a new period or grouping loads, the previous figures stay, dimmed and labelled with their own period.
    The thread card loads independently of the summary and stays at full strength.
    A status pill names the period that is loading without shifting the page or covering the switches. A failed load keeps them on screen with a **Retry** button.
    A retry that fails again says how many retries have failed.
    Figures kept after a failed load or refresh show when they last updated. This covers the summary, thread card, growth chart and Insights.
    Insights follows the figures on screen, not a period still loading or one that failed.
  - Daily columns stacked by provider, with provider shares in the chart caption and responsive x-axis spacing. Hover over or focus a column for its split (`Today so far` on the partial current day). The chart is one tab stop;
    Left, Right, Home and End move between days. Header switches use arrow keys, Home and End; tabs use Left, Right, Home and End so Up and Down keep scrolling. Modifier keys are ignored.
  - **Threads**: each BB thread, and each directory used outside BB, such as a terminal CLI session, with its share of period usage.
  - **Projects**: BB projects with their threads and share of period usage (paginated at 25 rows with a **Show all** toggle). Usage outside BB joins the project whose checkout contains its directory.
    The deepest checkout wins. Checkouts two segments deep or shallower, such as a home directory, never match.
  - **Models**: usage by model, with a bar and non-zero split amounts for cache reads, cache writes, input and output.
  - **Insights**: the median, mean and 90th-percentile thread, how concentrated usage is, a histogram of thread totals,
    and a keyboard-accessible scatter against length (arrow keys move between threads, Enter opens one; on touch, tapping inspects the nearest dot and shows an **Open thread** button). Unpriced threads are excluded in Cost mode and included in Tokens mode. Length is requests, turns or peak context. A table gives the median and
    per-request average in each length band, and another compares providers.
  - **Days**: every day's figures as a table.
- The header's **With sub-threads** switch folds each sub-thread into the thread that started it, across every view.
  When the header is too narrow for the sub-thread or measure switch, they move to the top of the page. The period label says when sub-threads are folded in.
- The thread card leads with the growth comparison between the last tenth and first tenth of requests (excluding unpriced requests in Cost mode), plots a peak-preserving per-request sparkline for both cost and tokens, shows `no price` and hides the cost sparkline when its models lack list prices, and puts a single model beside the title (or a list when multiple models ran).
- `bb cost backfill` reads all history. The Usage page polls progress locally while a backfill runs and shows when a backfill failed with the retry command. `bb cost status` shows progress. The [skill](skills/cost/SKILL.md) lists every command.

## How it reads usage

```mermaid
flowchart LR
  L[Provider session logs on each host] -->|host: list, read chunk| S[server: parse cursor per file]
  S --> D[(plugin SQLite: requests, cursors, sessions)]
  P[LiteLLM price file, refreshed every 6 h] --> D
  D -->|price at query time| C[thread chip]
  D --> U[Usage page]
```

Provider logs are the source, not BB events: each log line names its model, and the logs outlive BB's event retention.

| Provider | Files | One request | Key |
| --- | --- | --- | --- |
| Claude Code | `<config dir>/projects/**/*.jsonl` | `assistant` line with `message.usage` | `message.id` + `requestId` |
| Codex | `$CODEX_HOME/sessions/**`, `archived_sessions/` | `token_usage_record` line; model from the last `turn_context` | `response_id` |
| Antigravity | `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl` and `~/.local/share/agy-profiles/*/home/...` | `PLANNER_RESPONSE` line; workspace path from `conversation_summaries.db` | `<sessionId>:<step_index>` |
| OpenCode | `$XDG_DATA_HOME/opencode/opencode.db` (`~/.local/share/opencode/opencode.db`) | `session_message` (v2) and `message` (v1) `assistant` rows with `tokens` | `id` |
| Grok Build | `$GROK_HOME/sessions/*/*/usage.json` (`~/.grok/sessions/...`) | `turns[].modelUsage` entry; `cwd` from sibling `summary.json` | `<sessionId>:t<n>:<model>` |
| Gemini CLI | `~/.gemini/tmp/*/chats/session-*.{jsonl,json}` | `gemini` / `message_update` entry with `tokens`; `cwd` from `.project_root` | `<sessionId>:<id>` |
| Pi | `$PI_CODING_AGENT_DIR/sessions/**` (`~/.pi/agent/sessions/**`) | assistant `message` with `usage` | `responseId` |
| omp | `$OMP_AGENT_DIR/sessions/**` (`~/.omp/agent/sessions/**`) | assistant `message` with `usage` | `responseId` |
| Hermes Agent | `$HERMES_HOME/state.db` (`~/.hermes/state.db`) | `sessions` row with token counts | `id` |

- A request seen twice counts once, and its larger copy wins. Claude Code rewrites lines as output streams in.
  Forks, resumes and OpenCode v1→v2 migrations repeat requests under the same keys.
- Codex, Grok Build and Gemini CLI count cached tokens inside input tokens; the plugin subtracts them.
- OpenCode and Gemini CLI report reasoning/thought tokens outside output tokens; the plugin adds them to output so they price at the output rate.
- Append-only JSONL files keep a byte cursor; SQLite databases and rewritten JSON files track `mtimeMs` (including `-wal` for SQLite) and incremental timestamps. Each chunk's requests and cursor commit in one transaction.
- Each session keeps the working directory its log or metadata names, so usage outside BB groups by directory.
- Turns are messages that start work. Claude Code turns are user lines with text, not tool results, command echoes or meta lines.
  Codex turns are `task_started` events with no parent turn. Antigravity turns are `USER_INPUT` lines with `USER_EXPLICIT` source. OpenCode, Pi, omp, Gemini CLI and Hermes turns are user messages. Grok turns follow `turns[]`.
- Peak context is the largest prompt any request sent: uncached input plus cache reads and writes.
- Sub-thread spend follows parent links through all descendants, including hidden workers.
  A worker without a parent counts towards its lifecycle owner. Fork sources alone do not count.
- Sessions map to threads through each thread's `thread/identity` events. Claude Code config directories come from threads' resolved environments and the `claudeConfigDirs` setting.

## Pricing

The plugin stores token counts and prices them when read, so a new price file re-prices history.

- Cache writes split by lifetime. A 1-hour write uses LiteLLM's `_above_1hr` rate, or twice input where that rate is missing.
- A request past a model's long-context threshold uses the long-context rates for all its tokens. The threshold is 200k or 272k tokens.
- Fast mode uses OpenAI's `_priority` rates or Anthropic's `fast` multiplier.
- Models missing from the price file count as unpriced tokens rather than $0.

The price file is downloaded from LiteLLM's GitHub. A file with fewer than 50 usable chat models is rejected, and the last good copy stays in use.
A tampered file can only change the estimates.

## Colours

Each provider has one colour in fixed order: Claude Code, Codex, Antigravity, OpenCode, Grok Build, Gemini CLI, Pi, omp, Hermes Agent. BB has no categorical chart palette, so the
plugin defines its own with `light-dark()`, checked with the dataviz palette validator against both surfaces.
Token types use one ink at four strengths, so they never read as providers.

## Settings

| Setting | Use |
| --- | --- |
| `claudeConfigDirs` | Extra Claude Code config directories, one per line. `~` and whole-segment `*` work. |
| `plans` | Subscription prices as `Name = monthly dollars`, one per line, for the plan-value multiple. |

## Limits

- Live updates follow a thread going idle, and a scan runs every 15 minutes. A new host starts from the past day until a backfill.
- Codex `.jsonl.zst` archives are not read.
- Day boundaries follow the BB server's local time zone.
