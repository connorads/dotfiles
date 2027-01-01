# Procedural SFX & Foley Pack

Twelve rate-aware, zero-allocation physical-modeling SFX and foley engines in
`pkg/sounds/phys/foley/` (115 presets, 100% procedural, `caps: []`, no sampled audio), exposed
through `sfx_catalog()` and `./scripts/sounds sfx` alongside the 18 existing 48 kHz `tactile` and
10 `whoosh` presets (143 total across 14 categories). All 115 rate-aware presets support `44100`,
`48000`, and `96000` Hz.

## CLI (`lab sfx` / `./scripts/sounds sfx`)

```bash
./scripts/sounds sfx --list
./scripts/sounds sfx --list --category explosion --json
./scripts/sounds sfx cinematic_boom target/boom.wav --size 0.8 --dist 25 --vel 0.9 --seed 42
./scripts/sounds sfx classic_ripper target/ripper.wav --seed 42
./scripts/sounds sfx heartbeat target/heart.wav --vel 0.85
./scripts/sounds sfx gravel target/step.wav --shoe boot --rate 96000
./scripts/sounds sfx water_pour target/pour.wav --dur 2.5 --viscosity 0.1
./scripts/sounds sfx ocean_surf target/ocean.wav --dur 6.0 --loop --seed 7
./scripts/sounds sfx fire_campfire target/fire.wav --dur 6.0 --loop --seed 11
./scripts/sounds sfx rain_window target/rain.wav --dur 6.0 --loop --seed 13
./scripts/sounds loop-verify target/ocean.wav --lufs -18.0 --lufs-tol 4.0
```

Flags: `--vel`, `--size`, `--dist` (meters, explosions), `--dur` (seconds), `--viscosity` (0..1,
liquids), `--hardness` (0..1, impacts), `--pan` (-1..1), `--bounces` (0..6, impacts),
`--shoe sneaker|boot|heel|barefoot`, `--seed`, `--rate`, `--loop` (`ambience`, `fire`, and
`weather`), `--raw`, `--json`. The `tactile` and `whoosh` presets are fixed at 48000 Hz. Without `--raw`, `--loop` applies uniform gain to reach `-18.0 LUFS` capped at `-2.0 dBTP`, so sparse high-crest crackle loops such as `fire_campfire` stay quieter (around `-28 LUFS`) to keep transients unclipped.

## Rate-Aware Synths and Presets (115)

| Synth | Category | Count | Presets |
| --- | --- | --- | --- |
| `ExplosionSynth` | `explosion` | 10 | `tight_blast`, `cinematic_boom`, `fireball`, `distant_rumble`, `metallic_breach`, `debris_collapse`, `shockwave_crack`, `underwater`, `cannon_shot`, `small_pop` |
| `ImpactSynth` | `impact` | 12 | `wood_heavy`, `wood_light`, `metal_anvil`, `metal_sheet`, `metal_pipe`, `stone_drop`, `concrete_slam`, `heavy_thud`, `door_slam`, `door_knock`, `body_fall`, `crate_crash` |
| `ShatterSynth` | `shatter` | 8 | `glass_pane`, `glass_bottle`, `ceramic_plate`, `ceramic_mug`, `ice_crack`, `lightbulb`, `mirror_crash`, `shard_scatter` |
| `LiquidSynth` | `liquid` | 10 | `single_drip`, `cave_drips`, `water_pour`, `thick_pour`, `splash_small`, `splash_heavy`, `bubbles`, `slosh`, `squirt`, `wet_splat` |
| `FootstepSynth` | `footstep` | 10 | `wood_floor`, `concrete`, `gravel`, `grass`, `snow`, `mud`, `puddle`, `metal_grate`, `carpet`, `stone_tile` |
| `ClothSynth` | `cloth` | 8 | `fabric_rustle`, `jacket_move`, `leather_creak`, `page_turn`, `zipper`, `velcro` (hook-and-loop tear), `cape_whip`, `rope_pull` |
| `MechSfxSynth` | `mech` | 16 | `metal_scrape`, `door_creak`, `pipe_groan`, `chain_rattle`, `spring_boing`, `gear_ratchet`, `steam_hiss`, `hydraulic_valve`, `servo_move`, `clock_tick`, `electric_spark`, `laser_pulse`, `power_up`, `power_down`, `alarm_beep`, `glitch_burst` |
| `AmbienceSynth` | `ambience` | 10 | `wind_breeze`, `wind_howl`, `indoor_draft`, `ocean_surf`, `stream`, `room_tone`, `hvac_hum`, `night_crickets`, `electric_hum`, `distant_city` |
| `FartSynth` | `fart` | 12 | `classic_ripper`, `tight_squeak`, `tiny_toot`, `long_deflation`, `wet_splutter`, `low_rumble`, `rapid_stutter`, `rising_question`, `sneaky_hiss`, `brassy_horn`, `wood_chair`, `fart_underwater` |
| `BodyFoley` | `body` | 10 | `heartbeat`, `hand_clap`, `crowd_clap`, `finger_snap`, `gulp`, `burp`, `hiccup`, `sigh`, `inhale`, `cough` |
| `FireFoley` | `fire` | 5 | `fire_embers`, `fire_hearth`, `fire_campfire`, `fire_torch`, `fire_inferno` |
| `RainThunderFoley` | `weather` | 4 | `rain_roof`, `rain_foliage`, `rain_puddle`, `rain_window` |

Note: `FartPreset.Underwater` is listed as `fart_underwater` in `sfx_catalog()` so `underwater`
remains `ExplosionPreset.Underwater`.

## Blood API

- One-shot render at any `SampleRate`: `render_explosion`, `render_impact`, `render_shatter`,
  `render_liquid`, `render_footstep`, `render_cloth`, `render_mech_sfx`, `render_ambience`,
  `render_fart`, `render_body_foley`, `render_fire`, `render_rain`.
- Seamless cyclic loops: `render_ambience_loop(preset, dur_s, seed, rate)`,
  `render_fire_loop(rate, config, dur_s, seed)`, and `render_rain_loop(rate, config, dur_s, seed)`.
- Timeline scheduling: the 10 `FoleyModel` pack/fart/body preset enums expose `.cue(...)` for
  `SfxTimeline`. Use `schedule_footsteps(mut tl, FootstepWalkSpec { ... })` for multi-step
  walks/runs/sneaks with L/R alternation, `schedule_bounces(...)` for gravity-restitution bounces,
  and `schedule_heartbeat(mut tl, start_s, dur_s, bpm, vel, seed)` for pulsing heartbeats. Render
  at non-48 kHz rates with `render_sfx_timeline_rate` after calling `synth.prepare(rate)`.
- Catalog lookup: `sfx_catalog()`, `sfx_catalog_find(id)`, `render_sfx_by_id(id, SfxRenderOptions { ... }, rate)`.
- Showcase examples: `./scripts/sounds render sfx_pack target/sfx_pack.wav` (or
  `./target/sfx_pack render-demos target/sfx_demos` for 18 standalone WAVs) and
  `./scripts/sounds render sfx_farts target/sfx_farts.wav`.
