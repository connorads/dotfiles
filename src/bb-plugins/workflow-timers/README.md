# Workflow Timers

Show how long each running workflow agent has been working, how long since it
last did anything, and mark origin threads with a running workflow glyph in the
sidebar on stock BB. The stock inline workflow preview shows durations only for
finished agents, and stock BB's sidebar activity counter omits plugin-owned
workflow runs (`get-bb/bb#3321`).

## Inline worker timers

Each running row gets a live elapsed timer in the slot where the finished
duration appears. When the worker thread records no event for two minutes, an
amber `quiet Nm` label appears before the timer. It turns red at ten minutes.
If the worker's events cannot be read, a muted `quiet ?` stands in until a read succeeds.
Open **Timing details** below a running row for its exact start and latest event times.
The disclosure supports touch and keyboard. Hovering the timer shows the same times.
A long silent command, such as a test suite, also reads as quiet.

```mermaid
flowchart LR
  View[workflowRunView RPC] --> Bridge[React overlay bridge]
  Events[Worker thread events] --> Bridge
  Bridge --> Script[Content script]
  Rows[Rendered preview rows] --> Script
  Script --> Timer[Live timer and quiet label]
  Srv[Server tracker + workflowActiveRuns RPC] -->|RPC & realtime| Bridge
  Bridge --> RowStore[Active-thread store]
  RowStore --> Script
  Script -->|experimental_setThreadRowStatus| Sidebar[Sidebar workflow glyph]
```

## Sidebar workflow status

The server listens for thread lifecycle events and checks the Workflows
plugin's `workflowActiveRuns` RPC for each affected origin thread. While any
origin thread has an active run, a 5-second safety-net poll reconciles those
active threads so stopped or script-only runs always clear. The server exposes
the current set through the `activeWorkflowThreads` RPC and pushes changes over
the `active-workflow-threads` realtime channel.

The content script calls `ctx.experimental_setThreadRowStatus(threadId, { icon: 'Workflow', label: 'Workflow running', tone: 'running' })` for each active origin thread and clears it when the run ends. On older BB clients without `experimental_setThreadRowStatus`, the sidebar indicator degrades to a no-op.

## Inline timer details

The bridge reads each run's calls through the Workflows plugin's
`workflowRunView` RPC. That view has no live activity time. The call's stored
activity time changes only when the call starts, retries or finishes. The bridge
therefore reads the latest event on the worker's child thread instead. Both
refresh every five seconds; the timer ticks every second. A read that has not
settled after 15 seconds counts as failed and is retried at the next refresh.
A failed read keeps the last good value.

Rows carry no call IDs. The content script joins a row to its call by label and
omits rows whose label repeats in the run. It decorates only the inline chat
preview, `section[aria-label="Workflow"][title]`, and copies the native
duration span's classes. These are BB internals. Markup changes can break
decoration after a BB update. A native duration replaces the timer once the
preview reports the call finished.

Disabling the plugin removes its timers, observers, intervals and pending
requests. It modifies no BB application files or workflow data.

Build, test, install and reload through the [workspace guide](../README.md).
The shared [DOM decoration guide](../docs/dom-decorations.md) describes the method.
