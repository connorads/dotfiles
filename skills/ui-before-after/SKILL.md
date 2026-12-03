---
name: ui-before-after
description: >-
  Turns two builds or UI states into a real-pixel before/after visual
  comparison: an interactive HTML split-slider showcase, an annotated
  zoomed-crop comparison sheet, and a lockstep split-screen video. Use when
  showing visual, layout, responsive, motion or load-time changes to a human
  reviewer; presenting the outcome of a UI fix, polish pass or hill climb; or
  asked to "show me before and after", "visualise the UI changes", or make a
  side-by-side comparison video or slider. Not for splicing evidence into a
  GitHub PR body (pr-before-after), recording a single-build walkthrough
  (browser-video), or running multi-round improvement cycles (ui-hill-climb).
---

# UI Before / After

> **Can a reviewer spot every real change in five seconds without zooming or guessing?**

Shrunk full-page grids with thin borders hide 1px contrast fixes, alignment tweaks and ghosted text. After-only walkthrough videos leave the viewer guessing what changed. Hand-coded HTML/SVG mockups can look polished while the real app is still broken. Every rule below avoids those three failure modes.

## Real pixels only

Every frame in a slider, crop sheet or comparison video must come from the actual running before and after builds. Never hand-code an HTML/SVG recreation of the app's UI to stand in for a before/after capture.

## Pick the right artefacts

Match the format to what actually changed; combine them when both layout and motion moved:

| What changed | Build this | Command (`scripts/compare.mjs`, EXECUTE) |
|---|---|---|
| Multi-screen, layout, theme, contrast or responsive polish (default) | Interactive `showcase.html` (split slider, side-by-side, before/after toggle, optional KPI strip and round bars) | `node scripts/compare.mjs html manifest.json -o showcase.html` |
| Subtle details lost at full-viewport scale (1px borders, focus rings, ghost text, shadows) or a single shareable PNG | Annotated zoomed-crop sheet (`BEFORE`/`AFTER` headers, numbered `Left: ... \| Right: ...` row captions, 1:1 or 2x crops) | `node scripts/compare.mjs sheet manifest.json -o before-after-annotated.png` |
| Motion, cold load, CLS, hover states or multi-step interactions | Lockstep split-screen H.264 MP4 (same choreography on both builds, optional 2x slow-mo on fast load/motion, timed chapter bar) | `node scripts/compare.mjs video manifest.json -o before-vs-after.mp4` |

You can include a lockstep MP4 directly inside `showcase.html` via the `videos` array in the HTML manifest so the reviewer sees stills and video in one place.

## Fair-comparison capture rules

Run the baseline and final builds under identical conditions, or visual noise masquerades as a diff:

- Serve both sides the same way (two frozen production builds or two worktrees on separate loopback ports) with the same seed data, locale, timezone, clock, auth fixture and `prefers-reduced-motion` state.
- Block third-party and analytics hosts in every capture context.
- For stills, wait for `document.fonts.ready`, hide carets, and pause unrelated ambient animations.
- Keep identical image width and height for every before/after pair going into a split slider. Mismatched heights cause vertical shift across the divider (`compare.mjs html` warns on stderr when PNG dimensions differ).
- Set `"mobile": true` on phone viewports (`<= 480px`) in the HTML manifest so the slider caps at phone width instead of blowing a 375px capture up to desktop width.
- For cold-load or animation recordings, read [references/lockstep-video.md](references/lockstep-video.md) before writing the Playwright script. Never present an after-only walkthrough as before/after evidence.

## Build with `scripts/compare.mjs`

Run `scripts/compare.mjs` (EXECUTE) rather than hand-writing `ffmpeg` `filter_complex` commands or bespoke HTML viewers. The script handles:

- `textfile`-backed `drawtext` overlays (avoids `ffmpeg` colon/quote escaping bugs),
- portable system font discovery on macOS and Linux (with `--font <path>` override),
- automatic slow-mo output timestamp mapping for chapter banners,
- HTML/JSON escaping and file-existence checks for `showcase.html`.

Run `node scripts/compare.mjs --help` for flags, and see [references/lockstep-video.md](references/lockstep-video.md) for all three manifest schemas (`html`, `sheet`, `video`).

- **Output location:** write generated captures, sheets, videos and `showcase.html` into session storage or an ignored folder, never into tracked product source.
- **Relative vs embedded assets:** `html` defaults to relative paths so sibling PNGs and MP4s load cleanly and the HTML stays small. Pass `--embed` only when you need a single self-contained HTML file with no sibling assets (images only).
- **Presenting `showcase.html`:** if your host renders local HTML files inline from storage or workspace (for example BB's `inline-vis` directive), emit that inline-file directive pointing at `showcase.html` so sibling captures load directly without copying raw HTML into chat. Otherwise link the local file path or open it in a browser.

## Verify by looking at the output

A green `ffmpeg` exit code does not prove a crop framed the right area or a caption fits inside the bar.

1. **Sheet PNG:** inspect the generated PNG directly. Confirm `BEFORE`/`AFTER` headers and every row caption fit cleanly, and confirm zoomed crops include enough surrounding context (headings, buttons, edges) that a viewer immediately recognises where on the page the crop lives. Re-crop if anything is clipped.
2. **Lockstep MP4:** extract a 6-to-9-frame contact sheet (using `browser-video`'s `scripts/video.sh sheet` or `ffmpeg`) and inspect it. Confirm both halves advance in lockstep, the slow-mo chapter shows the transition clearly, the chapter text is legible, and the pointer ring lands on the intended target.
3. **Interactive `showcase.html`:** check for dimension-mismatch warnings from `compare.mjs html`, and verify in a browser (or headless Playwright check) that every image reports `complete && naturalWidth > 0` and switching tabs and modes (`Split slider`, `Side by side`, `Before`, `After`) works with zero console errors.
4. **Cleanup:** close every browser session you opened and stop any temporary before/after servers.

## Boundaries

- `pr-before-after` - uploading attachments and splicing equal-height Markdown or HTML tables into a GitHub PR body via `gh` (GitHub PR players scale merged side-by-side videos poorly, so PRs use its table rules instead).
- `browser-video` - recording and frame-checking a single-build demo or verification walkthrough (overlays, chapters, cursor craft, `video.sh`).
- `ui-hill-climb` - running bounded, independently reviewed UI improvement rounds; it calls this skill at the end to present the baseline-to-final comparison.

`tests/compare.test.mjs` covers `scripts/compare.mjs` (`node --test tests/compare.test.mjs`); it is not part of the task procedure.
