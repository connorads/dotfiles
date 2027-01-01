# Your first piece

Start with a `Piece` for music and a `Score` for grooves, cues and loops. Both render offline.

## A two-bar piece

Save this as `examples/scores/night_sketch.blood`.

```blood
/// `night_sketch`: two bars of piano, bass and brushes.
namespace sounds_examples.night_sketch

priv fn build() -> sounds.Piece {
    let clock = sounds.BeatClock.new(76.0, 2)

    let piano = sounds.PartBuilder.new("piano", "jazz_grand")
    piano.motif(0.0, sounds.Motif.chord([50u8, 57u8, 60u8, 64u8, 65u8], 3.6, 0.52).chord_roll(0.02, -0.03))
    piano.motif(4.0, sounds.Motif.chord([55u8, 59u8, 64u8, 65u8, 69u8], 3.6, 0.48).chord_roll(0.02, -0.02))
    let pedal = sounds.PianoRig.new()
    pedal.pedal_change(0.0, 0.12, 0.85)
    pedal.pedal_change(4.0, 0.14, 0.85)
    pedal.sustain.set(7.8, 0.0)
    piano.piano_rig(pedal)

    let bass = sounds.PartBuilder.mono_part("bass", "upright_bass")
    bass.note(0.0, 1.8, 38u8, 0.66)
    bass.note(2.0, 1.8, 45u8, 0.58)
    bass.note(4.0, 3.4, 43u8, 0.64)
    bass.mix.gain_db.set(0.0, -2.0)

    let drums = sounds.DrumPartBuilder.new("brushes", sounds.DrumKitSpec { style: .JazzBrush, seed: 7 })
    drums.brushes.stir(0u8, 0.0, 7.6, 0.50, 0.40, 0.34, 0.6)
    drums.hit(clock, 0, 0.0, .Kick, 0.24)
    drums.hit(clock, 1, 0.0, .Kick, 0.22)
    drums.mix.gain_db.set(0.0, -6.0)

    let piece = sounds.Piece.new("night_sketch", move clock)
    piece.tail_s = 1.6
    piece.master_gain_db = 6.0
    piece.add_part(move piano)
    piece.add_part(move bass)
    piece.add_drums(move drums)
    piece
}

pub fn main() -> u8 {
    provide { std.sys.Host } {
        let out = sounds_examples.runner.resolve_out_path("target/night_sketch.wav")
        let piece = build()
        let issues = piece.lint()
        for i in 0..issues.len() {
            let it = issues.view_of()[i]
            std.sys.Stdio.eprintln("${it.code} (${it.part}): ${it.detail}")
        }
        if sounds.lint_has_errors(issues.view_of()) { return 1u8 }
        let buf = piece.render(sounds.SampleRate.studio()) catch {
            e => { std.sys.Stdio.eprintln(e.detail); return 1u8 }
        }
        sounds.io.write_wav(out, buf) catch {
            e => { std.sys.Stdio.eprintln(e.detail); return 1u8 }
        }
        0u8
    }
}
```

```sh
./scripts/sounds render night_sketch target/night_sketch.wav
./scripts/sounds spec target/night_sketch.wav target/night_sketch.png
```

Bars and beats start at 0. Beat 4.0 is the start of the second bar in 4/4. Notes are MIDI keys, and
60 is middle C.

## Add tempo and phrasing

- `clock.tempo_ease(1, 2.0, 66.0, .InOutSine)` slows down toward the third beat of the second bar.
- `clock.meter(1, 3u8, 4u8)` changes that bar to 3/4. `clock.swing(0, 0.62)` swings from the start.
- `Motif` methods return new motifs, so you can chain them:
  `call.transpose(-2).scale_vel(1.06).humanize(11, 0.008, 0.03)`.
- `Seq` keeps a running beat position, so inserting a section moves what follows.
- An automation track holds a value with `set` and moves to one with `lin_at`, `ease_at`, `auto_at` or
  `spring_at`. For example, `piano.mix.pan.set(0.0, -0.2)`.

To list the parameter keys of an instrument, call `sounds.catalog_params("trumpet")`.
`Piece.lint()` warns about unknown keys, notes outside MIDI range, overlaps in a mono part, notes past
the end and a pedal left down.

## Write a horn line

Horns need shaped breath. For a few notes, set it on each one:

```blood
let horn = sounds.PartBuilder.mono_part("lead", "tenor_sax")
horn.push_note(sounds.NoteCue { offset: 0.5, dur: 1.4, key: 69u8, vel: 0.58, scoop_cents: -28.0, breath_shape: 0.45, slur: true })
horn.push_note(sounds.NoteCue { offset: 2.0, dur: 1.6, key: 67u8, vel: 0.62, breath_shape: -0.25 })
```

For a longer line, let `HornPlayer` play it:

```blood
let phrases = sounds.HornPlayer.from_motif(clock, 0.0, line, true, 0.22)
let player = sounds.HornPlayerSpec.for_style(.CoolBallad)
let _ = sounds.HornPlayer.perform_into_part(player, clock, phrases.view_of(), mut horn)
```

Do this before `Piece.new`, which takes ownership of the clock.

## A groove with `Score`

```blood
let groove = sounds.Groove.mpc(96.0, 55.0).with_humanize_ms(1.2).with_seed(11)
let score = sounds.Score.new(groove, sounds.Key.d_minor(), groove.grid.bars_ns(4u32))
score.master_target(-16.5, -2.1)

let kit = sounds.Rack.braun_kit().tight(0.80).room(0.18)
let sub = sounds.Rack.warm_analog_sub().warm(0.78)
score.drums(kit, .Kick,      1u32, 4u32, "x.....x.x.......", "9.....6.8.......")
score.drums(kit, .Rim,       1u32, 4u32, "....x.......x...", "....7.......8...")
score.drums(kit, .ClosedHat, 1u32, 4u32, "x.x.x.x.x.x.x.xx", "5.3.6.3.5.3.6.35")
score.bass(sub, 1u32, 4u32, "1~~...1.5~~.....", "8.....6.7.......", 1i32, 0.0)

let audio = score.bounce(sounds.KitBank.procedural())
```

Each character is a sixteenth note. In a rhythm row, `X`, `x` and `o` are loud, normal and soft. In a
melody row, `1` to `9` are scale degrees, `a` to `f` continue to 15, and `~` holds. In a velocity row,
`1` to `9` set the level. A
character outside that set is skipped and reported by `Score.lint()`, so always check it.

For an exact hit, use a spec struct:

```blood
let hit_ns = groove.grid.bar_beat_ns(3u32, 1.0)
score.drum_hit(sounds.DrumSpec { rack: kit, role: .Kick, vel: 0.95 }.at(hit_ns))
```

For a loop, use `sounds.LoopSpec.bars(groove.grid, 4u32, 2u32)` with `Score.bounce_loop`. It folds the
reverb tail back onto the start. Then run `./scripts/sounds loop-verify` on the file.

In `examples/`, `sounds_examples.runner.render_example` does the bounce, WAV and QA report for a
`Score` in one call. [bgrep_groove.blood](../../../examples/scores/bgrep_groove.blood) shows a
complete cue, and [dsl_demo.blood](../../../examples/scores/dsl_demo.blood) shows a complete `Piece`.
