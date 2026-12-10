# Film mode (holistic feature film boards)

Use this mode for feature films and cinema craft studies. Build **one holistic board per film** covering cinematography, editing, dialogue, sound design, and title/world craft rather than splitting one movie into separate micro-boards.

## Header fields

Start `<body>` with `FILM` and `Subtype: film` (maps to top-level medium `video` in the gallery so cinema homage fuel sits beside product launch videos):

```html
<!--
FILM · TITLE (YEAR)
Source:   <trailer-url> · <scene-clip-url> · <script-url>
Author:   <director> (DP <cinematographer>, Ed. <editor>)
Subtype:  film
Facets:   dialogue, pacing, framing, colour-grade, sound-design, typography
Homage:   product-video, cold-open, launch-trailer, title-card
Feels:    one concrete sentence naming staging, lens feel, audio dynamics, and tonal turn
Rules:    - 4-5 single-line rules citing real timings, LRA shifts, framing, and cuts
Avoid:    concrete defaults or lazy cosplay that break this style
Tags:     film, <year>, <director>, <aspect-ratio>, <technique>
-->
```

## Mandatory source pairing & crop checks

1. **Always pair the official trailer with 1-2 unbroken scene clips.** Never extract a film board from a trailer alone. Trailers compress Loudness Range dramatically (for example `6.8 LU` in a trailer mix vs `18.3 LU` in the unbroken scene), hiding bone-dry dialogue silences, unbroken shot pacing, and real needle-drop cliffs. Use public studio/distributor YouTube clips (Miramax, A24, Criterion, Warner Bros., Movieclips) or a user-supplied Tier 2 local drop in `/tmp`.
2. **Pull a public shooting script when available.** Use FYC award PDFs or public archives (IMSDb, ScriptSlug) for 1-2 verbatim scene excerpts. Run `pdftotext` and discard the raw PDF immediately so no PDF enters Git.
3. **Run `cropdetect` and inspect for watermarks before slicing.** Many film clips ship with baked black letterbox bars (`2.35:1` / `2.39:1` / `2.40:1` Scope inside `16:9`) or broadcast corner bugs:

```sh
ffmpeg -i <clip> -vf "cropdetect=24:16:0" -t 30 -f null - 2>&1 | grep -oE 'crop=[0-9:]+' | tail -n 5
```

Inspect contact sheets visually for corner logos and open-matte vs Scope mismatches across clips. Strip black bars cleanly when slicing stills and match each card's CSS `aspect-ratio` to the real cropped frame (never stretch Scope into `16:9`).

## Media budget (`<= 14 MB` total)

Never embed a full feature film. Keep the board's entire media folder (`trailer.mp4` + 2-3 unbroken `15-30s` move clips + 3-4 `.m4a` audio acts + WebP stills) at **`<= 14 MB` total** by encoding video clips at **480p H.264**:

```sh
ffmpeg -v error -y -ss <start> -to <end> -i <scene-clip> \
  -vf "crop=<w>:<h>:<x>:<y>,scale=-2:480" \
  -c:v libx264 -pix_fmt yuv420p -preset fast -crf 26 \
  -c:a aac -b:a 96k -movflags +faststart <out-dir>/<slug>/media/clip-<name>.mp4
```

Measure true loudness and dynamic range on both trailer and unbroken scenes via `ffmpeg -i <clip> -af ebur128 -f null -` alongside `scripts/probe_video.py probe` for the 96-bar RMS envelope. Keep Git-committed WebP stills `<= 1 MiB` total.

## Card recipe (6-8 cards)

1. **`Watch · Official trailer`** - playable `<video controls playsinline preload="metadata" poster="...">` with timestamp jump buttons and a bright, unletterboxed poster frame.
2. **`Cinematography · 12-16 Scope stills`** - hand-picked frames at actual staging, lens, and colour-grade turns (plus optional 1:1 costume, prop, or title-card crops).
3. **`Screenplay · Verbatim Courier script`** - 1-2 verbatim scene excerpts set in monospace `Courier` (`INT./EXT.` sluglines, action lines, character cues, dialogue) paired with concise beat marginalia explaining the rhythm turn.
4. **`Audio only · Listen blind`** - the measured **96-bar RMS loudness envelope** (`probe.json`), `ebur128` LUFS/LRA readout contrasting trailer vs unbroken scene, and 2-4 playable `.m4a` clips isolating dry banter, silence holds, and score/needle-drop detonations.
5. **`Move 1..3`** - short `15-30s` unbroken scene clips with sound isolating signature cuts, spatial flips, or tonal pivots.
6. **`Craft · 5 rules & How to pay homage in a product video`** - `Feels`, 5 mechanism rules, a dedicated **`How to pay homage in a product video`** section translating 3 cinema mechanisms into concrete product-video moves (never lazy costume cosplay), and a sharp `Avoid` line.
