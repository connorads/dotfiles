# Auto Retitle

Regenerates a thread's title once after the third user turn if you have not renamed it.

BB writes a thread's initial title from the first prompt and never regenerates it on its own. Conversations that drift - and forks that inherit `(1) ...` titles - keep stale names until you run Regenerate title by hand.

On `thread.created`, the plugin tracks visible user-started threads and visible forks (skipping hidden workers, side chats, plugin-spawned automations and explicitly titled spawns). On `thread.idle`, it counts user turns from `client/turn/requested` events (ignoring retries, agent messages, agent-only fork seeds and `[BB workflow finished` notices). After the third user turn finishes, if `thread.title` still matches the initial title recorded after turn 1 (or at fork creation), it calls `threads.experimental_regenerateTitle` once and stops touching the thread.

## Develop

```sh
pnpm test
pnpm typecheck
pnpm build
```

Decision logic lives in [src/decide.ts](src/decide.ts); [server.ts](server.ts) wires BB lifecycle events and `bb.storage.kv`.
