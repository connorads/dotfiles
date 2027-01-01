# BB SDK frictions

This file lists gaps in the BB plugin SDK and app that forced a workaround or
blocked a feature. Each entry is a candidate BB feature request.

Add an entry when you find the gap, not at the end of the task. Search this
file first and extend a matching entry instead of adding a duplicate.

Do not record security issues here. This repo is public; report them to BB privately.

## Entry format

```markdown
### <Short name of the missing capability>

- Found: YYYY-MM-DD, <plugin>, SDK <version>
- Wanted: <the user-visible outcome>
- Gap: <what the SDK lacks, with the API names checked>
- Workaround: <what the plugin does instead, with file links>, or "none: blocked"
- Ask: <the smallest SDK change that removes the workaround>
- Status: open | requested <link> | fixed in <version>
- Category: sdk-gap | app-bug | provider | cli | other
- Evidence: <@thread ids, commits or file paths; max about 4>
```

When BB ships a fix, set the status, then delete the workaround in its own commit.

## Open: SDK gaps

### No call returns a rendered Mermaid SVG

- Found: 2027-01-01, media-quicklook, SDK 0.6.271
- Wanted: render Mermaid source into a crisp SVG for Space-on-hover Quick Look and drawer thumbnails.
- Gap: the SDK exposes no Mermaid rendering helper to plugins.
- Workaround: [media-quicklook](../media-quicklook/README.md) mounts BB's Markdown component off screen and copies the rendered SVG.
- Ask: add `renderMermaid(source)` to the plugin app SDK.
- Status: open
- Category: sdk-gap
- Evidence: [media-quicklook](../media-quicklook/app.tsx)

### No way to preview text in the composer without saving it as the draft

- Found: 2027-01-01, composer-keys, SDK 0.6.37
- Wanted: preview earlier prompt history inside the composer without overwriting the saved draft.
- Gap: `useComposer()` writes directly to the active draft and exposes no transient preview state.
- Workaround: [composer-keys](../composer-keys/app.tsx) draws an overlay over the editor and intercepts the send buttons while previewing.
- Ask: add `composer.experimental_setPreview(draft | null)`.
- Status: open
- Category: sdk-gap
- Evidence: [composer-keys](../composer-keys/app.tsx)

### Attachments are removed by path alone, so two files with one path clash

- Found: 2027-01-01, composer-keys, SDK 0.6.37
- Wanted: preserve and selectively remove composer attachments when merging edited prompts across hosts or projects.
- Gap: attachment removal keys only by file path, so two attachments sharing one path collide.
- Workaround: [composer-keys](../composer-keys/rewind.ts) refuses the merge and asks the user to remove one attachment.
- Ask: identify attachments by path plus `hostId` or `sourceProjectId`.
- Status: open
- Category: sdk-gap
- Evidence: [rewind.ts](../composer-keys/rewind.ts)

### No slot for extra keys in the mobile terminal row

- Found: 2027-01-01, terminal-tweaks, SDK 0.6.37
- Wanted: render a 44 pt touch extra-key strip (`Esc`, `Tab`, `Ctrl`, arrows) alongside mobile terminal controls.
- Gap: BB exposes no terminal keybar slot for plugins.
- Workaround: [terminal-tweaks](../terminal-tweaks/app.ts) injects extra keys into BB's own terminal controls in the page.
- Ask: add a declarative terminal extra-key slot.
- Status: open
- Category: sdk-gap
- Evidence: [terminal-tweaks](../terminal-tweaks/app.ts)

### No exclusive `threadSearch` palette slot or search-provider hook for `⌘K`

- Found: 2026-12-28, thread-search, BB 0.51.0, SDK 0.6.216
- Wanted: enhance or replace BB's built-in `⌘K` thread search palette with hybrid semantic and BM25 search across active and archived threads.
- Gap: `PluginAppSlots` exposes `experimental_appOverlay` and exclusive slots such as `experimental_threadList`, but no exclusive `threadSearch` palette slot or search-provider hook to supply results to the native `⌘K` switcher.
- Workaround: [thread-search](../thread-search/app.tsx) registers a separate command on `⌘⇧K` that toggles an `experimental_appOverlay` ([overlay.tsx](../thread-search/src/ui/overlay.tsx)); taking over `⌘K` requires manually unbinding and rebinding shortcuts in keyboard preferences.
- Ask: add an exclusive `experimental_threadSearch` palette slot or a thread search-provider hook so plugins can enhance or replace `⌘K` without keybinding workarounds.
- Status: open
- Category: sdk-gap
- Evidence: [app.tsx](../thread-search/app.tsx), [overlay.tsx](../thread-search/src/ui/overlay.tsx), `PluginAppSlots` SDK declarations

### No all-providers env contribution; `sdk.providers.list()` deadlocks plugin `load()`

- Found: 2026-12-10, aws, BB 0.51.0, SDK 0.6.216
- Wanted: contribute environment variables to every provider process without hardcoding provider IDs or blocking server startup.
- Gap: `bb.providers.experimental_contributeEnv(providerId, resolve)` requires one exact provider ID per call and supports no wildcard or all-providers target. Calling `await bb.sdk.providers.list()` during `load(bb)` deadlocks cold BB server boot: `GET /api/v1/system/providers` awaits `providerRegistry.whenRegistrationsSettled()`, which only resolves in `startServerPlugins().finally()` after every enabled plugin finishes loading, causing the plugin to hit the 30s load timeout.
- Workaround: [aws](../aws/src/providers.ts) registers a static fallback set synchronously during `load()`, runs `bb.sdk.providers.list()` asynchronously afterwards, and registers any unseen `providerId` just in time in a `message.dispatch` hook ([server.ts](../aws/server.ts)).
- Ask: support contributing environment variables across all providers (e.g. a wildcard or `experimental_contributeAllProvidersEnv`), or fail fast rather than blocking when `sdk.providers.list()` is called before plugin startup settles.
- Status: open
- Category: sdk-gap
- Evidence: BB 0.51.0 `start-server.js` (`listSystemProviderInfos`, `startServerPlugins`, `providerEnvResolvers`), [providers.ts](../aws/src/providers.ts), @thread:thr_3t98xt2v72

### Workflows have no default worker model or partial overrides

- Found: 2026-12-04, built-in Workflows plugin, BB 0.50.1
- Wanted: launch a workflow whose workers use a configured or per-run default model rather than silently inheriting a lightweight coordinator thread's model, or override `model` without restating all three selection fields.
- Gap: `workflows` plugin settings expose no default worker selection; `bb_workflow_run` and `bb workflows run` accept no default-selection override; `agent()` requires all three of `provider`, `model`, and `reasoningLevel` or inherits the launch-time origin snapshot; `bb_workflow_run` omits the snapshotted origin model from its return payload; `message.dispatch` hooks can only `proceed`, `wait`, or `reject` and cannot rewrite `requestedExecution`.
- Workaround: [Global BB instructions](../../../.bb/AGENTS.md) instruct agents to omit selection in `agent()` calls by default and override only with a clear reason.
- Ask: add optional `defaultSelection` (`{ provider, model, reasoningLevel }`) to `workflows` settings and `bb_workflow_run` / `bb workflows run`, allow partial overrides in `agent()`, and echo `originSelection` in the `bb_workflow_run` response.
- Status: open
- Category: sdk-gap
- Evidence: BB 0.50.1 `builtin-plugins/workflows/dist/server.js` (`resolveOrigin`, `validateSelection`, `bb_workflow_run`), @thread:thr_k5wx62xiup

### No title provenance or rename lifecycle event

- Found: 2026-12-02, auto-retitle, BB 0.50.1, SDK 0.6.132
- Wanted: regenerate a drifted thread title once without overwriting a title the user edited by hand.
- Gap: `ThreadResponse` has no `titleSource` (`auto` | `manual` | `explicit`) field, and `bb.events.on` emits no `thread.renamed` event.
- Workaround: [auto-retitle](../auto-retitle/server.ts) records `thread.title` in `bb.storage.kv` on `thread.created` or after turn 1 `thread.idle` and skips regeneration if `thread.title` diverges before turn 3. A manual rename during turn 1 before the first idle cannot be distinguished from BB's async initial title generation.
- Ask: expose `titleSource` on `ThreadResponse` (or pass a `preserveManual` option to `threads.experimental_regenerateTitle`) and emit a `thread.renamed` lifecycle event.
- Status: open
- Category: sdk-gap
- Evidence: `start-server.js` `regenerateThreadTitle` and `threadSchema`; [decide.ts](../auto-retitle/src/decide.ts)

### Plugins cannot contribute dynamic skills to the `/` menu

- Found: 2026-11-27, claude-connectors, SDK 0.6.104
- Wanted: synced organisation skills from the thread's selected Claude profile appear in BB's composer `/` Skills menu for explicit invocation (like `/pr-review`).
- Gap: `bb.agents.configure` `skills` only selects static skills bundled inside the plugin's own `skills/` directory, and `bb.ui.registerMentionProvider` excludes `/` from `PluginMentionTrigger` (`@`, `#`, `$`, `!`, `~` only). Additionally, `usePromptMentions` requires `debouncedQuery.length > 0` even for non-`@` triggers like `$`, so typing a bare `$` never opens the provider list.
- Workaround: [claude-connectors](../claude-connectors/server.ts) injects the synced skill index via `configure().instructions`, serves files via `claude_skills_list`/`claude_skills_read`, and registers a `$` + `@` mention provider ([skills-mention.ts](../claude-connectors/src/skills-mention.ts)) that resolves `SKILL.md` into agent-only context at send time.
- Ask: allow plugins to contribute dynamic per-thread/per-project skill entries to `configure()` and the `/` Skills menu, and allow non-`@` mention triggers (`$`, `#`, `!`, `~`) to query on empty input.
- Status: open
- Category: sdk-gap
- Evidence: `backend-cli-agents.md`, `backend-ui-lifecycle.md`, `usePromptMentions.ts` lines 172-176, @thread:thr_r4zfi3g8cj

### Plugin pickers cannot open their own settings

- Found: 2026-11-18, executor, SDK 0.6.37
- Wanted: open Executor settings with a click or tap from the connection picker.
- Gap: `useBbNavigate()` has no plugin settings destination. The sidebar footer
  action receives `openPluginDetails()`, which is scoped to that action.
- Workaround: render the existing settings component inside the picker
  ([popover.tsx](../executor/popover.tsx)).
- Ask: expose this plugin's settings destination through `useBbNavigate()`.
- Status: open
- Category: sdk-gap
- Evidence: `BbNavigate` and `experimental_sidebarFooter` SDK declarations.

### No way to hide only the native model picker

- Found: 2026-11-13, claude-profiles, SDK 0.6.132
- Wanted: a plugin model control replaces BB's model, effort and mode trigger in the stock composer.
- Gap: `ComposerCustomization` offers actions, banners, plusMenu, sendMenu, richText and
  `experimental_popups`, with no option for `executionControls`. Only `experimental_composer`
  can omit them, and it replaces the whole input box.
- Workaround: a content script adds one CSS rule matched to the trigger's accessible name
  ([hide-native.ts](../claude-profiles/ui/switcher/hide-native.ts)).
- Ask: `app.composer.customize({ executionControls: 'hidden' })`, or a slot that replaces them.
- Status: open
- Category: sdk-gap
- Evidence: [ADR 0004](adr/0004-one-switcher-for-model-and-account.md)

### Native chat components cannot select an independent server

- Found: 2026-10-30, SDK 0.6.49, packaged desktop 0.48.0
- Wanted: Show native chats from independent BB servers in one plugin workspace.
- Gap: `ThreadChatProps` has no server, client or transport option. `useSdk()` uses the app origin.
  The packaged chat uses shared thread, timeline, environment and provider queries.
- Workaround: A separate-origin frame can load the owning server's native app.
  A full app frame retains its surrounding navigation; a chrome-free plugin page is not a verified SDK surface.
  Frame loading alone does not verify chat submission, streaming or pending interactions.
- Ask: Expose an independent-server chat context covering API calls, realtime, navigation and attachments.
- Status: open. Component binding inspected; no native remote-client context found.
- Category: sdk-gap
- Evidence: SDK `ThreadChatProps` and `useSdk` declarations; packaged `PluginThreadChat-Bl_ZSBh6.js` and `plugin-sdk-hooks-CIAMiPB3.js`.

### Plugins cannot retain and restore native split groups

- Found: 2026-10-28, installed BB desktop 0.47.1
- Wanted: Switch between thread arrangements and retain their panes, split ratios and focus.
- Gap: `useSidebarSplitLayout()` exposes pane rectangles and thread IDs, but omits complete tree topology and non-thread content identity.
  It returns null for single-pane layouts and compact views. The inspected contract has no complete native layout restore operation.
  `toThread()` and `threads.open()` open threads within the current arrangement; they cannot restore a saved tree.
  No host-wide thread-opening policy hook was found to coordinate sidebar, search, mentions and external opens with group selection.
- Workaround: None for native integration. A plugin-owned workspace can compose `ThreadChat`, but embedded links use host navigation.
  Embedded chat also excludes global plugin message actions and lacks native thread-panel actions on plugin pages.
  DOM and storage interception cannot provide a supported atomic layout restoration contract.
- Ask: Expose a versioned layout snapshot and subscription, including complete pane content, topology, ratios, focus and maximisation.
  Restore it atomically with the route and command context. Provide group-aware native navigation or a shared thread-opening policy hook.
- Status: open. Installed code and SDK contracts checked; interactive restoration and component-state retention remain untested.
- Category: sdk-gap
- Evidence: Installed `index-PAhC7tf5.js` layout persistence, route reconciliation and thread-open handlers;
  `SplitWorkspaceRoute-Dn1W5MjE.js` route effect; `app-contract.ts` embedded in the server source map;
  `PluginThreadChat-BDAhBsN7.js` embedded-chat navigation and action configuration.

### Workflow agents cannot select or show session options

- Found: 2026-10-25, built-in Workflows plugin
- Wanted: Run a workflow worker with Daybreak and see that choice beside its model.
- Gap: `agent()` accepts provider, model and reasoning level but no session options.
  Its worker spawn omits `sessionOptions`; its call view carries no effective option values.
- Workaround: Use `bb thread spawn --parent-self --option daybreak=true` when a delegated task needs Daybreak, or select `opencode`'s `openai/gpt-daybreak-red-latest` / `-blue-latest` models (which need no session option).
- Also (2026-11-06): a worker cannot run on a named Claude account. Workers start on the
  Default account even when the composer's remembered account differs, so a run cannot
  spread quota across accounts. No workaround; run on Default.
- Also (2026-12-08, BB 0.51.0 & nightly 0.51.1): stock `workflows` still rejects `sessionOptions` in `agent()`. Tracked upstream in `get-bb/bb#3452`.
- Also (2026-11-06): `agent()` has no permission-mode option. Workers inherit the origin's
  mode, so an `auto` origin fails every `acp-opencode` worker with
  `Permission mode "auto" is not supported`. The failure happens before a call record
  exists: `parallel()` returns `null`, and status and history show zero calls.
  Workaround: launch from an origin thread whose mode the worker provider supports.
- Also (2026-11-27): `acp-antigravity` workers fail the same way from an `auto` origin, and
  `agent()` rejects `permissionMode` as an unknown option at validation. Workaround: run the
  ACP worker as a `bb thread spawn --parent-self` child, which adapts `auto` to `full`.
- Ask: Accept provider-neutral `sessionOptions` in `agent()`; validate against the selected
  model, pass them to `threads.spawn`, persist the effective values, and show enabled options
  beside the worker model in both progress views. Accept an explicit `permissionMode`, and
  record pre-spawn selection failures as failed calls.
- Status: open
- Category: sdk-gap
- Evidence: Stock Workflows source and installed bundle; pinned patch script and
  plugin harness. A live direct worker reported Daybreak enabled, and run history
  recorded the choice and its label.

### Markdown filename autolinks lack the file's working directory

- Found: 2026-10-23, installed BB desktop frontend
- Wanted: Open a Markdown file mentioned by an agent working in a separate worktree.
- Gap: Inline code ending in `.md` or `.markdown` becomes a file link without an existence check.
  The rule is broader: any whitespace-free inline code whose last segment matches `\.[\p{L}\p{N}_-]+$` becomes a relative file link.
  A bare hostname such as `` `host.example.co.uk` `` therefore renders as a file named `host.example.co.uk` in the workspace.
  Message-relative links use the thread workspace as both `baseDir` and `rootPath`.
  A shell command's working directory does not supply that link's base directory.
- Workaround: [Global BB instructions](../../../.bb/AGENTS.md) require explicit Markdown links with verified absolute destinations on the owning host.
  Write hostnames as full `https://` URLs, not inline code.
  [Obsidian](../obsidian/README.md) provides non-vault document-preview recovery through a `fileOpener` wrapper around `Original`.
  It searches same-project, same-host thread storage and opens unique matches through SDK host-file preview navigation.
  Cross-thread `thread-storage` preview targets are declined; an explicit host-file target opens the discovered capture.
  Duplicate matches require a chooser. Truncated listings cannot establish uniqueness.
  Existence probes use a host entry with `stat`. SDK `files.list` recursively scans the parent
  directory and can time out for a workspace rooted in a home directory.
  The nearest registered workspace containing the document supplies its project scope.
- Ask: Provide a local-file resolution hook with document, thread and host context before navigation.
  Expose an exact host-file stat through the browser SDK without a recursive directory listing.
  Show the resolved destination on missing-file errors and avoid presenting nonexistent filename autolinks as verified files.
  Skip inline code that parses as a hostname with a public suffix, or render it as an `https://` link.
  Offer an explicit checkout selection for repairing missing destinations; never silently choose a same-named file in another checkout.
  Explicit destinations remain necessary when a message does not identify a unique working directory.
- Status: partially fixed in BB 0.52.0/0.52.1; directory-stat and cwd gaps remain open.
  - Update (2026-12-31, BB 0.52.0 web/daemon and 0.52.1 desktop): `Bj` now gates inline-code file autolinks on batched `hosts.pathsExist` (`Vc` -> `JYe`), so nonexistent hostnames stay plain `<code>` instead of becoming bogus file links. However, `JYe` in `daemon-bundle.mjs` runs `fs.stat(path)` without checking `stat.isFile()` and treats errors other than `ENOENT`/`ENOTDIR` (such as `EACCES`) as `true`, so any existing directory whose name matches the inline-code heuristic (for example a domain-named repository folder or `.config`) still renders as a broken file link. `localhost:4319` also parses as `<workspace>/localhost` line 4319 and probes `pathsExist`.
  - Document-preview recovery passes live click, keyboard, duplicate-choice and plugin-removal checks on BB 0.48.1.
  - The original message-link worktree case remains untested in the UI.
- Category: app-bug
- Evidence: Installed `ThreadTimelineNavigationContext-*.js` message routing, `markdown-preview-*.js` (0.48.1), `thread-detail-*.js` (`Mj`/`Vj`), `thread-and-compose-*.js` (`pathsExist`) and `daemon-bundle.mjs` (`JYe`) in BB 0.52.0/0.52.1.
  BB file reads returned `ENOENT` for workspace-relative candidates and succeeded for the absolute worktree destination.
  Checked with a synthetic description here; private file names and workspace paths are omitted.

### Timeline read rows cannot open the file they read

- Found: 2026-11-25, read-links, bb 0.50.1, SDK 0.6.104
- Wanted: Click the file name in a "Read file" or "Viewed image" row to open that file in the side preview.
- Gap: `TimelineTitleAction` has only `open-file-diff`, which file-change rows set. Read, image-view
  and read-intent command titles carry no action. `experimental_timelineRenderer` covers plugin
  extension kinds and generic tools, not core `fileRead` or `command` rows.
  `useBbNavigate().experimental_openFilePreview` returns false from an `experimental_appOverlay`.
  SDK 0.6.104 has no `experimental_threadHeaderAction`, the slot earlier per-thread openers used.
  Claude Code shell commands record an empty `cwd`, and the read-intent parser drops a leading `cd`,
  so relative shell reads have no recoverable base directory.
- Workaround: [Read Links](../read-links/README.md) maps rendered row IDs to paths from
  `threads.timeline`, decorates the file-name segment through a content script, and opens it with
  the navigator of a hidden `experimental_messageMetadata` component in the same pane.
  A host entry supplies the home directory for `~/` paths.
- Ask: Add an `open-file-preview` title action to read, image-view and read-intent rows, routed
  through the existing local-file link opener. Record the effective `cwd` for shell commands.
  Let overlays and content scripts open previews in the focused surface.
- Status: open. Live click, `~/` expansion and streamed-row checks pass on BB 0.50.1.
- Category: sdk-gap
- Evidence: BB source `timeline-row-title.ts` and `ThreadDetailView.tsx` (0.46.0 checkout); installed
  0.50.1 bundle has only `open-file-diff`. Overlay `experimental_openFilePreview` returned false and
  the message-metadata navigator returned true in a live browser test.

### Split chat viewport has no keyboard focus target

- Found: 2026-10-23, fork, installed desktop frontend, SDK 0.6.49
- Wanted: Scroll a split conversation with PageUp, PageDown and arrow keys after clicking chat text or using Tab.
- Gap: Stock split panes focus a `tabindex="-1"` wrapper when clicking non-focusable chat content.
  The inner `[data-page-scroll-viewport].thread-scrollbar` has no tab stop, role or accessible name.
  Native keyboard scrolling then has no scrollable ancestor of the focused wrapper.
  Fork calls `threads.open({ split })`; its notice overlay does not render conversation content.
- Workaround: [Fork content script](../fork/chat-scroll.ts) adds absent focus and naming attributes only within observed split conversation panes.
  Numbered Conversation labels distinguish the split regions and follow pane order.
  Native browser scrolling handles the keys. Scoped CSS shows the scrollbar on hover or focus.
  The script preserves composer focus and restores its attributes on disposal.
  The shared stock surface also covers ordinary split threads. Single-pane views remain unchanged.
- Ask: Give stock conversation viewports a named keyboard focus target and visible focus, preserve that target through pane pointer handling, and expose the scrollbar on hover or focus.
- Status: open
- Category: app-bug
- Evidence: Live split click focused the pane wrapper; PageDown and both arrows left `scrollTop` unchanged at 1000.
  Adding `tabindex="0"` made the viewport retain click focus. PageUp/PageDown moved 616 pixels; arrows moved 40 pixels.
  Installed `SplitWorkspaceRoute`, `page-shell` and `bottom-anchored-scroll-body` frontend bundles confirm the wrapper and viewport contracts.
  Core CSS makes the scrollbar transparent until `data-scrollbar-scrolling="true"`; selection dragging can reveal it through native scrolling.

### Commands and message actions get no SDK client or toast

- Found: 2026-10-22, fork, SDK 0.6.37
- Wanted: a shortcut and a message button that fork the thread and report failures.
- Gap: `PluginCommandContext` and `PluginMessageActionContext` carry no `sdk`, unlike
  `PluginThreadActionItemInput`. `useSdk()` is a hook, so `run` cannot call it. Errors
  from `run` are only logged, and the SDK has no toast API. Composer commands and menu
  rows share the same gap and also lack `rpc`.
- Workaround: an `experimental_appOverlay` lends its `useSdk()` client to the callbacks
  and renders its own progress and error notice: [app.tsx](../fork/app.tsx).
- Ask: `sdk` on both contexts, and a host toast for `run` failures.
- Status: open
- Category: sdk-gap
- Evidence: [fork.ts](../fork/fork.ts)

### File previews have no panel navigation history

- Found: 2026-10-21, file-history, BB desktop 0.46.1, SDK 0.6.49
- Wanted: Return from a linked Markdown file to its parent without leaving the thread.
- Gap: File links select native panel tabs without adding browser history entries.
  Browser Back therefore leaves the thread. The file header has no history controls.
  `experimental_useAppPanel` selects plugin-owned fixed tabs only; it exposes no native file history or header accessory.
- Workaround: [File History](../file-history/README.md) records visited native tab buttons and adds header controls through a content script.
  It intercepts standard mouse Back/Forward events within the visible file panel and preserves app navigation elsewhere.
- Ask: Add native panel Back/Forward controls and route mouse navigation over file previews through the same history controller.
- Status: open
- Category: app-bug
- Evidence: `usePanelFiles.ts`, `useThreadFileTabs.ts`, `app-route-history.ts`; live Chromium reproduction preserved the URL and history length on file-link clicks.

### Plugin workflow activity is absent from sidebar counts

- Found: 2026-10-21, built-in Workflows plugin
- Wanted: Show outstanding workflow activity when its origin agent is idle, across providers.
- Gap: Core counts native background-task events. Workflows stores runs in plugin-owned SQLite, outside that counting path.
- Workaround: [Workflow Timers](../workflow-timers/README.md) tracks active workflow runs and sets each origin thread's sidebar row status through `experimental_setThreadRowStatus` (`tone: "running"`). Tracked upstream in `get-bb/bb#3321` (still open in BB 0.51.0 and nightly 0.51.1).
- Ask: Add a core-owned cached activity summary fed by plugin snapshots, with activation fencing, explicit uncertainty and refresh repair.
  Preserve native counters. Keep execution, cancellation and recovery inside the workflow engine.
  A successful stop request must not establish settlement because core can suppress interrupt errors.
- Status: open. Four design alternatives and two anonymous evaluations informed an unimplemented recommendation.
- Category: sdk-gap
- Evidence: Core `listActiveBackgroundTaskCountsByThreadIds` and `buildThreadActivityStateByThreadId`; Workflows `workflow_runs` queries.

### Packaged desktop updater has no external-management switch

- Found: 2026-10-30, desktop 0.48.0
- Wanted: Let an external package manager own server updates without replacing patched server files.
- Gap: `shouldEnableDesktopAutoUpdate` enables packaged builds regardless of `BB_DESKTOP_AUTO_UPDATE=0`.
  The server's `--no-in-app-updates` flag does not control the desktop updater.
- Workaround: A mise-owned server uses that flag; the stock desktop connects through a saved custom server URL.
  Desktop client updates remain independent. Editing the desktop updater crosses signed archive integrity controls.
- Ask: Expose a persistent desktop updater off switch and document externally managed server attachment.
- Status: open. Isolated attachment, reconnect and unavailable-target checks pass; live handover remains separate.
- Category: sdk-gap
- Evidence: Desktop `shouldEnableDesktopAutoUpdate`, `resolveDesktopUpdateSupport`, `applyServerTarget` and `ElectronAsarIntegrity`.

### Helper AI completion consumer

- Found: 2026-10-21, git-glance, SDK 0.6.37
- Wanted: Generate an editable commit message from staged changes on demand.
- Gap: `experimental_aiServices.register` supplies helpers to BB. The public SDK exposes no helper completion consumer.
- Workaround: Git Glance runs installed `codex exec` in an isolated temporary directory with bounded staged input.
  See [message drafts](../git-glance/src/message-draft.ts).
- Ask: Expose a cancellable completion consumer with explicit model and input limits.
- Status: open
- Category: sdk-gap
- Evidence: SDK `PluginAiServices`; [draft generation](../git-glance/src/message-draft.ts).

### Required provider env that fails closed

- Found: 2026-10-11, claude-profiles, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: a Claude turn never starts on the wrong account. If the account cannot
  be resolved, Send is refused and the draft is kept.
- Gap: `bb.providers.experimental_contributeEnv` skips a resolver that throws, times
  out (5 s), returns invalid entries or is not loaded (`plugin-service.ts:2340`,
  `if (!outcome.ok) continue;`). The turn then starts on the default `~/.claude`
  login. `experimental_contributeEnvHealth` (0.6.37) reports status only and does not
  block a launch. The `message.dispatch` hook does not run on resume after a daemon restart.
- Workaround: a guard reads `provider.env-resolved`, stops the turn and refuses the
  next Send: [guard.ts](../claude-profiles/src/accounts/guard.ts),
  [server.ts](../claude-profiles/server.ts). Events arrive at most once a second, so
  the first request can leak.
- Ask: `experimental_contributeRequiredEnv(providerId, resolve)` or a `required: true`
  flag. BB refuses the launch with a safe 409 shown beside the draft.
- Status: open. Core-patch experiment discarded; not deployed.
- Antigravity accounts use distinct ACP routes with mandatory launchers. This
  binds threadless model discovery and quota commands to the same account.
  Missing profiles stop before native authentication; optional env contributions
  cannot provide that guarantee. See the [account launcher](../claude-profiles/src/accounts/antigravity-cli.ts).
- For optional Claude account connectors, a BB global machine environment value
  of `ENABLE_CLAUDEAI_MCP_SERVERS=false` supplies the safe default. Agent Switcher
  contributes the combined global, account and thread policy. A failed contribution leaves the default
  intact. This does not enforce required account credentials or protect a live
  process that already started with connectors enabled. Machine environment
  values are masked in launch events, so a fallback cannot prove the off value.
  Agent Switcher retains unknown status and restarts before another send.
- Category: sdk-gap
- Evidence: @thread:thr_a2edzfz5r9, @thread:thr_7m6n8hipb3, commits `083f4c24`, `a42c610`

### Native Send cannot carry plugin submission data

- Found: 2026-10-10, claude-profiles, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: pick a Claude account per draft in the composer, like the model picker,
  and have native Enter and Send honour it.
- Gap: `message.dispatch` gets `experimental_submission` only from a plugin's own
  `useComposer().submit({ experimental_data })`. Native Enter passes `null`
  (`NewThreadComposer.tsx:1730`). Send-now skips dispatch hooks (`dispatch-attempt.ts:527`).
  Queue re-evaluation drops the data (`queued-messages.ts:720`). New-thread composers
  are keyed by project only, so two drafts share state.
- Workaround: the plugin stores the composer choice and claims it in a dispatch hook on
  first send: [routing.ts](../claude-profiles/src/accounts/routing.ts). Children and
  forks inherit the parent's account. A custom Send button was rejected because it
  creates two submission paths. Parentless agent- and CLI-spawned threads take the last click.
- Also (2026-11-20): `sdk.threads.spawn` accepts `pluginSubmission`, but `bb thread spawn`
  and workflow `agent()` calls expose no way to set it, and claude-code lists no provider
  options, so an agent cannot name a Claude account for a child. An agent ran `bb claude-profiles next PROFILE`, then spawned with
  `--parent-self`. Both children inherited the parent's Default account. Every call
  reported success. The parent then stopped them, switched them and restarted them.
- Ask: `useComposer().experimental_setSubmissionData(json | null)`, carried by native
  Send, Send-now, handover and queued re-dispatch. A `bb thread spawn --plugin-data
  <plugin>=<json>` flag and a workflow `agent()` option that set `pluginSubmission`.
- Status: open. Core-patch experiment discarded; not deployed.
- Category: sdk-gap
- Evidence: @thread:thr_473r5is977, @thread:thr_kf4v4zdv28, commits `0648e5ed`, `b4378651`

### Additive decoration on a sidebar thread row

- Found: 2026-10-18, claude-profiles, SDK 0.6.37
- Wanted: a small account initial on the Claude icon of each sidebar thread row.
- Gap: no slot adds content to a bundled thread row. `experimental_setThreadRowStatus`
  replaces the draft glyph, takes only an icon name, and competes with the drafts and
  workflows plugins. `experimental_threadList` replaces the whole list and is exclusive.
- Workaround: a content script decorates `a[data-sidebar-thread-id]` rows and their
  `[data-sidebar-thread-provider]` icon by DOM selector:
  [rows.ts](../claude-profiles/ui/badges/rows.ts). A markup change in the bundled
  thread list breaks it without an error.
- Ask: a non-exclusive row accessory slot, for example
  `app.slots.threadRowAccessory({ id, component })` with `{ thread }` props, placed on
  the provider icon or before the title.
- Status: open
- Category: sdk-gap
- Evidence: `claude-profiles/ui/badges/rows.ts`

### `openThreadPanel` always declines in an app overlay

- Found: 2026-10-23, fork, bb 0.46.1, SDK 0.6.37
- Wanted: open a fork in the focused thread's side panel after a keyboard command.
- Gap: `useBbNavigate().openThreadPanel` reads an opener from a React context that only
  the thread detail view provides. An `experimental_appOverlay` sits outside it, so the
  call returns false. Fakes in `renderSlot` accept it, so unit tests pass.
- Workaround: take `openPanel` from the command, message action or thread menu context.
  These use the host's focused-thread opener: [app.tsx](../fork/app.tsx).
- Diff Viewer uses an invisible per-thread header opener for review links and
  Git Glance events. The app-overlay opener returned false in a live browser test.
- Ask: back `useBbNavigate().openThreadPanel` with the same focused-thread opener
  everywhere, or document the overlay limit on the hook.
- Status: open
- Category: sdk-gap
- Evidence: isolated bb 0.46.1 server and browser repro, commit `9cca0d22`

### Workflow worker row accessories

- Found: 2026-10-21, claude-profiles, SDK 0.6.37
- Wanted: the worker's Claude account beside its workflow model details.
- Gap: workflow worker rows expose neither an accessory slot nor a worker thread
  ID. The preview section exposes its run directive through `title`. The right
  panel displays only the last eight run-ID characters.
- Workaround: [workflows.ts](../claude-profiles/ui/badges/workflows.ts) reads
  `workflowRunView` through the SDK, joins child thread IDs to account bindings,
  and decorates uniquely labelled rows in previews and the right panel.
  [panel-runs.ts](../claude-profiles/ui/badges/panel-runs.ts) resolves panel IDs
  from active runs or recorded assistant directives through paged timeline reads.
  Visible-page runs refresh every five seconds. Duplicate labels are omitted.
- Ask: a workflow worker accessory slot with `{ runId, childThreadId }`, or stable
  DOM attributes for both IDs.
- Status: open
- Category: sdk-gap
- Evidence: `claude-profiles/ui/badges/workflows.ts`, @thread:thr_m6h4c8ja5e

### Workflow running calls have no live timing

- Found: 2026-10-23, workflow-timers, SDK 0.6.37
- Wanted: See how long a running workflow agent has run, and whether it has stalled.
- Gap: Running call rows render no duration. The run header elapsed text renders once and changes only on refresh.
  `workflowRunView` calls expose `startedAt` but no activity time. `workflow_calls.last_activity_at` is written only at start, retry, result and finish.
- Workaround: [timers.ts](../workflow-timers/timers.ts) appends a ticking timer to running preview rows.
  [bridge.tsx](../workflow-timers/bridge.tsx) reads the latest worker thread event through `sdk.threads.events.list` for a quiet label.
  Rows join to calls by unique label, as in the worker row accessories entry.
- Ask: Render a live elapsed timer on running call rows and the run header. Add a `lastActivityAt` per call, updated from child thread events.
- Status: open
- Category: sdk-gap
- Evidence: Workflows `app.js` call row renders duration only when `startedAt` and `finishedAt` are set; `server.js` `last_activity_at` writes.

### Workflow worker approvals reach nobody

- Found: 2026-11-23, worker-attention, SDK 0.6.37
- Wanted: Know when a workflow worker is blocked on a tool approval, instead of the run showing "running" for hours.
- Gap: Workers spawn with `visibility: "hidden"`, a `lifecycleOwnerThreadId` and no `parentThreadId`.
  Push notifications skip non-visible threads. The child-needs-attention notice requires `parentThreadId`.
  Favicon attention counts visible threads only. Workflows listens to idle, failed, archived and deleted, not `interaction.pending`.
  Thread status has no blocked value; only `hasPendingInteraction` marks it.
- Workaround: [worker-attention](../worker-attention/server.ts) listens to `interaction.pending`, and for hidden workflow workers
  sends an explicit push notification and a message to the lifecycle owner thread.
- Ask: Route pending interactions of hidden threads to their lifecycle owner (notice and push), and show a blocked state on workflow call rows and in `bb workflows status`.
- Status: open
- Category: sdk-gap
- Evidence: push-notifications `sender.ts` visibility check; `thread-parent.ts` `isParentNotifiableChildThread`; Workflows `service.ts` spawn options; @thread:thr_h6mdjrw7ur

### Hooks cannot read the thread permission mode

- Found: 2026-12-04, agent-guard, BB 0.50.1
- Wanted: a PreToolUse hook or in-process plugin knows whether the thread runs in `full`, `auto` or `accept-edits`, so it asks only when someone can answer.
- Gap: BB sets no permission-mode variable in the provider env. Claude hooks see `bypassPermissions` but not whether BB routes full-access approvals to the user. OpenCode plugins see only the ACP dialect's `OPENCODE_PERMISSION` JSON. `provider-pi` also hardcodes `permissionModes: ["full"]` and drops `options.permissionMode`, so Pi extensions cannot use BB's native `Accept Edits` / `Approve for me` / `Full Access` picker.
- Workaround: [policy.ts](../../agent-guard/src/policy.ts) runs `bb plugin config provider-claude-code --json` on each Claude ask in `bypassPermissions`. [security-policy.ts](../../../.config/opencode/plugins-v2/security-policy.ts) treats an ACP session as promptable only when `OPENCODE_PERMISSION` sets `bash` to `ask`. Pi's local sandbox extension switches modes via `/sandbox auto|ask|full` and reads `BB_PERMISSION_MODE` when present.
- Ask: set `BB_PERMISSION_MODE` in every provider env, expose `["accept-edits", "auto", "full"]` (or an opt-in setting) on `provider-pi` so extensions can enforce modes natively, plus a flag for whether approvals reach the user in that mode.
- Status: open
- Category: sdk-gap
- Evidence: provider-acp `dialectLaunchEnv`; provider-claude-code `fullAccessApprovalsEnabled`; provider-pi `server.js` `permissionModes:["full"]` & `host.js` `buildPiSessionParams`

### ACP full mode auto-approves hook-originated asks

- Found: 2026-12-04, agent-guard, BB 0.50.1
- Wanted: in `full` mode, a guard's ask (OpenCode `ask`, Antigravity `force_ask`) reaches the user, as Claude's `fullAccessApprovalsEnabled` allows.
- Gap: provider-acp answers every `session/request_permission` itself in `full` mode, so a guard cannot tell a prompt from an approval.
- Workaround: agent-guard turns these asks into denials under ACP. Antigravity's adapter walks the process tree for an interactive `agy`; OpenCode's plugin reads `OPENCODE_PERMISSION`. The user runs the command.
- Ask: a provider-acp option, like `fullAccessApprovalsEnabled`, that forwards `session/request_permission` to the user in `full` mode.
- Status: open
- Category: provider
- Evidence: [policy.ts](../../agent-guard/src/policy.ts) `agyPromptable`, `evaluateOpenCode`

### Codex threads cannot require a human approver

- Found: 2026-12-04, agent-guard, BB 0.50.1, Codex 0.171.0
- Wanted: a Codex `prefix_rule` with `decision = "prompt"` for merges and exposure reaches the user, not the automatic reviewer.
- Gap: Codex app-server `initialize` accepts a `requiredHumanApproval` client capability. BB does not send it, so the reviewer answers every prompt under BB, managed `prompt-user` rules included.
- Workaround: agent-guard keeps tier 2 asks for the reviewer and denies tier 3 asks in Codex under BB. The user runs the command.
- Ask: opt into `requiredHumanApproval` and route those approvals to the user.
- Status: open
- Category: provider
- Evidence: [codex-rules.ts](../../agent-guard/src/codex-rules.ts), [policy.ts](../../agent-guard/src/policy.ts) `codexSignal`

### Content scripts cannot call plugin RPC or realtime

- Found: 2026-10-18, claude-profiles, SDK 0.6.37
- Wanted: a content script that reads the plugin's own server data and follows its
  realtime events.
- Gap: `useRpc` and `useRealtime` are React hooks only. `PluginContentScriptContext`
  exposes `pluginId`, `generation`, `signal` and `experimental_setThreadRowStatus`,
  with no RPC client.
- Workaround: an always-mounted `experimental_appOverlay` renders `null`, calls the RPC
  and writes a module store that the content script reads:
  [bridge.tsx](../claude-profiles/ui/badges/bridge.tsx).
- Ask: `context.rpc` and `context.realtime.subscribe` on `PluginContentScriptContext`.
- Status: open
- Category: sdk-gap
- Evidence: `claude-profiles/ui/badges/bridge.tsx`

### Persistent message metadata

- Found: 2026-10-19, chat-timestamps, SDK 0.6.37
- Wanted: visible chronology markers between message groups without opening action menus.
- Gap: `messageAction` renders host-owned buttons, not persistent custom metadata.
  Content scripts have DOM access but cannot call `useSdk`.
- Workaround: a null overlay reads deferred timeline metadata through `useSdk`.
  A module store joins recorded `startedAt` values to `data-timeline-row-id`.
  A content script adds gap markers and requests missing times when rows appear.
  Row selectors and thread-prefixed IDs depend on BB's markup.
- Ask: an additive message-boundary slot with a stable message reference and recorded timestamp.
- Status: open
- Category: sdk-gap
- Evidence: [bridge.tsx](../chat-timestamps/bridge.tsx), [labels.ts](../chat-timestamps/labels.ts)

### Terminal options hook

- Found: 2026-10-11, terminal-tweaks, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: Option as Meta, Kitty keyboard protocol (Shift+Enter in TUIs), OSC 52
  writes, copy on select, steady cursor and font size in BB terminals.
- Gap: BB creates xterm.js with fixed options (`fontSize: 12`, `cursorBlink: true` in
  `ThreadTerminalView`). No setting or SDK hook exists, and plugins cannot reach the
  `Terminal` instance. `vtExtensions.kittyKeyboard` is off. Content scripts get no
  settings, so an option toggle cannot be built. There is also no public access to
  terminal start, selection, paste or replay state; command timing relies on
  `isDrawingOldOutput`, which BB 0.52.0 lacks.
- Workaround: a content script walks up to 40 React fibers from `.xterm` to the
  Terminal ref and sets options at runtime: [app.ts](../terminal-tweaks/app.ts),
  [xterm.ts](../terminal-tweaks/xterm.ts). A BB refactor breaks it without an error.
- Ask: user settings for these options, or `app.terminals.experimental_configure(options)`
  or an `onTerminalCreated(term)` hook.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_8r5tzd7tya, @thread:thr_benwdpqxs8, @thread:thr_iang4iumus, commit `b2958d94`

### Command API is register-only

- Found: 2026-10-11, shortcut-guide, handsfree, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: usage-ranked shortcut help that flags missed shortcuts, and voice commands
  that run BB's own commands such as new thread or `question.select.N`.
- Gap: `PluginAppCommands` has only `register()`. It cannot list, run or observe core
  commands. Palette recents keep 8 IDs in `localStorage`, with no counts or source.
  Native number shortcuts are ignored while an editable field has focus, so a fake key
  press cannot confirm a choice.
- Workaround: a hand-kept `catalogue.ts` and Essentials list; usage ranking is dropped:
  [shortcut-guide/README.md](../shortcut-guide/README.md). Handsfree clicks DOM buttons:
  `handsfree/choice-target.ts`.
- Ask: `app.commands.experimental_list()`, `experimental_dispatch(commandId, args?)` and
  `experimental_onInvoked(({ commandId, source }) => ...)`.
- Planned trial: add invocation events in an isolated source build using the
  local BB patch notes in `spikes/bb-patched/README.md` (ignored research). Verify one event per handled
  native shortcut, plugin command and palette action; rejected commands emit none.
  Use a temporary event viewer before adding local counts to Shortcut Guide.
  Button coverage follows separately. Keep the daily server unchanged during the trial.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_6arvxhyzt4, @thread:thr_autjzsat5n, commit `879585d8`, `spikes/tmux/TRIAGE.md:158`

### Thin command context and overlay limits

- Found: 2026-10-11, run-in-terminal, lazygit, git-glance, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: commands and shortcuts that act on the composer's project and open a terminal
  from anywhere, including the New thread screen.
- Gap: `PluginCommandContext` is `{ threadId, projectId, openPanel }`, with no rpc,
  navigation or `openTerminal`. `projectId` comes from the route, so it is null at `/`.
  `navigate.experimental_openTerminal` returns false outside a thread view or composer
  subtree. In an overlay, `useComposer()` returns an unmounted draft with `projectId: null`
  (even when no composer is on screen; an `isMounted` flag would distinguish them).
- Workaround: invisible per-thread header openers
  ([run-in-terminal/app.tsx](../run-in-terminal/app.tsx)), and always-mounted overlays
  with module stores. The lazygit command fails on the New thread screen.
- Ask: `navigate` and `openTerminal` on `PluginCommandContext`, and `projectId` from the
  focused composer.
- Status: open. `openPanel` in 0.6.37 may cover part of it.
- Category: sdk-gap
- Evidence: @thread:thr_vprg2gtvp7, @thread:thr_fypszmqyd4, commits `42c0622b`, `7f1f5c8f`

### Bind a thread to an existing provider session

- Found: 2026-10-15, claude-profiles, SDK 0.6.37
- Wanted: carry live tmux Claude Code sessions into BB threads with their history.
- Gap: `createThreadRequestSchema` has no provider session field, and no route appends
  timeline events. The first thread to record a session ID claims it; others get 409.
  The timeline renders only from the `events` table.
- Workaround: `bb claude-profiles import` spawns a stub thread, switches its profile,
  then copies the transcript over the stub's session with IDs rewritten:
  [server.ts](../claude-profiles/server.ts). History reaches Claude's context but not
  the BB timeline.
- Ask: `threads.create({ provider, providerSessionId })` or
  `bb thread import --session <id>` that backfills timeline events.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_vektgz87sg, @thread:thr_6dq5m7peea, commit `439f9fb5`

### Claude usage for a non-default config dir

- Found: 2026-11-13, claude-profiles, SDK 0.6.49
- Wanted: every Claude account in the usage overlay shows the same limits, including
  model-scoped weekly allowances such as Fable, as soon as Claude adds them.
- Gap: `provider-claude-code` normalises `get_usage` into provider-usage windows,
  including `rate_limits.limits[]` entries of kind `weekly_scoped`. It reads only the
  native login. No RPC or SDK export accepts a `CLAUDE_CONFIG_DIR`. `account-pool` holds
  a second private copy of the parser.
- Workaround: claude-profiles runs `get_usage` itself and keeps its own parser:
  [quota.ts](../claude-profiles/src/accounts/quota.ts). It drifted: Team seats showed no
  Fable row until it learnt `weekly_scoped`. The parser now names reported fields it
  neither reads nor ignores, and the overlay shows them under the account.
- Ask: `provider-claude-code` `provider-usage.v1.getResource` for a resource that names
  a config dir, or an SDK export of its usage normaliser.
- Status: open
- Category: sdk-gap
- Evidence: commit `98319956`, `claude-profiles/src/accounts/quota.ts`

### Per-request Claude usage and 5m/1h cache-write split

- Found: 2026-10-10, cache-hits, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: a thread chip with cache hit rate, misses per request and a cache-expiry countdown.
- Gap: `thread/tokenUsage/updated` comes only from the end-of-turn result
  (`delta-translation.ts:1076`). `threadEventTokenUsageBreakdownSchema` has one
  `cacheWriteInputTokens`, with no 5m/1h split. Raw SDK messages reach plugins only as
  `provider/unhandled`. Pi reports only the last request per turn. Old usage events are pruned.
- Workaround: the host reads Claude's internal `~/.claude*/projects/<cwd>/<session>.jsonl`
  and re-checks on `thread.idle`. This needs `CLAUDE_CONFIG_DIR` discovery.
- Ask: per-request usage events with `cacheWrite5m` and `cacheWrite1h`.
- Status: requested <https://github.com/get-bb/bb/issues/5349>
- Category: sdk-gap
- Evidence: @thread:thr_x4yp4umsyb, @thread:thr_x523wkg7m3, @thread:thr_xkyabrrv7w, commit `405b72a8`

### App-global header slot, chip order and overflow

- Found: 2026-10-11, machine-health, vox-recorder, chip, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: one always-visible app-wide indicator, and a tidy header in narrow panes.
- Gap: `experimental_threadHeaderAction` mounts once per split pane, so chips repeat.
  `experimental_appOverlay` has no visible placement and cannot open file previews.
  The host sorts chips by plugin id, with no `order`. Slots get only
  `isCompactViewport`, not pane width. Below about 1000 px the title and close buttons
  are pushed off-screen.
- Workaround: the shared chip package with an `@container` collapse rule
  ([ADR 0002](./adr/0002-shared-header-chip-package.md)). Popovers find the visible
  chip by DOM selector. Vox shows a pill in every pane. Narrow headers wrap
  the action rows through scoped host selectors; coarse-pointer slots allow 44 px chips.
  This avoids clipped controls without moving React-owned nodes. Host markup changes
  can invalidate these selectors.
- Ask: an app-level status or toolbar slot, `order` on registrations, and host overflow
  into a "more" menu.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_hntrpwmmhs, @thread:thr_iang4iumus, commit `cfef2b01`, `spikes/tmux/TRIAGE.md:121`

### Shortcut model: silent collisions, one combination, no chords

- Found: 2026-10-11, several plugins, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: a warning when defaults collide, correct hints after a rebind, and
  tmux-style prefix chords.
- Gap: a colliding plugin default stays unbound without notice. The Alt+T default lost
  to BB's reasoning cycle this way. `PluginCommandShortcut` holds one combination. No API
  reads the effective binding, and `bb settings keyboard list --json` omits plugin
  commands. `PluginAppSetup` is synchronous, so commands are static.
- Workaround: a vitest fails on duplicate `defaultShortcut` values across plugins.
  Hints are hardcoded. A menu imitates a prefix table.
- Ask: a conflict warning in Settings and the plugin log, an effective-binding getter,
  plugin commands in `keyboard list`, and chords.
- Status: open. The types show a `when` object (`bb-plugin-sdk-app.d.ts:10667`), so it may be partly fixed.
- Category: sdk-gap
- Evidence: @thread:thr_6d9wg6i4hu, @thread:thr_iang4iumus, `spikes/tmux/TRIAGE.md:119`

### Composer and question-box keys are hardcoded

- Found: 2026-10-11, composer-keys, SDK 0.6.37
- Wanted: rebind Enter, Alt+Enter, Cmd+Enter and Escape in the composer and question
  box. Escape stops a run; Esc Esc opens rewind.
- Gap: BB hardcodes these handlers. `updateKeyboardSettings` does not cover them, and no
  composer key hook exists. `sdk.threads.stop` does not match the Stop button.
  `useBbContext().threadId` is window-global, so a split pane can target the wrong
  thread. `conversationOutline` items have no `seq` for `editMessage`.
- Workaround: a capture-phase `keydown` listener re-dispatches keys and matches
  `[data-promptbox]`, the `Stop run` label and the question placeholder:
  [app.tsx](../composer-keys/app.tsx).
- Ask: rebindable keybinding IDs for composer submit, newline and escape, `seq` on
  outline items, and a pane-scoped thread id.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_pidqvgu5ze, @thread:thr_iang4iumus, commit `8a31ef6b`

### Answer pending questions from outside their card

- Found: 2026-10-12, handsfree, SDK 0.6.37
- Wanted: voice commands that pick a question choice.
- Gap: `experimental_useQuestionFormHost` works only inside a `pendingInteraction`
  component. `bb thread` has no interactions command. Approvals already work through
  `threads.interactions.list/resolve`.
- Workaround: `handsfree/choice-target.ts` finds the focused pane by
  `[data-split-pane-id][data-focused]` and clicks `button[aria-pressed]` in the question
  `fieldset`.
- Ask: `threads.interactions.answer(threadId, interactionId, choice)` and a
  `bb thread interactions` command.
- Status: open. 0.6.37 adds `ExperimentalQuestionFormHost.registerChoiceHandler`; check
  whether it removes the DOM path.
- Category: sdk-gap
- Evidence: @thread:thr_48pkehyxey, @thread:thr_autjzsat5n, commit `fd0dcd40`

### Toast and OS notification API

- Found: 2026-10-11, vox-recorder, machine-health, skill-loader, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: transient notices and OS banners from plugins, for example when a recording
  finishes or memory runs low.
- Gap: the types expose no toast or notify call. "toast" appears only in comments.
  The host toast renders under `showModal` dialogs.
- Workaround: vox draws its own notice stack; a modal makes it inert
  ([vox-recorder/README.md](../vox-recorder/README.md)). machine-health keeps a launchd
  daemon for banners. skill-loader closes with no feedback. composer-keys also draws its
  own transient notices.
- Ask: `app.experimental_toast({ text, tone })` above top-layer dialogs, and
  `app.experimental_notify({ title, body, threadId })` for OS notifications.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_6d9wg6i4hu, commits `f6eeca36`, `cb71b0d3`, `spikes/tmux/TRIAGE.md:126`

### Terminal API: polled output, no env or placement on create

- Found: 2026-10-11, ghostty-terminal, output-hints, terminal-launchers, SDK 0.6.37
- Wanted: a Ghostty tab, an on-screen hints picker and tmux-style popup launchers.
- Gap: `terminals.output` returns raw PTY chunks (`sinceSeq`, `tailBytes`), with no
  subscription, rendered grid or live cwd. `createTerminalRequestSchema` is strict, with
  no `env`, thread cwd, placement, close-on-exit or metadata. `openTerminal` returns
  false for a command that exits at once.
- Workaround: ghostty-terminal uses BB's internal terminal WebSocket. Output-hints
  parses OSC 7 for the cwd. Launchers use `zsh -ic` and match on title.
- Ask: `terminals.subscribe`, `terminals.screen`, and `env`, `cwd` and `metadata` on create.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_8r5tzd7tya, `spikes/tmux/output-hints`, `spikes/tmux/terminal-launchers`

### Code fence action slot

- Found: 2026-10-14, run-in-terminal, SDK 0.6.37
- Wanted: a run button beside each shell fence's copy button that pastes into a terminal.
- Gap: BB draws code fences itself with no slot. `experimental_sourceCodeRenderer`
  replaces the whole renderer and covers file previews only. Directives inside fences
  stay literal.
- Workaround: a thread action and a message action collect shell fences, or the
  selection, and bracket-paste into one terminal:
  [run-in-terminal/README.md](../run-in-terminal/README.md).
- Ask: `app.slots.codeBlockAction({ id, languages, component })` with
  `{ language, code, threadId }` props.
- Status: open. A request was drafted but not filed.
- Category: sdk-gap
- Evidence: @thread:thr_fypszmqyd4, commit `7f1f5c8f`

### Link accessories and inline commit hashes in chat Markdown

- Found: 2026-10-14, external-links, SDK 0.6.37
- Wanted: an arrow beside chat web links that opens the system browser, while plain
  clicks keep the BB browser preference. Git Glance also opens inline commit hashes.
- Gap: no slot or render hook decorates timeline Markdown anchors or inline code.
- Workaround: a content script and MutationObserver decorate
  `[data-markdown-preview] a`: [links.ts](../external-links/links.ts). BB markup
  changes can break it. Git Glance decorates hash-shaped inline code through
  [chat-links.ts](../git-glance/chat-links.ts), preserving text nodes and restoring attributes on disposal.
- Repository context: bare hashes carry no checkout identity. Git Glance checks
  the selected checkout first, then known same-host checkouts on demand. A further
  miss calls `hosts.experimental_discoverRepos` and checks newly discovered paths.
  BB's scan skips hidden folders and stops below repositories. A small recent-path
  list stays in private plugin app data; Git supplies its object index.
- Ask: a non-exclusive Markdown decorator for links and inline code, with message thread context.
- Status: open. `experimental_timelineRenderer` excludes core assistant messages.
- Category: sdk-gap
- Evidence: commit `885896da`, `external-links/README.md:15`

### Sidebar: hide Pinned, project heading menu

- Found: 2026-10-14, focus, SDK 0.6.37
- Wanted: a focus or privacy view that shows only selected projects.
- Gap: thread-list filtering cannot hide the Pinned group. No context-menu hook exists
  on a project heading. Renaming or redacting rows needs the exclusive
  `experimental_threadList`. Same root cause as the row decoration entry.
- Workaround: non-focused projects move into "More" through `hiddenGroups`. Pinned
  threads stay visible: [focus/README.md](../focus/README.md).
- Footer gap: disclosures expose no right-click callback or persistent active state.
  Focus captures click and context-menu events on its footer button, retains the SDK
  disclosure for project selection, and decorates the active state through a content script.
- Ask: a group filter that includes Pinned, a `projectHeaderMenu` slot, and `active` and
  `onContextMenu` on footer items.
- Modal gap (2026-11-05, Focus, SDK 0.6.37): `aria-modal="true"` on an
  `experimental_appOverlay` sets BB's `modalOpen` context, which blocks the plugin's own
  shortcut, so a toggle cannot close its own dialog. Focus's switcher omits `aria-modal`.
  Ask: let a plugin command opt in to running while its own overlay is open.
- Rows in thread search and `@` mentions have no stable hook, so a mask cannot cover them.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_cn53dfhu4k, commit `0e99be89`

### Window presence and scoped realtime

- Found: 2026-10-11, git-glance, claude-profiles, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: watch repos only while a window shows them, and mark cache data cold on an
  account switch.
- Gap: no thread-opened, visible or window-closed event. `bb.realtime.publish` reaches
  every client of the plugin, with no channel filter, and never other plugins. No
  account-switch event. Cross-plugin `callRpc` has no output typing, and its `outputSchema`
  parameter requires a Zod type even though the runtime only calls `parse` (accepting any
  object with `parse` would suffice).
- Workaround: each window renews a 30 s lease per thread; leases expire after 75 s.
  A `cache-hits.invalidate` RPC.
- Ask: client presence events or a host `onClientDetached`, scoped realtime channels,
  and typed cross-plugin RPC.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_8mt4jyww4v

### MCP servers once for every provider, scoped per thread

- Found: 2026-10-17, executor, SDK 0.6.37
- Wanted: add an MCP server once, and every agent and Claude account in a chosen project
  or thread gets it.
- Gap: BB has no MCP setting and builds the Claude command line itself.
  `bb.agents.registerTool` tools are fixed at load. `configure()` gets no project or
  thread context and applies only at the next session. The first plugin to register a
  tool name wins. `PluginAgentToolContext` has only `signal`.
  Codex 0.169 takes `dynamicTools` only on `thread/start`; `thread/resume` and
  `thread/fork` reuse the list saved in the rollout. A BB tool `configure()` omits
  at a Codex thread's start never reaches that thread, even after `bb thread stop`.
- Workaround: the executor plugin registers MCP tools and reloads itself when the list
  is known. Separate entries per scope, each toggled globally.
  [claude-connectors](../claude-connectors/server.ts) gives every session its tools
  and checks access per call.
- Ask: a provider-agnostic MCP setting, or project and thread context on
  `agents.configure()`, plus dynamic tool registration.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_gphz9jr2wb, commit `615faf0f`, @thread:thr_bfkcq2ncri

### OpenCode Go usage can prefer a stale key over Console OAuth

- Found: 2026-10-31, installed desktop provider-acp bundle
- Wanted: display Go allowance after native Console device authorisation.
- Gap: `readStoredCredential` returns an `opencode-go` key before checking
  Console OAuth. `readOpenCodeGoUsage` returns expired on HTTP 401 without
  trying OAuth. OpenCode resolves Console-managed models through integration
  `opencode`, so inference can work while BB reports expired usage.
- Workaround: Agent Switcher uses native device authorisation and separates
  completed authorisation from unavailable Go usage. It preserves stored keys.
- Ask: select the credential through OpenCode's provider integration mapping
  and let OpenCode refresh OAuth before collecting allowance.
- Status: open; installed collector source verified, OAuth account check pending
- Category: app-bug
- Evidence: installed provider-acp `dist/host.js` retains both function names;
  [OpenCode device flow](https://github.com/anomalyco/opencode/pull/48501) and
  [model resolver](https://github.com/anomalyco/opencode/blob/v2.1.4/packages/core/src/model-resolver.ts).

### Usage contract is private and drops failure detail

- Found: 2026-10-12, agent-usage, claude-profiles, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: accurate "updated" times, and a banner that names the failing account.
- Gap: native usage comes only from the private `getUsage` RPC. Windows have no
  `measuredAt`, so data can be 2 min older than shown. Statuses are undocumented.
  "Some usage could not be refreshed" names no account. `windowSchema` has no window
  length. The built-in reader ignores `CLAUDE_CONFIG_DIR`.
- Workaround: a hand-copied schema in
  [overview.ts](../claude-profiles/src/accounts/usage/overview.ts). The plugin shows its
  own fetch time.
- Ask: export the usage contract with `measuredAt`, failure `accountId` and reason, and
  window length.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_zqaqu3f5qy, @thread:thr_mwk4t6gthq, commits `d140e19a`, `b925430c`

### Usage collector blocks on stale sources

- Found: 2026-11-16, agent-usage, claude-profiles, SDK 0.6.132 (BB 0.49.0)
- Wanted: Agent Usage opens on the last readings and refreshes them in the background.
- Gap: `bb--provider-usage` `getUsage` awaits a fresh `provider-usage.v1.getResource`
  for every resource older than `maxAgeMs`, three at a time. A cold read measured
  8.75-16s; one Antigravity resource alone takes about 3.6s. No input returns cached
  readings and revalidates them afterwards.
- Workaround: the plugin saves each inspection in plugin storage and serves it through
  `usage.saved` while collection runs:
  [server.ts](../claude-profiles/src/accounts/usage/server.ts),
  [overlay.tsx](../claude-profiles/ui/usage/overlay.tsx).
- Ask: a `getUsage` option that returns the cached snapshot at once and refreshes stale
  resources in the background, with a realtime event when they land.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_qmg7zm7ek5, commit `1b036675`

### Thread-to-process mapping

- Found: 2026-10-11, machine-health, SDK 0.6.15 (rechecked 0.6.37)
- Wanted: attribute memory to threads and offer Hibernate.
- Gap: `ThreadResponse` has no pid or "runtime loaded" field. `listRunning` returns
  `{ id, hostId }`. Codex threads share one `codex app-server`, which BB ends only when it
  holds no threads.
- Workaround: match `BB_THREAD_ID` in the process env plus a bridge-worker heuristic.
  Codex threads are not listed: [machine-health/README.md](../machine-health/README.md).
- Ask: `runtime: { pid, loaded, shared }` on running threads, and per-thread hibernate.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_6d9wg6i4hu, `spikes/tmux/mem-pressure/SPIKE.md:68`

### Fork and spawn schemas are too narrow

- Found: 2026-10-11, fork-fanout, critique-review, claude-profiles, SDK 0.6.37
- Wanted: fan-out forks on other models, read-only review threads, and child threads on
  a chosen account.
- Gap: fork cannot change provider or model, name a branch or cross machines.
  `permissionMode` has no read-only value. The handoff request has no `sourceThreadId`.
  Spawn takes no plugin data, so a child cannot pick an account. Children of a thread on
  an exhausted account all fail.
- Workaround: none for fan-out. For accounts, stop each child, switch it, then retry.
- Ask: provider, model, branch and plugin data on fork and spawn, a read-only permission
  mode, and `sourceThreadId` on handoff.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_dys4fhvc4c, @thread:thr_zw9uifps9c, `spikes/tmux/fork-fanout`

### Events API limits

- Found: 2026-10-10, cache-hits, composer-keys, attention, SDK 0.6.37
- Wanted: full per-thread usage history and queries across threads.
- Gap: `threads.events.list` rejects `limit > 100` with HTTP 400, though the type is
  `limit?: string`. `threadId` is required, and there is no item-kind filter. Old usage
  events are pruned. Timeline rows clip output to about 4.2K characters.
  `includeClearedContextHistory` is internal.
- Workaround: page with `afterSeq` and keep plugin-side state. Attention caps at 40
  threads and 300 rows.
- Ask: document the cap, and add a cross-thread `events.list` with a `kinds` filter and a
  full-output fetch.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_x523wkg7m3, `composer-keys/app.tsx`

### Mention providers lack context and time

- Found: 2026-10-12, skill-loader, SDK 0.6.37
- Wanted: install a skill into the thread's repo from an `@` mention.
- Gap: mention `resolve` gets no thread or host context (`plugin-mentions.ts`). Search is
  capped at 2 s and resolve at 10 s per pill. Pills resolve in series. A bare `@` never
  reaches providers.
- Workaround: the host id goes inside the item id, a warm catalogue preloads, and
  resolve uses 9 s. A composer with no thread cannot install:
  [skill-loader/README.md](../skill-loader/README.md).
- Ask: pass `{ threadId, hostId }` to `resolve`, and resolve pills in parallel.
- Status: open
- Category: sdk-gap
- Evidence: `spikes/tmux/skill-loader`, `spikes/tmux/TRIAGE.md:124`

### File-backed declarative preferences

- Found: 2026-10-10, preferences, SDK 0.6.15
- Wanted: shortcuts and plugin states in a tracked file that wins over UI edits.
- Gap: BB stores settings only through the UI and API. The settings API returns
  command, shortcut and platform in a different order from what was written, and emits
  no change event with origin.
- Workaround: a reconciler watches a JSON file and applies it with order-independent
  comparison: [preferences/server.ts](../preferences/server.ts). An early version
  looped. Plugin states use a one-shot `bb-plugins check/apply` script.
- Ask: a file-managed settings layer that BB watches, or a stable-order API and a
  settings-changed event with origin.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_66wtwrm964, @thread:thr_9sjwthgthc, commits `913d836a`, `e1c2e977`

### Host UI primitives

- Found: 2026-10-11, chip, vox-recorder, lazygit, executor, SDK 0.6.37
- Wanted: consistent chips, anchored popovers and dialogs across plugins.
- Gap: the SDK exports no chip, Button, Dialog, Input, Popover or anchor-positioning
  helper. Plugin CSS is global, so the copy that loads last wins.
- Workaround: the shared `ChipPopover`
  ([ADR 0003](./adr/0003-shared-chip-popover.md)). The executor plugin vendors UI from
  the scaffold.
- Ask: export host UI primitives.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_hntrpwmmhs, @thread:thr_iang4iumus

### Host-ready signal for plugins

- Found: 2026-10-14, caffeine, SDK 0.6.37
- Wanted: the caffeine plugin works after a BB restart.
- Gap: plugins load about 262 ms before the host daemon connects.
  `system.config().primaryHostPlatform` is null in that gap, with no ready signal.
- Workaround: cache only a confirmed Mac host, and re-read on `host:changed`:
  [caffeine/server.ts](../caffeine/server.ts).
- Ask: a `hosts.ready()` promise, or config only after the primary host is known.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_bkek4we5h9, @thread:thr_i86tgtp4dd, commit `94dc73f0`

### Provider bridge development

- Found: 2026-10-16, remote-proxy spike, SDK 0.6.37
- Wanted: a remote-proxy provider for Claude cloud sessions.
- Gap: the bundled bridge cannot ship extra files. After `bb plugin reload`, an existing
  thread keeps the old bridge until `bb thread stop`. Bridge state is lost on restart.
  Follow-ups arrive with a `[bb message from thread:...]` prefix.
- Workaround: per-thread state in the data directory and a manual `bb thread stop`.
- Ask: bridge asset bundling and hot swap on reload.
- Status: open
- Category: sdk-gap
- Evidence: @thread:thr_gjb5jjbvwv, `spikes/remote-proxy`

## Open: app and provider bugs

### Unmatched ACP `bb-bridge` calls leak onto later generic tools like `ask_question`

- Found: 2027-01-01, built-in `provider-acp`, BB 0.51.0
- Wanted: accurate tool-card labels when an ACP agent calls injected `bb-bridge` MCP tools and later invokes a generic native tool such as `ask_question` in the same turn.
- Gap: Antigravity emits MCP calls (for example `MCP Tool claude_connectors_call`) with `kind: "execute"`. In `provider-acp/dist/host.js`, `isInjectedToolCandidate` rejects any call whose `kind` is not `undefined` or `"other"`, so the real MCP call is rendered as `commandExecution` and never claims the `bb-bridge` call recorded by `noteInjectedToolCall`. Each unmatched call stays queued per thread until a later generic ACP tool call in the same turn (such as `ask_question`) passes `isInjectedToolCandidate`, at which point `bindAnnouncedCall` pops the stale injected tool onto it and renders `server: "bb"` with the wrong tool name and presentation (e.g. `claude_connectors_call`, "Called a Claude connector") around the `ask_question` payload.
- Workaround: none - display bug only; the underlying `ask_question` prompt still runs normally.
- Ask: let `isInjectedToolCandidate` and `noteInjectedToolCall` bind `kind: "execute"` MCP calls whose title names an injected tool (such as `MCP Tool <name>`), and avoid blindly shifting queued `bb-bridge` entries onto unrelated generic tool calls whose title or arguments do not match.
- Status: open
- Category: provider
- Evidence: BB 0.51.0 `provider-acp/dist/host.js` (`isInjectedToolCandidate`, `noteInjectedToolCall`, `bindAnnouncedCall`, `classifyAcpToolCall2`), @thread:thr_ua7irnedsk, @thread:thr_2mpfstw5hz

### ACP forms drop every question when one multi-select has over four options

- Found: 2027-01-01, built-in `provider-acp`, BB 0.51.0
- Wanted: a question card for every valid ACP form, including multi-select questions with five or more options.
- Gap: `USER_QUESTION_MAX_OPTIONS` is 4. `shownField` turns a longer single-select into a text box but returns `null` for a longer multi-select, so `provider-acp` rejects the whole form with `bb cannot show the field "q4"`. Antigravity then prints the questions as text and ends the turn. The limit is the same in 0.52.0 and on `main` at `75b5448624`. The built-in `ask-user-question` plugin has the same limit.
- Workaround: [global BB instructions](../../../.bb/AGENTS.md) tell agents to give each question at most four options.
- Ask: raise `USER_QUESTION_MAX_OPTIONS`, as `get-bb/bb#3264` did for questions per card, and keep the valid questions when one field cannot be shown.
- Status: open
- Category: provider
- Evidence: @thread:thr_aywm4rcpdg, @thread:thr_zpj3rh2qks, `packages/provider-bridge-acp/src/elicitation.ts`

### ACP providers cannot fork at a checkpoint or edit past messages

- Found: 2026-12-29, composer-keys / provider-acp, BB 0.52.0, agy 1.5.30
- Wanted: edit a past prompt (`threads.editMessage`) or fork from an earlier turn on ACP threads such as `acp-antigravity`, matching Claude Code, Codex, and Pi.
- Gap: BB gates `canEditMessages` and mid-thread forks on `capabilities.fork === "checkpoint"` (`supportsSessionRewind`), but `provider-acp` caps agents at `fork: "tip"`, never emits `providerCheckpointId` on `turn/completed`, and rejects `sourceProviderCheckpointId` with `FORK_CHECKPOINT_UNSUPPORTED`. Standard ACP v1 `session/fork` lacks a checkpoint parameter, whilst `agy` 1.5.28+ already emits step-keyed `messageId` on `agent_message_chunk` / `agent_thought_chunk` and honours `_meta.jetbrains.air.fork.messageId` in `session/fork`.
- Workaround: none - skipped transcript-replay fallback in [Composer Keys](../composer-keys/app.tsx) because clearing live context and injecting a truncated text digest loses KV cache and raw tool history; for Antigravity, use native `agy --conversation <id>` `/rewind` or tell the thread to ignore a stopped turn.
- Ask: record per-turn checkpoints and forward them in `provider-acp` `session/fork` (starting with the Antigravity dialect's `_meta.jetbrains.air.fork.messageId` and later the ACP `session-fork` RFD `cursorId`), plus close staged sessions on `thread/discard`.
- Status: requested <https://github.com/get-bb/bb/issues/5447>
- Category: provider
- Evidence: BB 0.52.0 `provider-acp/dist/server.js`, `provider-acp/dist/host.js`, `start-server.js` (`resolveThreadMessageEditRefusal`), `agy 1.5.30` changelog, @thread:thr_q8q8wfqgmn

### `provider-acp` `customAgents` hardcodes `fork: "none"` and strips shipped fork support

- Found: 2026-12-29, provider-acp, BB 0.52.0, agy 1.5.30
- Wanted: override a shipped ACP agent in `provider-acp.customAgents` (for example adding `--process-per-session` and extra `nativeSkillRoots` to `antigravity`) without losing `supportsFork` or future checkpoint rewind.
- Gap: `customAcpAgentSchema` is `.strict()` with no `fork` field, `customAcpAgentDefinition` hardcodes `fork: "none"`, and `PROBEABLE_ACP_AGENTS` skips configured custom agents. Shadowing built-in `antigravity` in `customAgents` therefore flips `acp-antigravity` from `supportsFork: true` to `false` even though `agy acp` advertises `sessionCapabilities.fork`.
- Workaround: none: blocked whilst `--process-per-session` and custom skill roots require the `customAgents` override.
- Ask: allow `customAgents` entries to declare `fork` (inheriting the shipped agent's fork mode when shadowing a built-in ID) and run the existing `session/fork` capability probe for custom agents too.
- Status: requested <https://github.com/get-bb/bb/issues/10219>
- Category: provider
- Evidence: BB 0.52.0 `provider-acp/dist/server.js` (`customAcpAgentDefinition`), `bb provider list --json`, `agy acp` `initialize` response, @thread:thr_q8q8wfqgmn

### Built-in `provider-acp` Grok usage fails on stable `grok` 1.0.x CLIs

- Found: 2026-12-26, Agent Switcher, BB 0.51.0 / 0.52.0, grok 1.0.106
- Wanted: Agent Usage and `bb settings usage` show clean Grok Build sign-in status and quota on stable `grok` 1.0.x hosts without raw CLI error dumps.
- Gap: On BB 0.51.0, `provider-acp` runs `grok whoami --format json`, which exits 2 (`error: unexpected argument '--format' found`) because stable `grok` 1.0.x has no `whoami` subcommand. BB 0.52.0 adds an exit-code-2 fallback to `~/.grok/auth.json` for sign-in status, then runs `grok usage --json`, which still exits 1 on `grok` 1.0.106's shell route (``Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.``).
- Workaround: [Agent Switcher](../claude-profiles/src/accounts/usage/overview.ts) folds `provider-acp`'s `acp-grok` row behind its own ACP `_x.ai/billing` collector unless `provider-acp` returns quota windows, maps `-32000` auth errors to `unauthenticated` in [grok.ts](../claude-profiles/src/accounts/usage/grok.ts), compacts multiline CLI errors in [overlay.tsx](../claude-profiles/ui/usage/overlay.tsx), and routes both `claude-profiles` and `provider-acp` Grok IDs to `grok login --device-auth` in [login.ts](../claude-profiles/src/accounts/usage/login.ts).
- Ask: read Grok Build billing via ACP `_x.ai/billing` (or a CLI command supported on the shell route) instead of `grok usage --json`, and accept omitted `creditUsagePercent` on unified-billing accounts without reporting an error.
- Status: open
- Category: provider
- Evidence: BB 0.51.0 `bb settings usage --json`, BB 0.52.0 `provider-acp/dist/server.js` (`readGrokAccount`, `readGrokUsage`), `grok 1.0.106`, @thread:thr_xn65dybbz8

### Built-in `bb-guide` omits current host name and ID from thread instructions

- Found: 2026-12-10, machine-health, BB 0.51.0
- Wanted: every BB thread knows which host it runs on without an extra tool call, preventing cross-machine misattribution and avoiding an extra `bb status` lookup for `git-glance`/`diff-viewer` host IDs.
- Gap: `bb-guide` instructs agents to run `bb status` rather than including `ctx.host.name` and `ctx.host.id` in `<system_instructions>`, even though BB already resolves `ctx.host` on every thread start.
- Workaround: [Machine Health](../machine-health/server.ts) registers a `bb.agents.configure` provider emitting `Current BB host: <name> (<id>).`.
- Ask: include the thread's host name and host ID natively in `bb-guide` instructions.
- Status: open
- Category: app-bug
- Evidence: [server.ts](../machine-health/server.ts), @thread:thr_yuxp5jgvzu, @thread:thr_4hgpwg28fz

### Transient provider catalog shrink poisons `project_execution_defaults`

- Found: 2026-12-04, provider-acp / thread creation, BB 0.50.1
- Wanted: a brief partial model-catalog probe from an ACP provider does not silently switch a new thread to a fallback model and overwrite the project's saved default model.
- Gap: when `acp-antigravity` briefly advertised 3 models instead of 8 during a startup race (`fetchAvailableModels` vs AICode flag routing), BB cached the 3-model catalog; creating a thread during that 63-second window fell back to the partial catalog's default (`gemini-4-hydrogen`) and `rememberProjectExecutionDefaultsForCreate` overwrote `project_execution_defaults`, propagating the fallback model to subsequent CLI `bb thread create` calls until manually overridden.
- Workaround: none - detect and switch back manually.
- Ask: avoid overwriting `project_execution_defaults` when thread creation fell back because the previously saved default disappeared from the catalog, or retain previously known models across a sudden catalog shrink until confirmed.
- Status: open
- Category: app-bug
- Evidence: BB 0.50.1 `start-server.js` (`rememberProjectExecutionDefaultsForCreate`, `resolveProjectExecutionDefaultsForCreate`), `server.34.log` (`modelCount: 3` -> `8`), `acp-worker-20261204_100459-40319.log`, @thread:thr_xzfmimpvgi

### Antigravity model discovery reports network timeouts as signed out

- Found: 2026-12-07, Agent Switcher, BB 0.50.1, agy 1.5.15
- Wanted: a model-load failure says whether the account is signed out or the provider could not be reached, and its sign-in advice matches the account route.
- Gap: for 29 minutes both Antigravity accounts returned `auth_required`. Most refreshes took about 21s before failing, which points to a timeout. Both recovered without signing in.
  Codex logged a request timeout in the same window. The error text tells users to run `agy acp --process-per-session --login`. For an isolated account it prints the whole `zsh -c 'exec …agy-profile…'` launcher command.
  `executionOptions` gives no cached-first read, so each switcher open waits 5-28s for a fresh Antigravity catalogue.
- Workaround: Agent Switcher loads providers independently, keeps each last catalogue in memory and keeps it on failure. Its sign-in copy also suggests retrying, and **Sign in** opens Agent Usage.
- Ask: return `timeout` when the provider exceeds the discovery deadline, and let a provider or plugin supply the sign-in action. Offer a cached-first `executionOptions` read with a `provider-model-catalog-changed` event that plugin UI can subscribe to.
- Status: open
- Category: provider-issue
- Evidence: `server.37.log` (17 `auth_required` outcomes at `durationMs` ~21000 or ~400, then `success`), `host-daemon.37.log` (`provider.list_models` `AgentRuntimeRecoveryError`), commit `4e30129e`, @thread:thr_gjhtp56bs6

### Expanding `<details>` or collapsible rows jumps the chat viewport to the bottom

- Found: 2026-12-06, markdown-details, BB 0.50.1
- Wanted: Expanding or collapsing a native `<details>` block (or BB collapsible row) keeps the clicked toggle pinned in place, grows content downward, and detaches cleanly from bottom-attached follow mode.
- Gap: `BottomAnchoredScrollBody`'s `positionKeeper` (`workspace-route-BgBdpC3y.js`) sets `overflow-anchor: none` and observes `pageContentRef` with a `ResizeObserver`. When `position.kind === 'bottom'`, any `scrollHeight` increase snaps `scrollTop` to `maxScrollTop`, treating user-triggered disclosures identically to newly streamed output. `positionKeeper.hold()` (used by `holdContentPosition` / "Show more") also returns early when `position.kind === 'bottom'`. Separately, when scrolled up inside a tall message whose top edge is above the viewport and a newer row is visible below, `capture()` anchors to that newer row; expanding a `<details>` above it pushes the anchor down and scrolls the toggled `<summary>` upward out of view.
- Workaround: [Markdown Details](../markdown-details/details.ts) snapshots the toggled `<summary>` viewport Y on user clicks, keyboard activations, and `Shift+Click`, dispatches a non-bubbling zero-delta `WheelEvent` on the scroll container so `positionKeeper` opens its input-session window (`extendInput`), and restores `scrollTop` by the `<summary>` delta across `ResizeObserver` and animation-frame passes until the next user scroll input.
- Ask: Detach `positionKeeper` from `bottom` when a user-initiated disclosure expands inside the viewport, let `holdContentPosition` hold an element even from `position.kind === 'bottom'`, and anchor native `<details>` toggles on their `<summary>` so scrolled-up tall messages do not jump to a lower anchor row.
- Status: open. Live Chromium verification on BB 0.50.1 confirmed both jumps (+901 px bottom-attached, +801 px scrolled-up anchor inversion) without the workaround and 0 px drift with it across click, Enter, Space, Shift+Click and short-thread overflow.
- Category: app-bug
- Evidence: Installed BB 0.50.1 `workspace-route-BgBdpC3y.js` (`xs.connect`, `xs.apply`, `xs.hold`, `xs.capture`), `thread-detail-BHTBAR-8.js` (`mH`), [details.ts](../markdown-details/details.ts), [details.test.ts](../markdown-details/details.test.ts), @thread:thr_4t5qmm2svh

### Generated turns are recorded as user messages

- Found: 2026-11-06, a private thread-review collector, CLI 0.45.0
- Wanted: Tell a person's messages apart from text BB or a plugin generated.
- Gap: Workflow completion notices (`[BB workflow finished · …]`) and a plugin's spawn
  prompt (Vox recorder ingestion) are `client/turn/requested` events with
  `initiator: "user"`, `senderThreadId: null` and `systemMessageKind: "unlabeled"`,
  the same metadata as a typed message.
- Workaround: The collector labels workflow notices by their text prefix, and the
  `source: "spawn"` turn of a `vox-recorder` thread by `originPluginId`.
- Ask: Set a distinct `initiator` or `systemMessageKind` for workflow notices and
  plugin-generated prompts in `bb thread log --format json` and `threads.events.list`.
- Status: open
- Category: app-bug
- Evidence: `bb thread log <id> --format json --all` on a thread that ran a workflow,
  and on a thread spawned by Vox recorder.

### Native Claude usage retains retired plan names

- Found: 2026-10-31, Agent Switcher, SDK 0.6.49
- Wanted: Personal Claude usage displays Max and Ultra plan names.
- Gap: The native usage collector reports `Max (20x)` for the renamed Ultra plan.
- Workaround: Agent Switcher normalises the two known personal labels after collection,
  including refreshed observations. Team labels and unknown labels pass through.
- Ask: Update native Claude plan labels for Max and Ultra.
- Status: open
- Category: provider
- Evidence: [plan formatter](../claude-profiles/src/accounts/account.ts),
  [collector merge](../claude-profiles/src/accounts/usage/overview.ts),
  [Anthropic plan definition](https://support.claude.com/en/articles/17728952-what-is-the-ultra-plan).

### Worktree teardown deletes uncommitted work

- Found: 2026-10-11, worktree-reaper spike, BB 0.46.0. Reconfirmed 2026-12-31 in the desktop 0.52.1 bundle.
- Wanted: archiving or removing a worktree environment never loses uncommitted work.
- Gap: `removeWorktree` kills processes under the directory, then runs `git worktree remove --force` and ignores its exit code. It deletes the directory even when that command or `git rev-parse --git-common-dir` fails. Only abandoned provisioning checks for uncommitted files. Sibling worktrees go one by one, so a late failure leaves earlier ones deleted. The archive dialog opens only when the thread has child threads.
- Workaround: commit before archiving. Unpushed commits survive on the local branch.
- Ask: check for uncommitted files before killing processes, and never delete the directory unless `git worktree remove` succeeds. Show the refusal in the archive dialog, including for threads with no children.
- Status: open, see [#5952](https://github.com/get-bb/bb/issues/5952)
- Category: app-bug
- Evidence: `removeWorktree` and `environmentWorktreePaths` in the desktop 0.52.1 `environment-git-worktree/dist/host.js`

### Claude fork and side chat ignore the account config dir

- Found: 2026-10-02, claude-profiles, BB 0.46.0
- Wanted: fork or side chat on a thread that runs on a non-default Claude account.
- Gap: the bridge `handleThreadFork` calls `forkSession(id, { upToMessageId })` in the
  bridge worker, with no `dir`, `sessionStore` or env. The worker has no
  `CLAUDE_CONFIG_DIR`, so the SDK scans only `~/.claude/projects`. The result is
  `Session <id> not found`, or a fork of a stale Default copy. `ForkSessionOptions`
  has no per-call env. A mid-thread switch can give "No conversation found".
  Reconfirmed on BB 0.46.1 (SDK 0.3.245): live forks of Default threads work and
  forks of two account threads fail. Changing only `CLAUDE_CONFIG_DIR` toggles the
  SDK fork from fail to pass and back.
- Hook order: `message.dispatch` runs for a fork's first dispatch at fork creation,
  before provisioning and before the bridge forks. `claimBinding` therefore binds a
  side chat to its source's account before launch, so a bridge that forked with the
  launch env would need no plugin change.
- Workaround: forks work only on Default
  ([claude-profiles/README.md](../claude-profiles/README.md)). The plugin copies the
  transcript on switch. See `spikes/session-context/README.md` (ignored research).
  For forks on a named account, including side chats, the `message.dispatch` hook links
  the source's account project dir into Default as
  `~/.claude/projects/+bb-fork-stage-<forkThreadId>`
  ([fork-stage.ts](../claude-profiles/src/accounts/fork-stage.ts)). The bridge then finds
  the source and writes the fork into the account. The link goes when the fork has its
  session or fails, with a five-minute sweep as a backstop. Delete it when a stock
  bridge forks with the launch env. Rejected: an account-wide shared
  `projects/` store (cross-account retention sweep, shared memory and listings, lossy
  migration of 10 diverged sessions), a context-seeded side chat (about half the
  session context, a second menu item, 400-600 lines) and Default-only use.
  Spikes: `spikes/side-chat-{staged-fork,shared-store,seeded}/`.
- Ask: run provider session operations (fork, resume, history) with the thread's
  resolved launch env.
- Status: open (patched locally: spikes/bb-patched/patches/04; upstream issue drafted, not filed)
- Category: provider
- Evidence: @thread:thr_zzwj5k863r, @thread:thr_fqyne6kvdz, @thread:thr_vdwff57q6d,
  @thread:thr_rbf6afrp8v, commits `e555e65`, `2c4f4186`

### Queued limit retry blocks account switching

- Found: 2026-10-18, claude-profiles, BB 0.46.0
- Wanted: switch a rate-limited thread to another account and retry now.
- Gap: BB queues a system "Please continue." for the limit reset, hours away. The
  queued message makes the thread non-idle, so the plugin refuses to switch.
  `bb thread retry` returns 409 "already has a retry waiting". The built-in
  `provider-retry` also races a profile auto-switch.
- Workaround: `bb thread stop`, `bb thread queue delete`, switch, then `bb thread retry`.
- Ask: a "retry now" that replaces the waiting retry, and expose the waiting retry so
  plugins can treat it as idle.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_k8h8gbmkid, @thread:thr_dys4fhvc4c, @thread:thr_ah4vmi2dy6

### Terminals and threads do not survive reconnect or quit

- Found: 2026-10-02, tmux migration, BB 0.45
- Wanted: tmux-level durability.
- Gap: any daemon-server reconnect kills all terminals (`expireDisconnectedHostTerminals`).
  Quitting the desktop app stops the server and every thread. The "Replace" attach
  prompt kills a launchd server. A host daemon restart killed a running thread.
- Workaround: a planned launchd server with `BB_DESKTOP_ATTACH_WITHOUT_PROMPT=1`.
- Ask: reattach terminals after reconnect (upstream #4271), and keep threads running on
  desktop quit.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_cvepgdaq8g

### Non-standard git layouts break diff, status and spawn

- Found: 2026-10-11, git-glance, diff-viewer, BB 0.46.0
- Wanted: Changes, git status and thread spawn for the `~` project, which uses a
  separate git dir, and for a non-git project root.
- Gap: core diff returns `non_git_environment`, and status says "not a git repo".
  `openFixedTab` cannot open the core Changes tab. `bb thread spawn --project` returns
  409 "This project checkout has no usable git branch". BB cannot make worktrees there.
- Workaround: diff-viewer runs git with `--git-dir` and `--work-tree` through `bb.host`
  ([diff-viewer/README.md](../diff-viewer/README.md)). Spawn uses `--environment <id>`.
- Ask: per-project `GIT_DIR` and `GIT_WORK_TREE`, or a plugin diff source for the core
  panel. Spawn falls back to the checkout or names the flag to pass.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_k8h8gbmkid, `spikes/tmux/critique-review/SPIKE.md:83`

### Option+G reaches the new-thread composer as ©

- Found: 2026-10-25, git-glance, BB 0.45.0
- Wanted: the registered Alt+G command opens Git Glance from the new-thread composer.
- Gap: macOS inserts © in the composer. The command does not prevent the key event.
- Workaround: Git Glance captures physical `KeyG` with Option held while a new-thread project is selected, opens its popover and prevents text insertion.
- Verification: works in the browser. The desktop app still fails after reloading its window.
- Ask: dispatch registered plugin shortcuts before the composer inserts Option-modified characters.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_iyn8wb83iz, `git-glance/composer-shortcut.ts`

### Sidebar new-thread buttons ignore the last-used project

- Found: 2026-12-07, thread-list, BB 0.50.1
- Wanted: the chronological sidebar's **Threads** header ＋ starts a thread in the last-used or default project.
- Gap: the Threads ＋ always passes the projectless personal project (`ProjectList.tsx` `handleCreateProjectlessThread`).
  Section and Pinned ＋ omit `projectId`, and `NewThreadComposer` falls back to `PERSONAL_PROJECT_ID`.
  BB stores no last-used project. 0.51.0 and nightly 0.51.1 are unchanged.
- Workaround: `⌘N` or `⌘⇧O` (`thread.new`) uses the open thread's project. Alternatively, set `organizationMode` to `project` for per-project ＋ buttons.
- Ask: remember the last project selected in the composer, and use it when `toCompose` gets no `projectId`.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_a6ejesentm, `apps/app/src/components/promptbox/NewThreadComposer.tsx`

### Plugin shortcuts do not fire while a terminal has focus

- Found: 2026-10-14, git-glance, vox, caffeine, BB 0.46.0
- Wanted: popover shortcuts such as Alt+K and Alt+G that work anywhere.
- Gap: xterm with `macOptionIsMeta` stops propagation, and BB attaches no
  `customKeyEventHandler` (`usePluginCommandBindings.ts:30-36`).
- Workaround: a capture listener on the selected terminal works around this in
  [run-in-terminal](../run-in-terminal/app.tsx); other shortcuts remain blocked.
- Ask: route registered app shortcuts through an xterm `customKeyEventHandler`.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_vprg2gtvp7, @thread:thr_iang4iumus

### `@` file search hides plugin mention rows in home threads

- Found: 2026-10-11, skill-loader, BB 0.46.0
- Wanted: plugin `@` rows that always show.
- Gap: BB's file search fails with a permission error on `~/.Trash`. The failure hides
  every plugin's `@` rows in threads whose checkout is the home folder.
- Workaround: use Alt+S.
- Ask: skip unreadable directories.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_6d9wg6i4hu, `spikes/tmux/TRIAGE.md:127`

### Native `<dialog>` is not treated as modal

- Found: 2026-10-11, chip, thread-clipboard spike, BB 0.46.0
- Wanted: BB's global shortcuts pause while a plugin modal is open.
- Gap: BB sets `modalOpen` from `aria-modal` or `[role=dialog][data-state=open]`, not
  from `showModal()`. Escape in a plugin dialog also fires `app.back`.
- Workaround: `ChipPopover` sets `aria-modal` and stops other keys:
  [popover.tsx](../chip/popover.tsx).
- Ask: treat an open `:modal` dialog as modal.
- Status: open
- Category: app-bug
- Evidence: commit `7ab3d0dc`, `spikes/tmux/thread-clipboard/SPIKE.md:103`

### Composer focus not restored after a question form

- Found: 2026-10-12, handsfree, BB 0.46.0
- Wanted: after a native question is answered, the caret returns to the composer.
- Gap: `question-form.tsx:387` submits and `UserQuestionInteractionContent.tsx:49`
  resolves. Neither restores focus, and `PluginPendingInteractionComposer.tsx:57` is the
  same. The resolved-interaction cache unmounts the focused form.
- Workaround: the plugin watches the form root until it disconnects, then calls
  `composer.focus()` with guards.
- Ask: restore composer focus when the form unmounts, or an `onInteractionResolved` event.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_autjzsat5n

### Codex threads ignore contributed env

- Found: 2026-10-02, claude-profiles, BB 0.46.0
- Wanted: a per-thread Codex account through `CODEX_HOME`.
- Gap: contributed env reaches only tool shells, not the Codex app-server
  (`session-params.ts:586-606`). `BB_CODEX_BRIDGE_APP_SERVER_COMMAND` is global.
- Workaround: a capture listener on the selected terminal works around this in
  [run-in-terminal](../run-in-terminal/app.tsx); other shortcuts remain blocked.
- Ask: apply contributed env to the provider process.
- Status: open
- Category: provider
- Evidence: @thread:thr_sxsccs2h2f, @thread:thr_kf4v4zdv28

### Empty provider env values pass through

- Found: 2026-10-12, claude-profiles, BB 0.46.0
- Wanted: an empty env value means "unset".
- Gap: `CLAUDE_CONFIG_DIR=""` reached Claude. Claude wrote `sessions/` into the cwd and
  failed with "No conversation found".
- Workaround: the Default account contributes no env.
- Ask: drop or reject empty-string entries in env contributions.
- Status: open
- Category: provider
- Evidence: commit `4b793759`

### No downgrade guard for the data dir

- Found: 2026-10-11, bb-patched spike, BB 0.46.0
- Wanted: run a pinned or patched server beside stock desktop releases.
- Gap: a stock desktop update migrates `~/.bb` forward, with no guard against an older
  server reading it.
- Workaround: rebase patches before each stock update, and quit the desktop first. The
  spike went back to stock in `cd06c1d7`.
- Ask: a schema version check that refuses to start an older server on newer data.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_a2edzfz5r9, `spikes/bb-patched/README.md` (ignored research)

### Plugin uninstall and rename strand stored data

- Found: 2026-10-10, cache-hits, claude-profiles, BB 0.46.0
- Wanted: clean uninstall and safe package renames.
- Gap: uninstall leaves `plugin_kv` rows. Storage is keyed by a plugin id from the
  package name, with no rename or migration.
- Workaround: manual `sqlite3` delete. The package kept its old name; only the display
  name changed.
- Ask: `bb plugin uninstall --purge`, and a storage migration on rename.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_x523wkg7m3

### Mobile compact start screen leaves a top gap

- Found: 2026-10-15, mobile-home-spacing, BB 0.46.0
- Wanted: on mobile, recent threads fill the start screen below the toolbar.
- Gap: `RootComposeCompactHome.tsx:10` reserves space for 4.5 rows from screen height,
  with an inline scroll offset and a leading spacer.
- Workaround: a content script adds 3 CSS rules keyed on `root-compose-compact-*`:
  [mobile-home-spacing/README.md](../mobile-home-spacing/README.md).
- Ask: fix the compact layout upstream.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_yyuas7zkky, commit `a99bce6f`

### Embedded browser has one shared profile

- Found: 2026-10-15, research only, SDK 0.6.37
- Wanted: open existing Chrome profiles in a side tab without re-importing.
- Gap: all embedded tabs share one `persist:bb-browser` partition
  (`desktop-browser-broker.ts:388`), so cookie imports from several profiles mix.
  Browser automation uses a temporary headless profile. The types have no profile option.
- Workaround: none. A live-mirror prototype was too unreliable.
- Ask: named embedded browser profiles per tab, or Chrome attach with profile choice.
- Status: open
- Category: other
- Evidence: @thread:thr_6qbbmst7xp, @thread:thr_u9iw9s2rpp

### Login-shell env import takes only PATH

- Found: 2026-10-16, no plugin, BB 0.45.0
- Wanted: variables exported in the login shell reach agent processes.
- Gap: `host-daemon/src/runtime-shell-env.ts:304` starts an interactive login shell but
  keeps only `PATH`.
- Workaround: explicit injection per tool. Clone Repository resolves the current
  macOS login-session SSH agent through `launchctl getenv SSH_AUTH_SOCK`. A live
  host-worker clone failed with public-key authentication before this correction;
  the same Git command succeeded from the terminal. The worker receives the
  daemon environment and imports only the login shell's PATH.
- Ask: a documented env allow-list setting.
- Status: open. This may be intended.
- Category: app-bug
- Evidence: @thread:thr_mnd7v923jw

### Generated thread titles read as refusals

- Found: 2026-10-18, no plugin, BB 0.46.0
- Wanted: titles that summarise the prompt.
- Gap: BB cloud titled child threads "I can't inspect the local files, Git history,
  or..." although the agents ran normally.
- Workaround: none.
- Ask: the title model summarises the prompt and never answers it.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_k8h8gbmkid

### Plugin agent tools fail in background sub-agents after the turn ends

- Found: 2026-11-14, claude-connectors, BB 0.45.0
- Wanted: a native Claude Code background sub-agent or Workflow worker calls a plugin agent tool.
- Gap: The host daemon routes each provider tool call through the thread's active turn.
  A call after `turn/completed` returns `Cannot route provider tool call ... because no active turn is known`.
  `turn/completed` also aborts calls in flight. An aborted call sends no result and no error, so the sub-agent waits without limit.
  Native background work outlives the turn that started it.
- Workaround: the [agent instruction](../claude-connectors/server.ts) says to call connectors in the turn or use a BB workflow.
  BB workflow workers get their origin thread's connectors read-only.
- Ask: answer an aborted tool call with an error. Route tool calls while the thread has live background tasks.
- Status: open
- Category: app-bug
- Evidence: @thread:thr_4dmbzb5x7r; daemon bundle `turn/completed` handler calls `cancelThread`.

## Open: CLI and tooling

### Global and workspace instruction paths can load the same file twice

- Found: 2026-10-30, agent configuration
- Wanted: Include each instruction file once when the workspace `.bb` directory is also the server data directory.
- Gap: Runtime configuration appends data-directory and workspace instructions independently, without checking file identity.
  A home-directory workspace with the default data directory loads the same `.bb/AGENTS.md` under both headings.
- Workaround: Keep the global file intact. A workspace with a distinct `.bb` directory avoids this path collision.
- Ask: Deduplicate instruction sources by canonical path and owning host before assembly. Preserve distinct workspace files.
- Status: open
- Category: app-bug
- Evidence: Installed `readDataDirAgentInstructions` and `thread-runtime-config.ts` assembly in `server/dist/start-server.js`.
  Running the extracted assembly block with synthetic identical inputs produces two copies. Filesystem identity confirms the path collision.

### Global instruction loading has no XDG configuration path

- Found: 2026-10-21, agent configuration
- Wanted: Keep global BB instructions in the XDG configuration directory, separate from runtime data.
- Gap: The installed loader reads `<dataDir>/AGENTS.md` and workspace `.bb/AGENTS.md`.
  It does not check `$XDG_CONFIG_HOME/bb/AGENTS.md` or its default `~/.config/bb/AGENTS.md`.
- Workaround: Track the native `.bb/AGENTS.md` directly in dotfiles. Keep maintenance procedures in [the BB guide](../../../docs/bb.md).
- Ask: Support an XDG global instruction path with documented precedence when the data-directory file also exists.
- Status: open. This finding concerns instruction loading, not all BB configuration.
- Category: other
- Evidence: Installed core `readDataDirAgentInstructions` and `DATA_DIR_AGENT_INSTRUCTIONS_RELATIVE_PATH`; `bb guide agent-configuration`.

### SDK types lag the runtime

- Found: 2026-10-10, handsfree, tmux spikes, SDK 0.6.15 to 0.6.39
- Wanted: published types and harness that match what BB ships.
- Gap: BB 0.46.0 runs SDK 0.6.37. Code typed against 0.6.15 cast
  `experimental_copyToClipboard`, `experimental_openTerminal` and
  `experimental_threadAction`. `experimental_useSidebarThreadActions` left the 0.6.37 types
  but still runs. Published 0.6.39 lacks the runtime question-choice hook. Duplicate zod
  copies break `callRpc` types. The harness needs undeclared `better-sqlite3` and `cron-parser`.
  Its `CapturedPluginApp` declaration omits the runtime `commandPaletteActions`
  collection. Clone Repository tests use a narrow cast to inspect registered commands.
  Cost and Cache Hits builds also warn that `experimental_threadHeaderAction` is retired,
  though BB still runs it.
- Workaround: casts, feature detection, a local SDK build, a pnpm catalog pin for zod and
  declared peers.
- Ask: publish the SDK with each BB release, make zod a peer, declare harness peers, and
  document removals and include collected commands in the frontend harness types.
- Status: open (maybe partly fixed since 0.6.40)
- Category: cli
- Evidence: @thread:thr_iumjki3tqm, commits `c146447c`, `ac5b2a71`, `4d553f6b`

### Plugin CLI diagnostics

- Found: 2026-10-12, caffeine, workspace, BB 0.46.0
- Wanted: plugin errors and versions that are easy to diagnose.
- Gap: `bb plugin list` shows the last RPC error until reload, with no message or time.
  `bb plugin rpc call X state` with no input gives 400 instead of sending `{}`.
  `bb plugin logs caffeine` was empty. `bb plugin types --check` compares the literal
  `catalog:` with the SDK version. The `bb` CLI on PATH lagged the app version.
  On BB 0.45.0 with builder SDK 0.6.104, build and reload can serve new JavaScript
  while an open browser retains the previous preview after an ordinary reload.
  On BB 0.51.0, `bb plugin list` and `bb plugin install` exit with a zod
  `invalid_type` error when any installed plugin's bundle lacks `staticChunkUrls`,
  `lazyChunkUrls` or `lazyRuntimeSlots`. The install still applies on the server.
- Workaround for the 0.51.0 response check: confirm a reinstall from the reload
  line it writes to `~/.bb/plugins/<id>/logs/plugin.log`.
- Workaround for stale app code: clear the disposable browser's HTTP cache and
  reload with caching disabled. This revealed the rebuilt Git Glance preview.
- Ask: fix each diagnostic; ensure frontend asset URLs change with their bytes
  and plugin reload invalidates the active app bundle. Let the CLI tolerate
  missing bundle arrays, or name the plugin whose record fails validation.
- Status: open
- Category: cli
- Evidence: @thread:thr_w2ahaf7phe, @thread:thr_3da878v5xx, commit `ef48adfe`
  Stale-app reproduction: build Git Glance, reload the plugin, reload its page,
  compare the preview with the served app JavaScript, then clear the HTTP cache.

### Plugin scaffold and build traps

- Found: 2026-10-12, model-favourites, BB 0.46.0
- Wanted: a frontend-only plugin that builds with the repo's package manager.
- Gap: `bb plugin new` runs `npm install` with no pnpm option. The builder requires a
  server entry and branding for a frontend-only plugin. The Tailwind scanner honours a
  `*` `.gitignore`, so no classes are emitted. An invalid icon name shows a lightning
  bolt without a warning.
- Workaround: stub server entries and manual testing. In a pnpm workspace, replace
  the generated dependencies with workspace catalogue pins and run `pnpm install`.
  The scaffold install can fail when its latest SDK pin is inside the release-age
  quarantine. Keep the quarantine and use the workspace's reviewed SDK pin.
  For icons, declare SVGs in `bb.branding.experimental_icons` and use `<pluginId>/<name>`.
  `branding.icon` rejects that form and takes the SVG path instead.
- Ask: a package-manager option, an optional server entry, and an icon-name type.
  The SDK types `BbIconName` as `string` and publishes no built-in name list, so an
  unknown name such as `CircleDollarSign` passes the build and renders the generic bolt.
- Status: open
- Category: cli
- Evidence: `spikes/model-favourites`, `cost/icons`, `cache-hits/icons`, `patch-health/icons`

### GitHub releases have no changelog

- Found: 2026-10-10, no plugin
- Wanted: release notes that say what changed.
- Gap: `.github/workflows/build-desktop.yml:442-446` hardcodes
  `--notes "bb desktop ${VERSION}"`. Upstream #1390 was closed, but the notes are still a
  placeholder.
- Workaround: a `scripts/release-notes.mjs` spike on a local branch.
- Ask: merge the release-notes script.
- Status: requested <https://github.com/get-bb/bb/issues/5348>
- Category: other
- Evidence: @thread:thr_hg9ykryvqq

### Composer submission data has no native-send hook

- Wanted: attach a draft's Executor choice to every submission before dispatch.
- Gap: `useComposer().submit({ experimental_data })` carries plugin data, but
  composer customisations cannot attach it to native sends or another plugin's
  `submit` call.
- Workaround: Executor captures its new-thread form's submit event and editor
  Enter, then submits through the SDK. Its dispatch hook saves the choice before
  agent configuration. Other plugins' direct submissions bypass this bridge.
- Ask: provide draft-scoped plugin submission data that all send paths carry.
- Evidence: `executor/draft.tsx`, `executor/server.ts` and live request inspection.

### Composer selection omits session options

- Wanted: save and apply Daybreak favourites in both existing and new-thread composers.
- Gap: SDK 0.6.49 exposes model `sessionOptions`, `threads.update` and timeline
  option values, but `ComposerSelection` and `setSelection` omit session options.
  A plugin cannot read or update a new-thread draft's native Daybreak choice.
- Workaround: Agent Switcher updates existing threads through `threads.update`,
  then checks the timeline's pending or effective value. New-thread drafts use
  the native picker. Daybreak favourites explain this limit before selection.
- Ask: include session options in composer selection and its settled result.
- Evidence: `claude-profiles/ui/picker/controller.ts` and SDK 0.6.49 declarations.

### New project selection can resolve before the project list refreshes

- Found: 2026-10-30, clone-repository, SDK 0.6.37
- Wanted: register a cloned checkout, then switch the current new-chat draft to it.
- Gap: `setSelection({ projectId })` can return Personal after creating a project
  through plugin RPC. The requested project changes before the composer's
  sidebar-bootstrap query contains it. A live clone registered successfully but
  the first draft switch returned another project. A later attempt succeeded.
- Workaround: wait for the project in `experimental_useSidebarThreads().projects`
  before switching. Preserve the draft and report an error if the list stays stale.
- Ask: await project visibility before resolving `setSelection`, or expose an
  awaited project-cache refresh operation.
- Status: open
- Category: app-bug
- Evidence: installed `NewThreadComposer` project membership and effective-project
  calculation; Clone Repository live check and delayed-project-list test.

### New-thread composer has no default project

- Found: 2026-11-24, recent-threads (chronological sidebar), BB 0.50.1
- Wanted: new threads start in a chosen project instead of Personal ("No project").
- Gap: no setting names a default. The root composer keeps the last selection in
  tab-scoped storage (`bb.root-compose.project-id`, fallback Personal). In
  chronological mode the bundled thread-list's **Threads** header button calls
  `toCompose({ projectId: personalProjectId })`, which overwrites that selection.
  `thread.new` (Mod+N) copies the route's project, so it also picks Personal
  from a Personal thread. Plugin `PluginCommandContext` has no `navigate`.
- Workaround: none built. Candidates: a plugin command that calls
  `useBbNavigate().toCompose({ projectId })` from a mounted component, or a
  content script that intercepts the header button.
- Ask: a `defaultProjectId` setting, or let the Threads header keep the current
  selection like section headers do.
- Status: open
- Category: app-bug
- Evidence: thread-list `ProjectList.tsx` `openRootComposeForProject` header
  callback; `root-compose-selection.ts`; live session storage flipping between
  a project and `proj_personal`.

### Workflow pre-call failures can disappear from call history

- Found: 2026-10-31, built-in Workflows plugin
- Wanted: account for every attempted branch in a parallel research workflow.
- Gap: a five-branch research fan-out returned only four persisted call rows.
  The next persisted call index skipped the missing branch. The run succeeded,
  and compact status reported no failed calls. The missing branch selected a
  different provider. The cause was not established from bounded history.
- Workaround: compare expected labels and output files with persisted history.
  Mark gaps explicitly and run the missing research through its normal CLI.
- Ask: persist attempted calls before selection/preflight, or expose rejected
  calls and their reasons in history and compact status.
- Status: observed missing diagnostics; root cause unconfirmed
- Category: app-bug
- Evidence: validated source had five research labels; history contained four
  research calls, no call index 4, and nine successful calls overall. The
  provider's CLI completed the missing public-search task separately.

## Unconfirmed signals

- BB does not restart a running Claude process when provider env changes. (@thread:thr_7m6n8hipb3)
- Execution status cannot show that a stopped thread waits on a text question. (@thread:thr_yc4rernm5g)
- No utility-window API for a detached hands-free panel. (@thread:thr_fmstsag45f, commit `9e5fb80b`)
- No client-dials-machine mode, and one desktop app cannot use two servers. (@thread:thr_9587k923g3)
- Native questions from a relayed remote agent attach to the proxy thread, not the parent. (@thread:thr_8e9bkqim8w)
- No theme-change event; `themes.get` must be polled. (`visual-replies` app.tsx:35)
- The frontend cannot write plugin settings. (`spikes/tmux/machine-vitals`)
- No `--chart-*` tokens; plugins read undocumented colour tokens. (@thread:thr_iang4iumus)
- `setSelection` silently ignores unsupported fields, and queued-message editors cannot write selections. (`spikes/model-favourites`)
- The 10 s dispatch hook limit plus a server-wide lock can fail a Send to a slow host. (@thread:thr_kf4v4zdv28)
- Executor tool approvals have no BB approval form; a `pendingInteraction` slot may cover it. (`executor/README.md:64`)
- BB encodes route segments. (commit `46084430`)
- Writing settings inside a `bb.http.route` handler may deadlock the worker. Second-hand. (@thread:thr_gphz9jr2wb)
- An archived thread was still listed. Unverified. (2026-10-12 Claude transcript)
- Builtin plugins ship source maps without sources. (2026-10-02 Claude transcript)
- The feature-request form cannot be filled through `gh`, and screenshots need repo write access. (@thread:thr_x523wkg7m3)
- Inline visualisations look plain next to T3 Code. (2026-10-12 Codex session)
- `bb plugin enable` after `disable` did not start a `bb.background.service`; `bb plugin reload` did. Seen once, BB 0.50.1. (`swarm/server.ts`, @thread:thr_st5teksb3x)

### Native context detail has no public popup extension

- Found: 2026-11-01, context-inspector, SDK 0.6.37
- Wanted: Inspect native source costs from the existing context meter.
- Gap: `threads.context` reads recorded usage. The SDK exposes neither a snapshot
  writer nor a native context-popover detail slot.
- Workaround: An independent popup reads host diagnostics. A scoped DOM action
  opens it from the native meter without replacing native content.
- Ask: Expose a context-popover action slot with an explicit thread identity.
- Status: open
- Category: sdk-gap
- Evidence: [Popup adapter](../context-inspector/native-popup.ts),
  [Native collection](../context-inspector/native-server.ts)

### Plugin dialogs sit under the native browser panel

- Found: 2026-11-04, claude-profiles, chip, BB 0.48.0, SDK 0.6.49
- Wanted: chip popovers and centred plugin modals stay visible while the browser panel is open.
- Gap: the desktop browser is a native `WebContentsView` above the window's web content,
  so no CSS or top-layer `<dialog>` can cover it. BB hides the view through a private
  overlay counter that its own Dialog, image lightbox and maximised pane increment.
  The SDK exposes neither the counter nor a Dialog that uses it.
- Workaround: none yet. Close the browser panel before opening the popover.
- Ask: export a hook such as `experimental_useNativeViewSuppression(open)`, or increment
  the counter whenever an open `aria-modal` element exists, which BB already detects for `modalOpen`.
- Status: open; source verified, live repro pending
- Category: sdk-gap
- Evidence: [ChipPopover](../chip/popover.tsx), @thread:thr_36kydsm27n

### Automation automatic pauses need persistent alerts

- Found: 2026-11-06, bundled automations and push-notifications plugins.
- Wanted: notice when repeated failures stop a recurring schedule.
- Gap: automations stores the automatic pause in enabled, nextRunAt and lastError. Its bundled server has no notification dispatch. The notification plugin subscribes to thread failures, but not automation pause transitions. The Automations app shows failure details and a Paused group, requiring a visit.
- Workaround: inspect Automations periodically. An hourly script monitor was tested, then removed because it repeats alerts and depends on the same scheduler.
- Ask: emit an automation-paused event and retain one unread alert with the task, failure reason and Resume action. Route that event through configured notification channels.
- Status: open
- Category: app-bug
- Evidence: bundled automations/dist/server.js (recordAutomationFailure), automations/dist/app.js (Paused group), push-notifications/dist/server.js (thread.failed subscription).

### Automation retries start duplicates of a recovered turn

- Found: 2026-11-12, bundled automations plugin, Codex provider, BB 0.45.0
- Wanted: one live run per scheduled automation, even when a provider stream drops and recovers.
- Gap: a Codex stream error ("workspace routing discovery failed") records the run as failed. `recordAutomationFailure` then schedules a backoff retry. Codex falls back from WebSockets to HTTPS and continues the same turn. The single-flight index only covers `running` rows, so retries start while the first thread still works. Three live runs started in three minutes, then the automation paused after three consecutive failures.
- Workaround: the KB writer-session helper lets only one scheduled run queue; later runs exit as skipped.
- Ask: settle a run as failed only when its thread is idle or errored at turn end, or have the retry check that the previous run's thread is idle.
- Status: open
- Category: app-bug
- Evidence: bundled automations/dist/server.js (`recordAutomationFailure`, `automationRetryDelayMs`, `automation_runs_single_flight_idx`), @thread:thr_kmetfeqvjm, KB commit bce360e4.

### Loaded patch identity is unavailable to plugins

- Found: 2026-11-07, Patch Health research, BB 0.48.1.
- Wanted: distinguish installed patch files from the code serving the current connection.
- Gap: `PluginServerApi` exposes server URLs and the data directory, but no loaded
  release identity or core, plugin and frontend generations. A semantic version
  or current file hash cannot establish which JavaScript a process loaded.
- Workaround: inspect explicit installations and report loaded patch identity as
  unavailable. A local listener-to-executable mapping establishes executable origin
  only. Keep live behaviour checks separate from file inspection.
- Ask: expose read-only startup identity and loaded core, plugin and frontend
  generations, with documented provenance and invalidation rules.
- Status: open; source verified. Exact loaded JavaScript identity remains unavailable.
- Category: sdk-gap
- Evidence: BB 0.48.1 `start-server.js.map`, embedded
  `packages/plugin-sdk/src/backend-contract.ts` (`PluginServerApi`) and
  `services/plugins/plugin-api.ts` (server API construction).

### Automation-origin follow-ups cannot create schedules

- Found: 2026-11-08, automations plugin.
- Wanted: create a user-requested recurring schedule during a follow-up in a thread originally spawned by an automation.
- Gap: `bb automation create` returns `Automation-spawned threads cannot create automations` even for a later direct user request.
- Workaround: start a regular thread and create the schedule there.
- Ask: distinguish a direct user follow-up from autonomous automation execution when applying the creation restriction.
- Status: open
- Category: app-bug
- Evidence: `bb automation create --project <project> ... --json` returned `automation_failed` with the message above.

### Claude model discovery omits an available model

- Found: 2026-11-12, BB 0.49.0 with Claude Code 2.1.322.
- Wanted: select Fable 5.2 from the model picker after updating Claude Code.
- Gap: BB model refresh succeeds but lists Fable 5.1. Direct initialisation with the updated CLI reports Fable 5.2.
  Reloading the provider does not resolve the discrepancy. The cause remains unconfirmed.
  With Claude Code 2.1.326, the native stream JSON `initialize` response can list Mythos 5.2 and 5.1 while BB's catalogue omits both.
- Workaround: add `{"providerId":"claude-code","model":"claude-fable-5-2","displayName":"Fable 5.2"}`
  to `customModels` in the data directory's `config.json`, then run `bb-app config refresh`.
  Use the same entry format with the verified Mythos model ID where the Claude account has access.
- Ask: expose the executable and refresh provenance for model discovery, including which models the bridge received before BB built its catalogue.
- Status: open; custom entry verified in the model list and model access verified through the updated CLI.
- Category: provider-issue
- Evidence: `bb updates status` reports Claude Code 2.1.322; `bb provider models claude-code` returns Fable 5.1.
  The same CLI's initialisation resolves `fable` to `claude-fable-5-2`, and an explicit model request succeeds.
  With Claude Code 2.1.326, the native `initialize` response includes `claude-mythos-5-2`, and a direct request reports usage for that ID.
  BB's provider list includes the ID after adding it to `customModels` and refreshing the running server config.

### Native Claude Code artefacts are absent from account connector discovery

- Found: 2026-11-13, Claude Connectors, Claude Code 2.1.322
- Wanted: Use Claude Code artefact tools from any BB provider with the selected account.
- Gap: Account connector discovery omits built-in tools. Artefacts default off in SDK and MCP-server contexts.
  The native artefact HTTP MCP endpoint returned HTTP 404 during a live discovery probe.
- Workaround: [Native adapter](../claude-connectors/src/artifacts.ts) runs `claude mcp serve` with `CLAUDE_CODE_ARTIFACT=1`.
  It filters discovery and calls to three artefact tools. Native Claude Code owns authentication and account restrictions.
  Each request closes its process, so background watches do not persist.
- Ask: Document a supported native artefact MCP interface and its enablement switch.
- Status: open. Native discovery and read-only listing verified without a model request.
- Category: provider
- Evidence: Claude Code 2.1.322; [adapter tests](../claude-connectors/src/artifacts.test.ts).

### Provider usage drops explicit quota periods before presentation

- Found: 2026-11-16, Agent Usage, Antigravity CLI 1.5.5.
- Wanted: Group-specific quota labels with explicit periods for pace and stale-reading calculations.
- Gap: The built-in Provider usage snapshot drops window `kind` and normalises group-specific labels to generic periods.
  A live Antigravity source has five distinct windows; the aggregate repeats Weekly and 5-hour without their quota groups.
- Workaround: Agent Switcher reads the source measurement again during inspection and restores its labels and optional window `kind`.
  Existing sources without that field retain their label-based period detection.
- Ask: Preserve window IDs, groups, periods and model membership in the Provider usage snapshot.
- Status: open; native collection and explicit-period presentation are covered by tests.
- Category: sdk-gap
- Evidence: [Antigravity collector](../claude-profiles/src/accounts/usage/antigravity.ts),
  [inspection tests](../claude-profiles/src/accounts/usage/overview.test.ts).

### ACP turn-1 `<system_instructions>` blocks native slash-command expansion

- Found: 2026-11-23, agy-swarm, BB 0.50.1 (`provider-acp`), `agy 1.5.15`
- Wanted: Start an Antigravity swarm directly from the New-thread composer by typing `/swarm <task>`.
- Gap: `provider-acp` (`buildPromptContentBlocks` in `host.js`) prepends `pendingInstructions` as a leading `{ type: "text", text: "<system_instructions>..." }` block ahead of the user's turn-1 prompt, even when the ACP agent advertises `_meta.antigravity.systemPrompt.append: true`. `agy acp` concatenates the text blocks into `<system_instructions>...</system_instructions>/swarm ...`, so leading `/swarm` is not parsed as a slash command on turn 1. Separately, before a session starts, BB has no ACP `available_commands_update`, so custom ACP agents show no native slash commands in the New-thread `/` menu unless `nativeSkillRoots` is configured (and BB's skill scanner does not filter `disable-slash-command: true`).
- Workaround: Configure `nativeSkillRoots` on `acp-antigravity` pointing to [agy-swarm/skills](../agy-swarm/skills/swarm/SKILL.md) so `/swarm` appears in the New-thread composer, and inject an Antigravity-scoped instruction in [agy-swarm/server.ts](../agy-swarm/server.ts) telling the model to treat turn-1 `/swarm` after `</system_instructions>` as an explicit `/swarm` invocation.
- Ask: Pass system instructions via the agent's advertised system-prompt extension when supported (instead of prepending a text block to turn 1), cache ACP `available_commands_update` per provider for the New-thread composer, and honour `disable-slash-command: true` when scanning `nativeSkillRoots`.
- Status: open
- Category: provider
- Evidence: `provider-acp/dist/host.js` (`buildPromptContentBlocks`), live `agy 1.5.15 acp` `initialize` (`_meta.antigravity.systemPrompt.append: true`) and turn-1 transcript inspection.

### Incremental Markdown streaming splits inside open `<details>` blocks

- Found: 2026-12-04, markdown-details, BB 0.50.1
- Wanted: Native `<details><summary>` disclosures with GitHub-style blank lines (required by CommonMark for nested Markdown lists and fenced code) stream cleanly without mid-block splits or open-state resets.
- Gap: `ConversationMessageContent` splits streaming assistant replies across blank-line boundaries into two sibling `MarkdownPreview` blocks (`settled` and `tail`). When a `<details>` block contains a blank line after `</summary>`, the incremental splitter can split across that blank line mid-stream, temporarily leaking unclosed body content until the turn finishes and resets native `open` state across the settled hand-off.
- Workaround: [Markdown Details](../markdown-details/details.ts) keys open state monotonically across `[data-timeline-row-id]` (spanning both previews) and restores explicit user toggles on merge and virtualised remount; final settled Markdown heals once streaming finishes.
- Ask: Track open HTML `<details>` tags in the incremental block splitter so a `<details>` block settles atomically only after its matching `</details>` arrives (or stays in the live tail until closed).
- Status: open
- Category: app-bug
- Evidence: Installed BB 0.50.1 `thread-detail-BHTBAR-8.js` (`incrementalBlocks` splitter) and [Markdown Details](../markdown-details/details.test.ts).

### BB Desktop native clipboard IPC throws on HTML writes and SDK lacks custom MIME types

- Found: 2026-12-30, draft-cards, BB Desktop 0.52.1
- Wanted: Copy rich Slack drafts with `experimental_copyToClipboard` so pasting into Slack Desktop preserves bold, italic, links, lists and blockquotes cleanly.
- Gap: Two related clipboard gaps. First, BB Desktop's main-process IPC handler (`registerDesktopClipboardIpc` in `app.asar`) imports a non-existent `ClipboardItem` from `"electron"` and calls `clipboard.write([new ClipboardItem({ "text/plain": text, "text/html": html })])` instead of Electron's `clipboard.write({ text, html })`, so every native HTML clipboard write throws and falls through to browser fallbacks. Second, `experimental_copyToClipboard` accepts only `{ text, html, imageUrl }` and cannot write bare custom MIME types such as `slack/texty` (Quill Delta JSON packed into `org.chromium.web-custom-data`), which Slack's compose box reads for native rich-text pastes.
- Workaround: [clipboard.ts](../draft-cards/src/clipboard.ts) uses a synchronous `document.execCommand("copy")` capture listener when `payload.custom` is set to write `slack/texty`, `text/html` and standard Markdown `text/plain` in one event, falling back to `experimental_copyToClipboard` when `execCommand` is unavailable.
- Ask: Fix `registerDesktopClipboardIpc` to call `electron.clipboard.write({ text, html })`, and support an optional `custom?: Record<string, string>` MIME map on `ExperimentalClipboardContent` (writing `org.chromium.web-custom-data` via Chromium Pickle or Electron buffer when present).
- Status: open
- Category: app-bug
- Evidence: Installed BB Desktop 0.52.1 `app.asar` (`registerDesktopClipboardIpc`), [clipboard.ts](../draft-cards/src/clipboard.ts), [clipboard.test.ts](../draft-cards/src/clipboard.test.ts).

### Selection-menu message actions have no success confirmation feedback

- Found: 2026-12-30, draft-cards, BB 0.52.1
- Wanted: Give brief visual confirmation when a user triggers a copy action from `messageAction.experimental_selectionItem`.
- Gap: `ExperimentalMessageActionRunInput.confirm()` is explicitly documented as a no-op when invoked from a menu, and BB exposes no success toast helper alongside `experimental_showErrorToast`.
- Workaround: [app.tsx](../draft-cards/app.tsx) stays silent on success and surfaces `experimental_showErrorToast` only when copy fails.
- Ask: Either honour `confirm()` with a brief toast for menu/selection invocations or export a matching `experimental_showToast` helper for plugin actions.
- Status: open
- Category: sdk-gap
- Evidence: `@get-bb/plugin-sdk` `ExperimentalMessageActionRunInput.confirm` JSDoc and [SelectionAction.test.tsx](../draft-cards/ui/SelectionAction.test.tsx).

### Embedded HTML sanitizer strips `file://` links inside `<details>` and HTML blocks

- Found: 2026-12-31, installed BB 0.52.0 web and 0.52.1 desktop frontend
- Wanted: Open local file Markdown links written with `file:///abs/path` when they appear inside `<details>...</details>` disclosures or other Markdown blocks containing raw HTML.
- Gap: Blocks with raw HTML (and non-incremental documents containing `<`) route through `markdown-html` (`rehype-raw` + `rehype-sanitize` `Na`) before `react-markdown`'s `urlTransform`. `Ma.protocols.href` omits `'file'`, and `Na`'s application-URL helper `QY()` explicitly blocks `'file'` via `lde`. `rehype-sanitize` therefore strips `href` from every `file://` anchor, leaving `Ij` to render an unclickable `<span>label</span>` with no recovery possible in the DOM. Raw absolute destinations (`[label](/abs/path)`) survive sanitisation and are later normalised to `file://`.
- Workaround: [Global BB instructions](../../../.bb/AGENTS.md) mandate raw absolute destinations (`[label](/abs/path#L10-L20)`) and explicitly forbid `file://` links in chat replies, overriding provider defaults that emit `file://`.
- Ask: Allow `'file'` in `Ma.protocols.href` for trusted local-file routing, or run local-file destination normalisation before `rehype-sanitize` so `file://` links survive inside `<details>` and HTML blocks just as raw `/abs/path` links already do.
- Status: open
- Category: app-bug
- Evidence: Installed BB 0.52.0 `markdown-html-*.js` (`Ma.protocols.href`, `Na`), `index-*.js` (`QY`, `lde`), and BB 0.52.1 desktop `markdown-html-*.js`.

### Inline-code file autolinker creates nested anchors inside HTTPS Markdown links

- Found: 2026-12-31, installed BB 0.52.0 web and 0.52.1 desktop frontend
- Wanted: Render an HTTPS Markdown link whose label is inline code naming a file (such as `` [`package.json`](https://example.com/repo/blob/main/package.json) ``) as a single external link.
- Gap: For `local-file` links, `Ij` wraps children through `Fj`, which turns the inner `<code>` child into a React Fragment so `typeof children === 'string'` is false inside `Bj` and inline-code file autolinking is skipped. For external `https://` links, `Ij` skips `Fj`, so `Bj` receives a plain string child without checking whether it is already inside an `<a>`. When that filename exists in the workspace root (`pathsExist === true`), `Vj` emits an invalid nested `<a href="file://...">` inside the outer `<a href="https://...">`. Because the local-file click handler calls `preventDefault()` without `stopPropagation()`, clicking fires both handlers and opens both the local file preview and the external URL.
- Workaround: [Global BB instructions](../../../.bb/AGENTS.md) instruct agents to use plain link labels without inner backticks.
- Ask: Track link-ancestor state (for example via React context or mdast ancestry) and skip inline-code file autolinking in `Bj` whenever inside an `<a>`.
- Status: open
- Category: app-bug
- Evidence: Installed BB 0.52.0 `thread-detail-*.js` (`Ij`, `Fj`, `Bj`, `Mj`, `Vj`) and BB 0.52.1 desktop `thread-detail-*.js`.
