---
name: agy-imagegen
description: >-
  Generates and edits raster images and transparent PNG cutouts with Google
  Nano Banana 3 on the Google account Antigravity CLI is signed in with, so no
  GEMINI_API_KEY is needed. Use when an agent other than Antigravity (Claude
  Code, Codex, pi, opencode) is asked to generate, create, draw, render or edit
  an image with Nano Banana or Gemini: a photo, illustration, hero or banner,
  sprite, texture, product or UI mockup, or transparent cutout. Not for
  animated GIFs, SVG, HTML/CSS or diagrams.
---

# agy-imagegen

`scripts/agy_imagegen.py` (EXECUTE; stdlib Python 3.9+; run via its absolute
path or from this skill's directory) runs one minimal Antigravity turn through
`agy acp` using a throwaway custom agent restricted to `generate_image`.
Antigravity uses its own Google sign-in, so each machine needs only `agy` on
`PATH` and one `agy login`. Never ask the user for a Gemini API key, and never
read or copy Antigravity's credentials.

```bash
scripts/agy_imagegen.py "<prompt>" -o <out.jpg|out.png> \
  [--aspect 1:1|2:3|3:2|3:4|4:3|9:16|16:9] [--background opaque|transparent] \
  [-r <image> ...] [--model <slug>] [--force]
```

- It prints one JSON line (`path`, `mode`, `format`, `size`, `aspect`,
  `background`, `prompt_verbatim`, `model`, `seconds`). Inspect the output file
  after each run before calling the result done.
- `prompt_verbatim: false` means the model altered the prompt before calling
  `generate_image`. The wording it sent is on stderr. Check the image against
  the original request.
- Passing `-r` switches to an edit: up to 5 reference images (JPEG, PNG, WebP
  or GIF) go into `ImagePaths`. Name each image's role in the prompt and list
  what must stay unchanged.
- `-` as the prompt reads it from stdin. Use this for long, structured prompts.
- A call takes about 15-30 s and around 2.7k-3.1k tokens on
  `gemini-helium-low`, plus image quota. Avoid large unattended bursts against
  consumer plans.

## Controls and limits

- **Opaque JPEG vs transparent PNG.** Nano Banana 3 writes baseline RGB JPEGs
  for opaque images (for example `1024x1024` for `1:1` and `1344x756` for
  `16:9`) and 8-bit RGBA PNGs for transparent cutouts. Use `.jpg`/`.jpeg` with
  default `--background opaque`, and `.png` with `--background transparent`.
  The script appends a transparent-background cue when missing from the prompt
  and fails if the output lacks an alpha channel. Convert opaque JPEGs
  afterwards if you need PNG (`sips -s format png out.jpg --out out.png` on
  macOS, or `magick out.jpg out.png`).
- **No animated GIFs.** Use `codex-imagegen --gif` when you need a looping GIF.
- **Aspect ratios are native.** Pass `--aspect` (`1:1`, `2:3`, `3:2`, `3:4`,
  `4:3`, `9:16` or `16:9`); default is `1:1`. Resize or crop afterwards to hit
  exact pixel dimensions.
- **No overwrite without `--force`.** Write variants to sibling names
  (`hero-v2.jpg`).
- **Session cleanup.** Each run removes its throwaway conversation record via
  `agy conversations clean -y <sessionId>` (pass `--keep-session` to retain it
  for debugging). Antigravity keeps the raw artifact under
  `~/.gemini/antigravity-cli/brain/<sessionId>/`.
- **The wrapper model.** The turn picks the newest fast low-effort Gemini model
  (`gemini-helium-low`, available on all plans; falling back to
  `gemini-4-hydrogen-low`, `gemini-4-carbon-low`, or session default) via ACP
  `session/set_config_option`, which does not modify
  `~/.gemini/antigravity-cli/settings.json`. The image model itself (Nano
  Banana 3 on personal Google Accounts) is chosen server-side.

## Failures

- **`Antigravity has no sign-in here`.** Tell the user to run `agy login` (or
  `agy acp --login` over SSH) on this machine. Never read or copy
  `~/.gemini/antigravity-cli/antigravity-oauth-token`.
- **`Antigravity image quota is used up`.** Report the error and stop. Do not
  retry in a loop.
- **`Antigravity denied the request` (`403` / Terms).** Stop immediately and
  show the exact message to the user.
- **`Antigravity made no image`.** The error carries Antigravity's reason. Do
  not rephrase a prompt to get round a content block.
- **Any ACP protocol error.** Update Antigravity CLI first (`agy update`;
  1.5.30 works), then fall back to a plain headless run:
  `agy -p "Generate an image of <prompt> and reply with the saved file path"`.
- **Sandboxed sessions.** `agent-sandbox` blocks Antigravity's login and Google
  endpoints. Hand the exact command to the user to run outside it.

`tests/` holds the CLI contract against a stand-in `agy` executable:
`uv run --with pytest python -m pytest tests`.
