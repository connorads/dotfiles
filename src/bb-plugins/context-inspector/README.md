# Context Inspector

Context Inspector shows recorded session usage, current plugin capabilities and
a reviewable future configuration edit. Its interfaces are private and changeable.

Open the existing context meter and choose **Inspect source costs**, or choose **+ → Inspect context** in an existing thread's composer. Refresh reads recorded data and keeps the open tab, Configure draft and Sources filter. A read that does not settle within 10 seconds shows as unavailable. Native diagnostics require an explicit action. A native report and a pending native read survive tab changes.

**Overview** leads with usage and available category bars. **Sources** groups
current registrations by plugin and filters by plugin, label or capability ID.
**Configure** shows the supported setting and its patch after an edit.
Session IDs, host and timestamps sit under **Session details**. Counts follow the
thread live. Refresh also re-reads the inventory, owner and saved setting.

**Open in side panel** opens the thread's **Context** tab, which the panel's own
launcher lists too. With that tab open, the composer entries go to it instead of
opening the popup. BB versions without thread tabs show the popup alone.

```mermaid
flowchart LR
  Recorded[BB recorded usage] --> Popup[Context popup]
  Inventory[Current plugin registrations] --> Popup
  Owner[Existing declarative owner] --> Preview[Patch preview]
  Preview --> Popup
  Popup --> Export[Explicit private download]
  Recorded --> Panel[Context side panel]
  History[Per-request history] --> Panel
  Trace[Codex request trace] --> Panel
  Trace --> Raw[Raw reader]
```

## Context side panel

The bar shows the whole window. Hover a colour, tile, bar or row to highlight the
same material everywhere. Click to pin it, list its eight largest items and split it
into input and output where the source reports both.

| Part | Shows |
| --- | --- |
| Share bar | What fills the window, the long-context price step and the reported auto-compact trigger |
| Context map | Material to scale. What is too small for a name and share, **Unattributed** included, folds into one **Other** tile. No map appears when one kind leaves no readable room for the rest |
| Added | Tokens each request added, one bar per request while they fit. In a longer history each bar shows the largest of a few requests, and a line says how many. From four bars on, a first request above every later one is cut and marked `off scale` |
| Total | Prompt size, with breaks at compactions and model switches |
| Cache | The share read from cache over the latest 48 requests. Requests without a warm prefix stay neutral |
| Session, Setup & rules | Tokens per bucket. **Reconciliation** holds what nothing explains |

Tab to **Added** or **Cache**, then use the arrow keys, Home and End to read each bar.
Enter pins the material of an **Added** bar. The cache share in the header covers
every request in the kept history. A failed history read says so and offers a retry.

A clear or a new provider session resets the pin, native report and Raw reader. In
the popup it also resets the open tab and draft.

A price step reads `upcoming` or `active`, from the size of the last request.
It shows neither while that size is unknown. Prices come from LiteLLM's list, read
on 2026-12-31. Models without a surcharge show no price mark. Only
Claude Code reports an auto-compact trigger, so other providers have no such tick.

### Reconciliation

The panel compares the estimated parts with the prompt size the provider measured.
Codex counts the last response in its window usage, so the headline can be larger
than the prompt. A line below the list then gives both sizes. The panel compares a Codex trace with the input tokens of the same
request, matched by time. While that request is unmeasured, for instance because it
still runs, the parts appear as plain estimates. A clock difference between the
execution host and the BB server can have the same effect.

| State | Difference | Display |
| --- | --- | --- |
| Under | Parts explain less | A hatched **Unattributed** remainder |
| Tolerance | Up to 5% over | Parts scaled to the measured total |
| Drift | 5% to 15% over | Parts scaled, with a note |
| Mismatch | Over 15% | Unscaled counts, no map or bars |

Category detail from another provider session is withheld. After a compaction or
clear the count reads `--` until the next request.

### Raw reader

**Raw** opens the last recorded Codex request in wire order: system, tools, then
messages. The strip shows each part to scale and how many tokens precede it.
Hovering a part shows it as a **Preview** in the caption without selecting it.
Tool calls split into **Whole call**, **Input**, **Output** and **Error**. Sections stop at
120,000 characters. Arrow keys, Page Up, Page Down, Home and End move the list.
Other providers do not expose their request, so they have no **Raw** button.

A ledger item opens its part of the request it was listed from. When Codex has sent
another request since, the reader says so and offers the latest one.

### Export and recording

The download button writes BB's recorded context, and any captured Codex request,
to `~/.bb/context-inspector/exports/<thread>/<time>/` on the execution host. Only
your user can read the files. `manifest.json` is written last, so a folder without
one is incomplete. Delete exports yourself.

A **Trace rec** chip stays in the thread header while Codex recording is on, or
while a Codex process may still record. Only a closed trace proves that it stopped,
so the chip also stays for an idle process, an unreadable trace and an unreachable
host. It checks again every minute. A crashed Codex leaves its trace open: delete
that bundle by hand to clear the chip.

### History

Claude Code history comes from its session transcript. The plugin keeps sizes,
times, the last message ID and the IDs of pending tool calls, never text. BB keeps only the latest usage event for other providers, so
their history starts when the plugin first saw the thread. It keeps the last 240
requests per thread and deletes them with the thread. ACP agents report no cache
counters, so **Cache** is disabled for them.

## Recorded context

The popup shows reported or estimated usage and available categories. Missing
category detail stays unavailable. Categories from a known different provider
session are withheld. Other count differences follow [Reconciliation](#reconciliation). A target change discards old responses and draft previews.

Current plugin registrations appear separately. They identify tool and skill
owners, including disabled plugins. They do not establish historical session
inclusion. The list omits descriptions and stops at 200 registrations. External
MCP tools and instruction bodies are outside this inventory.

## Future configuration

The first supported preview changes `bb-guide.introduction` in
[plugin-config.json](../../../.config/bb/plugin-config.json). The popup compares
the desired value with the current saved value. Other valid settings retain their
values. JSON formatting is normalised in the generated patch.

Choose the introduction value and select **Export private patch** to download a
patch for local review. Export does not change files, reconcile settings, stage
changes or remove prior conversation content. The patch contains existing owner
values; keep it private.

The owner reader accepts no caller-supplied path. It reads only the server-local
home's `.config/bb/plugin-config.json`, refuses symlinks and files over 256 KiB,
and requires the selected workspace to use the server's primary host.
Unsupported remote targets show an unavailable preview.

The existing owner reconciler applies all managed drift. Review its complete plan
before applying configuration through the [maintenance procedure](../../../docs/bb.md#plugin-setup).
Saved values do not prove which configuration an existing session received.
Activation depends on BB construction and provider behaviour.

## Installation and checks

The workspace [setup procedure](../README.md#setup) installs this independent
plugin. [plugins.json](../../../.config/bb/plugins.json) owns its enabled state.
The inspector contributes no agent tools, skills or instructions.

Run `pnpm test`, `pnpm typecheck` and `pnpm build` in this package.
Tests cover patch application to temporary files, malformed owner refusal,
conflicting snapshots, unavailable reads, stale targets and SDK registration.
They also cover classification, the map layout, history, private files and the panel.

The **Context inspector fixtures** navigation panel uses labelled synthetic
observations. Its plain React view needs no BB hooks, provider or credentials.
It demonstrates rendering and previews, not native Claude or Codex attachment.
`ContextInspectorPreview` in [src/preview.tsx](src/preview.tsx) mounts the real side
panel on any React page. Load [src/preview-theme.css](src/preview-theme.css) outside BB.

## Limits

BB supplies usage and optional categories, not a complete historical construction
manifest. Category labels cannot prove file or plugin inclusion. The inspector
calculates no predicted token savings. It keeps request sizes as history and writes
no configuration. Arbitrary contribution toggles are unavailable.

## Native source costs

The Overview includes a separate native report. It does not replace BB's recorded
occupancy or claim exact historical plugin inclusion. Reports join the native
session identity on the workspace execution host. Session changes discard results.

Claude Code's **Read native summary** forks the saved session without persistence
and requests its native context summary. It sends no generation prompt. Finish
active and queued work first. Native category and entry estimates can disagree;
both remain visible. The diagnostic reproduces ordinary CLI configuration, but
cannot recover BB-injected tool definitions. Custom authentication or endpoint
launch overrides refuse collection.

Codex's **Record future Codex requests** enables its native rollout trace for this
thread when its provider process next starts. Recording is off by default. Raw
files contain conversation and tool content under the execution host's private
`~/.bb/context-inspector/traces/` directory. Disabling the preference does not stop
an existing writer. No disk quota bounds an active writer.

**Read latest request** classifies captured text and tool definitions. It estimates
tokens from UTF-8 bytes: 4 per token for prose, 3.5 for code and JSON. It does not
use a verified model tokenizer. `AGENTS.md` material splits into global and project
instructions at Codex's own marker. Without that marker it all counts as project. Missing history or unsupported payloads show a gap
rather than a fabricated full count. Media costs remain unknown.

Codex collection reads trace formats 2 and 3. Codex can send only what is new since
an earlier response. For format 3, the plugin joins the recorded requests and
responses in order. For format 2, `codex debug trace-reduce` does this from an
immutable bounded copy, and only a Codex that writes format 2 accepts it.
Format 1 bundles remain unavailable. Record a new bundle for current requests.

Completed bundles older than one day, or beyond the latest three, are pruned.
**Delete recorded traces** disables future recording and refuses open bundles. It
also clears the request the Raw reader holds in memory for up to five minutes.
An uncleanly closed bundle requires manual maintenance. The plugin never stops a
running provider to delete traces.
