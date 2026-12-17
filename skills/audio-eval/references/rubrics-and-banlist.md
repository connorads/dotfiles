# Rubrics, Creative-Intent Manifest & Ban List

Exact pass/warn/fail thresholds and banned metrics derived from local Apple
Silicon benchmarks (443 human-rated public clips + controlled 7-condition fault
injection + real multi-cut video mixes, verified 2026-12-08).

## Gate thresholds

| Command | Check | PASS | WARN | FAIL | Notes |
|---|---|---|---|---|---|
| `dsp` | Integrated loudness (LUFS) | `target +/- 1.5` | `target +/- 2.5` | outside `+/- 2.5` | Default target `-15.0 LUFS` (`-14` web, `-16` explainer) |
| `dsp` | True peak (`ebur128`) | `<= -1.0 dBTP` | `-1.0..-0.5` | `> -0.5 dBTP` | Target `-1.5 dBTP`; prefer `aac_at` on macOS over native `aac` |
| `dsp` | Hard clipped samples (`>= 0.995`) | `0.00%` | `<= 0.05%` | `> 0.05%` | Exact sample-level check |
| `dsp` | Unplanned zero-drops (`>= 100 ms`) | `0` | - | `>= 1` | Ignores leading/trailing trim and `exempt_silences` |
| `vo` | `WeSpeaker-ResNet34-LM` cosine vs anchor | `>= 0.55` | `0.50..0.55` | `< 0.50` | Same character/clone check; distinct cast members should stay `< 0.50` |
| `vo` | `Jev-Tiny-NISQA-Live` (20 KB head, dry VO) | `>= 3.40` | `3.00..3.40` | `< 3.00` | Dry VO stems only; honours `exempt_stylized_vo` |
| `sfx` | `HF CLAP` (`laion/clap-htsat-fused`) prompt fit | `cos >= 0.15` and beats distractors | `0.05..0.15` | `< 0.05` or distractor wins by `>= 0.08` | Concrete foley `>= 0.5 s`; skip strict ranking on `< 0.5 s` abstract UI clicks |
| `music` | `Silero VAD` accidental-vocal ratio | `<= 3%` frames | `3%..8%` | `> 8%` | Free local pre-screen before Scribe STT |
| `music` | `Meta Audiobox` `CU` / `PQ` floor | `CU >= 6.5`, `PQ >= 7.0` | `CU 5.8..6.5` or `PQ 6.3..7.0` | below WARN | **Floor only - never maximise.** Drop `PC`. |
| `music` | Early silent tail (`< -45 dBFS`) | `<= 1.0 s` | `1.0..2.0 s` | `> 2.0 s` | Catches AI music cues that end early |
| `mix` | `Jev-Tiny` 160 ms Streaming SNR per line | `mean >= +8 dB` | `+4..+8 dB` | `< +4 dB` | Honours `exempt_low_snr_lines` (e.g. intentional chaos beats) |
| `mix` | `Jev-Tiny` 160 ms Streaming VAD per line | `mean >= 0.35` | `0.20..0.35` | `< 0.20` | Catches muted or dropped VO lines |
| `mix` | `Jev-Tiny` Streaming VAD in planned silence | `max <= 0.30` | `0.30..0.50` | `> 0.50` | Catches voice/reverb bleeding into dead-air beats |
| `mix` | `Jev-Tiny` boundary `speech_overlap` Noul | `< 0.85` | `>= 0.85` | - | Soft warning outside `exempt_overlaps` |

## Creative-intent manifest (`eval-manifest.json`)

Place alongside a project's mix config (or pass via `--manifest`). Every
exemption requires a short `reason` so the human sign-off gallery surfaces it.

```json
{
  "target_lufs": -15.0,
  "max_true_peak_dbtp": -1.0,
  "exempt_silences": [
    { "start": 19.09, "end": 20.34, "reason": "deliberate comedy dead-air cliff" }
  ],
  "exempt_overlaps": [
    { "start": 16.05, "end": 16.17, "reason": "intentional interruption cut-in" }
  ],
  "exempt_stylized_vo": [
    { "id": "vo-01", "reason": "cavernous tunnel reverb sound design" }
  ],
  "exempt_low_snr_lines": [
    { "id": "line-01", "reason": "chaotic typing-burst intro gag" }
  ]
}
```

## Empirical ban list (do not re-introduce)

Every item below failed live benchmark verification (verified 2026-12-08):

- **Never maximise any local MOS or aesthetic score (`Audiobox`, `SCOREQ`, `UTMOSv2`, `SQUIM`, `Jev-Tiny`):** Every local neural model correlated negatively (`rho = -0.09..-0.60`) with human cut rankings, rewarded flat synthetic Kokoro over expressive acted ElevenLabs takes, and collapsed to coin-flip (`40.0-57.5%`) on studio-clean commercial TTS.
- **Never use `Meta Audiobox PC` (Production Complexity):** Inverted negatively on both speech (`-0.561` SRCC) and AI music (`-0.143` SRCC).
- **Never use `Meta Audiobox PQ`/`CE` for VO ducking or music energy arcs:** Inverts on `-3 dB` music burying speech (`7.57 > 7.26` clean) and rewards compressed flat-energy music (`LRA 6.4 LU`) over dynamic narrative builds (`LRA 12.9 LU`).
- **Never use base `Jev-Tiny` NISQA 1-5 (`Score` without the 20 KB `NISQA-Live` head):** Inverts to `5.00` on `10x` hard clipping and `-3 dB` buried speech.
- **Never use `Jev-Tiny` for speaker verification:** `65.2%` accuracy on British TTS pairs (`23/60` same-accent false accepts). Use `WeSpeaker-ResNet34-LM` (`1.000` AUC).
- **Never use `Jev-Tiny`, `gemini-decision-1`, or `Clef-omni` for pairwise A/B comparisons:** All three showed severe slot bias (`90.6%`, `73.8%`, `95.0%`) and coin-flip TTS accuracy (`42.5-47.5%`).
- **Never use `gemini-decision-1` or `Clef-omni` for acoustic fault detection:** Both missed `0 dB` noise, `10x` clipping, `150 ms` dropouts, and `-3 dB` buried music (`P(defect) <= 0.15`).
- **Never use `streaming_vad` line-span F1 for subtle global sync drift:** Dense narration stays `~0.88` F1 even under `+2.0 s` shift. Use `Scribe v2` word timestamps for sync.
- **Never use `laion/clap-htsat-fused` for PAM quality scoring:** Drops to `+0.145` SRCC on music quality (PAM requires Microsoft `MS-CLAP`). Use `laion/clap-htsat-fused` strictly for semantic text-to-SFX alignment.
