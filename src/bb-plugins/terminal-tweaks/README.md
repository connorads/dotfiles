# Terminal Tweaks

Kitty-like behaviour for BB's built-in terminal.

| Behaviour | BB default | With this plugin |
| --- | --- | --- |
| Option key | Types macOS characters (`∫`, `ƒ`) | Meta: Option+b sends `ESC b` |
| Cursor | Blinks | Steady |
| Kitty keyboard protocol | Off | On for programs that request it, so Shift+Enter is distinct |
| OSC 52 clipboard writes | Ignored | Copied to the system clipboard; reads are refused |

BB's native copy-on-select preference controls selection copying.

## Command marks

With OSC 133 shell integration, a green dot marks success and a red bar marks failure.
Marks stay on the first prompt line, including for commands with continuation prompts.
Hover over a mark for the exit code.

Elapsed time requires BB's replay callback, available in the BB 0.52.1 desktop renderer.
BB 0.51.0 and 0.52.0 show exit codes alone.
The timer covers execution from C to D only when BB identifies both events as live.

```mermaid
flowchart LR
  A[Prompt A] --> B[Command B] --> C[Output C] --> D[Exit D]
  A --> C
```

The shell must emit A, C and D with an exit code. B is optional.
The plugin keeps up to 2,000 marks in normal scrollback and ignores alternate screens.

## Paste review

Keyboard, context menu and browser pastes drop trailing line breaks.
Multiple lines, tabs, control characters and bracketed paste terminators open a preview.
Tabs keep their exact indentation and can trigger shell completion.
Other control characters become visible text.
Choose **Paste text** to send the preview or **Cancel** to discard it.
Some shells run pasted lines immediately.

## Touch keys

On coarse pointers, terminal panels up to 900 CSS pixels wide get a scrollable row of 44-pixel keys.
Swipe for Esc, Tab, Ctrl, ^C, arrows, slash and minus. BB's Enter and More controls remain available.
Only Ctrl focuses the terminal. The other keys work with the soft keyboard hidden.

- Tap Ctrl once for the next key.
- Tap Ctrl twice within 350 ms to lock it. The locked key has an underline.
- Tap again to unlock. Leaving the terminal or hiding the row also clears Ctrl.

## Host integration

BB exposes no setting or SDK hook for the terminal options changed here.
A content script finds each `.xterm` element and reads the Terminal instance
from a ref in the owning React component's fiber. It then
changes options at runtime. xterm.js reads these options on every key or
escape sequence, so runtime changes take effect. Unloading the plugin restores
BB's values.

Option as Meta also turns off macOS Option characters, for example `#` on a UK
keyboard (Option+3). xterm.js cannot apply Meta to only the left Option key.

Option+Left/Right still send `ESC[1;3D`/`ESC[1;3C`. The shell maps those to
word motion; see the `bindkey` lines in `~/.zshrc`.

If a BB update breaks it, check that `.xterm` still sits in a component that
holds the Terminal in a `useRef` within 40 fibers of the host element.

Run `pnpm test`, `pnpm typecheck`, and `pnpm build` from this directory.
