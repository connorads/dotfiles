---
name: audio-eval
description: >-
  Audits and self-improves video and audio mixes using calibrated local DSP and
  specialist neural gates, visual audio-sheet plots, and loudness-matched blind
  listening galleries. Use when checking a rendered video or audio mix for
  loudness, true-peak overshoots, clipping, buried voiceover, voice-clone drift,
  off-brief sound effects, accidental vocals in instrumental music, or dead air,
  or when running bounded audio fix rounds on films made with canvas-film,
  HyperFrames, Remotion, or ElevenLabs. Not for generating voices/music/SFX,
  word-level transcription (use Scribe STT), or visual UI hill-climbing
  (use ui-hill-climb).
---

# Audio Eval

**Local audio evaluators are binary defect gates, not taste judges.** Every
local neural model collapses to coin-flip on studio-clean TTS casting and
correlates negatively with human taste when hill-climbed. Run deterministic DSP
and specialist neural checks strictly to **eliminate defects**, stop the moment
all gates go green, and escalate taste, casting, and final sign-off to a
loudness-matched blind judge or human listening gallery.

## Setup (once per machine)

Requires `uv` and `ffmpeg` on `PATH` (Apple Silicon recommended for MLX; CPU
fallback works for DSP, VAD, speaker verification, CLAP, and Audiobox).

```sh
scripts/audio_eval.py setup
```

`setup` creates isolated environments and pinned checkpoints under
`~/.cache/audio-eval/` (or `$XDG_CACHE_HOME/audio-eval`): `venv-core` for
`scripts/core_worker.py` (DSP, Silero VAD, WeSpeaker-ResNet34-LM, HF CLAP,
Meta Audiobox Aesthetics, sheet plots) and `venv-mlx` for
`scripts/jev_worker.py` (`Qwen-Audio-3.1-Jev-Tiny` + 20 KB `NISQA-Live` head).

## Pipeline commands

Run `scripts/audio_eval.py <cmd> ...` (EXECUTE; non-interactive; JSON stdout,
exit `0` on `PASS`/`WARN`, exit `1` on `FAIL`, exit `2` on usage/env error):

| Stage | Command | What it gates |
|---|---|---|
| Any audio / MP4 | `scripts/audio_eval.py dsp <file> [--target-lufs -15] [--manifest eval-manifest.json]` | LUFS, LRA, true peak (`<= -1.0 dBTP`), clip %, zero-drops `>= 100 ms`, Silero VAD ratio |
| Dry VO stems | `scripts/audio_eval.py vo <files...> [--ref-voice anchor.mp3] [--manifest eval-manifest.json]` | DSP + WeSpeaker-ResNet34-LM voice consistency (`cos >= 0.55`) + 20 KB `Jev-Tiny-NISQA-Live` acoustic defect gate (`>= 3.0`) |
| Sound effects | `scripts/audio_eval.py sfx <file-or-dir> (--prompt "..." \| --prompts map.json) [--negatives neg.json]` | DSP click/tail check + HF CLAP (`laion/clap-htsat-fused`) prompt fit and distractor alarm |
| Music cues | `scripts/audio_eval.py music <file> [--plan sections.json]` | 0.5 s RMS energy arc + LRA + early silent tail + Silero VAD vocal-leak check + Audiobox `CU`/`PQ` floor only |
| Full mix / MP4 | `scripts/audio_eval.py mix <file> [--timings timings.json] [--manifest eval-manifest.json] [--sheet out/audio-sheet.png]` | DSP + `Jev-Tiny` 160 ms Streaming SNR (per-line ducking) + Streaming VAD (missing VO, silence bleed) + boundary overlap warning + optional 4-panel visual sheet |
| Blind ear check | `scripts/audio_eval.py gallery <files...> [--eval-dir dir] -o out/listen.html` | Self-contained HTML player with WebAudio auto-LUFS matching and blind A/B labels |
| Optional cloud semantic check | `scripts/audio_eval.py cloud-check <file> --mode voice-acting\|sfx [--prompt "..."] [--provider gemini\|clef]` | Pointwise `gemini-decision-1` (`voice_acting`) or Cloudflare `clef-omni` (SFX sanity). Reads `GEMINI_API_KEY` or `CLOUDFLARE_AI_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` from env only. Never for pairwise A/B or acoustic faults. |

## Standing rules

1. **Gate 1 is always deterministic DSP.** Neural models normalise gain and miss
   `-35 LUFS` quiet tracks and `+0.2 dBTP` true-peak overshoots.
2. **Pass/fail only - never maximise local scores.** Stop the fix loop as soon
   as every binary gate passes. Chasing higher MOS/PQ replaces expressive acting
   with flat synthetic reads, flattens music arcs, and drifts voice clones.
3. **Declare intentional style in `eval-manifest.json`.** Put comedy dead-air
   cliffs, deliberate crosstalk overlaps, bleeps, and stylised reverb in the
   manifest so gates do not bully the mix into deleting artistic intent.
4. **Hard 3-round cap, 2-round stall pivot.** Map each failed gate to one narrow
   edit; if the same failure survives two rounds, pivot structurally (re-roll
   asset, split music cue, change voice model) or escalate to `gallery`.
5. **Never use local MOS or single-pass decision APIs for pairwise A/B.** For
   competing cuts or voice casting, loudness-match to `-16 LUFS` and run a
   2-way order-swapped generative MLLM judge or open `gallery` for a 30-second
   human listen.

## References

| When the task involves... | Read |
|---|---|
| Exact pass/warn/fail thresholds, `eval-manifest.json` schema, and the empirical ban list of broken metrics | [references/rubrics-and-banlist.md](references/rubrics-and-banlist.md) |
| The 3-round anti-Goodhart fix loop, defect-to-edit mapping, blind MLLM handoff, and human sign-off triggers | [references/loop-protocol.md](references/loop-protocol.md) |

## Neighbours

`canvas-film` owns script, TTS, timeline, canvas rendering, and `Scribe v2`
word-level sync; `audio-eval` plugs in after `tts`, `music`, `sfx`, `mix`, and
`render` as its acoustic gate. `ui-hill-climb` owns visual UI iteration loops.
`tests/` holds pytest regression checks for the bundled CLI and DSP gates.
