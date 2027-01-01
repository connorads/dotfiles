# Chip

The thread-header chip every bb-plugins header action shares. The reasons and
the rebuild rule are in [ADR 0002](../docs/adr/0002-shared-header-chip-package.md).

```tsx
import { Chip, ChipDot, ChipValue } from '@bb-plugins/chip';

<Chip icon={<Icon name="GitBranch" />} expanded={isOpen} aria-label={label} onClick={toggle}>
  <ChipValue>main</ChipValue>
  <ChipDot tone="warn">3</ChipDot>
</Chip>
```

- `Chip` is a button. Pass `expanded` only when it opens a dialog.
- `tone` is `warn` or `danger`. It tints the border, and `danger` the text too.
- `ChipValue` is the one figure in foreground colour. Other text stays muted. Show a value only when it could change the next action.
- A chip is at most 256 px wide, BB's header slot cap. A longer `ChipValue`
  ends in an ellipsis.
- `ChipDot` is a 6 px status dot (`ok`, `warn` or `danger`) with an optional count.
- Without a pop-up or with several icons, put the `bbp-chip` classes on your own
  element and import the package for its CSS.

When the thread header is 900 px wide or less, non-critical `ChipValue` labels hide and those chips show only their icon and dot. A `danger` chip keeps its `ChipValue` capped at 160 px so critical readings remain legible. The header is BB's `page-header` container, so this follows pane width, not the viewport. Give each chip a `title` and `aria-label` that carry the full value. Text outside `ChipValue` stays visible.

At pane widths up to 600 px, header actions occupy one horizontally scrollable
row below the title. Coarse-pointer chips have separate 44 px targets. Swiping
and keyboard focus reveal actions beyond the visible row.

## Header shedding

A header with its own labels can hide them one at a time instead of all at one
width. `computeHeaderShedding` from `@bb-plugins/chip/header` decides how many.
It records the pixels each hidden step freed, and brings a step back only when
that much room is there again, so a header never flickers between two states.

```tsx
const [fit, setFit] = useState(fullHeader);
const space = useRef<HTMLDivElement>(null);
const row = useRef<HTMLDivElement>(null);
useLayoutEffect(() => {
  const measure = () => {
    if (!space.current || !row.current) return;
    setFit(computeHeaderShedding(fit, {
      available: space.current.getBoundingClientRect().width,
      needed: row.current.getBoundingClientRect().width,
      steps: labels.length,
    }));
  };
  measure();
  const resize = new ResizeObserver(measure);
  if (space.current) resize.observe(space.current);
  return () => resize.disconnect();
});
const hidden = shedCount(fit); // hide labels[0] to labels[hidden - 1]

return <div ref={space} style={{ flex: '1 1 0', minWidth: 0, overflow: 'hidden' }}>
  <div ref={row} style={{ display: 'flex', width: 'max-content' }}>…</div>
</div>;
```

- `available` is the width the content may use. It must not depend on what is
  hidden, so the outer element takes its width from the header.
- `needed` is the content's width as drawn now. Measure a separate `max-content`
  row for it. A stretched row, or its `scrollWidth`, is never narrower than the
  space, so a hidden label would never come back.
- The effect has no dependency list. Each layout measures the `fit` it drew and
  hides one more step. An unchanged fit is the same object, so React stops there.
- A hidden pane, which measures 0, keeps its fit.

## Thread header slot

`registerThreadHeaderChip` from `@bb-plugins/chip/header` registers a chip in the
thread header:

```tsx
registerThreadHeaderChip(app, { id: 'usage', title: 'Usage', component: ThreadUsage });
```

BB 0.48 retired `experimental_threadHeaderAction` from the SDK types but still
renders it. Its replacement, a header thread action, draws only a text button.
The helper keeps chips on the retired slot without a cast in each plugin. Move
chips to header thread actions once they can draw a toned badge
([get-bb/bb#7217](https://github.com/get-bb/bb/pull/7217)), or when BB removes
the slot.

## ChipPopover

A chip that opens a pop-up renders it with `ChipPopover`. The reasons are in
[ADR 0003](../docs/adr/0003-shared-chip-popover.md).

```tsx
import { ChipPopover } from '@bb-plugins/chip';

<ChipPopover aria-label="Git status" trigger={() => chipElement(threadId)} anchor={anchor} width={640}
  instant={openedByKey} panelClassName="gg-panel" onKeyDown={keyboard} onClose={close}>
  …
</ChipPopover>
```

- It is a `<dialog>` opened with `showModal()` and marked `aria-modal="true"`.
  BB sets `modalOpen` from `aria-modal` only, not from `showModal()`.
- It sits 8 px under the chip, right edges aligned, and stays on screen. It
  follows `trigger()` on resize; `anchor` is the fallback, and `null` centres it.
  `place` replaces this for a second layout, such as git-glance's zoom.
- It stays below while at least 280 px is left there. With less, and with more
  room above, it opens 8 px above the chip instead. Only the chip's place decides,
  so a list that grows or shrinks never moves the popover to the other side.
- Room means the part of the window that shows. The popover stays 12 px inside
  it, clear of an on-screen keyboard or a panned edge, with `place` as well. When
  less than 160 px is left beside the chip, the popover leaves the chip and starts
  a tenth of the way down what shows. A pinch zoom changes nothing.
- Opening above needs the chip's top. `trigger()` always gives the top; give
  `anchor` a `top` so the fallback can open upwards too, as a composer chip near
  the bottom of the screen needs. A `place` result can set `bottom` to pin the
  panel's bottom edge; `top` is then ignored.
- A press on the backdrop calls `onClose` when released, so the tap does not
  reach what lies under the backdrop, such as the chip. Escape calls `onEscape`,
  or `onClose` if there is none. Put sub-screen exits such as "back" or "cancel
  rename" in `onEscape`. The popover stays open until you unmount it, so an
  `onClose` can keep it open while a form has unsaved input.
- Keys other than Escape stop at the popover, so BB's global shortcuts ignore
  them. Your `onKeyDown` still gets every key; plugin shortcuts live there.
- When the focused control unmounts or turns disabled or hidden, such as a
  sub-screen's input or a Save button during a save, focus moves to the dialog,
  so keys still reach the key guard and your `onKeyDown`.
- On close, focus returns to `trigger()`, unless an action moved focus outside.
- `instant` skips the entrance, for a popover opened by a shortcut. Reduced
  motion skips it always.
- The panel uses `--popover`, `--popover-foreground`, `--border`, a 14 px
  radius, `--shadow-color` and tabular figures. It is a flex column, capped at
  `min(720px, 100dvh - 80px)`, and scrolls when its content is taller. The
  dialog caps it at the room on screen, so a `height` or `max-height` of your own
  is a preference and cannot push it off screen or under a keyboard.
- As flex items, the panel's children shrink before the panel scrolls. A child
  with `overflow: hidden` or `auto` can shrink to nothing. Give a child that must
  keep its height `flex: none`. For a fixed header over a scrolling list, give
  the list `min-height: 0; overflow-y: auto` instead.
- Stylesheets are global, so override a panel rule with both classes, for
  example `.bbp-popover-panel.sg-panel { max-height: 70vh; }`. A single class
  loses to whichever plugin's copy of `popover.css` loads last.

## Elevation

Importing the package also defines an elevation scale for surfaces of your own:

```css
.my-card { border: 0; border-radius: 10px; background: var(--popover); box-shadow: var(--bbp-elevation-raised); }
```

- `--bbp-elevation-raised`, `-floating` and `-overlay` are whole `box-shadow`
  values: a half-pixel rim and two soft shadows. Dark mode adds a half-pixel
  light on the top edge. Use them on a surface without a border.
- `--bbp-rim`, `--bbp-catchlight` and `--bbp-shadow-raised`, `-floating` and
  `-overlay` are the parts, for a surface that keeps its border.
- In dark mode, chips and panels get the top light and the shadows, and their
  border is half a pixel at 1.5x and above. It stays a real border, so tones and
  plugin overrides of `border-color` or `border-style` still work. Light mode has
  neither.

## Motion

`@bb-plugins/chip/motion` holds small state machines and closed-form motion. It
has no React and no CSS. You pass the time in milliseconds from one clock, such
as `performance.now()`, and own the timers.

- `stepHover(state, event)` is hover for a trigger and its card: `idle`, `active`
  or `leaving`. Send both elements' enter and leave to it. Leaving waits 115 ms,
  so the pointer can cross the gap. Send a `tick` at `state.until`, and `dismiss`
  on Escape. Open the card on keyboard focus as well.
- `createSteadyStatus(initial, now)` keeps a status line from flapping. A new
  status shows after it holds for 250 ms, and once the old one has shown for
  500 ms. `urgent` picks statuses that show at once, such as one that waits on
  the user.
- `createDropHysteresis(initial)` holds a count of running work. A rise shows at
  once. A drop waits 1000 ms while work is busy and 350 ms when it is idle. By
  default a count above 0 is busy; pass `busy` to `see` if you know better.
- `rollingNumber({ from, to, elapsedMs })` is one frame of an odometer: digits
  keyed by place, the width in `ch` and one plain `text` for screen readers.
  It settles at `durationMs`, 280 by default. Reduced motion gives the last frame
  at once. When `to` changes mid-roll, pass the last frame as `from` and restart
  `elapsedMs`, so the digits and the width go on from where they are.
- `springProgress(elapsedMs, durationMs)` runs from 0 to 1 without overshoot, and
  is exactly 1 from `durationMs` on.
- `prefersReducedMotion()` reads the media query. Call it when motion starts.

Both held values show what `see` returns, and set one timer from `dueAt`:

```ts
const show = () => {
  clearTimeout(timer);
  setLabel(status.shown);
  if (status.dueAt !== null) timer = setTimeout(() => { status.tick(performance.now()); show(); }, status.dueAt - performance.now());
};
status.see(next, performance.now());
show();
```

## Shared overlay classes

`popover.css` also provides four opt-in classes for both `ChipPopover` panels and standalone dialogs:

- `.bbp-head` with `.bbp-title` - single-line overlay header separated by `--border-seam`.
- `.bbp-icon-button` - 28 px borderless header icon button, 44 px on coarse pointers.
- `.bbp-meter` with `data-size="sm"` for 4 px and `data-tone="ok" | "warn" | "danger"` - horizontal meter with an inner `<i>` fill sized via inline `width`. Override `--bbp-meter-fill` with a two-class selector for plugin-specific hues.
- `.bbp-kbd` - 18 px keycap using `--border`, `--popover`, `--muted-foreground` and `--font-mono`.

After a change here, run `pnpm build:chip` from the workspace root to rebuild
every plugin that depends on it, then reload each one.

Run `pnpm test` and `pnpm typecheck` from this directory.
