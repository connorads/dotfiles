# Worker Attention

Alerts you when a hidden workflow worker is waiting for tool approval or Pi extension input.

BB spawns workflow workers as hidden threads with a lifecycle owner and no parent. Their approval prompts reach nobody: push notifications skip hidden threads, the child-needs-attention notice needs a parent, and the run keeps showing "running". See [Workflow worker approvals reach nobody](../docs/sdk-frictions.md#workflow-worker-approvals-reach-nobody).

On `interaction.pending`, the plugin handles approvals and `provider-pi/extension-ui` prompts on hidden threads with `originPluginId` set to `workflows` and a lifecycle owner.

1. It sends a push notification with the worker name and command or prompt title. The notification links to the worker thread.
2. It sends the same details to the owner thread so the coordinating agent can direct you to the prompt.

It never approves or denies anything. Visible threads are left to BB's own notifications.

## Develop

```sh
pnpm test        # decision rules in src/decide.ts
pnpm typecheck
pnpm build
```

The decision is a pure function in [src/decide.ts](src/decide.ts); [server.ts](server.ts) only wires the event to the two sends.
