# Composer Keys

Terminal-style keys for BB's text fields, and quick ways back to earlier prompts.

| Key in the composer | Does |
| --- | --- |
| Shift+Up, caret at the very start | Search prompt history |
| Alt+J | Outline this thread's prompts |
| Alt+X | Stash the draft |
| Alt+Shift+S | Open stashed prompts |

The composer + menu offers all four without a keyboard. BB's keyboard settings can
rebind Alt+J, Alt+X and Alt+Shift+S, and can give history another key.

| Field | Enter | Alt+Enter | Shift+Enter | Cmd+Enter |
| --- | --- | --- | --- | --- |
| Composer | Send (BB) | Newline | Newline (BB) | BB default |
| Question "Other" answer | Submit | Newline | Newline (BB) | Submit (BB) |

Escape in the composer clicks **Stop run** while an agent runs, then keeps
focus in the composer. With no run and an empty composer, Escape twice within
500 ms opens the rewind picker. BB's other Escape uses (mention menu, voice input) take precedence.

## Rewind picker

The composer + menu offers Rewind. Select a message to edit it. Buttons offer
Fork, Rewind, Back and Close without a keyboard.

```text
Esc Esc -> list of your messages -> Enter -> edit -> Enter -> thread rewinds
                                 -> f     -> fork from before it, opens it
```

| Key | List | Edit |
| --- | --- | --- |
| ↑↓ or j/k | Move | - |
| Home/End | First/last message | - |
| Enter | Edit the selected message | Rewind with the edited text |
| Alt/Shift+Enter | - | Newline |
| f | Fork from just before it | - |
| Esc | Close | Back to the list |
| Q | Close | Type Q |

If the list fails to load, Enter or **Try again** reloads it. While a rewind
or fork is pending the picker stays open, with Escape, Close and the backdrop
ignored, because the action still lands after a close. If a fork is created
but fails to open, forking the same message again opens that fork rather than
creating a second one.

Rewinding calls `threads.editMessage`. BB removes the selected turn and every
later turn, then runs the edited text. Workspace files stay as they are. The
anchor is the event sequence of the prompt's `client/turn/requested` event.
Edited text keeps every mention whose text you left alone, and the edit view
lists them. Changing the text of a mention drops that mention, and typing it
again does not bring it back. Attachments stay. BB resolves plugin mentions
again on each edit, so the plugin sends only what you can see.

## Prompt history

Shift+Up opens a search over every prompt you sent, in any thread, newest first.
With the caret anywhere else, Shift+Up still selects text.

The active prompt covers the editor while you browse. The editor keeps its height,
so the list does not jump. Your draft stays untouched underneath until you keep a
prompt, so a reload does not lose it. On a phone the list fills a drawer, so there
is no preview.

| Key | Does |
| --- | --- |
| ↑↓, PageUp/PageDown | Preview another prompt |
| Enter, or a click back into the editor | Keep the previewed prompt |
| Send, which BB disables while your own draft is empty | Keep the previewed prompt and send it |
| Esc, or a click outside the composer | Go back to your draft |

Kept prompts replace the draft's text and bring their mentions and attachments.
Files already attached stay. If your draft changed while the list was open, it stays
as it is. If both prompts attach different files with the same path, neither changes
until you remove one. Moving down past the last prompt loads older ones.

## Prompt outline

Alt+J lists the prompts in the current thread, newest first, with their age.
Search shows the text around each match. Enter scrolls the timeline to that
prompt. The outline never changes the draft or the thread.

## Stash

Alt+X sets the draft aside, with its mentions and attachments, and clears the
composer. It works in every composer, including the one that edits a sent message.
The stash is shared by every thread and window, and survives restarts.

Alt+Shift+S opens it. Enter moves the prompt into this composer, below any
current draft. Ctrl+D or **Delete** twice on the same row deletes it. The stash
holds 100 prompts and refuses more rather than dropping old ones.

Taking a prompt reserves it for 15 seconds, and it leaves the stash only once the
composer has it. If two windows take the same prompt, only one gets it. If the
connection drops, the prompt is still in the stash.

Alt+S is left alone because `skill-loader` defaults to it. BB unbinds both commands
when two plugins choose the same default.

## Prompts refused by a usage limit

When a rate, quota or spend limit refuses a prompt, the prompt returns to the
composer. The thread is not rewound. This covers failures up to 60 seconds old,
so it also works when you open the thread just afterwards.

BB's Provider Retry plugin may retry the prompt itself. Composer Keys waits for its
decision on that request, for up to a minute after the failure. With Provider Retry
turned off, the prompt returns at once.

The prompt does not return when:

- the composer already has a draft
- BB will retry it, or has queued a retry
- the failure cannot be tied to that prompt
- the turn had already started work, such as running a command
- an agent or plugin sent it

Each failure is handled once, so a prompt you clear stays cleared.

BB hardcodes these handlers and has no setting for them. A capture-phase
`keydown` listener stops the original key and re-dispatches the key BB already
handles: Shift+Enter in the composer, Cmd+Enter in the question box.
BB's composer answers an unclaimed Escape by blurring itself, so the plugin
acts only when the composer lost focus to that Escape. The second Escape of a
pair lands on `<body>`, because the first one blurred the composer. Question
newlines use `insertText`, so undo still works.

BB has no hook for a composer preview or for Shift+Up at the start of a draft.
The plugin finds the composer through `[data-promptbox-shell]`. It draws the preview
in the box around `[data-promptbox-editor-scroll]`, and finds Send through
`[data-promptbox-submit-group]` and `[data-promptbox-submit-action]`.

The selectors depend on BB's markup: `[data-promptbox]` with a
`contenteditable` editor, the `Stop run` and `Edit message` button labels, and the
`Type your own answer…` placeholder. If a BB
update breaks a key, check those markers first.

Run `pnpm test`, `pnpm typecheck`, and `pnpm build` from this directory.
