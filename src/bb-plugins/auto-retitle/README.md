# Auto Retitle

Regenerates a fork's title once, after its first user turn, if you have not renamed it.

Forks inherit their source's title as `(1) ...`, which says nothing about the new direction. Normal threads keep the title BB writes from the first prompt. To replace one, run Regenerate title or `bb thread regenerate-title <id>`.

On `thread.created`, the plugin records the inherited title of each visible fork whose title has BB's numbered `(N) ...` prefix, skipping hidden forks, side chats, untitled forks (which BB already titles), and explicit custom titles. On `thread.idle`, it checks that the latest `client/turn/requested` event is a user turn (ignoring retries, agent messages, agent-only fork seeds and `[BB workflow finished` notices). If `thread.title` still matches the inherited title, it calls `threads.experimental_regenerateTitle`. Either way it then forgets the thread.

## Develop

```sh
pnpm test
pnpm typecheck
pnpm build
```

Decision logic lives in [src/decide.ts](src/decide.ts); [server.ts](server.ts) wires BB lifecycle events and `bb.storage.kv`.
