# Run in Terminal

Paste commands from chat into the thread's terminal, or quote terminal output in a chat draft.

## Terminal to chat

Select terminal text, then choose a format in the top-right corner.
The shortcuts are registered as BB commands and apply while terminal text is selected.

| Format | Button | Shortcut |
| --- | --- | --- |
| Fenced code block | Quote | Ctrl+Shift+Y |
| Plain text | Plain text or Alt-click Quote | Ctrl+Alt+Shift+Y |

Both actions append to the draft without submitting it.
The plugin uses only the source thread's mounted composer. If unavailable, it copies the quote and shows a notice.

Quoting needs BB's stock xterm renderer and its React terminal ref.
BB's own selection actions and copy-on-select preference still work.

## Chat to terminal

- **Code fence button.** Every `bash`, `sh`, `zsh`, `shell`, `console`, or
  `fish` code block in an assistant reply gets a terminal icon beside Wrap and
  Copy. Click it to paste only that block.
- **Selection menu.** Highlight commands in an assistant message, then choose
  **Run in terminal**. Only the highlighted text is pasted.
- **Message action bar.** The terminal icon pastes every shell fence in the
  message, in order.

```mermaid
flowchart LR
  Chat[Chat commands] --> Clean[Remove prompts and trailing breaks]
  Clean -->|Simple line| Terminal[Commands terminal]
  Clean -->|Multiple lines, tabs or controls| Review[Preview]
  Review -->|Paste text| Terminal
```

Tabs stay intact after approval. They can trigger shell completion.
Other control characters, including bracketed paste terminators, become visible text in the preview.
Cancel discards the paste. The plugin sends no final Enter.
Shells without bracketed paste support may run multiple lines immediately.

The plugin reuses one running terminal titled `Commands` per thread, so `cd`
and exported variables carry over between pastes. A new terminal gets the text
after its first output or a five-second timeout. Shells with bracketed paste
support show multiple lines in one editable buffer.

A notice in the bottom-right corner reads "Pasting into the Commands terminal…"
while a slow paste is in flight. Further clicks in that thread are ignored until
it finishes, so the buffer never holds the same commands twice. A failed paste
shows an error there instead; it closes with its close button or after 6 s.

## Development

The app imports terminal discovery (`xterm.ts`), paste checks (`guard.ts`) and the review dialog
(`review.ts` and `review.css`) directly from [Terminal Tweaks](../terminal-tweaks/).
The build bundles them, so the two plugins can run independently. Rebuild both after editing those files.

BB's server bundler rejects imports from outside the plugin directory.
The server therefore keeps its own `classifyPaste` in [guard.ts](guard.ts).
[guard.test.ts](guard.test.ts) fails if its results differ from the Terminal Tweaks version.

Run `pnpm test`, `pnpm typecheck`, and `pnpm build` from this directory.
