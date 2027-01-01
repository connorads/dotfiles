# Workflow Timers

Track active workflows, workers, pending approvals, questions and failures from the composer.
The sidebar marks workflow origins and inline timers show worker activity.

## Activity capsule

Open the capsule above a thread or new-thread composer, or run **Open orchestration tree** from the command palette.
The capsule reserves 34px, or 46px on phones and touch screens. Counts rise immediately and fall after one second while busy or 350ms when idle.
Approvals, questions, failures and stalls update immediately. Narrow panes shed the workflow and running counts first.
Screen readers hear each rise in waiting, failed or stalled work once.

The running count covers every workflow and excludes quiet and blocked workers. A quiet count shows only when the capsule would otherwise disappear.
The capsule counts a failed run once. The tree counts each failed row.
The tree counts a worker once per activity state, even when it needs multiple approvals. The detail pane gives the number of requests.
Waiting and failed top-level rows come first. The tree opens on the first branch waiting for a decision.
Healthy running rows show a green dot and no status text. Orange marks approvals and questions.
A solid red dot marks a failure. An open red ring marks a stalled worker, which is still running.
The row for the thread on screen reads **current**.
Quiet workers stay neutral. Quiet and stalled rows show the time since their last event. The right column shows the run time.
Fold a branch to see how many rows below it need attention. The branch keeps its own dot and status.
The detail pane lists each worker needing attention below the selected row, most urgent first. Select one to expand the route to it.
Select **Review approval** or **Answer question** to open the worker named above the button.
The second button names its own destination, such as **Open workflow** or **Open worker**.
On narrow windows the detail pane shrinks to a summary with its actions. Select **Details** to cover the list with the rest.
A child composer shows its known parent and previous or next sibling where available.
The pager counts siblings under that parent.

| Key | Action |
| --- | --- |
| Down on the capsule | Open the tree |
| j / k or Down / Up | Move between rows |
| Left / Right | Fold or expand, then move to the parent or first child |
| Tab / Shift+Tab | Move between controls and the failure output |
| [ / ] | Cycle All, Workflows and Attention backwards or forwards |
| ! | Toggle Attention, including workers below folded branches |
| / | Filter by title, kind or status |
| r | Reveal a worker needing attention below the selected branch |
| Enter | Open the selected thread when available |
| f | Fix in thread on a failed row |
| Escape | Close and return focus |

Open **Attention** to list all activity that needs you, even under folded branches.
When it holds more than one kind, select a count such as **1 stalled** to show only that kind. Select it again to show the rest.
Typed filters search titles, kinds and statuses, and can narrow a selected count.
If a refresh removes the selected row, move to a new row before opening a thread or preparing a fix.

**Fix in thread** appends a repair request and quoted failure output to the composer that opened the tree.
It preserves the existing draft and never submits it.
When opened from the palette, without the originating composer or while that composer is sending,
**Copy repair prompt** replaces it and reports the result.
Script automations may have no thread to open.

## Coverage

Visible windows refresh every five seconds while the tree is open or work is active.
When idle with the tree closed, they refresh every 30 seconds. Hidden windows pause.
Windows share a four-second server snapshot. Pending interactions and changes to active origins trigger refreshes.

```mermaid
flowchart LR
  Runs[Workflow views] --> Activity[Activity snapshot]
  Events[Thread events and interactions] --> Activity
  Scripts[Automation failures] --> Activity
  Activity --> Capsule[Composer capsule]
  Activity --> Tree[Orchestration tree]
```

- The sidebar tracker starts with up to 40 visible threads and 40 workflow workers. Active views supply individual calls.
- The snapshot scans all unarchived threads for active children and pending interactions, including hidden workflow and Code Mode workers.
- Native helpers belong to their parent thread. Workflow calls belong to their run.
- A thread waiting to start has no running clock. Only threads flagged for interaction trigger a request lookup.
- Workflow failures include runs seen ending and the selected thread's latest run for one hour. Reloading clears the in-memory history.
- Enabled automations show their latest failure for up to one hour or until the next run. Matching output supplements the error summary.
- Live clocks pause offscreen. Status changes settle for 250ms and display for at least 500ms. Approvals, questions and failures bypass the delay.

[ActivityPreview](preview.tsx) renders the same capsule and dialog with synthetic data.
It starts open. Pass `initialOpen={false}` to start at the composer.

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
