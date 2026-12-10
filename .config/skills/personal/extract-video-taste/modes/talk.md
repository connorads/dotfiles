# Talk mode (holistic Talk + Slides boards)

Use this mode for conference talks, product keynotes, lectures, and live technical demos where visual slide craft and spoken delivery work as a dual-track system.

## Header fields

Start `<body>` with `TALK` and `Subtype: talk` (maps to top-level medium `talk` in the gallery):

```html
<!--
TALK · SHORT DESCRIPTIVE TITLE (SPEAKER · EVENT)
Source:   <url> · <duration>s · <fps>fps · <N> unique slides
Author:   <speaker name (org)> · <event (year)>
Subtype:  talk
Facets:   slides, rhetoric, typography, pacing, silence, structure, live-demo
Homage:   keynote-deck, product-video, demo-walkthrough, essay-opening
Feels:    one concrete sentence naming slide polarity, evidence density, and vocal cadence
Rules:    - 4-5 single-line rules citing real slide counts, polarity flips, pause holds, and voice/slide splits
Avoid:    concrete presentation tropes that break this craft
Tags:     talk, slides, <speaker>, <conference>, <technique>
-->
```

## Dual-track extraction pipeline

Extract both the **speech/audio track** and the **slide deck** before picking cards:

1. **Slide deck extraction (prefer `extract_slides.py` when available):**
   - Inside a KB vault checkout where `skills/kb/scripts/extract_slides.py` exists, run it first (EXECUTE):

     ```sh
     skills/kb/scripts/extract_slides.py <url-or-video-path> --out /tmp/kb-slides-<slug>
     ```

     It auto-crops any moving speaker PiP box via temporal pixel variance, gates slide changes on grayscale `MAD >= 0.8` (avoiding dark-mode `dHash` false positives), runs Apple Vision OCR into `slides.md`, collapses progressive bullet builds, filters speaker cutaways, and flags diagram/UI slides.

   - Outside a KB repo (when `extract_slides.py` is absent), sample at `0.5 fps` with `ffmpeg`, crop out any moving speaker PiP window before inspecting, visually review timestamped contact sheets, and pick settled final-build slide states by hand.
2. **Vocal cadence & silence probe:**
   - Run `scripts/probe_video.py probe <video-path> --out /tmp/talk-probe-<slug>` for the 96-bar RMS envelope and silence intervals (`silencedetect`), plus `ffmpeg -i <video-path> -af ebur128 -f null -` for LUFS and LRA.
   - Note audience applause spikes, laugh-wave pauses (`1.5-3.5s` dead-air holds), and rhetorical repetition beats.
   - Fetch the timestamped transcript (`yt-dlp --write-auto-sub` / `get_transcript.py` when in a KB repo) so every spoken quote is verbatim.

## Media budget (`<= 14 MB` total)

Keep 2-3 highlight speaker-turn clips (`20-40s` each at `480p`/`720p` H.264 `yuv420p +faststart`) plus 2-3 `.m4a` audio clips well under `14 MB` total (typically `4-8 MB`). Keep Git-committed slide WebPs (`480-960px` wide) under `1 MiB` total.

## Card recipe (6-card studio wall)

1. **`Watch · 2-3 highlight speaker turns`** - playable `<video controls playsinline preload="metadata" poster="...">` clips isolating key moments (disarming opening hook, core diagram or live-demo reveal, rhetorical climax/callback), each with timestamp jump buttons and a bright non-black poster frame.
2. **`Slide deck · 12-18 unique slides`** - extracted slide deck contact sheet showing pacing cadence, dark/light polarity inversions, section resets, and typography scale across timestamps.
3. **`Slide vs spoken · 4-6 verbatim pairings`** - exact slide thumbnail paired side by side with the verbatim spoken lines delivered over it, proving how visual evidence (unrounded numbers, citations, code/traces) and spoken voice divide labour instead of reading bullets aloud.
4. **`Diagrams & typography · 3-4 native close-ups`** - cropped native-resolution close-ups of actual diagrams, annotated terminal traces, semantic badge tables, or live demo UI states (never redrawn in fake CSS/SVG).
5. **`Speaker delivery · Listen blind`** - measured 96-bar RMS vocal envelope marking opening act, thesis turns, and applause/laugh-wave spikes alongside pause count and longest silence hold, plus 2-3 playable `.m4a` audio-only clips.
6. **`Craft · 5 holistic rules`** - `Feels`, 5 concrete mechanism rules covering deck polarity, slide-vs-voice sync, rhetorical structure, and vocal pause timing, plus a sharp `Avoid` line.
