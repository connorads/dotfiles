# Media Quick Look

Shows the images, videos, Mermaid diagrams and HTML pages of a thread in one grid, one panel and one viewer.

```mermaid
flowchart LR
  SDK[Timeline rows] --> Index[Turn index]
  Index --> Grid[Grid above a reply]
  Index --> Panel[Media panel]
  Chat[Media BB draws in chat] --> Script[Page script]
  Grid --> Viewer[Lightbox]
  Panel --> Viewer
  Script --> Viewer
```

## Grid

- Shows files the agent looked at, generated or linked, which BB otherwise keeps folded away.
- Sits above the last reply of a turn, once the turn ends.
- Shows each file once. A link below the grid, such as `Show 2 duplicates`, brings the repeats back.
- Crops at most 30% of a file, and shows the whole file on a plain background beyond that.
- Plays a clip silently once a mouse rests on it for 300 ms.

## Media panel

Open it from the **Media** button in the thread header, or with the `Toggle media by turn` command.
The button shows once the thread has media. In a narrow pane BB moves it into the thread menu.
It is one of BB's own thread actions, because only those can move into that menu.
That makes it an exception to the shared header chip in [ADR 0002](../docs/adr/0002-shared-header-chip-package.md).
The command has no default shortcut. Set one in BB's shortcut settings.

- Filter by images, video, diagrams or HTML.
- Search by filename, or by turn with `turn 3`.
- Rows show a small picture of each file: a frame of a clip, the drawing of a diagram, or the page itself without its scripts.
- A page on another site shows an icon, so nothing loads from there until you open it.
- Click a turn's heading to scroll the chat to that prompt.
- Turns show a time instead of a number until the start of the thread is loaded.
- A thread that cannot be read is tried again three times over about 13 seconds. After that the panel says so and offers **Try again**.

## Lightbox

Click an image, a clip or a diagram in chat, the grid or the panel. Images inside links still follow the link.
A clip keeps playing as it moves into the lightbox and back. Its control bar in chat works as before.
The bar below a clip seeks and shows its time to a tenth of a second. The caption says where the media sits in its turn, such as `2 of 3`.
A paused clip starts without sound, or stays paused when the system asks for reduced motion.
Media flies to and from its place for a click. Keys act at once.

| Key | Does |
| --- | --- |
| `Space` over a diagram in chat | Opens Quick Look. Needs a mouse, and works from BB's composer while it is empty |
| `Space` | Plays or pauses a clip, or closes a diagram |
| `Escape` | Resets the zoom, then closes |
| `Left` `Right` | Previous or next in the turn. Pans a diagram or zoomed media |
| `Shift` and an arrow | Pans by half the window |
| Wheel or pinch | Zooms at the pointer, from 0.2x to 8x of the fitted size |
| `Shift` and wheel | Pans sideways |
| Double-click | Zooms to 100% or 2x, and back |
| `+` `-` `0` | Zooms in, out, or to fit |
| `M` | Mutes or unmutes |

While a reply streams, Quick Look keeps the last complete diagram until the new source draws.

## How it works

- `src/bento.ts` packs the grid, and `src/lightbox-machine.ts` holds the zoom rules. Both are pure.
- `src/media-index.ts` turns timeline rows into turns. `src/thread-loader.ts` reads the rows.
- `src/video-loan.ts` moves the live `<video>` with `moveBefore()`. Browsers without it reload the clip at the same time.
- `src/media-facts.ts` reads file sizes once for all views, and reads a file that failed again for the next view.
- `src/thumb.tsx` draws the panel's pictures as rows come into view, and `src/poster.ts` takes one frame of a clip and lets the file go.
- `src/decorator.ts` listens on the page and writes nothing to BB's rows. It checks for new media once the page is quiet.
- `src/preview.tsx` exports `MediaQuicklookPreview`, which shows the real views over a made-up thread without BB.

HTML pages run in a sandboxed frame without access to BB.
Only a page written in a reply can submit forms. A page from a file gets the permissions BB's own file header allows.
`src/page-frame.ts` writes BB's colours and font names into each page, under the names BB's inline pages use in chat.
A page shown in a reply also starts from BB's background, text colour and font.
A linked page keeps its own look, unless its HTML reads one of BB's colours that it does not set itself.
An open page follows a theme change without loading again, through the same message BB sends its inline pages.
Only HTML from BB's file routes is read this way. Anything else loads by its address, without BB's theme.

The page script depends on BB's `data-timeline-row-id`, `data-markdown-image`, `data-app-composer` and `Mermaid diagram` markup.
If that markup changes, chat clicks fall back to BB's own viewer. The grid and panel keep working.

## Develop

The plugin runs on SDK 0.6.216, which BB 0.51 ships. The development pin is newer, so check new hooks against 0.6.216.

```sh
pnpm test
pnpm typecheck
pnpm build
```
