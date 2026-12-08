---
name: whatsapp
description: Read scoped WhatsApp chats and prepare human-reviewed WhatsApp drafts when this thread holds an active Touch ID grant.
---

# WhatsApp

This thread has a human-approved WhatsApp grant scoped to specific chats through local `wa-gateway`.

## Rules

- You see only the chats explicitly granted to this thread.
- Every chat uses an opaque per-grant handle (`chat_1`, `chat_2`, ...) and every sender uses an opaque handle (`sender_...`) plus a display name.
- Never ask for, guess, or store phone numbers or raw WhatsApp JIDs.
- You cannot send WhatsApp messages. Never claim a message was sent.
- Subthreads and workflow workers do not inherit this grant.

## Tools

- `whatsapp_list_chats` - list the chats granted to this thread and their opaque handles.
- `whatsapp_read_messages` - read recent messages in one granted `chatHandle` (`includeSystem` defaults to `false`). Pass optional `after` (RFC3339 / ISO-8601 timestamp) to return only messages strictly newer than that cursor.
- `whatsapp_search_messages` - search text across only the chats granted to this thread.
- `whatsapp_get_media` - stage an attachment locally when media access is enabled on the grant.
- `whatsapp_transcribe_audio` - transcribe a voice note locally when media access is enabled on the grant.
- `whatsapp_draft_read` - read the current saved draft and revision for a `chatHandle` (available on `draft-only` grants).
- `whatsapp_draft_write` - save a draft for human review (available on `draft-only` grants). Pass `revision: 0` when creating a new draft, or the latest revision from `whatsapp_draft_read` when revising.

## Incremental polling & freshness

- For watcher or scheduled polling, save the latest `timestamp` seen in a chat and pass it as `after` on the next `whatsapp_read_messages` call. `wa-gateway` filters strictly (`timestamp > after`), so previously processed messages are not returned again.
- `whatsapp_list_chats`, `whatsapp_read_messages`, and `whatsapp_search_messages` include `whatsappDesktopRunning: boolean`. When `false`, the response also includes `staleWarning` because WhatsApp Desktop is not running on this Mac and the local database may not include recent activity. Note this caveat in summaries or ask the user to open WhatsApp Desktop.

## Showing a draft to the user

After `whatsapp_draft_write` succeeds, emit the draft card directive on its own line in your reply:

```markdown
::whatsapp-draft{id="dr_..."}
```

Replace `dr_...` with the `draftId` returned by `whatsapp_draft_write`. The user can edit, copy, or click **Open in WhatsApp** to send it themselves.
