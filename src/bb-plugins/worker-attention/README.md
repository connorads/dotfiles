# Worker Attention

Worker Attention alerts you to approvals, questions, other requests and failures.
BB handles visible thread completions.

| Event | In-app label | Sound cue |
| --- | --- | --- |
| Native, connector, Executor or Codex approval | Approval needed | Permission |
| Question, Pi prompt or Executor form | Input requested | Question |
| Secret or unknown request | Action needed | Request |
| Thread failure | Thread failed | Error |
| Hidden worker completion | Worker finished | SubagentDone |

Select a notice to open its thread. Close it with the dismiss button or press Escape inside it.
Notices last 6.5 seconds and stay open while hovered or focused.
A count shows how many urgent notices are waiting.
Worker Attention checks pending requests on thread changes and reconnection.
It removes answered or interrupted requests from the screen and queue.

## Settings

Choose separate policies for in-app notifications and sounds.

| Policy | Delivery |
| --- | --- |
| Always | Regardless of focus |
| Focused | Visible and focused |
| Blurred | Hidden or unfocused |
| Off | Disable this channel |

In-app notifications default to **Always**. A focused window skips notices for its open thread.
Enable **Show worker completion notices** to include hidden worker completions.

Sounds default to **Blurred**. Click or press a key first to enable browser audio.
Completion bursts share one sound. Requests and errors take priority.
Windows sharing a browser origin use Web Locks to play each request once.
With **Blurred**, a focused BB window silences the other windows.
Browsers without Web Locks apply the sound policy per window.

## Hidden workflow workers

[BB skips automatic notifications for hidden workers](../docs/sdk-frictions.md#workflow-worker-approvals-reach-nobody).
Every pending request on a hidden workflow worker with a lifecycle owner triggers two independent alerts.
Both run even with notices and sounds set to **Off**.

```mermaid
flowchart LR
  Request[Pending request] --> Push[Push linking to worker]
  Request --> Owner[Message to owner thread]
  Push --> Check[Check delivery channels]
```

The plugin logs a warning if no channel receives the push or a browser or desktop broadcast has no mobile subscriptions.
A broadcast does not confirm that anyone saw it. Check registered devices with `bb push-notifications status`.
Worker Attention never answers a request.

## Develop

```sh
pnpm test
pnpm typecheck
pnpm build
```

Keep [request classification](src/request-kind.ts) identical to [Workflow Timers](../workflow-timers/request-kind.ts).
BB bundles each plugin's server from its own directory.
