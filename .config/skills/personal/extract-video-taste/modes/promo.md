# Promo mode (15s-3m launch, brand, and motion-design videos)

Use this mode for short moving-image pieces (`15s-3m`): product launch videos, brand films, commercials, motion-design reels, and explainers.

## Header fields

Start `<body>` with `VIDEO` and `Subtype: promo`:

```html
<!--
VIDEO · SHORT DESCRIPTIVE TITLE
Source:   <url> · <duration>s · <fps>fps
Author:   <studio, brand, or director>
Subtype:  promo
Facets:   pacing, silence, dialogue, motion, typography, sound-design
Homage:   product-video, launch-trailer, cold-open, brand-world
Feels:    one concrete sentence naming the tone, rhythm, and contrast
Rules:    - 3-5 single-line rules citing real timings, silences, audio shifts, or framing
Avoid:    concrete defaults that ruin this style
Tags:     kebab-case brand, studio, or format nouns
-->
```

## Media slicing

Short promos fit cleanly as one compressed faststart full clip alongside hand-picked beat stills and optional move/audio cuts:

```sh
python3 scripts/probe_video.py slice <video-path> --out <out-dir>/<slug>/media \
  --full \
  --beats 0.5,2.5,10.5,16.0,23.0 \
  --clip matchcut:0:13.8 \
  --audio ticks:0:10.0
```

Keep Git-committed beat stills compact (`~150-500 KB` total WebP). Store `full.mp4`, `clip-*.mp4`, and `audio/*.m4a` outside Git (local CAS / R2 via `kb-media pack` when in a KB repo).

## Card recipe (5-7 cards)

Pick cards by what actually drives the video rather than forcing every promo into one template:

- **Always include:**
  1. **`Watch · Full clip`** - playable `<video controls playsinline preload="metadata" poster="...">` with timestamp jump buttons for major beats. Always set `poster` to a bright representative beat still so dark openings never render as black rectangles.
  2. **`Contact sheet · 12-18 real beats`** - hand-picked stills at actual narrative/visual turns (never blind uniform intervals), captioned with timestamp and a 3-5 word beat label.
  3. **`Craft · 5 rules`** - crisp `Feels`, 4-5 concrete rules citing real timings/mechanisms, and a one-line `Avoid`.
- **Add for dialogue, comedy, or narrative promos:**
  - **`Script, silence & pacing`** - verbatim spoken lines interleaved with measured silence gaps (`1.3 s`, `2.65 s`) paired with small real thumbnails.
  - **`Move 1..4`** - short `3-15 s` real clips with sound isolating specific turns (hook/misdirect, silence beat, tonal pivot, ending slam).
- **Add for sound-driven, music-led, or optical/cinematic promos:**
  - **`Audio only · Listen blind`** - the measured 96-bar RMS envelope plus 2-3 playable `.m4a` clips (`<audio controls>`) isolating distinct dynamic acts so a viewer hears the sound design without visuals.
  - **`Optics / BTS`** - real behind-the-scenes frames or shader/process diagrams when the source ships them.
