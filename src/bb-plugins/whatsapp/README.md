# WhatsApp

Grant a BB thread Touch ID-scoped read or draft access to selected WhatsApp chats through local `wa-gateway`.

Every thread starts with WhatsApp **Off**. Agents never see phone numbers, WhatsApp JIDs, or `whatsapp://` links, and no send tool exists.

## Architecture

```mermaid
flowchart LR
  UI["BB UI (chip, popover, draft card)"] -->|Admin RPCs| Server["whatsapp plugin server"]
  Server -->|Touch ID /admin/*| Gateway["wa-gateway (127.0.0.1:47829)"]
  Server -->|Secret vault tokens| Vault["BB secret setting (0600)"]
  Agent["BB Thread Agent"] -->|Opaque handles /v1/*| Server
  Server -->|Bearer wa_cap_...| Gateway
```

## Use

1. Start local `wa-gateway` on loopback (`http://127.0.0.1:47829`).
2. Click the WhatsApp chip in the thread header or new-thread composer, or press `⌥M`.
3. Click **Unlock chats (Touch ID)** to load your chat directory.
4. Select one or more chats, choose **Read-only** (default) or **Draft-only**, set the history window (`7d`, `30d`, `90d`) and media option, then click **Grant (Touch ID)**.
5. On a new thread, the pending grant binds atomically when you send the first message.
6. Click **Revoke** at any time to revoke the grant immediately and delete its token.

## Drafts

On a **Draft-only** grant, the agent can create or revise drafts via `whatsapp_draft_read` and `whatsapp_draft_write`.

- After saving a draft, the agent emits `::whatsapp-draft{id="<draftId>"}` on its own line.
- Review or edit the text inline or in the **WhatsApp drafts** side panel.
- Click **Copy** to copy the text, or **Open in WhatsApp** to hand off to WhatsApp locally through `wa-gateway` (`dm_prefill` for DMs, `group_picker` for groups). You always send in WhatsApp yourself.

## Security & privacy invariants

- **Fail closed**: threads default to Off with zero WhatsApp tools exposed.
- **Monotonic attenuation**: subthreads, forks, and workflow workers never inherit a parent thread's WhatsApp grant.
- **No mutating CLI**: agents cannot grant, widen, or open drafts from the shell.
- **Secret token isolation**: `wa_cap_...` capability tokens live only in BB's `secret: true` `vault` setting, never in KV, thread metadata, or browser RPC payloads.
- **Loopback only**: `gatewayUrl` accepts only `http://` on `127.0.0.1`, `localhost`, or `[::1]` without embedded credentials.
- **Opaque handles**: agent tools return only per-grant `chat_<n>` and `sender_<hex>` handles.

## Development

```bash
pnpm --dir whatsapp typecheck
pnpm --dir whatsapp test
pnpm --dir whatsapp build
```
