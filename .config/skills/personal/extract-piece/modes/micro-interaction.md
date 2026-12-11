# Micro-interaction mode (atomic web, library, and native-app mechanics)

Use this mode when isolating one signature interaction mechanic (interruptible spring numbers, direct-manipulation pickers, tactile popovers, native macOS/iOS transitions) where `extract-taste`'s full Palette/Fonts/Type-scale suite is overkill. Focus on motion physics, interruption behaviour, layout stability, and source invariants - never generate decorative hex palette strips or synthetic page chrome.

## Header fields

Start `<body>` with `PIECE` and `Subtype: micro-interaction`:

```html
<!--
PIECE · SHORT DESCRIPTIVE TITLE
Source:   <url or repo> · captured YYYY-MM-DD
Author:   <creator, engineer, or studio>
Subtype:  micro-interaction
Facets:   motion-physics, direct-manipulation, typography, accessibility
Homage:   app-ui, web-controls, native-ios, native-macos
Feels:    one concrete sentence naming tactile weight, snap, and interruption feel
Rules:    - 3-5 falsifiable rules citing real timings, curves, state transitions, or DOM boundaries
Avoid:    concrete defaults that ruin this mechanic (blocking queues, layout-thrashing width shifts)
Tags:     kebab-case library, framework, or technique nouns
-->
```

## Three capture lanes

Pick the lane that matches the source artifact; all three converge on the same 5-card studio wall:

| Lane | Source type | Capture workflow |
| --- | --- | --- |
| **Lane 1: Live Web UI** | Deployed web control (inline picker, animated tab, popover) | Run `scripts/audit.mjs` on the page, inspect live CSS/JS (`linear()`, WAAPI, `ResizeObserver`, event listeners) in DevTools or fetched chunks, then rebuild a runnable playground. |
| **Lane 2: Open-Source UI Library / Repo** | GitHub repo or package (`rolling-number`, custom spring primitive) | Clone or read the real source files directly, extract the exact architectural invariants and math, then build a live stress-testable playground. |
| **Lane 3: Native macOS/iOS App or X Demo Video (no DOM)** | Native desktop/mobile app or screen-recorded demo clip | Capture a real `60fps` H.264 clip (`yuv420p +faststart`, packed outside Git via `kb-media pack` into CAS/R2), extract an 8-frame millisecond strip (`ffmpeg` at `fps=15..30` labelled with exact elapsed `ms`), and pair it with an interactive HTML/CSS/WAAPI twin. |

For Lane 3 (and optional video proof in Lanes 1-2), encode the clip and slice 8 evenly timed frames across the active transition window (`<start_s>` for `<dur_s>`):

```sh
ffmpeg -y -i <input> -ss <start_s> -t <dur_s> -r 60 \
  -c:v libx264 -pix_fmt yuv420p -movflags +faststart -an \
  <out-dir>/<slug>/media/reference.mp4

ffmpeg -y -i <out-dir>/<slug>/media/reference.mp4 \
  -vf "fps=24,scale=480:-2" -frames:v 8 \
  <out-dir>/<slug>/media/strip-%02d.webp
```

Pick `fps` between `15` and `30` so the 8 frames cover onset, peak velocity, overshoot/retarget, and settle; compute exact elapsed millisecond labels (`0ms`, `42ms`, `83ms`, ...) from the chosen frame timestamps. Keep Git-committed WebP frames compact (`<= 1 MiB` total) and pack `.mp4` files into CAS/R2 via `kb-media pack` when in a KB repo.

## Card recipe (5-card studio wall)

Use `<Kind> · <short description>` headings on a balanced studio grid with explicit `data-x` and `data-y` coordinates. Order the live playground first:

1. **`Live · Interactive playground`** - real runnable, interruptible control inside shadow DOM with preset buttons that prove the mechanic under stress:
   - normal step,
   - rapid mid-flight interrupt (proving retargeting/velocity continuity),
   - boundary case (digit-count jump, overflow, empty/max edge),
   - slow-mo `0.25x` playback toggle,
   - `prefers-reduced-motion` toggle (alongside `@media (prefers-reduced-motion: reduce)`).
2. **`Capture · Real reference & 8-frame ms strip`** - muted `60fps` H.264 `yuv420p +faststart` `<video controls loop playsinline preload="metadata" poster="...">` with an explicit `aspect-ratio` and a bright, representative poster frame, paired with an 8-frame contact strip labelled with exact elapsed milliseconds (`0ms`, `33ms`, `66ms`, ...).
3. **`Physics · Timing & motion spec`** - measured parameters only: millisecond durations, exact spring parameters or `linear()` curve sample count, interruptibility state machine (retarget vs queue vs cancel), anti-CLS intrinsic-width/height rule, and compositor-only property list (`transform`, `opacity`). Include **zero** hex palette strips or colour swatches.
4. **`Architecture · Source invariants`** - exact mechanism distilled from the real source (or observed native behaviour in Lane 3): state ownership, token/element diffing, bounded DOM lifecycle, and the accessibility/semantic DOM boundary (for example separating an `aria-hidden="true"` visual track from semantic screen-reader text).
5. **`Craft · Rules & avoid`** - 3-5 falsifiable engineering and motion rules, a sharp `Avoid` line, and clean alignment with the `PIECE` header (`Subtype: micro-interaction`, `Author:`, `Facets:`, `Homage:`, `Tags:`).

## Verification checks

Serve over a Range-capable `http://127.0.0.1` server (so `<video>` scrubbing works) and confirm:

1. Zero `console.error`, uncaught `pageerror`, or broken `<img>` / `<video>` elements (`readyState >= 1`).
2. Every playground preset (normal step, rapid mid-flight interrupt, boundary case, `0.25x` slow-mo, reduced motion) mutates live state without layout jitter or stuck transitions.
3. Visual screenshot at `1440x900` shows zero card overlap, zero black-box video posters, and clear millisecond strip labels.
