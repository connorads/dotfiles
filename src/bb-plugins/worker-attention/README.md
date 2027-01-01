# Worker Attention

Choose separate in-app notification and sound policies in **Worker Attention** settings.
Select a notification to open its thread. Use the close button or press Escape inside the notification to dismiss it.
Notifications stay for 6.5 seconds and wait while hovered or focused.
Questions, approvals and errors queue behind urgent notices. A label such as **1 more** shows how many are waiting.
Notices are transient. The Workflow Timers capsule, when installed, keeps pending approvals visible.

| Policy | Delivery |
| --- | --- |
| Always | Regardless of focus |
| Focused | Visible and focused |
| Blurred | Hidden or unfocused |
| Off | Disable this channel |

In-app notifications default to **Always**. Sounds default to **Blurred**.
A focused window skips notices for its open thread.
Enable **Show worker completion notices** to include individual worker completions.
BB's own notifications and hidden-worker escalation operate independently, even with both policies set to **Off**.

Windows sharing a browser origin use Web Locks to play each cue once.
With **Blurred**, a focused BB window silences the other windows.
Browsers without Web Locks apply the sound policy per window.

```mermaid
flowchart LR
  Events[BB thread events] --> Cue[Semantic cue]
  Cue --> Visual[Visual policy]
  Cue --> Audio[Audio policy]
  Events --> Escalation[Hidden worker escalation]
```

| Event | Cue |
| --- | --- |
| Thread finishes | Done |
| Child or worker finishes | SubagentDone |
| Question or Pi prompt | Question |
| Approval request | Permission |
| Thread fails | Error |

Sounds use short synthesised tones. Click or press a key in the window first to enable browser audio.
Completion bursts share one sound. Questions, permissions and errors take priority.
Unavailable audio leaves visual delivery active.

## Hidden worker escalation

BB spawns workflow workers as hidden threads with a lifecycle owner and no parent. Their approval prompts reach nobody: push notifications skip hidden threads, the child-needs-attention notice needs a parent, and the run keeps showing "running". See [Workflow worker approvals reach nobody](../docs/sdk-frictions.md#workflow-worker-approvals-reach-nobody).

On `interaction.pending`, the plugin handles approvals and `provider-pi/extension-ui` prompts on hidden threads with `originPluginId` set to `workflows` and a lifecycle owner.

1. It sends a push notification with the worker name and command or prompt title. The notification links to the worker thread.
2. It sends the same details to the owner thread so the coordinating agent can direct you to the prompt.

It never approves or denies anything. Visible threads receive no extra push or owner message.

## Develop

```sh
pnpm test
pnpm typecheck
pnpm build
```

[Attention rules](src/attention.ts) select cues, route by focus and schedule tones.
[Escalation rules](src/decide.ts) identify hidden workers that need an owner message and push.
