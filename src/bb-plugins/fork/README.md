# Fork

Fork a thread with its whole conversation. Side chat takes only quoted text; a
fork clones the provider session.

| Surface | Action | Result |
| --- | --- | --- |
| `Alt+B` | Open the fork menu for the focused thread | Pick a key below |
| Message footer **Fork from here** | Open the fork menu at that message | Hidden on providers without fork support; omitted from text-highlight toolbar |
| Side panel **+** → **Fork** | Fork this thread into a new panel tab | Like side chat |
| Thread menu **Fork** | Fork in new chat, Fork in side panel | As named |

```text
⏎      Fork in new chat: the focused pane shows the fork; the original stays in the sidebar
s      Fork in side panel: stay here; the fork opens in this thread's side panel
m      Model and effort (optional, before ⏎ or s)
```

Escape steps back from model or effort selection, then closes the menu. Tab
moves between rows. Rebind `Alt+B` in Settings → Keyboard (`plugin:fork/menu`).

Side panel opens the fork as a tab in the focused thread's side panel, like
side chat. Unlike a side chat, the fork is a full thread and stays in the
sidebar. Where BB has no side panel, a notice says the fork is in the sidebar.

A model choice is set on the fork before it opens, so the first turn uses it.
An assistant message keeps its turn in the fork. A user message branches before
it, like editing that prompt.

Commands get no SDK client, and BB only logs their errors. An app overlay lends
them its `useSdk()` client, hosts the menu, and shows progress and failures.
The message footer **Fork from here** button uses
`experimental_messageMetadata` (`placement: "actionRow"`) so it stays out of
BB's text-highlight toolbar, hides on providers whose `supportsFork` capability
is false, and resolves the message's `sourceSeqEnd` from `threads.timeline` on
click. The menu uses the shared [Chip](../chip/README.md) popover.
One fork runs at a time, so a repeated key press does not fork twice.

Run `pnpm test`, `pnpm typecheck`, and `pnpm build` from this directory.

## Split chat keyboard scrolling

Click conversation text or Tab into a numbered **Conversation** region. PageUp,
PageDown and arrow keys then scroll that chat. A keyboard focus outline marks
its viewport. Composer keys retain their editing behaviour.

A content script adds a named tab stop to stock split chat viewports under
`[data-split-pane-id][data-focused]` and `[data-thread-window]`. It preserves
native accessibility attributes and removes its additions on disposal or when a
viewport leaves the split. Side panel forks render in a plugin `ThreadChat`,
which this workaround leaves unchanged.

The selectors depend on observed BB markup. Unknown layouts receive no decoration.
The scrollbar stays visible while the conversation is hovered or contains focus.
Outside those states, stock BB controls its fade.
