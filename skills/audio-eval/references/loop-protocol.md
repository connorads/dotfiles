# Self-Improvement Loop Protocol

How an agent uses `audio-eval` to fix real audio defects without Goodharting
the film.

## The loop

```text
Stage build (VO / SFX / Music / Mix)
  -> run scripts/audio_eval.py <stage>
  -> all binary gates PASS? -> STOP immediately (do not chase higher numbers)
  -> FAIL predicate(s)?
       -> round <= 3 and defect is new: apply one mapped parameter edit, re-render, re-test
       -> same defect persisted >= 2 rounds: structural pivot (new asset / split cue / new voice)
       -> round > 3: stop and open scripts/audio_eval.py gallery for human review
```

## Defect-to-edit routing

Map every failing predicate to a single narrow, reversible edit. Reject any
edit that fixes one gate while turning another gate red (Pareto non-regression).

| Failed predicate | First-round parameter edit | Second-round structural pivot |
|---|---|---|
| `true_peak > -1.0 dBTP` | Re-encode with 2-pass linear `loudnorm` (`TP=-1.5`) and `aac_at` (on macOS) | Lower mix headroom gain by `2 dB` before limiter |
| `lufs_out_of_range` | Run 2-pass linear `loudnorm` to target LUFS (avoid single-pass dynamic) | Rebalance stem gains before mastering bus |
| `clip_pct > 0.05%` | Lower offending stem gain before summing bus | Re-generate clipped TTS/SFX stem at lower expressiveness/gain |
| `zero_drops >= 1` | Inspect exact timestamps on `audio-sheet.png`; fix splice/fade or `adelay` | Re-generate corrupted stem or add `exempt_silences` if intentional |
| `wespeaker_cos < 0.55` | Re-roll TTS line with higher voice-similarity setting | Switch TTS model (e.g. `eleven_v4` high-similarity) and verify anchor |
| `nisqa_live < 3.0` (dry VO) | Re-roll TTS take (or check ffmpeg resample/bitrate chain) | Change voice/model or add `exempt_stylized_vo` if FX is intentional |
| `clap_off_brief` (SFX) | Re-roll SFX seed once | Rewrite SFX prompt with concrete physical sound nouns, or swap foley asset |
| `music_vocal_leak` | Add `"No vocals, purely instrumental."` and re-generate cue | Switch music prompt away from vocal-adjacent genres (choir, pop ballad) |
| `music_quality_floor` (`CU < 6.5` or `PQ < 7.0`) | Re-generate cue | Simplify music prompt to 2-3 clear instruments and fixed tempo |
| `music_early_tail` | Ask generator for `2-3 s` longer duration than the section needs | Loop clean bar boundary or cross-cut on a story beat |
| `snr_dip < 4 dB` at `[t0, t1]` | Deepen bed/SFX ducking by `3-4 dB` over `[t0-0.15, t1+0.20]` | Shift colliding transient SFX by `0.15-0.30 s` off the spoken word, or declare `exempt_low_snr_lines` |
| `missing_vo` (`vad < 0.20`) | Check muted track, wrong `adelay`, or empty stem file in mix script | Re-generate missing line and rebuild timeline |
| `silence_bleed` (`vad > 0.50`) | Trim reverb tail or add hard volume gate on the planned silence span | Shift adjacent cue boundary by `0.2 s` |
| `overlap_warning` (`>= 0.85`) | Increase `gap` between the colliding lines in timeline | Keep and record in `exempt_overlaps` if crosstalk is deliberate |

## Reading `audio-sheet.png`

When `mix --sheet out/audio-sheet.png` flags failures, inspect the generated
PNG directly. It aligns four tracks on one shared time axis:

1. Waveform envelope (shows clipping flat-tops and hard zero-drops).
2. Log-mel spectrogram (shows broadband noise, risers, and vocal formants).
3. 160 ms `Jev-Tiny` rolling SNR curve with shaded fail (`< 4 dB`) and warn
   (`4-8 dB`) bands.
4. `Jev-Tiny` VAD curve overlaid with scripted `timings.json` line bars and
   red defect markers.

## Subjective taste, casting & blind sign-off

Local gates cannot judge prosody, comedic timing, or voice casting. When two
passing cuts or takes compete:

1. **Optional fast pointwise check (`cloud-check`):** Use `--mode voice-acting`
   (`gemini-decision-1`) to spot robotic-vs-expressive voiceover drops, or
   `--mode sfx` (`clef-omni`) as a second opinion on ambiguous SFX.
2. **Blind pairwise generative MLLM judge:** Loudness-match both candidates to
   `-16 LUFS` in `/tmp`, strip names to `A`/`B`, hide round numbers and targets,
   inject the `audio-eval` JSON telemetry so the judge never guesses loudness
   or clipping, and run **both `[A, B]` and `[B, A]`** in fresh sessions. Accept
   a winner only on 2/2 order agreement.
3. **Mandatory 30-second human gallery (`scripts/audio_eval.py gallery`):**
   Always generate a loudness-matched HTML listening page and ask the user to
   listen before:
   - Locking a primary narrator voice or switching TTS models.
   - Resolving a split/tied blind MLLM comparison.
   - Keeping any `exempt_*` creative-intent override.
   - Promoting a render to final release.
