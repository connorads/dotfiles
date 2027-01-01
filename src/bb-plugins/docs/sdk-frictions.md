# BB SDK frictions

This file tracks open gaps in the BB plugin SDK, desktop app, providers, and CLI that force a local workaround or block a feature. Retired fixes, debunked claims, and merged duplicates live in [sdk-frictions-archive.md](./sdk-frictions-archive.md).

Search both this file and the archive before adding a new entry. Extend an existing entry rather than adding a duplicate. Update entries in place in the present tense; keep history in Git.

Do not record security issues here. This repo is public; report them to BB privately.

Validate formatting after edits with `node src/bb-plugins/scripts/check-frictions.mjs`.

## Entry format

```markdown
### <Short name of the missing capability>

- Found: YYYY-MM-DD, <plugin>, BB <version>, SDK <version>
- Verified: YYYY-MM-DD, BB <version>, SDK <version> (observed | code-read | unverified)
- Status: open | partial | tracked | ready-to-retire
- Category: sdk-gap | app-bug | provider | cli | other
- Upstream: none | exact [#NNN](https://github.com/get-bb/bb/issues/NNN) | partial [#NNN](https://github.com/get-bb/bb/issues/NNN) (missing: <gap>)
- Wanted: <the user-visible outcome>
- Gap: <the current verified gap only>
- Workaround: <what the plugin does instead, with file links>, or none
- Ask: <the smallest upstream change that removes the workaround>
- Evidence: <file:line, commits, or @thread ids; max about 4>
```

When BB ships a fix, move the entry to `## Ready to retire` with `Status: ready-to-retire`. After deleting the local workaround in its own commit, move a one-line summary to [sdk-frictions-archive.md](./sdk-frictions-archive.md).

## Ready to retire

### Plugin pickers cannot open their own settings

- Found: 2026-11-18, executor, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: ready-to-retire
- Category: sdk-gap
- Upstream: exact [#5014](https://github.com/get-bb/bb/issues/5014) (fixed by PR #7954)
- Wanted: open Executor settings with a click or tap from the connection picker.
- Gap: Fixed in BB 0.52.1. The picker can open Executor settings with useBbNavigate().experimental_toSettings(). Omitting the target selects the calling plugin.
- Workaround: render the existing settings component inside the picker ([popover.tsx](../executor/popover.tsx)). Retirement: Executor uses the 0.6.37 catalogue pin. Update its types, close the picker and navigate. Only the inline settings branch becomes redundant.
- Ask: Retire local workaround and move entry to archive. Executor uses the 0.6.37 catalogue pin. Update its types, close the picker and navigate. Only the inline settings branch becomes redundant.
- Evidence: `BbNavigate` and `experimental_sidebarFooter` SDK declarations.

### Persistent message metadata

- Found: 2026-10-19, chat-timestamps, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: ready-to-retire
- Category: sdk-gap
- Upstream: related [#1533](https://github.com/get-bb/bb/issues/1533)
- Wanted: visible chronology markers between message groups without opening action menus.
- Gap: Fixed in BB 0.52.1. app.slots.experimental_messageMetadata is the requested slot. Its default 'above' placement is always visible and receives the message id, threadId, messageSeq, turnId, role and createdAt. It renders for user and assistant messages, and it is in the installed 0.52.1 app bundle.
- Workaround: a null overlay reads deferred timeline metadata through `useSdk`. A module store joins recorded `startedAt` values to `data-timeline-row-id`. A content script adds gap markers and requests missing times when rows appear. Row selectors and thread-prefixed IDs depend on BB's markup. Retirement: The overlay, MutationObserver and DOM row matching are still live on SDK 0.6.37. Raise the SDK pin and move rendering to the slot. Keep the timeline read for predecessor times.
- Ask: Retire local workaround and move entry to archive. The overlay, MutationObserver and DOM row matching are still live on SDK 0.6.37. Raise the SDK pin and move rendering to the slot. Keep the timeline read for predecessor times.
- Evidence: [bridge.tsx](../chat-timestamps/bridge.tsx), [labels.ts](../chat-timestamps/labels.ts)

### MCP servers once for every provider, scoped per thread

- Found: 2026-10-17, executor, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: ready-to-retire
- Category: sdk-gap
- Upstream: partial [#4451](https://github.com/get-bb/bb/issues/4451)
- Wanted: add an MCP server once, and every agent and Claude account in a chosen project or thread gets it.
- Gap: Fixed in BB 0.52.1. 0.52.1 bundles MCP connections (bb--mcp-gateway). You add a server once, set access per project or thread, and every agent reaches it through stable search and call tools. In 0.52.1 it sits behind the mcpGateway experiment. On main the experiment has graduated, and it is an ordinary plugin that is off by default. The entry's context claims are also stale, since configure() and tool calls now receive thread and project.
- Workaround: the executor plugin registers MCP tools and reloads itself when the list is known. Separate entries per scope, each toggled globally. [claude-connectors](../claude-connectors/server.ts) gives every session its tools and checks access per call. Retirement: Keep the Executor and claude-connectors plugins. Executor adds approval cards, grants and its own UI, and connectors use claude.ai accounts. Only the per-scope entries and self-reload for generic MCP servers can retire, after upgrading and enabling the gateway.
- Ask: Retire local workaround and move entry to archive. Keep the Executor and claude-connectors plugins. Executor adds approval cards, grants and its own UI, and connectors use claude.ai accounts. Only the per-scope entries and self-reload for generic MCP servers can retire, after upgrading and enabling the gateway.
- Evidence: @thread:thr_gphz9jr2wb, commit `615faf0f`, @thread:thr_bfkcq2ncri

### Native Claude usage retains retired plan names

- Found: 2026-10-31, Agent Switcher, SDK 0.6.49
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: ready-to-retire
- Category: provider
- Upstream: related [#6685](https://github.com/get-bb/bb/issues/6685)
- Wanted: Personal Claude usage displays Max and Ultra plan names.
- Gap: Fixed in BB 0.52.1. The native Claude source returns Ultra live, both in bb settings usage and in its provider-usage resource. The formatter capitalises the name Claude Code supplies and builds no multiplier label. Upstream reports match: #6685 shows 'Max (20x)' on 0.48.0, and #7644 shows 'Ultra' on 0.49.0. The formatting code is the same in 0.52.1 and main.
- Workaround: Agent Switcher normalises the two known personal labels after collection, including refreshed observations. Team labels and unknown labels pass through. Retirement: The native-row call to normaliseClaudePlanLabel in usage/overview.ts can go. account.ts still builds 'Max (20x)' for profiles itself, so make it emit Ultra or Max directly before deleting the helper.
- Ask: Retire local workaround and move entry to archive. The native-row call to normaliseClaudePlanLabel in usage/overview.ts can go. account.ts still builds 'Max (20x)' for profiles itself, so make it emit Ultra or Max directly before deleting the helper.
- Evidence: [plan formatter](../claude-profiles/src/accounts/account.ts), [collector merge](../claude-profiles/src/accounts/usage/overview.ts), [Anthropic plan definition](https://support.claude.com/en/articles/17728952-what-is-the-ultra-plan).

### Claude fork and side chat ignore the account config dir

- Found: 2026-10-02, claude-profiles, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: ready-to-retire
- Category: provider
- Upstream: exact [#6358](https://github.com/get-bb/bb/pull/6358)
- Wanted: fork or side chat on a thread that runs on a non-default Claude account.
- Gap: Fixed in BB 0.52.1. BB 0.52.1 and main route side chats through fork. The Claude bridge resolves fork, resume and transcript reads from the session environment. Retire only the fork staging workaround.
- Workaround: forks work only on Default ([claude-profiles/README.md](../claude-profiles/README.md)). The plugin copies the transcript on switch. See `spikes/session-context/README.md` (ignored research). For forks on a named account, including side chats, the `message.dispatch` hook links the source's account project dir into Default as `~/.claude/projects/+bb-fork-stage-<forkThreadId>` ([fork-stage.ts](../claude-profiles/src/accounts/fork-stage.ts)). The bridge then finds the source and writes the fork into the account. The link goes when the fork has its session or fails, with a five-minute sweep as a backstop. Delete it when a stock bridge forks with the launch env. Rejected: an account-wide shared `projects/` store (cross-account retention sweep, shared memory and listings, lossy migration of 10 diverged sessions), a context-seeded side chat (about half the session context, a second menu item, 400-600 lines) and Default-only use. Spikes: `spikes/side-chat-{staged-fork,shared-store,seeded}/`. Retirement: Local claude-profiles/server.ts:97-130,229,251 still stages, removes and sweeps symlinks. Retire those and the equivalent spike patch 04. Keep profile binding and transcript transfer on switch.
- Ask: Retire local workaround and move entry to archive. Local claude-profiles/server.ts:97-130,229,251 still stages, removes and sweeps symlinks. Retire those and the equivalent spike patch 04. Keep profile binding and transcript transfer on switch.
- Evidence: @thread:thr_zzwj5k863r, @thread:thr_fqyne6kvdz, @thread:thr_vdwff57q6d, @thread:thr_rbf6afrp8v, commits `e555e65`, `2c4f4186`

### Queued limit retry blocks account switching

- Found: 2026-10-18, claude-profiles, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: ready-to-retire
- Category: app-bug
- Upstream: related [#6172](https://github.com/get-bb/bb/issues/6172)
- Wanted: switch a rate-limited thread to another account and retry now.
- Gap: Fixed in BB 0.52.1. BB exposes retry rows and can send the existing row now, preserving its attempt. The profile plugin must finish switching before explicit send. Normal thread retry still rejects duplicates.
- Workaround: `bb thread stop`, `bb thread queue delete`, switch, then `bb thread retry`. Retirement: Retire the stop-delete-retry recipe once the local switch finishes before send. Keep the pending-switch logic and verify delivery. The built-in command cannot guarantee account ordering.
- Ask: Retire local workaround and move entry to archive. Retire the stop-delete-retry recipe once the local switch finishes before send. Keep the pending-switch logic and verify delivery. The built-in command cannot guarantee account ordering.
- Evidence: @thread:thr_k8h8gbmkid, @thread:thr_dys4fhvc4c, @thread:thr_ah4vmi2dy6

### Plugin shortcuts do not fire while a terminal has focus

- Found: 2026-10-14, git-glance, vox, caffeine, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: ready-to-retire
- Category: app-bug
- Upstream: exact [#7888](https://github.com/get-bb/bb/pull/7888)
- Wanted: popover shortcuts such as Alt+K and Alt+G that work anywhere.
- Gap: Fixed in BB 0.52.1. BB 0.52.1 and main route available app-wide Alt+G and Alt+K bindings through xterm's custom key handler. Shell keys and clipboard handling remain separate.
- Workaround: a capture listener on the selected terminal works around this in [run-in-terminal](../run-in-terminal/app.tsx); other shortcuts remain blocked. Retirement: Replace run-in-terminal/QuoteOverlay.tsx:82-95 only after registering both Ctrl+Shift+Y variants and preserving selection checks. No extra listener is needed for registered popover commands.
- Ask: Retire local workaround and move entry to archive. Replace run-in-terminal/QuoteOverlay.tsx:82-95 only after registering both Ctrl+Shift+Y variants and preserving selection checks. No extra listener is needed for registered popover commands.
- Evidence: @thread:thr_vprg2gtvp7, @thread:thr_iang4iumus

### Plugin dialogs sit under the native browser panel

- Found: 2026-11-04, claude-profiles, chip, BB 0.48.0, SDK 0.6.49
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: ready-to-retire
- Category: sdk-gap
- Upstream: exact [#3812](https://github.com/get-bb/bb/issues/3812)
- Wanted: chip popovers and centred plugin modals stay visible while the browser panel is open.
- Gap: Fixed in BB 0.52.1. Version 0.52.1 already supplies the hook for custom popovers and registry dialogs. It hides the native view while any participating overlay remains open. Local adoption is outstanding.
- Workaround: none yet. Close the browser panel before opening the popover. Retirement: Replace the vendored stub and call the registry hook while ChipPopover is open before retiring manual panel closure. Keep separate native-dialog keyboard modality handling separate.
- Ask: Retire local workaround and move entry to archive. Replace the vendored stub and call the registry hook while ChipPopover is open before retiring manual panel closure. Keep separate native-dialog keyboard modality handling separate.
- Evidence: [ChipPopover](../chip/popover.tsx), @thread:thr_36kydsm27n

### Incremental Markdown streaming splits inside open `<details>` blocks

- Found: 2026-12-04, markdown-details, BB 0.50.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: ready-to-retire
- Category: app-bug
- Upstream: related [#8547](https://github.com/get-bb/bb/issues/8547) (fixed by PR #8548)
- Wanted: Native `<details><summary>` disclosures with GitHub-style blank lines (required by CommonMark for nested Markdown lists and fenced code) stream cleanly without mid-block splits or open-state resets.
- Gap: Fixed in BB 0.52.1. The specific mid-disclosure split is fixed in 0.52.1. Retire the obsolete two-preview workaround only. Keep independent virtualised remount persistence and separate `<details>` scroll-anchoring.
- Workaround: [Markdown Details](../markdown-details/details.ts) keys open state monotonically across `[data-timeline-row-id]` (spanning both previews) and restores explicit user toggles on merge and virtualised remount; final settled Markdown heals once streaming finishes. Retirement: Markdown Details still stores user toggles by row, ordinal and summary. Its test simulates the historical settled and tail merge. Retain the shared store for remounts.
- Ask: Retire local workaround and move entry to archive. Markdown Details still stores user toggles by row, ordinal and summary. Its test simulates the historical settled and tail merge. Retain the shared store for remounts.
- Evidence: Installed BB 0.50.1 `thread-detail-BHTBAR-8.js` (`incrementalBlocks` splitter) and [Markdown Details](../markdown-details/details.test.ts).

### Selection-menu message actions have no success confirmation feedback

- Found: 2026-12-30, draft-cards, BB 0.52.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: ready-to-retire
- Category: sdk-gap
- Upstream: none
- Wanted: Give brief visual confirmation when a user triggers a copy action from `messageAction.experimental_selectionItem`.
- Gap: Fixed in BB 0.52.1. confirm() is still a no-op from the selection menu, as documented. The entry's alternative ask was a toast helper, and that exists: import toast from sonner and call toast.success. BB's own Git plugin does this after copying a commit SHA.
- Workaround: [app.tsx](../draft-cards/app.tsx) stays silent on success and surfaces `experimental_showErrorToast` only when copy fails. Retirement: The silent success path is still live in draft-cards. Replace it with toast.success and add sonner as a type-only devDependency, as claude-profiles does with 1.7.4.
- Ask: Retire local workaround and move entry to archive. The silent success path is still live in draft-cards. Replace it with toast.success and add sonner as a type-only devDependency, as claude-profiles does with 1.7.4.
- Evidence: `@get-bb/plugin-sdk` `ExperimentalMessageActionRunInput.confirm` JSDoc and [SelectionAction.test.tsx](../draft-cards/ui/SelectionAction.test.tsx).

## Open: SDK gaps

### No call returns a rendered Mermaid SVG

- Found: 2027-01-01, media-quicklook, SDK 0.6.271
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: render Mermaid source into a crisp SVG for Space-on-hover Quick Look and drawer thumbnails.
- Gap: the SDK exposes no Mermaid rendering helper to plugins.
- Workaround: [media-quicklook](../media-quicklook/README.md) mounts BB's Markdown component off screen and copies the rendered SVG.
- Ask: add `renderMermaid(source)` to the plugin app SDK.
- Evidence: [media-quicklook](../media-quicklook/app.tsx)

### No way to preview text in the composer without saving it as the draft

- Found: 2027-01-01, composer-keys, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: preview earlier prompt history inside the composer without overwriting the saved draft.
- Gap: `useComposer()` writes directly to the active draft and exposes no transient preview state.
- Workaround: [composer-keys](../composer-keys/app.tsx) draws an overlay over the editor and intercepts the send buttons while previewing.
- Ask: add `composer.experimental_setPreview(draft | null)`.
- Evidence: [composer-keys](../composer-keys/app.tsx)

### Attachments are removed by path alone, so two files with one path clash

- Found: 2027-01-01, composer-keys, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: preserve and selectively remove composer attachments when merging edited prompts across hosts or projects.
- Gap: attachment removal keys only by file path, so two attachments sharing one path collide.
- Workaround: [composer-keys](../composer-keys/rewind.ts) refuses the merge and asks the user to remove one attachment.
- Ask: identify attachments by path plus `hostId` or `sourceProjectId`.
- Evidence: [rewind.ts](../composer-keys/rewind.ts)

### No slot for extra keys in the mobile terminal row

- Found: 2027-01-01, terminal-tweaks, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: none
- Wanted: render a 44 pt touch extra-key strip (`Esc`, `Tab`, `Ctrl`, arrows) alongside mobile terminal controls.
- Gap: BB 0.52.1 and main show Esc, Tab, one-shot Ctrl and arrows on coarse pointers. Neither exposes an additive key slot or guarantees 44-point square targets.
- Workaround: [terminal-tweaks](../terminal-tweaks/app.ts) injects extra keys into BB's own terminal controls in the page.
- Ask: add a declarative terminal extra-key slot.
- Evidence: [terminal-tweaks](../terminal-tweaks/app.ts)

### No exclusive `threadSearch` palette slot or search-provider hook for `⌘K`

- Found: 2026-12-28, thread-search, BB 0.51.0, SDK 0.6.216
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: sdk-gap
- Upstream: partial [#2840](https://github.com/get-bb/bb/issues/2840)
- Wanted: enhance or replace BB's built-in `⌘K` thread search palette with hybrid semantic and BM25 search across active and archived threads.
- Gap: `PluginAppSlots` exposes `experimental_appOverlay` and exclusive slots such as `experimental_threadList`, but no exclusive `threadSearch` palette slot or search-provider hook to supply results to the native `⌘K` switcher.
- Workaround: [thread-search](../thread-search/app.tsx) registers a separate command on `⌘⇧K` that toggles an `experimental_appOverlay` ([overlay.tsx](../thread-search/src/ui/overlay.tsx)); taking over `⌘K` requires manually unbinding and rebinding shortcuts in keyboard preferences.
- Ask: add an exclusive `experimental_threadSearch` palette slot or a thread search-provider hook so plugins can enhance or replace `⌘K` without keybinding workarounds.
- Evidence: [app.tsx](../thread-search/app.tsx), [overlay.tsx](../thread-search/src/ui/overlay.tsx), `PluginAppSlots` SDK declarations

### No all-providers env contribution; `sdk.providers.list()` deadlocks plugin `load()`

- Found: 2026-12-10, aws, BB 0.51.0, SDK 0.6.216
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: contribute environment variables to every provider process without hardcoding provider IDs or blocking server startup.
- Gap: `bb.providers.experimental_contributeEnv(providerId, resolve)` requires one exact provider ID per call and supports no wildcard or all-providers target. Calling `await bb.sdk.providers.list()` during `load(bb)` deadlocks cold BB server boot: `GET /api/v1/system/providers` awaits `providerRegistry.whenRegistrationsSettled()`, which only resolves in `startServerPlugins().finally()` after every enabled plugin finishes loading, causing the plugin to hit the 30s load timeout.
- Workaround: [aws](../aws/src/providers.ts) registers a static fallback set synchronously during `load()`, runs `bb.sdk.providers.list()` asynchronously afterwards, and registers any unseen `providerId` just in time in a `message.dispatch` hook ([server.ts](../aws/server.ts)).
- Ask: support contributing environment variables across all providers (e.g. a wildcard or `experimental_contributeAllProvidersEnv`), or fail fast rather than blocking when `sdk.providers.list()` is called before plugin startup settles.
- Evidence: BB 0.51.0 `start-server.js` (`listSystemProviderInfos`, `startServerPlugins`, `providerEnvResolvers`), [providers.ts](../aws/src/providers.ts), @thread:thr_3t98xt2v72

### Workflows have no default worker model or partial overrides

- Found: 2026-12-04, built-in Workflows plugin, BB 0.50.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: launch a workflow whose workers use a configured or per-run default model rather than silently inheriting a lightweight coordinator thread's model, or override `model` without restating all three selection fields.
- Gap: `workflows` plugin settings expose no default worker selection; `bb_workflow_run` and `bb workflows run` accept no default-selection override; `agent()` requires all three of `provider`, `model`, and `reasoningLevel` or inherits the launch-time origin snapshot; `bb_workflow_run` omits the snapshotted origin model from its return payload; `message.dispatch` hooks can only `proceed`, `wait`, or `reject` and cannot rewrite `requestedExecution`.
- Workaround: [Global BB instructions](../../../.bb/AGENTS.md) instruct agents to omit selection in `agent()` calls by default and override only with a clear reason.
- Ask: add optional `defaultSelection` (`{ provider, model, reasoningLevel }`) to `workflows` settings and `bb_workflow_run` / `bb workflows run`, allow partial overrides in `agent()`, and echo `originSelection` in the `bb_workflow_run` response.
- Evidence: BB 0.50.1 `builtin-plugins/workflows/dist/server.js` (`resolveOrigin`, `validateSelection`, `bb_workflow_run`), @thread:thr_k5wx62xiup

### No title provenance or rename lifecycle event

- Found: 2026-12-02, auto-retitle, BB 0.50.1, SDK 0.6.132
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: regenerate a drifted thread title once without overwriting a title the user edited by hand.
- Gap: `ThreadResponse` has no `titleSource` (`auto` | `manual` | `explicit`) field, and `bb.events.on` emits no `thread.renamed` event.
- Workaround: [auto-retitle](../auto-retitle/server.ts) records `thread.title` in `bb.storage.kv` on `thread.created` or after turn 1 `thread.idle` and skips regeneration if `thread.title` diverges before turn 3. A manual rename during turn 1 before the first idle cannot be distinguished from BB's async initial title generation.
- Ask: expose `titleSource` on `ThreadResponse` (or pass a `preserveManual` option to `threads.experimental_regenerateTitle`) and emit a `thread.renamed` lifecycle event.
- Evidence: `start-server.js` `regenerateThreadTitle` and `threadSchema`; [decide.ts](../auto-retitle/src/decide.ts)

### Plugins cannot contribute dynamic skills to the `/` menu

- Found: 2026-11-27, claude-connectors, SDK 0.6.104
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#9541](https://github.com/get-bb/bb/issues/9541)
- Wanted: synced organisation skills from the thread's selected Claude profile appear in BB's composer `/` Skills menu for explicit invocation (like `/pr-review`).
- Gap: `bb.agents.configure` `skills` only selects static skills bundled inside the plugin's own `skills/` directory, and `bb.ui.registerMentionProvider` excludes `/` from `PluginMentionTrigger` (`@`, `#`, `$`, `!`, `~` only). Additionally, `usePromptMentions` requires `debouncedQuery.length > 0` even for non-`@` triggers like `$`, so typing a bare `$` never opens the provider list.
- Workaround: [claude-connectors](../claude-connectors/server.ts) injects the synced skill index via `configure().instructions`, serves files via `claude_skills_list`/`claude_skills_read`, and registers a `$` + `@` mention provider ([skills-mention.ts](../claude-connectors/src/skills-mention.ts)) that resolves `SKILL.md` into agent-only context at send time.
- Ask: allow plugins to contribute dynamic per-thread/per-project skill entries to `configure()` and the `/` Skills menu, and allow non-`@` mention triggers (`$`, `#`, `!`, `~`) to query on empty input.
- Evidence: `backend-cli-agents.md`, `backend-ui-lifecycle.md`, `usePromptMentions.ts` lines 172-176, @thread:thr_r4zfi3g8cj

### No way to hide only the native model picker

- Found: 2026-11-13, claude-profiles, SDK 0.6.132
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#7631](https://github.com/get-bb/bb/issues/7631)
- Wanted: a plugin model control replaces BB's model, effort and mode trigger in the stock composer.
- Gap: `ComposerCustomization` offers actions, banners, plusMenu, sendMenu, richText and `experimental_popups`, with no option for `executionControls`. Only `experimental_composer` can omit them, and it replaces the whole input box.
- Workaround: a content script adds one CSS rule matched to the trigger's accessible name ([hide-native.ts](../claude-profiles/ui/switcher/hide-native.ts)).
- Ask: `app.composer.customize({ executionControls: 'hidden' })`, or a slot that replaces them.
- Evidence: [ADR 0004](adr/0004-one-switcher-for-model-and-account.md)

### Native chat components cannot select an independent server

- Found: 2026-10-30, SDK 0.6.49, packaged desktop 0.48.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: partial [#9664](https://github.com/get-bb/bb/issues/9664)
- Wanted: Show native chats from independent BB servers in one plugin workspace.
- Gap: `ThreadChatProps` has no server, client or transport option. `useSdk()` uses the app origin. The packaged chat uses shared thread, timeline, environment and provider queries.
- Workaround: A separate-origin frame can load the owning server's native app. A full app frame retains its surrounding navigation; a chrome-free plugin page is not a verified SDK surface. Frame loading alone does not verify chat submission, streaming or pending interactions.
- Ask: Expose an independent-server chat context covering API calls, realtime, navigation and attachments.
- Evidence: SDK `ThreadChatProps` and `useSdk` declarations; packaged `PluginThreadChat-Bl_ZSBh6.js` and `plugin-sdk-hooks-CIAMiPB3.js`.

### Plugins cannot retain and restore native split groups

- Found: 2026-10-28, installed BB desktop 0.47.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#8699](https://github.com/get-bb/bb/issues/8699) (also [#3891](https://github.com/get-bb/bb/issues/3891))
- Wanted: Switch between thread arrangements and retain their panes, split ratios and focus.
- Gap: `useSidebarSplitLayout()` exposes pane rectangles and thread IDs, but omits complete tree topology and non-thread content identity. It returns null for single-pane layouts and compact views. The inspected contract has no complete native layout restore operation. `toThread()` and `threads.open()` open threads within the current arrangement; they cannot restore a saved tree. No host-wide thread-opening policy hook was found to coordinate sidebar, search, mentions and external opens with group selection.
- Workaround: None for native integration. A plugin-owned workspace can compose `ThreadChat`, but embedded links use host navigation. Embedded chat also excludes global plugin message actions and lacks native thread-panel actions on plugin pages. DOM and storage interception cannot provide a supported atomic layout restoration contract.
- Ask: Expose a versioned layout snapshot and subscription, including complete pane content, topology, ratios, focus and maximisation. Restore it atomically with the route and command context. Provide group-aware native navigation or a shared thread-opening policy hook.
- Evidence: Installed `index-PAhC7tf5.js` layout persistence, route reconciliation and thread-open handlers; `SplitWorkspaceRoute-Dn1W5MjE.js` route effect; `app-contract.ts` embedded in the server source map; `PluginThreadChat-BDAhBsN7.js` embedded-chat navigation and action configuration.

### Workflow agents cannot select or show session options

- Found: 2026-10-25, built-in Workflows plugin
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: partial [#3452](https://github.com/get-bb/bb/issues/3452) (serviceTier only; sessionOptions and permissionMode untracked)
- Wanted: Run a workflow worker with Daybreak and see that choice beside its model.
- Gap: `agent()` still rejects `sessionOptions`, `permissionMode`, and account overrides. Worker spawns omit `sessionOptions`, and call views and row metadata carry none. Workers inherit the origin permission mode, so an `auto` origin fails ACP workers (`acp-opencode`, `acp-antigravity`) before creating a call record. Note: local Claude Profiles now passes the origin thread's account to workers, so the old default-account claim is stale.
- Workaround: Use `bb thread spawn --parent-self --option daybreak=true` for Daybreak or `bb thread spawn --parent-self` for ACP workers from `auto` threads (which adapts `auto` to `full`), or select `opencode` Daybreak models that need no session option.
- Ask: Accept provider-neutral `sessionOptions` and explicit `permissionMode` in `agent()`, pass them through `threads.spawn`, persist effective values, and display enabled options beside the worker model in progress views.
- Evidence: Stock Workflows source and installed bundle; pinned patch script and plugin harness. A live direct worker reported Daybreak enabled, and run history recorded the choice and its label.

### Markdown filename autolinks lack the file's working directory

- Found: 2026-10-23, installed BB desktop frontend
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: app-bug
- Upstream: related [#6664](https://github.com/get-bb/bb/issues/6664) (closed partial)
- Wanted: Open a Markdown file mentioned by an agent working in a separate worktree.
- Gap: BB now checks existence before linking inline code. Dotted directories still qualify. Relative paths use the workspace root. Neither version supplies a checkout chooser, pre-navigation resolver or typed browser stat.
- Workaround: [Global BB instructions](../../../.bb/AGENTS.md) require explicit Markdown links with verified absolute destinations on the owning host. Write hostnames as full `https://` URLs, not inline code. [Obsidian](../obsidian/README.md) provides non-vault document-preview recovery through a `fileOpener` wrapper around `Original`. It searches same-project, same-host thread storage and opens unique matches through SDK host-file preview navigation. Cross-thread `thread-storage` preview targets are declined; an explicit host-file target opens the discovered capture. Duplicate matches require a chooser. Truncated listings cannot establish uniqueness. Existence probes use a host entry with `stat`. SDK `files.list` recursively scans the parent directory and can time out for a workspace rooted in a home directory. The nearest registered workspace containing the document supplies its project scope.
- Ask: Provide a local-file resolution hook with document, thread and host context before navigation. Expose an exact host-file stat through the browser SDK without a recursive directory listing. Show the resolved destination on missing-file errors and avoid presenting nonexistent filename autolinks as verified files. Skip inline code that parses as a hostname with a public suffix, or render it as an `https://` link. Offer an explicit checkout selection for repairing missing destinations; never silently choose a same-named file in another checkout. Explicit destinations remain necessary when a message does not identify a unique working directory.
- Evidence: Installed `ThreadTimelineNavigationContext-*.js` message routing, `markdown-preview-*.js` (0.48.1), `thread-detail-*.js` (`Mj`/`Vj`), `thread-and-compose-*.js` (`pathsExist`) and `daemon-bundle.mjs` (`JYe`) in BB 0.52.0/0.52.1. BB file reads returned `ENOENT` for workspace-relative candidates and succeeded for the absolute worktree destination. Checked with a synthetic description here; private file names and workspace paths are omitted.

### Timeline read rows cannot open the file they read

- Found: 2026-11-25, read-links, bb 0.50.1, SDK 0.6.104
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#6144](https://github.com/get-bb/bb/issues/6144)
- Wanted: Click the file name in a "Read file" or "Viewed image" row to open that file in the side preview.
- Gap: The focused preview route satisfies one part of the ask. Core read, image and shell-read titles still lack actions. Claude Bash still loses the effective directory.
- Workaround: [Read Links](../read-links/README.md) maps rendered row IDs to paths from `threads.timeline`, decorates the file-name segment through a content script, and opens it with the navigator of a hidden `experimental_messageMetadata` component in the same pane. A host entry supplies the home directory for `~/` paths.
- Ask: Add an `open-file-preview` title action to read, image-view and read-intent rows, routed through the existing local-file link opener. Record the effective `cwd` for shell commands. Let overlays and content scripts open previews in the focused surface.
- Evidence: BB source `timeline-row-title.ts` and `ThreadDetailView.tsx` (0.46.0 checkout); installed 0.50.1 bundle has only `open-file-diff`. Overlay `experimental_openFilePreview` returned false and the message-metadata navigator returned true in a live browser test.

### Split chat viewport has no keyboard focus target

- Found: 2026-10-23, fork, installed desktop frontend, SDK 0.6.49
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: Scroll a split conversation with PageUp, PageDown and arrow keys after clicking chat text or using Tab.
- Gap: Stock split panes focus a `tabindex="-1"` wrapper when clicking non-focusable chat content. The inner `[data-page-scroll-viewport].thread-scrollbar` has no tab stop, role or accessible name. Native keyboard scrolling then has no scrollable ancestor of the focused wrapper. Fork calls `threads.open({ split })`; its notice overlay does not render conversation content.
- Workaround: [Fork content script](../fork/chat-scroll.ts) adds absent focus and naming attributes only within observed split conversation panes. Numbered Conversation labels distinguish the split regions and follow pane order. Native browser scrolling handles the keys. Scoped CSS shows the scrollbar on hover or focus. The script preserves composer focus and restores its attributes on disposal. The shared stock surface also covers ordinary split threads. Single-pane views remain unchanged.
- Ask: Give stock conversation viewports a named keyboard focus target and visible focus, preserve that target through pane pointer handling, and expose the scrollbar on hover or focus.
- Evidence: Live split click focused the pane wrapper; PageDown and both arrows left `scrollTop` unchanged at 1000. Adding `tabindex="0"` made the viewport retain click focus. PageUp/PageDown moved 616 pixels; arrows moved 40 pixels. Installed `SplitWorkspaceRoute`, `page-shell` and `bottom-anchored-scroll-body` frontend bundles confirm the wrapper and viewport contracts. Core CSS makes the scrollbar transparent until `data-scrollbar-scrolling="true"`; selection dragging can reveal it through native scrolling.

### Commands and message actions get no SDK client or toast

- Found: 2026-10-22, fork, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#7853](https://github.com/get-bb/bb/pull/7853) (and PR #8054; uncaught run errors still log only)
- Wanted: a shortcut and a message button that fork the thread and report failures.
- Gap: Both contexts receive sdk. Plugins can show BB's error toast explicitly. BB still gives no automatic user feedback when run throws or rejects.
- Workaround: an `experimental_appOverlay` lends its `useSdk()` client to the callbacks and renders its own progress and error notice: [app.tsx](../fork/app.tsx).
- Ask: `sdk` on both contexts, and a host toast for `run` failures.
- Evidence: [fork.ts](../fork/fork.ts)

### File previews have no panel navigation history

- Found: 2026-10-21, file-history, BB desktop 0.46.1, SDK 0.6.49
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: Return from a linked Markdown file to its parent without leaving the thread.
- Gap: File links select native panel tabs without adding browser history entries. Browser Back therefore leaves the thread. The file header has no history controls. `experimental_useAppPanel` selects plugin-owned fixed tabs only; it exposes no native file history or header accessory.
- Workaround: [File History](../file-history/README.md) records visited native tab buttons and adds header controls through a content script. It intercepts standard mouse Back/Forward events within the visible file panel and preserves app navigation elsewhere.
- Ask: Add native panel Back/Forward controls and route mouse navigation over file previews through the same history controller.
- Evidence: `usePanelFiles.ts`, `useThreadFileTabs.ts`, `app-route-history.ts`; live Chromium reproduction preserved the URL and history length on file-link clicks.

### Plugin workflow activity is absent from sidebar counts

- Found: 2026-10-21, built-in Workflows plugin
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#3321](https://github.com/get-bb/bb/issues/3321)
- Wanted: Show outstanding workflow activity when its origin agent is idle, across providers.
- Gap: Core counts native background-task events. Workflows stores runs in plugin-owned SQLite, outside that counting path.
- Workaround: [Workflow Timers](../workflow-timers/README.md) tracks active workflow runs and sets each origin thread's sidebar row status through `experimental_setThreadRowStatus` (`tone: "running"`). Tracked upstream in `get-bb/bb#3321` (still open in BB 0.51.0 and nightly 0.51.1).
- Ask: Add a core-owned cached activity summary fed by plugin snapshots, with activation fencing, explicit uncertainty and refresh repair. Preserve native counters. Keep execution, cancellation and recovery inside the workflow engine. A successful stop request must not establish settlement because core can suppress interrupt errors.
- Evidence: Core `listActiveBackgroundTaskCountsByThreadIds` and `buildThreadActivityStateByThreadId`; Workflows `workflow_runs` queries.

### Packaged desktop updater has no external-management switch

- Found: 2026-10-30, desktop 0.48.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: partial [#6482](https://github.com/get-bb/bb/issues/6482)
- Wanted: Let an external package manager own server updates without replacing patched server files.
- Gap: `shouldEnableDesktopAutoUpdate` enables packaged builds regardless of `BB_DESKTOP_AUTO_UPDATE=0`. The server's `--no-in-app-updates` flag does not control the desktop updater.
- Workaround: A mise-owned server uses that flag; the stock desktop connects through a saved custom server URL. Desktop client updates remain independent. Editing the desktop updater crosses signed archive integrity controls.
- Ask: Expose a persistent desktop updater off switch and document externally managed server attachment.
- Evidence: Desktop `shouldEnableDesktopAutoUpdate`, `resolveDesktopUpdateSupport`, `applyServerTarget` and `ElectronAsarIntegrity`.

### Helper AI completion consumer

- Found: 2026-10-21, git-glance, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#3058](https://github.com/get-bb/bb/issues/3058)
- Wanted: Generate an editable commit message from staged changes on demand.
- Gap: A cancellable completion consumer exists, but only in the preview @get-bb/plugin API. AiServices.complete takes a fixed task (thread-title or commit-message), a prompt and a signal. It has no model, token, input-size or timeout option. Every reply is cut to its first useful line and times out at 8 s, so it cannot produce a subject plus body. The stable bb.experimental_aiServices interface remains register-only.
- Workaround: Git Glance runs installed `codex exec` in an isolated temporary directory with bounded staged input. See [message drafts](../git-glance/src/message-draft.ts).
- Ask: Expose a cancellable completion consumer with explicit model and input limits.
- Evidence: SDK `PluginAiServices`; [draft generation](../git-glance/src/message-draft.ts).

### Required provider env that fails closed

- Found: 2026-10-11, claude-profiles, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#3954](https://github.com/get-bb/bb/issues/3954)
- Wanted: a Claude turn never starts on the wrong account. If the account cannot be resolved, Send is refused and the draft is kept.
- Gap: 0.52.1 still fails open. Main (PR #10590, closing #10446) refuses a thread turn with a retryable 503 when a resolver throws, times out after 20 s or returns invalid entries, and when a previously seen enabled plugin is not running. Resolvers can therefore refuse by throwing. The remaining gap is stated in the PR: if a plugin fails during server boot and has not answered since, BB does not know it contributes env and starts on the native login. There is no declared required flag.
- Workaround: a guard reads `provider.env-resolved`, stops the turn and refuses the next Send: [guard.ts](../claude-profiles/src/accounts/guard.ts), [server.ts](../claude-profiles/server.ts). Events arrive at most once a second, so the first request can leak.
- Ask: `experimental_contributeRequiredEnv(providerId, resolve)` or a `required: true` flag. BB refuses the launch with a safe 409 shown beside the draft.
- Evidence: @thread:thr_a2edzfz5r9, @thread:thr_7m6n8hipb3, commits `083f4c24`, `a42c610`

### Native Send cannot carry plugin submission data

- Found: 2026-10-10, claude-profiles, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: sdk-gap
- Upstream: partial [#4395](https://github.com/get-bb/bb/issues/4395)
- Wanted: Attach per-plugin draft metadata (such as Claude account or Executor selection) in the composer and have native Enter, Send, Send-now, queued re-dispatch, CLI spawn, and workflow calls carry it.
- Gap: Native Enter and Send call their handlers with no plugin extras, so `message.dispatch` receives `experimental_submission: null`. Send-now skips dispatch hooks by design, and queued re-evaluation drops submission data. `useComposer().submit({ experimental_data })` carries only one plugin's payload, so another plugin's direct submission bypasses peer plugins (merged from `Composer submission data has no native-send hook`). `bb thread spawn` and workflow `agent()` also expose no plugin-submission option.
- Workaround: [routing.ts](../claude-profiles/src/accounts/routing.ts) stores the composer choice and claims it on first send (children and forks inherit the parent's account); Executor captures form submit and editor Enter in `executor/draft.tsx` and submits through the SDK, which other plugins' direct submissions bypass.
- Ask: Add draft-scoped per-plugin submission data (`useComposer().experimental_setSubmissionData(json | null)`) merged as a plugin-keyed map across native Send, Send-now, handover, and queued re-dispatch, plus `bb thread spawn --plugin-data <plugin>=<json>` and a workflow `agent()` option.
- Evidence: @thread:thr_473r5is977, @thread:thr_kf4v4zdv28, commits `0648e5ed`, `b4378651`, [routing.ts](../claude-profiles/src/accounts/routing.ts)

### Additive decoration on a sidebar thread row

- Found: 2026-10-18, claude-profiles, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#6440](https://github.com/get-bb/bb/issues/6440)
- Wanted: a small account initial on the Claude icon of each sidebar thread row.
- Gap: BB 0.52.1 and main have an additive metadata slot, but it draws a line under the title and is off by default. Main passes threadId to a custom provider icon, which could draw the account initial. That slot allows one plugin per provider. No shared accessory exists on the icon or before the title.
- Workaround: a content script decorates `a[data-sidebar-thread-id]` rows and their `[data-sidebar-thread-provider]` icon by DOM selector: [rows.ts](../claude-profiles/ui/badges/rows.ts). A markup change in the bundled thread list breaks it without an error.
- Ask: a non-exclusive row accessory slot, for example `app.slots.threadRowAccessory({ id, component })` with `{ thread }` props, placed on the provider icon or before the title.
- Evidence: `claude-profiles/ui/badges/rows.ts`

### `openThreadPanel` always declines in an app overlay

- Found: 2026-10-23, fork, bb 0.46.1, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: none
- Wanted: open a fork in the focused thread's side panel after a keyboard command.
- Gap: Overlays still cannot reach the focused thread's panel, because they mount outside the route and get a controller that always declines. The original keyboard-command case is supported through the command context's panel. openThreadPanel is retired, and its replacement documents its surface scope. Event-driven overlays still have no focused-panel hook.
- Workaround: take `openPanel` from the command, message action or thread menu context. These use the host's focused-thread opener: [app.tsx](../fork/app.tsx). Git Glance events. The app-overlay opener returned false in a live browser test.
- Ask: back `useBbNavigate().openThreadPanel` with the same focused-thread opener everywhere, or document the overlay limit on the hook.
- Evidence: isolated bb 0.46.1 server and browser repro, commit `9cca0d22`

### Workflow worker row accessories

- Found: 2026-10-21, claude-profiles, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: the worker's Claude account beside its workflow model details.
- Gap: workflow worker rows expose neither an accessory slot nor a worker thread ID. The preview section exposes its run directive through `title`. The right panel displays only the last eight run-ID characters.
- Workaround: [workflows.ts](../claude-profiles/ui/badges/workflows.ts) reads `workflowRunView` through the SDK, joins child thread IDs to account bindings, and decorates uniquely labelled rows in previews and the right panel. [panel-runs.ts](../claude-profiles/ui/badges/panel-runs.ts) resolves panel IDs from active runs or recorded assistant directives through paged timeline reads. Visible-page runs refresh every five seconds. Duplicate labels are omitted.
- Ask: a workflow worker accessory slot with `{ runId, childThreadId }`, or stable DOM attributes for both IDs.
- Evidence: `claude-profiles/ui/badges/workflows.ts`, @thread:thr_m6h4c8ja5e

### Workflow running calls have no live timing

- Found: 2026-10-23, workflow-timers, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: sdk-gap
- Upstream: none
- Wanted: See how long a running workflow agent has run, and whether it has stalled.
- Gap: Run headers and the composer banner now tick every second, in both 0.52.1 and main. Running worker rows still show no elapsed time. The stored activity time stays at the start time while the worker is active.
- Workaround: [timers.ts](../workflow-timers/timers.ts) appends a ticking timer to running preview rows. [bridge.tsx](../workflow-timers/bridge.tsx) reads the latest worker thread event through `sdk.threads.events.list` for a quiet label. Rows join to calls by unique label, as in the worker row accessories entry.
- Ask: Render a live elapsed timer on running call rows and the run header. Add a `lastActivityAt` per call, updated from child thread events.
- Evidence: Workflows `app.js` call row renders duration only when `startedAt` and `finishedAt` are set; `server.js` `last_activity_at` writes.

### Workflow worker approvals reach nobody

- Found: 2026-11-23, worker-attention, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#4407](https://github.com/get-bb/bb/issues/4407)
- Wanted: Know when a workflow worker is blocked on a tool approval, instead of the run showing "running" for hours.
- Gap: Workers spawn with `visibility: "hidden"`, a `lifecycleOwnerThreadId` and no `parentThreadId`. Push notifications skip non-visible threads. The child-needs-attention notice requires `parentThreadId`. Favicon attention counts visible threads only. Workflows listens to idle, failed, archived and deleted, not `interaction.pending`. Thread status has no blocked value; only `hasPendingInteraction` marks it.
- Workaround: [worker-attention](../worker-attention/server.ts) listens to `interaction.pending`, and for hidden workflow workers sends an explicit push notification and a message to the lifecycle owner thread.
- Ask: Route pending interactions of hidden threads to their lifecycle owner (notice and push), and show a blocked state on workflow call rows and in `bb workflows status`.
- Evidence: push-notifications `sender.ts` visibility check; `thread-parent.ts` `isParentNotifiableChildThread`; Workflows `service.ts` spawn options; @thread:thr_h6mdjrw7ur

### Hooks cannot read the thread permission mode

- Found: 2026-12-04, agent-guard, BB 0.50.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#7305](https://github.com/get-bb/bb/issues/7305)
- Wanted: a PreToolUse hook or in-process plugin knows whether the thread runs in `full`, `auto` or `accept-edits`, so it asks only when someone can answer.
- Gap: A hook that can run the bb CLI can read the mode today, and a server plugin gets it at dispatch. The CLI value is documented as what the next turn uses, so it may differ from a turn already running. No BB_PERMISSION_MODE is set in either build, provider-pi still declares only full, and no single field says whether approvals reach the user.
- Workaround: [policy.ts](../../agent-guard/src/policy.ts) runs `bb plugin config provider-claude-code --json` on each Claude ask in `bypassPermissions`. [security-policy.ts](../../../.config/opencode/plugins-v2/security-policy.ts) treats an ACP session as promptable only when `OPENCODE_PERMISSION` sets `bash` to `ask`. Pi's local sandbox extension switches modes via `/sandbox auto|ask|full` and reads `BB_PERMISSION_MODE` when present.
- Ask: set `BB_PERMISSION_MODE` in every provider env, expose `["accept-edits", "auto", "full"]` (or an opt-in setting) on `provider-pi` so extensions can enforce modes natively, plus a flag for whether approvals reach the user in that mode.
- Evidence: provider-acp `dialectLaunchEnv`; provider-claude-code `fullAccessApprovalsEnabled`; provider-pi `server.js` `permissionModes:["full"]` & `host.js` `buildPiSessionParams`

### ACP full mode auto-approves hook-originated asks

- Found: 2026-12-04, agent-guard, BB 0.50.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: provider
- Upstream: none
- Wanted: in `full` mode, a guard's ask (OpenCode `ask`, Antigravity `force_ask`) reaches the user, as Claude's `fullAccessApprovalsEnabled` allows.
- Gap: provider-acp answers every `session/request_permission` itself in `full` mode, so a guard cannot tell a prompt from an approval.
- Workaround: agent-guard turns these asks into denials under ACP. Antigravity's adapter walks the process tree for an interactive `agy`; OpenCode's plugin reads `OPENCODE_PERMISSION`. The user runs the command.
- Ask: a provider-acp option, like `fullAccessApprovalsEnabled`, that forwards `session/request_permission` to the user in `full` mode.
- Evidence: [policy.ts](../../agent-guard/src/policy.ts) `agyPromptable`, `evaluateOpenCode`

### Codex threads cannot require a human approver

- Found: 2026-12-04, agent-guard, BB 0.50.1, Codex 0.171.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: provider
- Upstream: none
- Wanted: a Codex `prefix_rule` with `decision = "prompt"` for merges and exposure reaches the user, not the automatic reviewer.
- Gap: Codex app-server `initialize` accepts a `requiredHumanApproval` client capability. BB does not send it, so the reviewer answers every prompt under BB, managed `prompt-user` rules included.
- Workaround: agent-guard keeps tier 2 asks for the reviewer and denies tier 3 asks in Codex under BB. The user runs the command.
- Ask: opt into `requiredHumanApproval` and route those approvals to the user.
- Evidence: [codex-rules.ts](../../agent-guard/src/codex-rules.ts), [policy.ts](../../agent-guard/src/policy.ts) `codexSignal`

### Content scripts cannot call plugin RPC or realtime

- Found: 2026-10-18, claude-profiles, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: none
- Wanted: a content script that reads the plugin's own server data and follows its realtime events.
- Gap: On the default SDK, a content script still gets only pluginId, generation, signal and the row-status setter. The preview @get-bb/plugin API covers the need: ctx.effect runs as a content script, injected services make calls, and ctx.on follows declared events. Using it means migrating the plugin to declared services.
- Workaround: an always-mounted `experimental_appOverlay` renders `null`, calls the RPC and writes a module store that the content script reads: [bridge.tsx](../claude-profiles/ui/badges/bridge.tsx).
- Ask: `context.rpc` and `context.realtime.subscribe` on `PluginContentScriptContext`.
- Evidence: `claude-profiles/ui/badges/bridge.tsx`

### Terminal options hook

- Found: 2026-10-11, terminal-tweaks, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#5089](https://github.com/get-bb/bb/issues/5089)
- Wanted: Option as Meta, Kitty keyboard protocol (Shift+Enter in TUIs), OSC 52 writes, copy on select, steady cursor and font size in BB terminals.
- Gap: BB 0.52.1 and main persist copy-on-select. The stock renderer still lacks controls for Option as Meta, Kitty, OSC 52 writes, steady cursor and font size.
- Workaround: a content script walks up to 40 React fibers from `.xterm` to the Terminal ref and sets options at runtime: [app.ts](../terminal-tweaks/app.ts), [xterm.ts](../terminal-tweaks/xterm.ts). A BB refactor breaks it without an error.
- Ask: user settings for these options, or `app.terminals.experimental_configure(options)` or an `onTerminalCreated(term)` hook.
- Evidence: @thread:thr_8r5tzd7tya, @thread:thr_benwdpqxs8, @thread:thr_iang4iumus, commit `b2958d94`

### Command API is register-only

- Found: 2026-10-11, shortcut-guide, handsfree, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: partial [#8276](https://github.com/get-bb/bb/issues/8276)
- Wanted: usage-ranked shortcut help that flags missed shortcuts, and voice commands that run BB's own commands such as new thread or `question.select.N`.
- Gap: `PluginAppCommands` has only `register()`. It cannot list, run or observe core commands. Palette recents keep 8 IDs in `localStorage`, with no counts or source. Native number shortcuts are ignored while an editable field has focus, so a fake key press cannot confirm a choice.
- Workaround: A hand-kept `catalogue.ts` and Essentials list in [shortcut-guide/README.md](../shortcut-guide/README.md); usage ranking is dropped.
- Ask: `app.commands.experimental_list()`, `experimental_dispatch(commandId, args?)` and `experimental_onInvoked(({ commandId, source }) => ...)`.
- Evidence: @thread:thr_6arvxhyzt4, @thread:thr_autjzsat5n, commit `879585d8`, `spikes/tmux/TRIAGE.md:158`

### Thin command context and overlay limits

- Found: 2026-10-11, run-in-terminal, lazygit, git-glance, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#7853](https://github.com/get-bb/bb/pull/7853) (and PR #7960; overlay terminal host still missing)
- Wanted: commands and shortcuts that act on the composer's project and open a terminal from anywhere, including the New thread screen.
- Gap: Commands can use context.composer?.scope.projectId and context.navigate.experimental_openTerminal. The top-level projectId remains route-based. The overlay hook still lacks a terminal host.
- Workaround: invisible per-thread header openers ([run-in-terminal/app.tsx](../run-in-terminal/app.tsx)), and always-mounted overlays with module stores. The lazygit command fails on the New thread screen.
- Ask: `navigate` and `openTerminal` on `PluginCommandContext`, and `projectId` from the focused composer.
- Evidence: @thread:thr_vprg2gtvp7, @thread:thr_fypszmqyd4, commits `42c0622b`, `7f1f5c8f`

### Bind a thread to an existing provider session

- Found: 2026-10-15, claude-profiles, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#3260](https://github.com/get-bb/bb/issues/3260)
- Wanted: carry live tmux Claude Code sessions into BB threads with their history.
- Gap: `createThreadRequestSchema` has no provider session field, and no route appends timeline events. The first thread to record a session ID claims it; others get 409. The timeline renders only from the `events` table.
- Workaround: `bb claude-profiles import` spawns a stub thread, switches its profile, then copies the transcript over the stub's session with IDs rewritten: [server.ts](../claude-profiles/server.ts). History reaches Claude's context but not the BB timeline.
- Ask: `threads.create({ provider, providerSessionId })` or `bb thread import --session <id>` that backfills timeline events.
- Evidence: @thread:thr_vektgz87sg, @thread:thr_6dq5m7peea, commit `439f9fb5`

### Claude usage for a non-default config dir

- Found: 2026-11-13, claude-profiles, SDK 0.6.49
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: every Claude account in the usage overlay shows the same limits, including model-scoped weekly allowances such as Fable, as soon as Claude adds them.
- Gap: `provider-claude-code` normalises `get_usage` into provider-usage windows, including `rate_limits.limits[]` entries of kind `weekly_scoped`. It reads only the native login. No RPC or SDK export accepts a `CLAUDE_CONFIG_DIR`. `account-pool` holds a second private copy of the parser.
- Workaround: claude-profiles runs `get_usage` itself and keeps its own parser: [quota.ts](../claude-profiles/src/accounts/quota.ts). It drifted: Team seats showed no Fable row until it learnt `weekly_scoped`. The parser now names reported fields it neither reads nor ignores, and the overlay shows them under the account.
- Ask: `provider-claude-code` `provider-usage.v1.getResource` for a resource that names a config dir, or an SDK export of its usage normaliser.
- Evidence: commit `98319956`, `claude-profiles/src/accounts/quota.ts`

### Per-request Claude usage and 5m/1h cache-write split

- Found: 2026-10-10, cache-hits, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#5349](https://github.com/get-bb/bb/issues/5349)
- Wanted: a thread chip with cache hit rate, misses per request and a cache-expiry countdown.
- Gap: BB now reports a prompt-cache lifetime per turn and separate cache read and write totals. Claude usage is still emitted once, from the result message, with no per-request hit rate and no 5m/1h write counts. Per-request context size is emitted, but only as one total. Issue #5349 remains open and is the exact match.
- Workaround: the host reads Claude's internal `~/.claude*/projects/<cwd>/<session>.jsonl` and re-checks on `thread.idle`. This needs `CLAUDE_CONFIG_DIR` discovery.
- Ask: per-request usage events with `cacheWrite5m` and `cacheWrite1h`.
- Evidence: @thread:thr_x4yp4umsyb, @thread:thr_x523wkg7m3, @thread:thr_xkyabrrv7w, commit `405b72a8`

### App-global header slot, chip order and overflow

- Found: 2026-10-11, machine-health, vox-recorder, chip, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: related [#7217](https://github.com/get-bb/bb/pull/7217) (closed partial)
- Wanted: one always-visible app-wide indicator, and a tidy header in narrow panes.
- Gap: Header buttons support ordering and overflow. Custom chips still lack a single host-positioned toolbar across panes and automatic overflow.
- Workaround: the shared chip package with an `@container` collapse rule ([ADR 0002](./adr/0002-shared-header-chip-package.md)). Popovers find the visible chip by DOM selector. Vox shows a pill in every pane. Narrow headers wrap the action rows through scoped host selectors; coarse-pointer slots allow 44 px chips. This avoids clipped controls without moving React-owned nodes. Host markup changes can invalidate these selectors.
- Ask: an app-level status or toolbar slot, `order` on registrations, and host overflow into a "more" menu.
- Evidence: @thread:thr_hntrpwmmhs, @thread:thr_iang4iumus, commit `cfef2b01`, `spikes/tmux/TRIAGE.md:121`

### Shortcut model: silent collisions, one combination, no chords

- Found: 2026-10-11, several plugins, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#7956](https://github.com/get-bb/bb/pull/7956) (and PR #3664; plugin-log warnings, CLI defaults and chords still missing)
- Wanted: a warning when defaults collide, correct hints after a rebind, and tmux-style prefix chords.
- Gap: Plugins can read their own effective shortcuts. Settings names collisions. Plugin defaults remain absent from CLI bindings. No sequence binding or plugin-log warning surfaced.
- Workaround: a vitest fails on duplicate `defaultShortcut` values across plugins. Hints are hardcoded. A menu imitates a prefix table.
- Ask: a conflict warning in Settings and the plugin log, an effective-binding getter, plugin commands in `keyboard list`, and chords.
- Evidence: @thread:thr_6d9wg6i4hu, @thread:thr_iang4iumus, `spikes/tmux/TRIAGE.md:119`

### Composer and question-box keys are hardcoded

- Found: 2026-10-11, composer-keys, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#5446](https://github.com/get-bb/bb/issues/5446) (also [#8939](https://github.com/get-bb/bb/issues/8939), [#1585](https://github.com/get-bb/bb/issues/1585))
- Wanted: rebind Enter, Alt+Enter, Cmd+Enter and Escape in the composer and question box. Escape stops a run; Esc Esc opens rewind.
- Gap: Delivered: rebindable question submit, cancel, previous and next; a usable sequence on outline items; an active-composer hook whose scope carries the pane's thread id. The Stop button also calls sdk.threads.stop. Still missing: command ids for composer submit, newline and Escape, which remain fixed branches in the editor. Modified chords such as Alt+Enter look possible through a plugin composer command, since app commands run first. Bare-key plugin defaults are rejected.
- Workaround: a capture-phase `keydown` listener re-dispatches keys and matches `[data-promptbox]`, the `Stop run` label and the question placeholder: [app.tsx](../composer-keys/app.tsx).
- Ask: rebindable keybinding IDs for composer submit, newline and escape, `seq` on outline items, and a pane-scoped thread id.
- Evidence: @thread:thr_pidqvgu5ze, @thread:thr_iang4iumus, commit `8a31ef6b`

### Toast and OS notification API

- Found: 2026-10-11, vox-recorder, machine-health, skill-loader, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: sdk-gap
- Upstream: none
- Wanted: transient notices and OS banners from plugins, for example when a recording finishes or memory runs low.
- Gap: Two of the three parts exist. Plugins can import toast from sonner, and push-notifications exposes a discoverable notifications.send RPC with title, body and threadId. The missing part is a toast that appears above an open dialog.
- Workaround: vox draws its own notice stack; a modal makes it inert ([vox-recorder/README.md](../vox-recorder/README.md)). machine-health keeps a launchd daemon for banners. skill-loader closes with no feedback. composer-keys also draws its own transient notices.
- Ask: `app.experimental_toast({ text, tone })` above top-layer dialogs, and `app.experimental_notify({ title, body, threadId })` for OS notifications.
- Evidence: @thread:thr_6d9wg6i4hu, commits `f6eeca36`, `cb71b0d3`, `spikes/tmux/TRIAGE.md:126`

### Terminal API: polled output, no env or placement on create

- Found: 2026-10-11, ghostty-terminal, output-hints, terminal-launchers, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: none
- Wanted: a Ghostty tab, an on-screen hints picker and tmux-style popup launchers.
- Gap: The chosen renderer can stream bytes. An independent panel still lacks a PTY subscription, rendered grid and live cwd. Creation lacks thread cwd, per-launch env, arbitrary metadata, panel placement and close-on-exit.
- Workaround: ghostty-terminal uses BB's internal terminal WebSocket. Output-hints parses OSC 7 for the cwd. Launchers use `zsh -ic` and match on title.
- Ask: `terminals.subscribe`, `terminals.screen`, and `env`, `cwd` and `metadata` on create.
- Evidence: @thread:thr_8r5tzd7tya, `spikes/tmux/output-hints`, `spikes/tmux/terminal-launchers`

### Code fence action slot

- Found: 2026-10-14, run-in-terminal, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: related [#5268](https://github.com/get-bb/bb/issues/5268) (closed partial)
- Wanted: a run button beside each shell fence's copy button that pastes into a terminal.
- Gap: A per-language renderer can supply Run today. It owns the entire fence and cannot contribute a button to BB's toolbar alongside other renderers.
- Workaround: a thread action and a message action collect shell fences, or the selection, and bracket-paste into one terminal: [run-in-terminal/README.md](../run-in-terminal/README.md).
- Ask: `app.slots.codeBlockAction({ id, languages, component })` with `{ language, code, threadId }` props.
- Evidence: @thread:thr_fypszmqyd4, commit `7f1f5c8f`

### Link accessories and inline commit hashes in chat Markdown

- Found: 2026-10-14, external-links, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: partial [#8563](https://github.com/get-bb/bb/issues/8563)
- Wanted: an arrow beside chat web links that opens the system browser, while plain clicks keep the BB browser preference. Git Glance also opens inline commit hashes.
- Gap: Neither build lets independent plugins decorate individual chat links or inline code with thread context. #8563 covers native SHA navigation only.
- Workaround: a content script and MutationObserver decorate `[data-markdown-preview] a`: [links.ts](../external-links/links.ts). BB markup changes can break it. Git Glance decorates hash-shaped inline code through [chat-links.ts](../git-glance/chat-links.ts), preserving text nodes and restoring attributes on disposal.
- Ask: a non-exclusive Markdown decorator for links and inline code, with message thread context.
- Evidence: commit `885896da`, `external-links/README.md:15`

### Sidebar: hide Pinned, project heading menu

- Found: 2026-10-14, focus, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: partial [#7452](https://github.com/get-bb/bb/issues/7452) (also [#6287](https://github.com/get-bb/bb/issues/6287))
- Wanted: a focus or privacy view that shows only selected projects.
- Gap: Every requested hook is still missing. hiddenGroups rejects pinned, the project menu builds its actions internally, and footer items accept only id, label, icon and behaviour. Plugin shortcuts are blocked whenever any modal is open. Main only adds archived to hiddenGroups.
- Workaround: non-focused projects move into "More" through `hiddenGroups`. Pinned threads stay visible: [focus/README.md](../focus/README.md).
- Ask: a group filter that includes Pinned, a `projectHeaderMenu` slot, and `active` and `onContextMenu` on footer items.
- Evidence: @thread:thr_cn53dfhu4k, commit `0e99be89`

### Window presence and scoped realtime

- Found: 2026-10-11, git-glance, claude-profiles, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#4944](https://github.com/get-bb/bb/issues/4944)
- Wanted: watch repos only while a window shows them, and mark cache data cold on an account switch.
- Gap: BB 0.52.1 and main support repository watches tied to visible subscribers and typed calls between plugins. Generic window detach, per-channel server subscriptions and a thread-specific account switch signal remain missing.
- Workaround: each window renews a 30 s lease per thread; leases expire after 75 s. A `cache-hits.invalidate` RPC.
- Ask: client presence events or a host `onClientDetached`, scoped realtime channels, and typed cross-plugin RPC.
- Evidence: @thread:thr_8mt4jyww4v

### OpenCode Go usage can prefer a stale key over Console OAuth

- Found: 2026-10-31, installed desktop provider-acp bundle
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: display Go allowance after native Console device authorisation.
- Gap: `readStoredCredential` returns an `opencode-go` key before checking Console OAuth. `readOpenCodeGoUsage` returns expired on HTTP 401 without trying OAuth. OpenCode resolves Console-managed models through integration `opencode`, so inference can work while BB reports expired usage.
- Workaround: Agent Switcher uses native device authorisation and separates completed authorisation from unavailable Go usage. It preserves stored keys.
- Ask: select the credential through OpenCode's provider integration mapping and let OpenCode refresh OAuth before collecting allowance.
- Evidence: installed provider-acp `dist/host.js` retains both function names; [OpenCode device flow](https://github.com/anomalyco/opencode/pull/48501) and [model resolver](https://github.com/anomalyco/opencode/blob/v2.1.4/packages/core/src/model-resolver.ts).

### Usage contract is private and drops failure detail

- Found: 2026-10-12, agent-usage, claude-profiles, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: sdk-gap
- Upstream: related [#7421](https://github.com/get-bb/bb/issues/7421) (closed partial)
- Wanted: Public usage contract with per-window `observedAt`, explicit window IDs, groups, periods (`kind`), model membership, and per-account failure detail.
- Gap: Failures appear on the affected account row with a message, each built-in source returns `observedAt` and window `kind` via `provider-usage.v1.getResource`, and `main` publishes the source schema in `@get-bb/plugins/provider-usage`. However, the aggregate `getUsage` snapshot schema is still private and drops `observedAt`, `id`, `kind`, and `model` (merged from `Provider usage drops explicit quota periods before presentation`), causing Antigravity windows without `model` to collapse into repeated generic labels; thrown reads still return a generic reason.
- Workaround: [overview.ts](../claude-profiles/src/accounts/usage/overview.ts) keeps a hand-copied schema, records its own fetch time, and re-reads the Antigravity source measurement in [antigravity.ts](../claude-profiles/src/accounts/usage/antigravity.ts) to restore group labels and `kind`.
- Ask: Export the `getUsage` snapshot contract and preserve `observedAt`, window `id`, `kind`, `model`/group membership, and thrown failure reasons per account.
- Evidence: @thread:thr_zqaqu3f5qy, @thread:thr_mwk4t6gthq, [overview.ts](../claude-profiles/src/accounts/usage/overview.ts), [antigravity.ts](../claude-profiles/src/accounts/usage/antigravity.ts)

### Usage collector blocks on stale sources

- Found: 2026-11-16, agent-usage, claude-profiles, SDK 0.6.132 (BB 0.49.0)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: sdk-gap
- Upstream: none
- Wanted: Agent Usage opens on the last readings and refreshes them in the background.
- Gap: A getUsage call with providerIds [] and maxAgeMs 0 returned the cached windows for all readable accounts in 0.59 seconds live. A caller can show that, then make a second call to refresh. The collector still waits for stale resources it is asked to read, three at a time, and publishes no event. Its cache is in memory, so the first read after a server restart has nothing to show.
- Workaround: the plugin saves each inspection in plugin storage and serves it through `usage.saved` while collection runs: [server.ts](../claude-profiles/src/accounts/usage/server.ts), [overlay.tsx](../claude-profiles/ui/usage/overlay.tsx).
- Ask: a `getUsage` option that returns the cached snapshot at once and refreshes stale resources in the background, with a realtime event when they land.
- Evidence: @thread:thr_qmg7zm7ek5, commit `1b036675`

### Thread-to-process mapping

- Found: 2026-10-11, machine-health, SDK 0.6.15 (rechecked 0.6.37)
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#8132](https://github.com/get-bb/bb/issues/8132)
- Wanted: attribute memory to threads and offer Hibernate.
- Gap: Codex now launches a separate app-server per session. BB 0.52.1 and main support releasing a thread through stop. Neither exposes PID, loaded state or sharing through the thread API.
- Workaround: match `BB_THREAD_ID` in the process env plus a bridge-worker heuristic. Codex threads are not listed: [machine-health/README.md](../machine-health/README.md).
- Ask: `runtime: { pid, loaded, shared }` on running threads, and per-thread hibernate.
- Evidence: @thread:thr_6d9wg6i4hu, `spikes/tmux/mem-pressure/SPIKE.md:68`

### Fork and spawn schemas are too narrow

- Found: 2026-10-11, fork-fanout, critique-review, claude-profiles, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#10284](https://github.com/get-bb/bb/issues/10284)
- Wanted: fan-out forks on other models, read-only review threads, and child threads on a chosen account.
- Gap: Spawn can fork on a different model with plugin data. Cross-provider and cross-host forks, named worktree branches, read-only review and native handoff lineage remain gaps.
- Workaround: none for fan-out. For accounts, stop each child, switch it, then retry.
- Ask: provider, model, branch and plugin data on fork and spawn, a read-only permission mode, and `sourceThreadId` on handoff.
- Evidence: @thread:thr_dys4fhvc4c, @thread:thr_zw9uifps9c, `spikes/tmux/fork-fanout`

### Events API limits

- Found: 2026-10-10, cache-hits, composer-keys, attention, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: none
- Wanted: full per-thread usage history and queries across threads.
- Gap: SDK 0.6.343 and 0.6.363 document the 100-event cap. Both require a thread ID and filter event types only. Usage pruning and output limits prevent a complete history.
- Workaround: page with `afterSeq` and keep plugin-side state. Attention caps at 40 threads and 300 rows.
- Ask: document the cap, and add a cross-thread `events.list` with a `kinds` filter and a full-output fetch.
- Evidence: @thread:thr_x523wkg7m3, `composer-keys/app.tsx`

### Mention providers lack context and time

- Found: 2026-10-12, skill-loader, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: partial [#6780](https://github.com/get-bb/bb/issues/6780)
- Wanted: install a skill into the thread's repo from an `@` mention.
- Gap: mention `resolve` gets no thread or host context (`plugin-mentions.ts`). Search is capped at 2 s and resolve at 10 s per pill. Pills resolve in series. A bare `@` never reaches providers.
- Workaround: the host id goes inside the item id, a warm catalogue preloads, and resolve uses 9 s. A composer with no thread cannot install: [skill-loader/README.md](../skill-loader/README.md).
- Ask: pass `{ threadId, hostId }` to `resolve`, and resolve pills in parallel.
- Evidence: `spikes/tmux/skill-loader`, `spikes/tmux/TRIAGE.md:124`

### File-backed declarative preferences

- Found: 2026-10-10, preferences, SDK 0.6.15
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: sdk-gap
- Upstream: partial [#2678](https://github.com/get-bb/bb/issues/2678)
- Wanted: shortcuts and plugin states in a tracked file that wins over UI edits.
- Gap: BB stores settings only through the UI and API. The settings API returns command, shortcut and platform in a different order from what was written, and emits no change event with origin.
- Workaround: a reconciler watches a JSON file and applies it with order-independent comparison: [preferences/server.ts](../preferences/server.ts). An early version looped. Plugin states use a one-shot `bb-plugins check/apply` script.
- Ask: a file-managed settings layer that BB watches, or a stable-order API and a settings-changed event with origin.
- Evidence: @thread:thr_66wtwrm964, @thread:thr_9sjwthgthc, commits `913d836a`, `e1c2e977`

### Host-ready signal for plugins

- Found: 2026-10-14, caffeine, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: the caffeine plugin works after a BB restart.
- Gap: plugins load about 262 ms before the host daemon connects. `system.config().primaryHostPlatform` is null in that gap, with no ready signal.
- Workaround: cache only a confirmed Mac host, and re-read on `host:changed`: [caffeine/server.ts](../caffeine/server.ts).
- Ask: a `hosts.ready()` promise, or config only after the primary host is known.
- Evidence: @thread:thr_bkek4we5h9, @thread:thr_i86tgtp4dd, commit `94dc73f0`

### Provider bridge development

- Found: 2026-10-16, remote-proxy spike, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: sdk-gap
- Upstream: partial [#4942](https://github.com/get-bb/bb/issues/4942)
- Wanted: a remote-proxy provider for Claude cloud sessions.
- Gap: the bundled bridge cannot ship extra files. After `bb plugin reload`, an existing thread keeps the old bridge until `bb thread stop`. Bridge state is lost on restart. Follow-ups arrive with a `[bb message from thread:...]` prefix.
- Workaround: per-thread state in the data directory and a manual `bb thread stop`.
- Ask: bridge asset bundling and hot swap on reload.
- Evidence: @thread:thr_gjb5jjbvwv, `spikes/remote-proxy`

### No utility-window API for a detached plugin panel

- Found: 2026-10-12, handsfree, BB 0.46.0, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: Open a small detached utility window for an always-on-top plugin monitor or voice control panel.
- Gap: Neither `0.52.1` nor `main` exposes a plugin-owned utility-window API. BB's New Window command only opens another full application window at the current URL.
- Workaround: none
- Ask: Expose an optional desktop utility-window API for plugin-owned detached panels.
- Evidence: @thread:thr_fmstsag45f, commit `9e5fb80b`, BB `main` desktop window creation

### Host stylesheet exposes no shared `--chart-*` theme tokens

- Found: 2026-10-11, cost, BB 0.46.0, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: sdk-gap
- Upstream: none
- Wanted: Style plugin charts with consistent theme-aware `--chart-*` CSS variables provided by the host.
- Gap: General BB colour tokens are documented in the `bb-cli` theming reference, and `inline-vis` defines `--chart-1` through `--chart-6` inside its own iframe. The host stylesheet still defines no app-wide `--chart-*` series, and the `@bb` registry chart component ships no palette.
- Workaround: Plugins hardcode or derive chart series colours from base theme tokens.
- Ask: Define and document `--chart-1` through `--chart-6` CSS custom properties on the host root for every theme.
- Evidence: @thread:thr_iang4iumus, BB `0.52.1` / `main` `theming.md` and `plugins/inline-vis`

### Queued-message composer editor rejects `setSelection`

- Found: 2026-10-12, model-favourites spike, BB 0.46.0, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: Update model, reasoning, service tier, or permission mode programmatically while editing a queued message.
- Gap: BB's queued-message editor renders live model, reasoning, service-tier, and permission pickers and the server accepts those updates, but the plugin composer handle exposes no writer so `setSelection` always rejects with `This composer has no pickers to set.`. (Ignoring unsupported fields in `setSelection` is documented and detectable from the returned selection.)
- Workaround: Use `sdk.threads.queuedMessages.update` to modify the stored row directly, though it does not update the open editor's live state.
- Ask: Wire `setSelection` to the queued-message editor's live picker state.
- Evidence: `spikes/model-favourites`, BB `0.52.1` / `main` queued-message composer handle

### Native context detail has no public popup extension

- Found: 2026-11-01, context-inspector, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: partial [#10152](https://github.com/get-bb/bb/issues/10152) (also [#6285](https://github.com/get-bb/bb/issues/6285))
- Wanted: Inspect native source costs from the existing context meter.
- Gap: `threads.context` reads recorded usage. The SDK exposes neither a snapshot writer nor a native context-popover detail slot.
- Workaround: An independent popup reads host diagnostics. A scoped DOM action opens it from the native meter without replacing native content.
- Ask: Expose a context-popover action slot with an explicit thread identity.
- Evidence: [Popup adapter](../context-inspector/native-popup.ts), [Native collection](../context-inspector/native-server.ts)

### Loaded patch identity is unavailable to plugins

- Found: 2026-11-07, Patch Health research, BB 0.48.1.
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: sdk-gap
- Upstream: partial [#2690](https://github.com/get-bb/bb/issues/2690)
- Wanted: distinguish installed patch files from the code serving the current connection.
- Gap: A content script knows its own per-client activation generation and receives an abort signal on replacement. The server exposes candidate frontend hashes and release metadata. Neither snapshot exposes a connection-wide record of loaded core and plugin server code.
- Workaround: inspect explicit installations and report loaded patch identity as unavailable. A local listener-to-executable mapping establishes executable origin only. Keep live behaviour checks separate from file inspection.
- Ask: expose read-only startup identity and loaded core, plugin and frontend generations, with documented provenance and invalidation rules.
- Evidence: BB 0.48.1 `start-server.js.map`, embedded `packages/plugin-sdk/src/backend-contract.ts` (`PluginServerApi`) and `services/plugins/plugin-api.ts` (server API construction).

### Clipboard API lacks custom MIME types such as `slack/texty`

- Found: 2026-12-30, draft-cards, BB Desktop 0.52.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: sdk-gap
- Upstream: none
- Wanted: Copy rich Slack drafts with `experimental_copyToClipboard` so pasting into Slack Desktop preserves bold, italic, links, lists, and blockquotes cleanly.
- Gap: `experimental_copyToClipboard` accepts only `{ text, html, imageUrl }` and cannot write bare custom MIME types such as `slack/texty` (Quill Delta JSON packed into `org.chromium.web-custom-data`). (The earlier claim that Electron's `ClipboardItem` array throws was debunked against Electron `45.6.1` and archived.)
- Workaround: [clipboard.ts](../draft-cards/src/clipboard.ts) uses a synchronous `document.execCommand("copy")` capture listener when `payload.custom` is set to write `slack/texty`, `text/html`, and `text/plain` in one event, falling back to `experimental_copyToClipboard` when unavailable.
- Ask: Support an optional `custom?: Record<string, string>` MIME map on `ExperimentalClipboardContent`, writing `org.chromium.web-custom-data` when present.
- Evidence: [clipboard.ts](../draft-cards/src/clipboard.ts), [clipboard.test.ts](../draft-cards/src/clipboard.test.ts), BB `0.52.1` / `main` clipboard contract

## Open: app and provider bugs

### Unmatched ACP `bb-bridge` calls leak onto later generic tools like `ask_question`

- Found: 2027-01-01, built-in `provider-acp`, BB 0.51.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: provider
- Upstream: partial [#9598](https://github.com/get-bb/bb/issues/9598)
- Wanted: accurate tool-card labels when an ACP agent calls injected `bb-bridge` MCP tools and later invokes a generic native tool such as `ask_question` in the same turn.
- Gap: Direct connector calls now bind in either order. A queued ask can still claim Run ask_question by substring. Nested bb_call_tool calls can remain command cards.
- Workaround: none - display bug only; the underlying `ask_question` prompt still runs normally.
- Ask: let `isInjectedToolCandidate` and `noteInjectedToolCall` bind `kind: "execute"` MCP calls whose title names an injected tool (such as `MCP Tool <name>`), and avoid blindly shifting queued `bb-bridge` entries onto unrelated generic tool calls whose title or arguments do not match.
- Evidence: BB 0.51.0 `provider-acp/dist/host.js` (`isInjectedToolCandidate`, `noteInjectedToolCall`, `bindAnnouncedCall`, `classifyAcpToolCall2`), @thread:thr_ua7irnedsk, @thread:thr_2mpfstw5hz

### ACP forms drop every question when one multi-select has over four options

- Found: 2027-01-01, built-in `provider-acp`, BB 0.51.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: provider
- Upstream: none
- Wanted: a question card for every valid ACP form, including multi-select questions with five or more options.
- Gap: `USER_QUESTION_MAX_OPTIONS` is 4. `shownField` turns a longer single-select into a text box but returns `null` for a longer multi-select, so `provider-acp` rejects the whole form with `bb cannot show the field "q4"`. Antigravity then prints the questions as text and ends the turn. The limit is the same in 0.52.0 and on `main` at `75b5448624`. The built-in `ask-user-question` plugin has the same limit.
- Workaround: [global BB instructions](../../../.bb/AGENTS.md) tell agents to give each question at most four options.
- Ask: raise `USER_QUESTION_MAX_OPTIONS`, as `get-bb/bb#3264` did for questions per card, and keep the valid questions when one field cannot be shown.
- Evidence: @thread:thr_aywm4rcpdg, @thread:thr_zpj3rh2qks, `packages/provider-bridge-acp/src/elicitation.ts`

### ACP providers cannot fork at a checkpoint or edit past messages

- Found: 2026-12-29, composer-keys / provider-acp, BB 0.52.0, agy 1.5.30
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: provider
- Upstream: exact [#5447](https://github.com/get-bb/bb/issues/5447)
- Wanted: edit a past prompt (`threads.editMessage`) or fork from an earlier turn on ACP threads such as `acp-antigravity`, matching Claude Code, Codex, and Pi.
- Gap: BB gates `canEditMessages` and mid-thread forks on `capabilities.fork === "checkpoint"` (`supportsSessionRewind`), but `provider-acp` caps agents at `fork: "tip"`, never emits `providerCheckpointId` on `turn/completed`, and rejects `sourceProviderCheckpointId` with `FORK_CHECKPOINT_UNSUPPORTED`. Standard ACP v1 `session/fork` lacks a checkpoint parameter, whilst `agy` 1.5.28+ already emits step-keyed `messageId` on `agent_message_chunk` / `agent_thought_chunk` and honours `_meta.jetbrains.air.fork.messageId` in `session/fork`.
- Workaround: none - skipped transcript-replay fallback in [Composer Keys](../composer-keys/app.tsx) because clearing live context and injecting a truncated text digest loses KV cache and raw tool history; for Antigravity, use native `agy --conversation <id>` `/rewind` or tell the thread to ignore a stopped turn.
- Ask: record per-turn checkpoints and forward them in `provider-acp` `session/fork` (starting with the Antigravity dialect's `_meta.jetbrains.air.fork.messageId` and later the ACP `session-fork` RFD `cursorId`), plus close staged sessions on `thread/discard`.
- Evidence: BB 0.52.0 `provider-acp/dist/server.js`, `provider-acp/dist/host.js`, `start-server.js` (`resolveThreadMessageEditRefusal`), `agy 1.5.30` changelog, @thread:thr_q8q8wfqgmn

### `provider-acp` `customAgents` hardcodes `fork: "none"` and strips shipped fork support

- Found: 2026-12-29, provider-acp, BB 0.52.0, agy 1.5.30
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: tracked
- Category: provider
- Upstream: exact [#10219](https://github.com/get-bb/bb/issues/10219)
- Wanted: override a shipped ACP agent in `provider-acp.customAgents` (for example adding `--process-per-session` and extra `nativeSkillRoots` to `antigravity`) without losing `supportsFork` or future checkpoint rewind.
- Gap: `customAcpAgentSchema` is `.strict()` with no `fork` field, `customAcpAgentDefinition` hardcodes `fork: "none"`, and `PROBEABLE_ACP_AGENTS` skips configured custom agents. Shadowing built-in `antigravity` in `customAgents` therefore flips `acp-antigravity` from `supportsFork: true` to `false` even though `agy acp` advertises `sessionCapabilities.fork`.
- Workaround: none: blocked whilst `--process-per-session` and custom skill roots require the `customAgents` override.
- Ask: allow `customAgents` entries to declare `fork` (inheriting the shipped agent's fork mode when shadowing a built-in ID) and run the existing `session/fork` capability probe for custom agents too.
- Evidence: BB 0.52.0 `provider-acp/dist/server.js` (`customAcpAgentDefinition`), `bb provider list --json`, `agy acp` `initialize` response, @thread:thr_q8q8wfqgmn

### Built-in `provider-acp` Grok usage fails on stable `grok` 1.0.x CLIs

- Found: 2026-12-26, Agent Switcher, BB 0.51.0 / 0.52.0, grok 1.0.106
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: tracked
- Category: provider
- Upstream: exact [#8592](https://github.com/get-bb/bb/issues/8592)
- Wanted: Agent Usage and `bb settings usage` show clean Grok Build sign-in status and quota on stable `grok` 1.0.x hosts without raw CLI error dumps.
- Gap: On grok 1.0.106, `grok whoami --format json` exits 2 and `grok usage --json` exits 1 with the shell refusal. BB 0.52.0 added the sign-in fallback, so 0.52.1 and main get past the first failure. Both then return the second message as a usage error, with no billing fallback. Issue #8592 reports both failures and is open.
- Workaround: [Agent Switcher](../claude-profiles/src/accounts/usage/overview.ts) folds `provider-acp`'s `acp-grok` row behind its own ACP `_x.ai/billing` collector unless `provider-acp` returns quota windows, maps `-32000` auth errors to `unauthenticated` in [grok.ts](../claude-profiles/src/accounts/usage/grok.ts), compacts multiline CLI errors in [overlay.tsx](../claude-profiles/ui/usage/overlay.tsx), and routes both `claude-profiles` and `provider-acp` Grok IDs to `grok login --device-auth` in [login.ts](../claude-profiles/src/accounts/usage/login.ts).
- Ask: read Grok Build billing via ACP `_x.ai/billing` (or a CLI command supported on the shell route) instead of `grok usage --json`, and accept omitted `creditUsagePercent` on unified-billing accounts without reporting an error.
- Evidence: BB 0.51.0 `bb settings usage --json`, BB 0.52.0 `provider-acp/dist/server.js` (`readGrokAccount`, `readGrokUsage`), `grok 1.0.106`, @thread:thr_xn65dybbz8

### Built-in `bb-guide` omits current host name and ID from thread instructions

- Found: 2026-12-10, machine-health, BB 0.51.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: every BB thread knows which host it runs on without an extra tool call, preventing cross-machine misattribution and avoiding an extra `bb status` lookup for `git-glance`/`diff-viewer` host IDs.
- Gap: `bb-guide` instructs agents to run `bb status` rather than including `ctx.host.name` and `ctx.host.id` in `<system_instructions>`, even though BB already resolves `ctx.host` on every thread start.
- Workaround: [Machine Health](../machine-health/server.ts) registers a `bb.agents.configure` provider emitting `Current BB host: <name> (<id>).`.
- Ask: include the thread's host name and host ID natively in `bb-guide` instructions.
- Evidence: [server.ts](../machine-health/server.ts), @thread:thr_yuxp5jgvzu, @thread:thr_4hgpwg28fz

### Transient provider catalog shrink poisons `project_execution_defaults`

- Found: 2026-12-04, provider-acp / thread creation, BB 0.50.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: partial [#4370](https://github.com/get-bb/bb/issues/4370)
- Wanted: a brief partial model-catalog probe from an ACP provider does not silently switch a new thread to a fallback model and overwrite the project's saved default model.
- Gap: when `acp-antigravity` briefly advertised 3 models instead of 8 during a startup race (`fetchAvailableModels` vs AICode flag routing), BB cached the 3-model catalog; creating a thread during that 63-second window fell back to the partial catalog's default (`gemini-4-hydrogen`) and `rememberProjectExecutionDefaultsForCreate` overwrote `project_execution_defaults`, propagating the fallback model to subsequent CLI `bb thread create` calls until manually overridden.
- Workaround: none - detect and switch back manually.
- Ask: avoid overwriting `project_execution_defaults` when thread creation fell back because the previously saved default disappeared from the catalog, or retain previously known models across a sudden catalog shrink until confirmed.
- Evidence: BB 0.50.1 `start-server.js` (`rememberProjectExecutionDefaultsForCreate`, `resolveProjectExecutionDefaultsForCreate`), `server.34.log` (`modelCount: 3` -> `8`), `acp-worker-20261204_100459-40319.log`, @thread:thr_xzfmimpvgi

### Antigravity model discovery reports network timeouts as signed out

- Found: 2026-12-07, Agent Switcher, BB 0.50.1, agy 1.5.15
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: provider
- Upstream: none
- Wanted: a model-load failure says whether the account is signed out or the provider could not be reached, and its sign-in advice matches the account route.
- Gap: Cached reads and frontend change notifications exist. Server command timeouts have a distinct code. Model-load errors still lack a route-specific sign-in action. The historical cause remains unproven.
- Workaround: Agent Switcher loads providers independently, keeps each last catalogue in memory and keeps it on failure. Its sign-in copy also suggests retrying, and **Sign in** opens Agent Usage.
- Ask: return `timeout` when the provider exceeds the discovery deadline, and let a provider or plugin supply the sign-in action. Offer a cached-first `executionOptions` read with a `provider-model-catalog-changed` event that plugin UI can subscribe to.
- Evidence: `server.37.log` (17 `auth_required` outcomes at `durationMs` ~21000 or ~400, then `success`), `host-daemon.37.log` (`provider.list_models` `AgentRuntimeRecoveryError`), commit `4e30129e`, @thread:thr_gjhtp56bs6

### Expanding `<details>` or collapsible rows jumps the chat viewport to the bottom

- Found: 2026-12-06, markdown-details, BB 0.50.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: Expanding or collapsing a native `<details>` block (or BB collapsible row) keeps the clicked toggle pinned in place, grows content downward, and detaches cleanly from bottom-attached follow mode.
- Gap: `BottomAnchoredScrollBody`'s `positionKeeper` (`workspace-route-BgBdpC3y.js`) sets `overflow-anchor: none` and observes `pageContentRef` with a `ResizeObserver`. When `position.kind === 'bottom'`, any `scrollHeight` increase snaps `scrollTop` to `maxScrollTop`, treating user-triggered disclosures identically to newly streamed output. `positionKeeper.hold()` (used by `holdContentPosition` / "Show more") also returns early when `position.kind === 'bottom'`. Separately, when scrolled up inside a tall message whose top edge is above the viewport and a newer row is visible below, `capture()` anchors to that newer row; expanding a `<details>` above it pushes the anchor down and scrolls the toggled `<summary>` upward out of view.
- Workaround: [Markdown Details](../markdown-details/details.ts) snapshots the toggled `<summary>` viewport Y on user clicks, keyboard activations, and `Shift+Click`, dispatches a non-bubbling zero-delta `WheelEvent` on the scroll container so `positionKeeper` opens its input-session window (`extendInput`), and restores `scrollTop` by the `<summary>` delta across `ResizeObserver` and animation-frame passes until the next user scroll input.
- Ask: Detach `positionKeeper` from `bottom` when a user-initiated disclosure expands inside the viewport, let `holdContentPosition` hold an element even from `position.kind === 'bottom'`, and anchor native `<details>` toggles on their `<summary>` so scrolled-up tall messages do not jump to a lower anchor row.
- Evidence: Installed BB 0.50.1 `workspace-route-BgBdpC3y.js` (`xs.connect`, `xs.apply`, `xs.hold`, `xs.capture`), `thread-detail-BHTBAR-8.js` (`mH`), [details.ts](../markdown-details/details.ts), [details.test.ts](../markdown-details/details.test.ts), @thread:thr_4t5qmm2svh

### Generated turns are recorded as user messages

- Found: 2026-11-06, a private thread-review collector, CLI 0.45.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: app-bug
- Upstream: partial [#3621](https://github.com/get-bb/bb/issues/3621)
- Wanted: Tell a person's messages apart from text BB or a plugin generated.
- Gap: Both cases still use user, null sender and unlabeled. Recent examples carry a separate plugin ID. It identifies the transport but cannot distinguish automated text from a relayed human prompt.
- Workaround: The collector labels workflow notices by their text prefix, and the `source: "spawn"` turn of a `vox-recorder` thread by `originPluginId`.
- Ask: Set a distinct `initiator` or `systemMessageKind` for workflow notices and plugin-generated prompts in `bb thread log --format json` and `threads.events.list`.
- Evidence: `bb thread log <id> --format json --all` on a thread that ran a workflow, and on a thread spawned by Vox recorder.

### Worktree teardown deletes uncommitted work

- Found: 2026-10-11, worktree-reaper spike, BB 0.46.0. Reconfirmed 2026-12-31 in the desktop 0.52.1 bundle.
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: partial [#5952](https://github.com/get-bb/bb/issues/5952)
- Wanted: archiving or removing a worktree environment never loses uncommitted work.
- Gap: `removeWorktree` kills processes under the directory, then runs `git worktree remove --force` and ignores its exit code. It deletes the directory even when that command or `git rev-parse --git-common-dir` fails. Only abandoned provisioning checks for uncommitted files. Sibling worktrees go one by one, so a late failure leaves earlier ones deleted. The archive dialog opens only when the thread has child threads.
- Workaround: commit before archiving. Unpushed commits survive on the local branch.
- Ask: check for uncommitted files before killing processes, and never delete the directory unless `git worktree remove` succeeds. Show the refusal in the archive dialog, including for threads with no children.
- Evidence: `removeWorktree` and `environmentWorktreePaths` in the desktop 0.52.1 `environment-git-worktree/dist/host.js`

### Terminals and threads do not survive reconnect or quit

- Found: 2026-10-02, tmux migration, BB 0.45
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: app-bug
- Upstream: exact [#1450](https://github.com/get-bb/bb/issues/1450) (same-instance reconnect fixed by PR #4271)
- Wanted: tmux-level durability.
- Gap: Running terminals reconnect to the same daemon instance. Desktop quit still stops its bundled runtime. An independently started server survives.
- Workaround: a planned launchd server with `BB_DESKTOP_ATTACH_WITHOUT_PROMPT=1`.
- Ask: reattach terminals after reconnect (upstream #4271), and keep threads running on desktop quit.
- Evidence: @thread:thr_cvepgdaq8g

### Non-standard git layouts break diff, status and spawn

- Found: 2026-10-11, git-glance, diff-viewer, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: app-bug
- Upstream: none
- Wanted: Changes, git status and thread spawn for the `~` project, which uses a separate git dir, and for a non-git project root.
- Gap: The default top-level fallback and ordinary same-project non-Git child reuse both exist. Other placements can still hit 409. Direct home status and diff remain unavailable. Neither snapshot exposes separate Git roots or a core diff source hook.
- Workaround: diff-viewer runs git with `--git-dir` and `--work-tree` through `bb.host` ([diff-viewer/README.md](../diff-viewer/README.md)). Spawn uses `--environment <id>`.
- Ask: per-project `GIT_DIR` and `GIT_WORK_TREE`, or a plugin diff source for the core panel. Spawn falls back to the checkout or names the flag to pass.
- Evidence: @thread:thr_k8h8gbmkid, `spikes/tmux/critique-review/SPIKE.md:83`

### `@` file search hides plugin mention rows in home threads

- Found: 2026-10-11, skill-loader, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: tracked
- Category: app-bug
- Upstream: exact [#10289](https://github.com/get-bb/bb/issues/10289)
- Wanted: plugin `@` rows that always show.
- Gap: A denied descendant still aborts a fresh file walk. A successful plugin row now prevents the whole menu entering its error state.
- Workaround: use Alt+S.
- Ask: skip unreadable directories.
- Evidence: @thread:thr_6d9wg6i4hu, `spikes/tmux/TRIAGE.md:127`

### Native `<dialog>` is not treated as modal

- Found: 2026-10-11, chip, thread-clipboard spike, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: BB's global shortcuts pause while a plugin modal is open.
- Gap: BB sets `modalOpen` from `aria-modal` or `[role=dialog][data-state=open]`, not from `showModal()`. Escape in a plugin dialog also fires `app.back`.
- Workaround: `ChipPopover` sets `aria-modal` and stops other keys: [popover.tsx](../chip/popover.tsx).
- Ask: treat an open `:modal` dialog as modal.
- Evidence: commit `7ab3d0dc`, `spikes/tmux/thread-clipboard/SPIKE.md:103`

### Composer focus not restored after a question form

- Found: 2026-10-12, handsfree, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: after a native question is answered, the caret returns to the composer.
- Gap: `question-form.tsx:387` submits and `UserQuestionInteractionContent.tsx:49` resolves. Neither restores focus, and `PluginPendingInteractionComposer.tsx:57` is the same. The resolved-interaction cache unmounts the focused form.
- Workaround: the plugin watches the form root until it disconnects, then calls `composer.focus()` with guards.
- Ask: restore composer focus when the form unmounts, or an `onInteractionResolved` event.
- Evidence: @thread:thr_autjzsat5n

### No downgrade guard for the data dir

- Found: 2026-10-11, bb-patched spike, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: run a pinned or patched server beside stock desktop releases.
- Gap: a stock desktop update migrates `~/.bb` forward, with no guard against an older server reading it.
- Workaround: rebase patches before each stock update, and quit the desktop first. The spike went back to stock in `cd06c1d7`.
- Ask: a schema version check that refuses to start an older server on newer data.
- Evidence: @thread:thr_a2edzfz5r9, `spikes/bb-patched/README.md` (ignored research)

### Plugin uninstall and rename strand stored data

- Found: 2026-10-10, cache-hits, claude-profiles, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: clean uninstall and safe package renames.
- Gap: uninstall leaves `plugin_kv` rows. Storage is keyed by a plugin id from the package name, with no rename or migration.
- Workaround: manual `sqlite3` delete. The package kept its old name; only the display name changed.
- Ask: `bb plugin uninstall --purge`, and a storage migration on rename.
- Evidence: @thread:thr_x523wkg7m3

### Mobile compact start screen leaves a top gap

- Found: 2026-10-15, mobile-home-spacing, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: app-bug
- Upstream: none
- Wanted: on mobile, recent threads fill the start screen below the toolbar.
- Gap: BB 0.52.1 and main let the list scroll up through the gap. At rest, BB still reserves at least one 60 px row above Recent, and more on tall screens. Issue #3769, closed as completed, describes that resting space as intended. The relevant source file is `RootComposeHome.tsx`.
- Workaround: a content script adds 3 CSS rules keyed on `root-compose-compact-*`: [mobile-home-spacing/README.md](../mobile-home-spacing/README.md).
- Ask: fix the compact layout upstream.
- Evidence: @thread:thr_yyuas7zkky, commit `a99bce6f`

### Embedded browser has one shared profile

- Found: 2026-10-15, research only, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: other
- Upstream: related [#4790](https://github.com/get-bb/bb/issues/4790) (closed partial)
- Wanted: open existing Chrome profiles in a side tab without re-importing.
- Gap: BB 0.52.1 and main share one embedded session. Main adds approved Chrome attachment without copying cookies. Users still cannot choose an existing profile for a BB side tab.
- Workaround: none. A live-mirror prototype was too unreliable.
- Ask: named embedded browser profiles per tab, or Chrome attach with profile choice.
- Evidence: @thread:thr_6qbbmst7xp, @thread:thr_u9iw9s2rpp

### Login-shell env import takes only PATH

- Found: 2026-10-16, no plugin, BB 0.45.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: app-bug
- Upstream: none
- Wanted: variables exported in the login shell reach agent processes.
- Gap: Both Unix probes keep PATH and nine fixed network names. The requested user-defined allow-list is absent. Stored values and provider contributions cover explicit injection, leaving dynamic shell exports unresolved.
- Workaround: explicit injection per tool. Clone Repository resolves the current macOS login-session SSH agent through `launchctl getenv SSH_AUTH_SOCK`. A live host-worker clone failed with public-key authentication before this correction; the same Git command succeeded from the terminal. The worker receives the daemon environment and imports only the login shell's PATH.
- Ask: a documented env allow-list setting.
- Evidence: @thread:thr_mnd7v923jw

### Generated thread titles read as refusals

- Found: 2026-10-18, no plugin, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: titles that summarise the prompt.
- Gap: BB cloud titled child threads "I can't inspect the local files, Git history, or..." although the agents ran normally.
- Workaround: none.
- Ask: the title model summarises the prompt and never answers it.
- Evidence: @thread:thr_k8h8gbmkid

### Plugin agent tools fail in background sub-agents after the turn ends

- Found: 2026-11-14, claude-connectors, BB 0.45.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: app-bug
- Upstream: none
- Wanted: a native Claude Code background sub-agent or Workflow worker calls a plugin agent tool.
- Gap: On a successful result, the Claude bridge holds the turn open for local_agent and local_subagent tasks. It deliberately does not hold it for built-in Workflows, since PR #854. A Workflow worker that calls a plugin tool after the turn completes is rejected. A call in flight when the turn completes is aborted with no result or error sent. Both routing defects are identical in 0.52.1 and main.
- Workaround: the [agent instruction](../claude-connectors/server.ts) says to call connectors in the turn or use a BB workflow. BB workflow workers get their origin thread's connectors read-only.
- Ask: answer an aborted tool call with an error. Route tool calls while the thread has live background tasks.
- Evidence: @thread:thr_4dmbzb5x7r; daemon bundle `turn/completed` handler calls `cancelThread`.

### Desktop app cannot target two servers simultaneously or dial machines directly

- Found: 2026-10-12, research only, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: other
- Upstream: partial [#1451](https://github.com/get-bb/bb/issues/1451) (also [#9664](https://github.com/get-bb/bb/issues/9664))
- Wanted: Use two BB servers simultaneously in one desktop app, or let a client connect directly to a machine without server-mediated daemon enrolment.
- Gap: Desktop can switch among saved server targets, but applies one target globally across every application window. Each enrolled host daemon dials its single server; direct server URLs do not support client-dials-machine mode.
- Workaround: Run separate browser profiles or switch targets in desktop when moving between servers.
- Ask: Support per-window server targets in BB Desktop and evaluate direct client-to-machine connections.
- Evidence: @thread:thr_9587k923g3, BB `0.52.1` / `main` desktop target switching

### Awaiting `sdk.plugins.updateSettings` inside a plugin `bb.http.route` handler stalls up to 5 s on reload

- Found: 2026-10-17, executor, BB 0.46.0, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: Persist plugin credentials or restart-requiring settings from an OAuth `bb.http.route` callback without self-stalling the worker.
- Gap: When a plugin in `needs-configuration` (or changing a restart-requiring setting) awaits `sdk.plugins.updateSettings` inside its own `bb.http.route` handler, the update triggers plugin disposal, which waits up to 5 s for the active HTTP handler to drain before timing out with a reloaded-or-disabled error.
- Workaround: Use `settings.experimental_set` (which does not trigger a reload) or defer `sdk.plugins.updateSettings` until after the HTTP handler returns.
- Ask: Document the reload-drain hazard on `updateSettings` or decouple post-update plugin reload from the calling HTTP request lifecycle.
- Evidence: @thread:thr_gphz9jr2wb, BB `0.52.1` / `main` plugin reload drain path

### Automation automatic pauses need persistent alerts

- Found: 2026-11-06, bundled automations and push-notifications plugins.
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: app-bug
- Upstream: none
- Wanted: notice when repeated failures stop a recurring schedule.
- Gap: After two quick retries a failing recurring automation waits for its next slot and stays enabled. The KB automation shows this: three failures in a row on 17 and 21 December, then normal scheduled runs. Automations are still disabled when a target thread is unusable or the project is gone, and on main when access is refused. None of those paths emits a dedicated event or notification. A small plugin could bridge the gap, because Automations exposes a changed event and list, and push-notifications accepts sends.
- Workaround: inspect Automations periodically. An hourly script monitor was tested, then removed because it repeats alerts and depends on the same scheduler.
- Ask: emit an automation-paused event and retain one unread alert with the task, failure reason and Resume action. Route that event through configured notification channels.
- Evidence: bundled automations/dist/server.js (recordAutomationFailure), automations/dist/app.js (Paused group), push-notifications/dist/server.js (thread.failed subscription).

### Automation-origin follow-ups cannot create schedules

- Found: 2026-11-08, automations plugin.
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: app-bug
- Upstream: related [#6731](https://github.com/get-bb/bb/issues/6731) (closed partial)
- Wanted: create a user-requested recurring schedule during a follow-up in a thread originally spawned by an automation.
- Gap: `bb automation create` returns `Automation-spawned threads cannot create automations` even for a later direct user request.
- Workaround: start a regular thread and create the schedule there.
- Ask: distinguish a direct user follow-up from autonomous automation execution when applying the creation restriction.
- Evidence: `bb automation create --project <project> ... --json` returned `automation_failed` with the message above.

### Claude model discovery omits an available model

- Found: 2026-11-12, BB 0.49.0 with Claude Code 2.1.322.
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: provider
- Upstream: none
- Wanted: select Fable 5.2 from the model picker after updating Claude Code.
- Gap: The installed list shows Fable 5.2 with a native label and Mythos 5.2 as custom. Neither snapshot exposes the executable, refresh source and raw model IDs together.
- Workaround: add `{"providerId":"claude-code","model":"claude-fable-5-2","displayName":"Fable 5.2"}` to `customModels` in the data directory's `config.json`, then run `bb-app config refresh`. Use the same entry format with the verified Mythos model ID where the Claude account has access.
- Ask: expose the executable and refresh provenance for model discovery, including which models the bridge received before BB built its catalogue.
- Evidence: `bb updates status` reports Claude Code 2.1.322; `bb provider models claude-code` returns Fable 5.1. The same CLI's initialisation resolves `fable` to `claude-fable-5-2`, and an explicit model request succeeds. With Claude Code 2.1.326, the native `initialize` response includes `claude-mythos-5-2`, and a direct request reports usage for that ID. BB's provider list includes the ID after adding it to `customModels` and refreshing the running server config.

### ACP turn-1 `<system_instructions>` blocks native slash-command expansion

- Found: 2026-11-23, agy-swarm, BB 0.50.1 (`provider-acp`), `agy 1.5.15`
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: provider
- Upstream: partial [#7537](https://github.com/get-bb/bb/issues/7537)
- Wanted: Start an Antigravity swarm directly from the New-thread composer by typing `/swarm <task>`.
- Gap: Antigravity's advertised append extension removes BB's first-turn prefix. Generic ACP and OpenCode still prepend instructions. New-thread command reuse and disable-slash-command filtering remain outstanding.
- Workaround: Configure `nativeSkillRoots` on `acp-antigravity` pointing to [agy-swarm/skills](../agy-swarm/skills/swarm/SKILL.md) so `/swarm` appears in the New-thread composer, and inject an Antigravity-scoped instruction in [agy-swarm/server.ts](../agy-swarm/server.ts) telling the model to treat turn-1 `/swarm` after `</system_instructions>` as an explicit `/swarm` invocation.
- Ask: Pass system instructions via the agent's advertised system-prompt extension when supported (instead of prepending a text block to turn 1), cache ACP `available_commands_update` per provider for the New-thread composer, and honour `disable-slash-command: true` when scanning `nativeSkillRoots`.
- Evidence: `provider-acp/dist/host.js` (`buildPromptContentBlocks`), live `agy 1.5.15 acp` `initialize` (`_meta.antigravity.systemPrompt.append: true`) and turn-1 transcript inspection.

### Embedded HTML sanitizer strips `file://` links inside `<details>` and HTML blocks

- Found: 2026-12-31, installed BB 0.52.0 web and 0.52.1 desktop frontend
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: Open local file Markdown links written with `file:///abs/path` when they appear inside `<details>...</details>` disclosures or other Markdown blocks containing raw HTML.
- Gap: Blocks with raw HTML (and non-incremental documents containing `<`) route through `markdown-html` (`rehype-raw` + `rehype-sanitize` `Na`) before `react-markdown`'s `urlTransform`. `Ma.protocols.href` omits `'file'`, and `Na`'s application-URL helper `QY()` explicitly blocks `'file'` via `lde`. `rehype-sanitize` therefore strips `href` from every `file://` anchor, leaving `Ij` to render an unclickable `<span>label</span>` with no recovery possible in the DOM. Raw absolute destinations (``label``) survive sanitisation and are later normalised to `file://`.
- Workaround: [Global BB instructions](../../../.bb/AGENTS.md) mandate raw absolute destinations (``label``) and explicitly forbid `file://` links in chat replies, overriding provider defaults that emit `file://`.
- Ask: Allow `'file'` in `Ma.protocols.href` for trusted local-file routing, or run local-file destination normalisation before `rehype-sanitize` so `file://` links survive inside `<details>` and HTML blocks just as raw `/abs/path` links already do.
- Evidence: Installed BB 0.52.0 `markdown-html-*.js` (`Ma.protocols.href`, `Na`), `index-*.js` (`QY`, `lde`), and BB 0.52.1 desktop `markdown-html-*.js`.

### Inline-code file autolinker creates nested anchors inside HTTPS Markdown links

- Found: 2026-12-31, installed BB 0.52.0 web and 0.52.1 desktop frontend
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: Render an HTTPS Markdown link whose label is inline code naming a file (such as `` [`package.json`](https://example.com/repo/blob/main/package.json) ``) as a single external link.
- Gap: For `local-file` links, `Ij` wraps children through `Fj`, which turns the inner `<code>` child into a React Fragment so `typeof children === 'string'` is false inside `Bj` and inline-code file autolinking is skipped. For external `https://` links, `Ij` skips `Fj`, so `Bj` receives a plain string child without checking whether it is already inside an `<a>`. When that filename exists in the workspace root (`pathsExist === true`), `Vj` emits an invalid nested `<a href="file://...">` inside the outer `<a href="https://...">`. Because the local-file click handler calls `preventDefault()` without `stopPropagation()`, clicking fires both handlers and opens both the local file preview and the external URL.
- Workaround: [Global BB instructions](../../../.bb/AGENTS.md) instruct agents to use plain link labels without inner backticks.
- Ask: Track link-ancestor state (for example via React context or mdast ancestry) and skip inline-code file autolinking in `Bj` whenever inside an `<a>`.
- Evidence: Installed BB 0.52.0 `thread-detail-*.js` (`Ij`, `Fj`, `Bj`, `Mj`, `Vj`) and BB 0.52.1 desktop `thread-detail-*.js`.

## Open: CLI and tooling

### Global and workspace instruction paths can load the same file twice

- Found: 2026-10-30, agent configuration
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: Include each instruction file once when the workspace `.bb` directory is also the server data directory.
- Gap: Runtime configuration appends data-directory and workspace instructions independently, without checking file identity. A home-directory workspace with the default data directory loads the same `.bb/AGENTS.md` under both headings.
- Workaround: Keep the global file intact. A workspace with a distinct `.bb` directory avoids this path collision.
- Ask: Deduplicate instruction sources by canonical path and owning host before assembly. Preserve distinct workspace files.
- Evidence: Installed `readDataDirAgentInstructions` and `thread-runtime-config.ts` assembly in `server/dist/start-server.js`. Running the extracted assembly block with synthetic identical inputs produces two copies. Filesystem identity confirms the path collision.

### Global instruction loading has no XDG configuration path

- Found: 2026-10-21, agent configuration
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: other
- Upstream: none
- Wanted: Keep global BB instructions in the XDG configuration directory, separate from runtime data.
- Gap: The installed loader reads `<dataDir>/AGENTS.md` and workspace `.bb/AGENTS.md`. It does not check `$XDG_CONFIG_HOME/bb/AGENTS.md` or its default `~/.config/bb/AGENTS.md`.
- Workaround: Track the native `.bb/AGENTS.md` directly in dotfiles. Keep maintenance procedures in [the BB guide](../../../docs/bb.md).
- Ask: Support an XDG global instruction path with documented precedence when the data-directory file also exists.
- Evidence: Installed core `readDataDirAgentInstructions` and `DATA_DIR_AGENT_INSTRUCTIONS_RELATIVE_PATH`; `bb guide agent-configuration`.

### SDK types lag the runtime

- Found: 2026-10-10, handsfree, tmux spikes, SDK 0.6.15 to 0.6.39
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: partial
- Category: cli
- Upstream: none
- Wanted: published types and harness that match what BB ships.
- Gap: Most earlier lag is resolved in `0.52.1`: SDK types publish with each release, harness peers are declared, captured commands are typed, named APIs exist, and `callRpc` accepts any `{ parse }` schema. One gap remains: `zod` is still a direct dependency rather than a peer, and `registerTool` requires a nominal `z.ZodType`, so duplicate `zod` copies can still clash.
- Workaround: Pin `zod` through the pnpm workspace catalogue in [pnpm-workspace.yaml](../pnpm-workspace.yaml).
- Ask: Make `zod` a peer dependency (or accept structural parsers in `registerTool`) so workspace plugins cannot hit duplicate-`zod` type mismatches.
- Evidence: @thread:thr_iumjki3tqm, commits `c146447c`, `ac5b2a71`, `4d553f6b`

### Plugin CLI diagnostics

- Found: 2026-10-12, caffeine, workspace, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: partial
- Category: cli
- Upstream: none
- Wanted: plugin errors and versions that are easy to diagnose.
- Gap: BB 0.52.1 and main report handler messages and log timestamps. List output still lacks failure times. The null default, literal catalogue comparison and strict bundle parser remain. A successful reload refreshes hashes and schedules reconciliation, but the entry file can change under an existing URL.
- Workaround: Keep log verification and cache clearing as diagnostics. Neither proves which code a browser activated. The local catalogue pin still triggers the check.
- Ask: fix each diagnostic; ensure frontend asset URLs change with their bytes and plugin reload invalidates the active app bundle. Let the CLI tolerate missing bundle arrays, or name the plugin whose record fails validation.
- Evidence: @thread:thr_w2ahaf7phe, @thread:thr_3da878v5xx, commit `ef48adfe` Stale-app reproduction: build Git Glance, reload the plugin, reload its page, compare the preview with the served app JavaScript, then clear the HTTP cache.

### Plugin scaffold and build traps

- Found: 2026-10-12, model-favourites, BB 0.46.0
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: cli
- Upstream: partial [#1859](https://github.com/get-bb/bb/issues/1859)
- Wanted: a frontend-only plugin that builds with the repo's package manager.
- Gap: `bb plugin new` runs `npm install` with no pnpm option. The builder requires a server entry and branding for a frontend-only plugin. The Tailwind scanner honours a `*` `.gitignore`, so no classes are emitted. An invalid icon name shows a lightning bolt without a warning.
- Workaround: stub server entries and manual testing. In a pnpm workspace, replace the generated dependencies with workspace catalogue pins and run `pnpm install`. The scaffold install can fail when its latest SDK pin is inside the release-age quarantine. Keep the quarantine and use the workspace's reviewed SDK pin. For icons, declare SVGs in `bb.branding.experimental_icons` and use `<pluginId>/<name>`. `branding.icon` rejects that form and takes the SVG path instead.
- Ask: a package-manager option, an optional server entry, and an icon-name type. The SDK types `BbIconName` as `string` and publishes no built-in name list, so an unknown name such as `CircleDollarSign` passes the build and renders the generic bolt.
- Evidence: `spikes/model-favourites`, `cost/icons`, `cache-hits/icons`, `patch-health/icons`

### GitHub releases have no changelog

- Found: 2026-10-10, no plugin
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: other
- Upstream: exact [#5348](https://github.com/get-bb/bb/issues/5348)
- Wanted: release notes that say what changed.
- Gap: `.github/workflows/build-desktop.yml:442-446` hardcodes `--notes "bb desktop ${VERSION}"`. Upstream #1390 was closed, but the notes are still a placeholder.
- Workaround: a `scripts/release-notes.mjs` spike on a local branch.
- Ask: merge the release-notes script.
- Evidence: @thread:thr_hg9ykryvqq

### Composer selection omits session options

- Found: 2026-10-30, claude-profiles, BB 0.48.0, SDK 0.6.49
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: tracked
- Category: sdk-gap
- Upstream: exact [#8043](https://github.com/get-bb/bb/issues/8043)
- Wanted: save and apply Daybreak favourites in both existing and new-thread composers.
- Gap: SDK 0.6.49 exposes model `sessionOptions`, `threads.update` and timeline option values, but `ComposerSelection` and `setSelection` omit session options. A plugin cannot read or update a new-thread draft's native Daybreak choice.
- Workaround: Agent Switcher updates existing threads through `threads.update`, then checks the timeline's pending or effective value. New-thread drafts use the native picker. Daybreak favourites explain this limit before selection.
- Ask: include session options in composer selection and its settled result.
- Evidence: `claude-profiles/ui/picker/controller.ts` and SDK 0.6.49 declarations.

### New project selection can resolve before the project list refreshes

- Found: 2026-10-30, clone-repository, SDK 0.6.37
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: related [#9942](https://github.com/get-bb/bb/issues/9942) (closed partial)
- Wanted: register a cloned checkout, then switch the current new-chat draft to it.
- Gap: `setSelection({ projectId })` can return Personal after creating a project through plugin RPC. The requested project changes before the composer's sidebar-bootstrap query contains it. A live clone registered successfully but the first draft switch returned another project. A later attempt succeeded.
- Workaround: wait for the project in `experimental_useSidebarThreads().projects` before switching. Preserve the draft and report an error if the list stays stale.
- Ask: await project visibility before resolving `setSelection`, or expose an awaited project-cache refresh operation.
- Evidence: installed `NewThreadComposer` project membership and effective-project calculation; Clone Repository live check and delayed-project-list test.

### New-thread composer has no default project

- Found: 2026-11-24, recent-threads (chronological sidebar), BB 0.50.1
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (code-read)
- Status: open
- Category: app-bug
- Upstream: related [#3429](https://github.com/get-bb/bb/issues/3429) (closed)
- Wanted: New threads start in a chosen default project (or retain the last-used project) instead of resetting to Personal.
- Gap: No `defaultProjectId` setting exists. Custom sections and Pinned now preserve the last-used project, but in chronological mode the bundled thread-list's **Threads** header button calls `toCompose({ projectId: personalProjectId })` and overwrites `bb.root-compose.project-id` with Personal (merged from `Sidebar new-thread buttons ignore the last-used project`). `thread.new` (`Mod+N`) copies the route's project, so it also picks Personal from a Personal thread.
- Workaround: none
- Ask: Add a `defaultProjectId` setting and make the chronological **Threads** header button keep the current or last-used project like section headers do.
- Evidence: thread-list `ProjectList.tsx` `openRootComposeForProject` header callback; `root-compose-selection.ts`; live session storage flipping between a project and `proj_personal`.

### Workflow pre-call failures can disappear from call history

- Found: 2026-10-31, built-in Workflows plugin
- Verified: 2027-01-01, BB 0.52.1 / main 75b5448, SDK 0.6.343/0.6.363 (observed)
- Status: open
- Category: app-bug
- Upstream: none
- Wanted: account for every attempted branch in a parallel research workflow.
- Gap: a five-branch research fan-out returned only four persisted call rows. The next persisted call index skipped the missing branch. The run succeeded, and compact status reported no failed calls. The missing branch selected a different provider. The cause was not established from bounded history.
- Workaround: compare expected labels and output files with persisted history. Mark gaps explicitly and run the missing research through its normal CLI.
- Ask: persist attempted calls before selection/preflight, or expose rejected calls and their reasons in history and compact status.
- Evidence: validated source had five research labels; history contained four research calls, no call index 4, and nine successful calls overall. The provider's CLI completed the missing public-search task separately.

## Unconfirmed signals

<!-- One-line unconfirmed leads only. Never append ### entries here; place structured entries in the matching section above. -->

- An archived thread was still listed. Unverified. (2026-10-12 Claude transcript)
- Builtin plugins ship source maps without sources. (2026-10-02 Claude transcript)
- Inline visualisations look plain next to T3 Code. (2026-10-12 Codex session)
