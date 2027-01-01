# Catalog

`./scripts/sounds instruments --json` prints the current list with descriptions. If this page and the
command disagree, trust the command.

## Instruments: 123 in 11 families

| Family | Count | IDs |
| --- | ---: | --- |
| Strings | 36 | `acoustic_guitar` `baritone_guitar` `bowed_cello` `bridge_crunch` `chamber_strings` `coil_guitar` `concert_harp` `dan_tranh` `electric_bass` `erhu` `extended_drop_guitar` `folk_harp` `fuzz_bass` `high_gain_guitar` `hollowbody_guitar` `jazz_guitar` `koto` `lead_guitar` `mandolin` `neck_humbucker` `nylon_guitar` `oud` `pedal_steel` `picked_bass` `pizzicato_strings` `psaltery` `resonator_guitar` `single_coil_clean` `single_coil_quack` `sitar` `slide_guitar` `solo_violin` `twelve_string_guitar` `ukulele` `upright_bass` `viola` |
| Synths | 26 | **`Piece` (16):** `acid_mono_bass` `analog_drum_kit` `dark_brass_poly` `fm_brass_swell` `fm_glass_bell` `fm_slap_bass` `fm_tine_keys` `hollow_pwm_keys` `sync_lead` `warm_poly_pad` `wc_folded_lead` `wc_vactrol_pluck` `wide_unison_saw` `wt_evolving_pad` `wt_glass_keys` `wt_growl_bass` · **`Score` (10):** `analog_sub` `braam` `cinema_boom` `fm_pluck` `glass` `modal_glass` `modal_metal` `modal_wood` `reese` `swell` |
| Horns | 10 | `alto_sax` `bari_sax` `brass_section` `french_horn` `muted_trumpet` `scream_sax` `tenor_sax` `trombone` `trumpet` `tuba` |
| Mallets | 11 | `celesta` `glockenspiel` `hand_chimes` `handpan` `kalimba` `marimba` `music_box` `timpani` `tubular_bells` `vibraphone` `xylophone` |
| Voices | 10 | `choir_alto` `choir_bass` `choir_cathedral` `choir_satb` `choir_soprano` `choir_tenor` `choir_whisper` `solo_singer` `throat_singer` `vocal_tract` |
| Woodwinds | 9 | `bagpipe` `bassoon` `clarinet` `concert_flute` `harmonica` `oboe` `ocarina` `piccolo` `recorder` |
| Pianos | 7 | `close_grand` `felt_upright` `jazz_grand` `modal_grand` `rhodes_mk1` `waveguide_grand` `wurlitzer_200` |
| Keys | 6 | `accordion` `barrel_organ` `felt_grand` `harpsichord` `pipe_organ` `tonewheel_organ` |
| Hybrids | 3 | `bowed_glass` `bowed_piano` `bowed_vibes` |
| Found Objects | 3 | `mug_bowed` `mug_kit` `mug_struck` |
| Plates & Texture | 2 | `brushed_bronze` `brushed_piano` |

Of the 26 `Synths`, 16 are playable `Piece` synths (including GM-mapped `analog_drum_kit`, notes
36 to 51) and 10 belong to `Score` (render those 10 with `Score` methods or
`render_instrument_notes`). All 113 non-`Score` entries work in `Piece`, `catalog_render` and
`catalog_params`. Two additional guitar-family engines, `single_coil_twang` and `banjo`, stay
outside the main catalog and remain available via `guitar_family_entries()` and
`render_guitar_family()`.

`./scripts/sounds compose <id>` renders a short phrase for any of the 123 (defaulting to
`EngineGen.Studio`). Add `--classic` for `0.1.0` engines, `--dyn` for soft, medium and loud, or
`--dry` to remove the room. `Chain` provides 59 rate-aware effects, and `plugins/` packages 40 DAW
plugins (12 instruments, 28 effects; see [plugins/README.md](../../../plugins/README.md)).

Organ channels: on `pipe_organ`, channel 0 is Great, 1 is Swell and 2 is Pedal. On `accordion`, channel
1 is the bass side. On `bagpipe`, channel 1 holds the drones, and so do keys below C4 on any channel.

## Drum kits: 10 styles, 41 pieces

Styles: `studio_tight` `jazz_brush` `jazz_stick` `punchy_funk` `electronic` `cinematic` `hyper_tight`
`orchestral` `chamber_folk` `metal`

Pieces, written as `DrumPiece` variants:

- **Kit:** `Kick` `KickSub` `Snare` `SnareGhost` `Rimshot` `CrossStick` `TomHigh` `TomMid` `TomLow`
  `HatClosed` `HatPedal` `HatOpen` `HatHalf` `Ride` `RideBell` `Crash` `Splash` `Clap` `Shaker`
  `Cowbell` `BrushTap` `BrushSweep`
- **Orchestral and folk:** `FrameDrum` `Darbuka` `Conga` `Bongo` `Tambourine` `TambourineShake`
  `TriangleOpen` `TriangleMuted` `Woodblock` `Claves` `SleighBells` `Ratchet` `MarkTree` `BellTree`
  `FingerCymbal` `Gong` `Anvil` `ConcertBass` `RopeSnare`

```sh
./scripts/sounds drums --style jazz_brush --out target/brushes.wav
```

## Foley and SFX: 143 catalog presets + `MechKeyboard`

Run `./scripts/sounds sfx --list` (or `--json`) to list all 143 named presets in `sfx_catalog`
across 14 categories: 115 rate-aware presets from 12 engines (`ExplosionSynth`, `ImpactSynth`,
`ShatterSynth`, `LiquidSynth`, `FootstepSynth`, `ClothSynth`, `MechSfxSynth`, `AmbienceSynth`,
`FartSynth`, `BodyFoley`, `FireFoley`, `RainThunderFoley`) plus the 18 `tactile` and 10 `whoosh`
48 kHz presets. See [sfx-pack.md](sfx-pack.md) for every rate-aware preset ID and CLI flag.

- **`SwitchPreset` (10, `MechKeyboard`):** `BlackInk` `Cream` `HolyPanda` `BoxNavy` `Topre` `MxBrown` `Alpaca` `MxBlue`
  `SfxKit` `LaptopScissor`
- **`TactilePreset` (18):** `UiClick` `Detent` `ToggleOn` `ToggleOff` `LockLatch` `Shutter` `PopBubble`
  `PopIn` `PopOut` `WoodTap` `GlassTap` `MetalTap` `SoftThud` `PaperSlide` `SubDrop` `MicroRiser`
  `BgrepThock` `TabSwitch`
- **`WhooshPreset` (10):** `Whoosh` `Swish` `Zip` `Swipe` `ReverseWhoosh` `BgrepMotion` `SilkCloth`
  `WhipSnap` `DeepSubPass` `GlassSweep`

## `Score` sounds

- **`Rack` starting points:** `braun_kit` (drums), `warm_analog_sub` (bass), `glass_fm_pluck` (plucks
  and chords), `hardware_foley` (foley cues), `tension_riser` (risers)
- **`Rack` macros, 0 to 1:** `tight` `warm` `grit` `room` `punch` `bright`
- **One-shot specs:** `BoomSpec` `BraamSpec` `ReeseSpec` `GlassSpec` `SwellCue` `DrumSpec` `ModalSpec`

## Rooms

- **`Room3dSpec`:** `studio_30th` `vanguard_club` `dry_booth` `maida_vale`
- **`MeasuredIr`:** `maida_vale_5` `st_margarets` `guildhall` `heslington`
- **`MicModel`:** `Flat` `LargeTubeCondenser` `TubeCondenser` `VintageRibbon` `FigureEightRibbon`
  `SmallCondenser`
- **`TapeSpec`:** `ampex_300_15ips` `ampex_350_15ips_club` `clean_30ips` `bypass`

`maida_vale` is a modeled room. `maida_vale_5` is the recorded impulse response. The live piano calls
that same impulse response `maida_vale`.

Many fitted instrument tables (including `jazz_grand`), speaker-cabinet IRs and all four measured
rooms carry CC BY attribution requirements. Ship
[THIRD-PARTY-NOTICES.md](../../../THIRD-PARTY-NOTICES.md) whenever you redistribute the WebAssembly
module, the piano app or anything else that embeds these tables, cabinet IRs or measured rooms.

## Charts: 28

- **Jazz and ensemble (19):** `quintet` `nonet` `clown` `trio` `tenor_ballad` `tenor_bop` `swing_drums`
  `brushes` `amber_lamp` `cedar_mode` `vanguard_waltz` `amber_lamp_w10` `cedar_mode_w10`
  `vanguard_waltz_w10` `late_rain` `blue_reed` `still_brass` `glass_alto` `tenor_bop_w10`
- **Chamber, folk and orchestral (9):** `salt_and_tradewind` `sunken_reliquary` `cinnabar_canyon`
  `highland_vigil` `belfry_of_ash` `millwright_waltz` `lanterns_in_the_hollow` `clocktower_lullaby`
  `night_trestle`

```sh
./scripts/sounds band highland_vigil target/vigil.wav
./scripts/sounds band highland_vigil target/vigil.wav --group-stems target/vigil_stems
./scripts/sounds band sections highland_vigil
```

## Live piano models

| Model | ID | | Room | ID |
| ---: | --- | --- | ---: | --- |
| 0 | `jazz_grand` | | 0 | `dry` |
| 1 | `felt_upright` | | 1 | `builtin` |
| 2 | `modal_grand` | | 2 | `maida_vale` |
| 3 | `waveguide_grand` | | 3 | `st_margarets` |
| 4 | `rhodes_mk1` | | 4 | `guildhall` |
| 5 | `wurlitzer_200` | | 5 | `heslington` |
