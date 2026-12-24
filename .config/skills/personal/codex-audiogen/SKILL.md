---
name: codex-audiogen
description: >-
  Generates sound effects, ambience, instrumental music, and speech with
  OpenAI Codex Sound on the ChatGPT subscription Codex is signed in with, so no
  OPENAI_API_KEY is needed. Use when an agent other than Codex (Claude Code,
  pi, opencode, Antigravity) is asked to generate, score, narrate, voice, or
  extend audio clips. Not for sung vocals with lyrics, voice cloning, or
  editing arbitrary uploaded audio files.
---

# codex-audiogen

`scripts/codex_audiogen.py` (EXECUTE; stdlib Python 3.9+; run via its absolute
path or from this skill's directory) calls Codex's hosted Sound tools
(`connector_openai_audiogen`) through `codex app-server`. Codex makes the
request with its own login, so each machine needs only `codex` on `PATH` and
one `codex login`. No agent turn runs, so it spends Sound quota but no Codex
tokens. Never ask the user for an OpenAI API key, and never read or copy
Codex's credentials.

## Commands

```bash
# Sound effects, ambience or instrumental music (0.1-180s)
scripts/codex_audiogen.py generate "<description>" -o <out.wav> --seconds <0.1-180> \
  [--genre <g> ...] [--instrument <i> ...] [--keyword <k> ...] \
  [--sections-json <json|@file>] [--seed <int>] [--guidance <0-5>] [--force]

# Speech or narration (requires a voice_id from `voices` or `create-voice`)
scripts/codex_audiogen.py voices [--query <term>] [--max-results <n>] [--personal]
scripts/codex_audiogen.py voice <voice_id> [--preview <audition.wav>]
scripts/codex_audiogen.py speak "<spoken words>" --voice <voice_id> -o <out.wav> \
  --seconds <0.1-180> [--description "<delivery and mic perspective>"] \
  [--transcript-json <json|@file>] [--language <lang>] [--seed <int>] [--force]

# Continue an earlier clip from its .dat file or task_id (optional --join)
scripts/codex_audiogen.py extend "<prior + continuing sound>" --from <prev.dat|task_id> \
  -o <out.wav> --seconds <0.1-180> [--join <prev.wav>] [--force]

# Prompt-to-voice (asks user before saving a new private voice)
scripts/codex_audiogen.py create-voice --description "<voice profile>" \
  --script-hint "<8-12s spoken sentence, ~25-30 words>"

# Workspace history and task recovery
scripts/codex_audiogen.py history [--limit 1-20] [--after <cursor>]
scripts/codex_audiogen.py get <task_id> [-o <out.wav>] [--wait]
```

- Every command prints one JSON line on stdout. Generation commands report
  `path`, `dat_path`, `task_id`, `duration_s`, `sample_rate`, `channels`,
  `peak_dbfs`, `rms_dbfs`, `near_silent`, and `seconds_elapsed`.
- Pass `-` for `<description>` or `<spoken words>` to read from stdin.
- Each completed clip downloads a 48 kHz 16-bit stereo PCM16 WAV and its
  matching signed `.dat` continuation file beside it (`out.with_suffix(".dat")`).
- The script refuses to overwrite `-o` or its sibling `.dat` without `--force`.

## Rules and controls

- **Review every clip before calling it done.** Healthy signal metrics do not
  catch mispronunciations, flat delivery, or weak endings. If the runtime
  supports audio input, listen to the WAV directly. Otherwise verify speech
  with local STT when available (`command -v fluidaudiocli` then
  `fluidaudiocli transcribe out.wav`) and check dead tails or seam clicks with
  `ffmpeg` (`command -v ffmpeg` then
  `ffmpeg -v error -y -i out.wav -lavfi showspectrumpic=s=1024x320 spec.png`).
  Never claim to have listened if you did not.
- **Iterate with a fixed `--seed`.** Keep the same `--seed` when tweaking
  `--description`, pacing, or `--guidance` for a defect. Change or omit
  `--seed` for a fresh take.
- **Speech must use `speak` with a `voice_id`.** `generate` rejects speech with
  `voice_required`. Search the built-in VoiceCaster cast first with
  `voices --query <term>` and audition candidates with `voice <id> --preview`.
  Only call `create-voice` after user approval because personal voices persist
  in the workspace.
- **Keep `--description` focused on delivery when using `speak`.** Let the
  reference voice define speaker identity; describe pacing, emotion and mic
  perspective only. Render clean dry speech alone, generate music or ambience
  separately, and mix with `ffmpeg` when installed.
- **Extensions start from a `.dat` file or `task_id`, never a `.wav`.** Prefer
  the `task_id`. A `.dat` is matched against the last 100 clips in Sound
  history, which is slower and fails for older clips. Total duration
  (supplied clip or voice sample plus new `--seconds`) cannot exceed 180 s.
  Sound returns only the new segment for file extensions; pass `--join
  <prev.wav>` to write a single concatenated PCM16 WAV while saving the new
  `.dat` for further continuations.
- **No sung vocals, artist imitation or arbitrary audio editing.** Sound covers
  SFX, ambience, original instrumental music, and spoken voice.
- **Export MP3 after checks when requested.** Check `command -v ffmpeg`, then
  run `ffmpeg -n -i out.wav -codec:a libmp3lame -q:a 2 out.mp3`.

## Failures

- **`Codex has no ChatGPT sign-in here`.** Tell the user to run `codex login`
  on this machine. Do not copy a login from another machine: refresh tokens
  are single-use, so shared copies sign each other out.
- **`Codex rejected mcpServer/tool/call` with an unknown method.** Codex is too
  old. Ask the user to update it. 0.177.4 and 0.180.0 work.
- **Sandboxed sessions.** `agent-sandbox` blocks Codex's login and
  `chatgpt.com`. Hand the exact command to the user to run outside it.
- **`moderation_blocked` or `content_policy_violation`.** Stop immediately. Do
  not retry or rephrase to bypass a block.
- **HTTP 429 or `resource_exhausted`.** Sound quota or rate limit is reached.
  Stop without retrying in a loop.
- **`unconfirmed` status.** Re-run once within 10 minutes with identical
  arguments and `--retry-task-id <task_id>`.
- **Any other unexpected protocol error.** Fall back to Codex itself if
  installed:
  `codex exec --skip-git-repo-check -s workspace-write "Use the generate-audio skill to create <prompt> and save the WAV to ./<out.wav>"`.

`tests/` holds the CLI contract against a stand-in `codex` executable:
`uv run --with pytest python -m pytest tests`. `scripts/codex_app_server.py` is
shared with `codex-imagegen`; change both copies together.
