---
name: codex-imagegen
description: >-
  Generates and edits raster images with gpt-image-2 on the ChatGPT
  subscription Codex is signed in with, so no OPENAI_API_KEY is needed. Use
  when an agent other than Codex (Claude Code, pi, opencode) is asked to
  generate, create, draw, render or edit an image: a photo, illustration,
  hero or banner, sprite, texture, product or UI mockup, or a transparent
  cutout. Also use for restyling or editing an existing image file. Not for
  SVG, vector, HTML/CSS or diagram output.
---

# codex-imagegen

`scripts/codex_imagegen.py` (EXECUTE; stdlib Python 3.9+; the path is
relative to this skill's directory, so cd there or use the absolute path) runs
one minimal Codex turn through `codex app-server`. The turn's only job is a
single call to Codex's built-in `image_gen` tool. Codex uses its own login, so
each machine needs only `codex` on `PATH` and one `codex login`. Never ask the
user for an OpenAI API key, and never read or copy Codex's credentials.

```bash
scripts/codex_imagegen.py "<prompt>" -o <out.png> [--background opaque|transparent] \
  [-r <image> ...] [--force] \
  [--gif [--frames 2-16] [--frame-ms 20-2000]]
```

- It prints one JSON line (`path`, `mode`, `size`, `background`,
  `prompt_verbatim`, `model`, `seconds`). Look at the file after each run
  before calling the result done.
- `prompt_verbatim: false` means the model reworded the prompt. The wording it
  used is on stderr. Check the image against the original request.
- Passing `-r` switches to an edit: up to 5 images go in as edit targets or
  references. Name each image's role in the prompt, for example "Image 1:
  edit target; Image 2: style reference". List what must stay unchanged.
- `-` as the prompt reads it from stdin. Use this for long, structured prompts.
- A call takes about 15-40 s and up to about 17k Codex tokens, plus image
  quota. Run independent images in parallel (`&` then `wait`), one call per
  distinct asset.

## Controls that behave differently from the API docs

- **There is no size argument, because the server ignores size for ChatGPT
  sign-ins.** It takes the aspect ratio from the prompt. Put the shape in words:
  "Portrait orientation, 2:3 aspect ratio" returned 1024x1536, and "21:9" came
  back at about 2.33:1 (1916x821). The ratio is followed roughly and the output
  is not a standard size, so resize or crop afterwards to hit exact pixels (for
  example `sips -z`).
- **There is no quality argument.** Codex's `image_gen` tool always asks for
  `auto`.
- **Editing a transparent cutout.** The default background is opaque, and an
  opaque edit bakes the cutout's hidden edge noise into the picture. Pass
  `--background transparent` again, or flatten it first
  (`magick in.png -background white -flatten ref.png`).
- `--background transparent` returns real alpha, but that alpha is soft: the
  subject sits at about 251-253 rather than 255, faint noise runs out to the
  canvas edges, and some edges have a colour fringe. For an asset that needs
  crisp alpha, clamp it (under about 16 to 0, over about 240 to 255) and trim
  to the content, for example with Pillow.
- **One image per call.** The server ignores `n` (`n: 2` returned one image,
  checked 2026-09-28). For variations, run several calls in parallel.
- The script refuses to overwrite `-o` without `--force`. Write variants to
  sibling names (`hero-v2.png`).
- **Edits reject some phone photos.** A Pixel "UHDR" JPEG (16-bit) came back
  `400 invalid_image_file`. Re-save every `-r` input as an 8-bit PNG first
  (`magick in.jpg -depth 8 -strip ref.png`).

## Animated GIFs

`--gif` returns a looping GIF, and `-o` must end in `.gif`. It switches on
Codex's `image_generation_animation` feature for that one run. Server defaults
are 9 frames at 200 ms. If GIF output is refused, make the frames as PNG edits
of one base image and join them with `magick -delay 20 -loop 0 f*.png out.gif`.

- To change a GIF, do not pass the GIF as `-r`. Split its frames into a
  spritesheet with equal cells in a regular grid, pass that, and set `--gif`.
  This is the procedure Codex's tool description gives the model.

## The image model

Codex and the server pick the image model, so a new one needs no change here.
The turn itself runs on the newest `luna` model Codex offers, or on Codex's
default when there is none. That model only copies the arguments across.

## A consistent set of characters or assets

Separate generations drift in style. What held a five-person cast together
(checked 2026-09-25):

1. Generate the first asset from its photo, and look at it until it is right.
2. Pass that asset as a second `-r` for every other one: "Image 2: style
   reference only - match its style, colouring, border and framing, but do NOT
   copy its person".
3. Make expression or pose variants as edits of the finished asset: "Keep
   EVERYTHING identical - same pose, framing, border and background. Change
   ONLY the mouth". Variants come back at the same size and framing, so
   swapping the whole image works as a stop-motion replacement (for example
   a talking mouth).
4. Rebuild a hidden part of a face (another head in front of it, a hand)
   with a photographic edit of the crop first, then caricature the result.

## Failures

- **`Codex has no ChatGPT sign-in here`.** Tell the user to run `codex login`
  on this machine. Do not copy a login from another machine: refresh tokens
  are single-use, so shared copies sign each other out.
- **`image quota is used up`.** Report the reset time from the error. Do not
  retry in a loop.
- **`Codex made no image`.** The error carries Codex's reason. Do not rephrase
  a prompt to get round a content block.
- **Any app-server protocol error.** The interface is experimental. Update
  Codex first (0.177.4 and 0.180.0 work), then fall back to a full agent run:
  `codex exec --skip-git-repo-check -s workspace-write "Use the imagegen
  skill to generate <prompt>, then copy the result to ./<out.png> and print
  its path"`. This is slower and uses several times the tokens.
- **Sandboxed sessions.** `agent-sandbox` blocks Codex's login and
  `chatgpt.com`. Hand the exact command to the user to run outside it.

Codex also keeps its own copy of each image in
`${CODEX_HOME:-~/.codex}/generated_images/`.

For prompt structure (use-case slug, subject, style, composition, verbatim
text, constraints), Codex's bundled skill is a good reference:
`${CODEX_HOME:-~/.codex}/skills/.system/imagegen/references/prompting.md`.

`tests/` holds the CLI contract against a stand-in `codex` executable:
`uv run --with pytest python -m pytest tests`. `scripts/codex_app_server.py` is
shared with `codex-audiogen`; change both copies together.
