---
name: firecrawl
description: |
  Any live-web task via the Firecrawl CLI — including ordinary web research: searching the web, reading or extracting pages, gathering sources, discovering site URLs, bulk extraction, downloading a site, change alerts, or pages needing clicks/login — web only; local files route to firecrawl-parse. For US legal or regulatory questions use gov; for papers use firecrawl-research-index; for library, API, error, or bug questions use firecrawl-developer-index.
allowed-tools:
  - Bash(firecrawl *)
---

# Firecrawl CLI

Search, scrape, and interact with the web. Returns clean markdown optimized for LLM context windows.

Run `firecrawl --help` or `firecrawl <command> --help` for full option details. For app integration or outcome workflows (research briefs, SEO audits, etc.), route to the `firecrawl-build` / `firecrawl-workflows` skills — see [When to Load References](#when-to-load-references).

## Prerequisites

Check with `firecrawl --status` (or `firecrawl status --json` for machine-readable output showing auth state and local cache status, plus concurrency limit and remaining credits when authenticated). For install, authentication (including the keyless free tier), and setup verification, see [rules/install.md](rules/install.md). For output handling guidelines, see [rules/security.md](rules/security.md).

## Workflow

<!-- LOCAL PATCH (connorads dotfiles): upstream widened this skill to claim any web task and deleted its own "do NOT trigger for local file operations, git commands, deployments, or code editing" guard; native web tools stay the default for plain search and page reads. --> Reach for Firecrawl when the task needs what it uniquely does: scraping a specific URL, crawling or mapping a site, bulk or structured extraction, downloading a site, interacting with a page (clicks, forms, pagination, login), or monitoring pages for changes. For ordinary web search and reading a page, prefer the runtime's own web tools. Do NOT trigger for local file operations, git commands, deployments, or code editing tasks.

For structured datasets, first check for a suitable workflow or data provider using the `search skill`. Read a known page directly; reuse a selected contract instead of repeating discovery.

Follow this escalation pattern:

1. **Search** - Start with the actual question. Find web sources and relevant structured-data tools through semantic and domain matching.
2. **Inspect + Scrape** - For a tool match, use `list <provider> <capability> --pretty` if its contract is missing, then execute with `scrape <provider/capability> --options '<JSON>'`. For a URL, scrape its content directly.
3. **Map + Scrape** - Large site or need a specific subpage. Use `map --search` to find the right URL, then scrape it.
4. **Crawl** - Need bulk content from an entire site section (e.g., all /docs/).
5. **Monitor** - Need recurring checks or ongoing alerts. Prefer setting a monitor with `--page` plus `--goal` instead of doing repeated one-off scrapes.
6. **Interact** - Scrape first, then interact with the page (pagination, modals, form submissions, multi-step navigation).

| Need                        | Command               | When                                                            |
| --------------------------- | --------------------- | --------------------------------------------------------------- |
| Find pages on a topic       | `search`              | No specific URL yet                                             |
| Find research papers        | `research`            | Biomedical/clinical/scientific literature — use the paper index |
| Answer a coding question    | `developer`           | Issues, merged PRs, READMEs, and docs — not a general web page  |
| Find US law or regulation   | `gov`                 | US statutes, regulations, codes, and court opinions             |
| Get a page's content        | `scrape`              | Have a URL, page is static or JS-rendered                       |
| Scrape a list of known URLs | `batch-scrape`        | Many URLs, non-markdown formats, JSON extraction, or a webhook  |
| Find URLs within a site     | `map`                 | Need to locate a specific subpage                               |
| Bulk extract a site section | `crawl`               | Need many pages (e.g., all /docs/)                              |
| AI-powered data extraction  | `agent`               | Need structured data from complex sites                         |
| Interact with a page        | `scrape` + `interact` | Content requires clicks, form fills, pagination, or login       |
| Download a site to files    | `x download`          | Save an entire site as local files                              |
| Parse a local file          | `parse`               | File on disk (PDF, DOCX, XLSX, etc.) — not a URL                |
| Watch pages for changes     | `monitor`             | Schedule recurring scrapes/crawls, diff against snapshots       |

For detailed command reference, run `firecrawl <command> --help`.

For US legal or regulatory source discovery, start with `firecrawl gov "<question, jurisdiction, and date>" --limit 10`. To narrow, add `--jurisdiction`, `--court`, `--court-type`, `--cites`, or `--domain`; filters keep only pages the index has labeled, so a filtered search can leave out relevant pages. If the user supplies a source URL, read it directly with `scrape`. Results are excerpts, not a guarantee of official-only sources or current governing law: verify the issuer, jurisdiction, enacted/effective status, and version before citing a controlling section and supporting passage. Ask for a missing jurisdiction before identifying the governing rule. Use general search for non-US questions or missing coverage; no hits does not establish that no applicable law exists.

**Done when:** the narrowest suitable command has completed the request, its output was inspected, and the answer cites the saved source files.

**Scrape vs interact:**

- Use `scrape` first. It handles static pages and JS-rendered SPAs.
- Use `scrape` + `interact` when you need to interact with a page, such as clicking buttons, filling out forms, navigating through a complex site, infinite scroll, or when scrape fails to grab all the content you need.
- For web searches, use `search` — interact is for acting on a specific page.

**Monitor:** Bias toward `monitor` when the user's goal is ongoing change detection, alerting, or repeated checks over time — not another one-off scrape. Goal writing, schedules, target modes, and JSON-mode change tracking are documented in `firecrawl-monitor`.

**Reuse fetched content:**

- `search --scrape` already fetches full page content. Reuse it instead of re-scraping those URLs.
- Check `.firecrawl/` for existing data before fetching again.

## Large results and Alexandria


`search` discovers web results and tools, `list` reveals a selected tool's contract, and `scrape <provider/capability> --options '<JSON>'` executes it. Inspect only the contracts needed for the task.

A client context/output error does not prove the provider failed. Keep the request/scrape ID and inspect saved output or use `scrape firecrawl/bash` against the retained result before repeating the request. Use the installed CLI help and retained-result contract; load `firecrawl-scrape` recovery guidance only if that companion is installed. Do not assume the client can signal an overflow back to the tool, or that Bash supports search IDs or every provider's retained data.

## Optional companion guidance

Load a named companion only if it is already installed. Otherwise use the installed CLI's `--help` and provider contract, and report any remaining guidance gap. Do not acquire unreviewed skills automatically.

### Companion tasks

- **Searching the web or finding sources first** -> `firecrawl-search`
- **Finding research papers (biomedical, clinical, or scientific literature; PubMed, bioRxiv, medRxiv, arXiv)** -> `firecrawl-research-index`. Use the paper index instead of scraping PubMed or Google Scholar by hand; `search --categories research` is a website filter, not the paper index.
- **Answering a library, API, error, or known-bug question from issues, merged PRs, READMEs, or docs** -> `firecrawl-developer-index`
- **Scraping a known URL** -> `firecrawl-scrape`
- **Scraping a list of known URLs as one job (batch scrape) or extracting JSON with a schema** -> `firecrawl-scrape`
- **Finding URLs on a known site** -> `firecrawl-map`
- **Bulk extraction from a docs section or site** -> `firecrawl-crawl`
- **AI-powered structured extraction from complex sites** -> `firecrawl-agent`
- **Clicks, forms, login, pagination, or post-scrape browser actions** -> `firecrawl-interact`
- **Downloading a site to local files** -> `firecrawl-download`
- **Parsing a local file (PDF, DOCX, XLSX, HTML, etc.)** -> `firecrawl-parse`
- **Detecting content changes on a website and getting notified by webhook or email (pricing, jobs, posts, docs, status pages, anything ongoing)** -> `firecrawl-monitor`
- **Install, auth, or setup problems** -> [rules/install.md](rules/install.md)
- **Output handling and safe file-reading patterns** -> [rules/security.md](rules/security.md)
- **Integrating Firecrawl into an app, adding `FIRECRAWL_API_KEY` to `.env`, or choosing endpoint usage in product code** -> the [firecrawl-build skills](https://github.com/firecrawl/skills/tree/main/skills/build) (`firecrawl-build-onboarding`, `-scrape`, `-search`, `-interact`). They live in a separate repo and are **not** vendored here; do not run `firecrawl setup build`, which installs skills globally into every detected editor. <!-- LOCAL PATCH (connorads dotfiles): upstream moved a `firecrawl setup build` install directive into SKILL.md, outside the rules/install.md the firecrawl-mise patch covers; skills are vendored through the review flow, not installed at task time. -->
- **Producing Firecrawl-powered deliverables such as research briefs, SEO audits, QA reports, lead lists, knowledge bases, or design-system extraction** -> use the `firecrawl-workflows` skills (already installed alongside this CLI skill). These skills infer from context first and ask only short blocking questions when needed.

## Output & Organization

Unless the user specifies to return in context, write results to `.firecrawl/` with `-o`. Add `.firecrawl/` to `.gitignore`. Always quote URLs - shell interprets `?` and `&` as special characters.

```bash
firecrawl search "react hooks" -o .firecrawl/search-react-hooks.json --json
firecrawl scrape "<url>" -o .firecrawl/page.md
```

Naming conventions:

```
.firecrawl/search-{query}.json
.firecrawl/search-{query}-scraped.json
.firecrawl/{site}-{path}.md
```

Read output files incrementally with `grep`, `head`, or bounded reads:

```bash
wc -l .firecrawl/file.md && head -50 .firecrawl/file.md
grep -n "keyword" .firecrawl/file.md
```

Single format outputs raw content. Multiple formats (e.g., `--format markdown,links`) output JSON. Use `jq` to work with JSON output, e.g. `jq -r '.data.web[].url' .firecrawl/search.json`.

### Piping, Shaping, Keyless, and Dry-Run

- **Unix piping & JSONL**: Use `search --urls` to emit one deduplicated URL per line, pipe into `scrape --stdin --jsonl` or `batch-scrape --stdin` (or `--urls-file -`), and use `search --jsonl` or `map --jsonl` for compact NDJSON streams.
- **Output shaping**: Use `--select <dot.paths>` on `scrape`, `search`, and `map` (implies JSON output unless `--jsonl` is set) and `--max-chars <n>` on `scrape` and `search` to bound text content fields without truncating URLs or IDs.
- **Search v2 filters**: Narrow `search` with `--include-domains`, `--exclude-domains`, `--from`/`--to` (`YYYY-MM-DD`, mutually exclusive with `--tbs`), `--lane instant|ultra`, `--sources papers`, and `--pretty`.
- **Keyless override**: Pass `--keyless` (alias `--anonymous`) on `scrape`, `search`, `parse`, or `interact` to force the keyless cloud tier and ignore stored credentials or `FIRECRAWL_API_KEY`.
- **Local dry-run**: Pass `--dry-run` on `scrape`, `search`, `map`, `crawl`, `batch-scrape`, `parse`, `agent`, or `monitor create|update|delete|run` to validate options and preview the JSON request locally without credentials or network calls.

## Feedback

Send feedback only when the user explicitly requests it and approves the content and destination. A search, provider gap or failed scrape does not authorise a report. Use the installed CLI's `feedback --help` or `search-feedback --help` to check support before preparing a report. Do not acquire missing feedback tools or companions.

Keep approved reports small. Exclude raw outputs, full pages, credentials and unrelated task content. Honour `FIRECRAWL_NO_ENDPOINT_FEEDBACK=1`; do not bypass it.

## Parallelization

Run independent operations in parallel. Check `firecrawl --status` for concurrency limit:

```bash
firecrawl scrape "<url-1>" -o .firecrawl/1.md &
firecrawl scrape "<url-2>" -o .firecrawl/2.md &
firecrawl scrape "<url-3>" -o .firecrawl/3.md &
wait
```

For interact, scrape multiple pages and interact with each independently using their scrape IDs.

## Credit Usage, Activity, Profiles, and Updates

```bash
firecrawl credit-usage
firecrawl credit-usage --json --pretty -o .firecrawl/credits.json
firecrawl credit-usage history
firecrawl credit-usage history --bin day --by-endpoint --json
firecrawl activity --endpoint scrape --limit 20
# --follow polls indefinitely; always bound it or stop it explicitly:
timeout 30 firecrawl logs --follow --jsonl
firecrawl interact profiles
# Only when the user explicitly asks to delete this profile (irreversible, no confirmation prompt):
firecrawl interact profiles delete my-profile
firecrawl update --check --json
```
