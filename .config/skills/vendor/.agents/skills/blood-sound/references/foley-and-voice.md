# Foley and voice

## Foley

There are 13 cue-triggered `FoleyModel` engines that render an `SfxTimeline` (the three 48 kHz
keyboard, tactile and whoosh engines below, plus 10 rate-aware SFX/body engines) alongside the
continuous rate-aware `FireFoley` and `RainThunderFoley` engines. See [sfx-pack.md](sfx-pack.md) for
all 12 rate-aware engines, the 143-preset `sfx_catalog`, and `./scripts/sounds sfx`.

| Engine | Makes | How to schedule it |
| --- | --- | --- |
| `MechKeyboard` | Typing and single keys | `schedule_typing` |
| `TactileSynth` | Clicks, toggles, latches, pops, taps | `TactilePreset.<Name>.cue`, `schedule_dial_ratchet` |
| `WhooshSynth` | Whooshes, swipes and sweeps | `WhooshSynth.cue_at_peak`, `WhooshSynth.from_spring` |

A timeline belongs to one engine, because presets are stored as numbers. To combine engines, render
each one and mix the buffers.

### An interface sequence

```blood
pub fn render_ui(out_path: str) needs { std.sys.Fs } fails { sounds.SoundError } {
    let tl = sounds.SfxTimeline.new(2.5)
    tl.push(sounds.tactile_cue(.UiClick, 0.10, 0.72, 1))
    tl.push(sounds.tactile_cue(.ToggleOn, 0.50, 0.76, 2))
    sounds.schedule_dial_ratchet(mut tl, 0.90, 12, 24.0, 78.0, 0.65, 40)
    tl.push(sounds.tactile_cue(.LockLatch, 1.90, 0.82, 3))
    tl.sort()

    let synth = sounds.TactileSynth.new()
    let raw = sounds.render_sfx_timeline(mut synth, tl, 40)
    sounds.io.write_wav(out_path, sounds.normalize_sfx_peak_rms(raw, -18.0, -2.4))?
}
```

- The last argument of `tactile_cue` is a tag. Give repeated sounds different tags so they vary.
- **Make the timeline long enough.** `SfxTimeline.push` drops a cue that starts past the end; use
  `SfxTimeline.try_push` (returns `false` when dropped) to detect it. Leave room for the last sound
  to ring.
- **Sorting is automatic.** `render_sfx_timeline` and `render_sfx_timeline_into` order unsorted cues
  automatically (the latter without allocating); call `sort()` first for large lists.
- `normalize_sfx_peak_rms` changes gain only. It does not limit, so transients stay sharp. Use a
  ceiling of -2.4 dB to keep true peak under -1.8 dBTP.

### Typing

```blood
sounds.schedule_typing(mut tl, "git status\n", 0.05, 100.0, sounds.SwitchPreset.Topre.to_u16(), 21, 0.16)
```

The arguments after the text are the start in seconds, words per minute, switch, seed and stereo
spread. `\n` presses Enter, a space presses the space bar and byte `0x08` presses Backspace.

### Motion

`WhooshSynth.from_spring` takes the start time, stiffness, damping, mass and distance of a spring, then
the preset number, start pan, end pan and tag. The whoosh peaks when the spring moves fastest.

```blood
tl.push(sounds.WhooshSynth.from_spring(0.08, 620.0, 36.0, 0.9, 1.0, 1, -0.75, 0.75, 301))
```

`WhooshSynth.cue_at_peak` places the loudest moment at a time you choose. Use it to land on a cut. Its
arguments are the peak time, duration, peak position within the sound, preset number, velocity, size,
start pan, end pan and tag. `WhooshPreset.<Name>.to_u16()` gives the preset number.

### Demos

```sh
./scripts/sounds build sfx_keyboard
./target/sfx_keyboard render-demos target/keys
./scripts/sounds build sfx_tactile
./target/sfx_tactile render-demos target/tactile
./scripts/sounds build sfx_whoosh
./target/sfx_whoosh render-demos target/whoosh
```

## Voice repair

```sh
./scripts/sounds voice-clean in.wav target/clean.wav --preset narrator --json
./scripts/sounds voice-clean in.wav target/clean.wav --preset room_rescue --removed target/removed
```

`--removed` writes residual WAVs for three stages only: breath control (`breaths.wav`), de-click
(`clicks.wav`) and de-ess (`ess.wav`). If you can see words in those files, those stages are too
strong. Other stages (hum, plosive, noise and reverb removal, plus the rumble filter, compressor,
narrator tone and soft sibilance pass) do not write separate `--removed` files, so compare the
cleaned file directly against the original to check them. Other flags are `--dehum <hz>`, `--deplosive <0-10>`, `--dereverb <db>`, `--lufs <n>` and
`--single-channel`. Optional pre-repair flags (all off by default so existing runs stay bit-identical)
are `--declip`, `--decrackle`, `--dewind`, `--phase-rotate`, `--deharsh` and `--rider`; they run in
that order before the main preset chain and also do not write `--removed` files.

| Preset | Use for |
| --- | --- |
| `raw` | No change. A baseline for comparisons. |
| `institute` | Clear speech. The default. |
| `institute_soft` | The same, with softer sibilance |
| `narrator` | Narration |
| `warm_narrator` | Narration with more body |
| `singing_clean` | Singing |
| `room_rescue` | A roomy or noisy recording |
| `percussive` | Beatboxing and mouth percussion |
| `deep_natural` | Heavy mouth-click and trailing-sibilance repair (`VoiceRepairPreset.DeepNatural`; `--removed` writes `clicks.wav`, `ess.wav` and a silent `breaths.wav`) |

Input must be between 0.25 and 900 seconds, at 16 to 192 kHz, and louder than about -60 LUFS. Shorter,
longer or silent files fail with a `VoiceError`.

Mono loudness is measured as two equal channels, which reads 3.01 LU higher than one channel. Pass
`--single-channel` if the target you were given is for a mono file.

## Voice effects

```sh
./scripts/sounds voice-mod in.wav target/tuned.wav --preset tune_natural --key 2 --scale minor
```

Presets are `tune_natural`, `tune_firm`, `deeper`, `brighter`, `octave_down`, `harmony_third`,
`double`, `vocoder`, `whisper` and `phone`, plus the studio vocal FX presets `megaphone`,
`walkie_talkie`, `am_radio`, `intercom`, `air_exciter`, `talkbox`, `vocoder32`, `doubler`,
`harmony_dark_trio`, `harmony_octave`, `harmony_gospel`, `harmony_fifth` and `pitch_correct`. For
`deeper`, `brighter` and `octave_down`, `--strength` scales both pitch and formant shifts (`0`
bypasses, `0.5` halves, `1` applies the full shift). For the other presets, `--strength` (`0..1`)
sets wet mix, double level or pitch-correction amount. `--key` is a pitch class, where C is 0.

## Melody, beats and prosody

```sh
./scripts/sounds transcribe hum.wav --mode melody --kind hum --json
./scripts/sounds transcribe beatbox.wav --mode beats --json
./scripts/sounds prosody speech.wav --text "exactly what was said" --sheet target/prosody.png --json
```

Prosody returns phrases, syllables, stress, pauses, key and tempo. Pass the exact transcript. Word
alignment spreads the text you give it over the syllables it finds, so wrong text gives wrong word
times without an error. For known word times, use `--words-json <file>`.

In code, run `track_pitch`, then `extract_prosody`, then `align_transcript_text`. `sketch_song` turns a
melody, a beat or a `ProsodyMap` into an accompaniment in one of 11 moods.

```blood
pub fn clean_and_read(take_path: str, out_path: str, words: str) -> str
needs { std.sys.Fs } fails { sounds.SoundError, sounds.VoiceError } {
    let take = sounds.io.read_wav(take_path)?
    let cleaned = sounds.clean_voice(take, sounds.CleanPreset.Narrator.spec())?
    sounds.io.write_wav_mono(out_path, cleaned.audio)?

    let mono = sounds.voice_mono_input(cleaned.audio)
    let rate = sounds.voice_rate(cleaned.audio)
    let pitch = sounds.track_pitch(mono.view_of(), rate, sounds.PitchSpec {})
    let prosody = sounds.extract_prosody(mono.view_of(), rate, pitch, sounds.ProsodySpec {})
    sounds.align_transcript_text(mut prosody, words)
    sounds.prosody_summary_table(prosody)
}
```

Voice recordings are private. Keep them out of Git, issues and example files, and write output under
`target/`.
