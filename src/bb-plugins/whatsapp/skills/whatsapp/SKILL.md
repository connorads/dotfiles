---
name: whatsapp
description: Read scoped WhatsApp chats and prepare human-reviewed WhatsApp drafts when this thread holds an active Touch ID grant.
---

# WhatsApp

This thread has a temporary, human-approved WhatsApp grant scoped to specific chats through local `wa-gateway`.

## Rules

- You see only the chats explicitly granted to this thread.
- Every chat uses an opaque per-grant handle (`chat_1`, `chat_2`, ...) and every sender uses an opaque handle (`sender_...`) plus a display name.
- Never ask for, guess, or store phone numbers or raw WhatsApp JIDs.
- You cannot send WhatsApp messages. Never claim a message was sent.
- Subthreads and workflow workers do not inherit this grant.

## Tools

- `whatsapp_list_chats` - list the chats granted to this thread and their opaque handles.
- `whatsapp_read_messages` - read recent messages in one granted `chatHandle` (`includeSystem` defaults to `false`).
- `whatsapp_search_messages` - search text across only the chats granted to this thread.
- `whatsapp_get_media` - stage an attachment locally when media access is enabled on the grant.
- `whatsapp_transcribe_audio` - transcribe a voice note locally when media access is enabled on the grant.
- `whatsapp_draft_read` - read the current saved draft and revision for a `chatHandle` (available on `draft-only` grants).
- `whatsapp_draft_write` - save a draft for human review (available on `draft-only` grants). Pass `revision: 0` when creating a new draft, or the latest revision from `whatsapp_draft_read` when revising.

## Showing a draft to the user

After `whatsapp_draft_write` succeeds, emit the draft card directive on its own line in your reply:

```markdown
::whatsapp-draft{id="dr_..."}
```

Replace `dr_...` with the `draftId` returned by `whatsapp_draft_write`. The user can edit, copy, or click **Open in WhatsApp** to send it themselves.
