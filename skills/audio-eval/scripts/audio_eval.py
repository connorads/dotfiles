#!/usr/bin/env python3
"""audio-eval CLI: calibrated local DSP + specialist neural audio defect gates.

Commands:
  setup        Bootstrap cached venvs and pinned models under ~/.cache/audio-eval
  dsp          Deterministic LUFS, true peak dBTP, clip %, zero-drops, Silero VAD
  vo           Dry VO gate: DSP + WeSpeaker-ResNet34-LM + 20 KB Jev-Tiny-NISQA-Live
  sfx          SFX gate: DSP + HF CLAP prompt alignment & distractor alarm
  music        Music cue gate: 0.5s RMS arc + Silero VAD vocal check + Audiobox CU/PQ floor
  mix          Full mix gate: DSP + Jev-Tiny 160ms Streaming SNR/VAD/Overlap + optional PNG sheet
  gallery      Generate self-contained WebAudio LUFS-matched blind A/B HTML listening page
  cloud-check  Optional pointwise semantic check (gemini-decision-1 voice-acting or clef-omni SFX)

Exit codes: 0 = PASS/WARN, 1 = FAIL, 2 = usage or missing dependency.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import html
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

SKILL_DIR = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = SKILL_DIR / "scripts"
CACHE_ROOT = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "audio-eval"
VENV_CORE = CACHE_ROOT / "venv-core"
VENV_MLX = CACHE_ROOT / "venv-mlx"
MODELS_DIR = CACHE_ROOT / "models"

WESPEAKER_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    "speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx"
)
WESPEAKER_PATH = MODELS_DIR / "wespeaker_en_voxceleb_resnet34_LM.onnx"
JEV_REPO = "FunAudioLLM/Qwen-Audio-3.1-Jev-Tiny"
JEV_REV = "63057b786f90c0faf5a98ffaa285e05c9bb76a5d"
JEV_CKPT_DIR = MODELS_DIR / "jev-tiny"
NISQA_HEAD_URL = (
    "https://huggingface.co/FunAudioLLM/Qwen-Audio-3.1-Jev-Tiny-NISQA-Live/"
    "resolve/main/score.safetensors"
)
NISQA_HEAD_PATH = MODELS_DIR / "jev-nisqa-live-score.safetensors"


def die(msg: str, code: int = 2) -> None:
    print(f"audio-eval: {msg}", file=sys.stderr)
    sys.exit(code)


def need_bin(name: str) -> None:
    if not shutil.which(name):
        die(f"required binary '{name}' not found on PATH")


def is_apple_silicon() -> bool:
    return platform.system() == "Darwin" and platform.machine() == "arm64"


def run_worker(venv: Path, script: Path, worker_args: list[str]) -> dict[str, Any]:
    py = venv / "bin" / "python"
    if not py.exists():
        die(f"environment {venv} not initialised - run: {SCRIPTS_DIR / 'audio_eval.py'} setup")
    cmd = [str(py), str(script), *worker_args]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout).strip()[-1500:]
        die(f"{script.name} failed (exit {proc.returncode}):\n{err}", code=2)
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as e:
        die(f"{script.name} returned invalid JSON: {e}\n{proc.stdout[:500]}", code=2)


def combine_status(statuses: list[str]) -> str:
    if any(s == "FAIL" for s in statuses):
        return "FAIL"
    if any(s == "WARN" for s in statuses):
        return "WARN"
    return "PASS"


def download_file(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "audio-eval/1.0"})
    with urllib.request.urlopen(req, timeout=180) as r, tmp.open("wb") as f:
        shutil.copyfileobj(r, f)
    tmp.replace(dest)


# ------------------------------------------------------------------ setup
def cmd_setup(args: argparse.Namespace) -> int:
    need_bin("uv")
    need_bin("ffmpeg")
    CACHE_ROOT.mkdir(parents=True, exist_ok=True)
    MODELS_DIR.mkdir(parents=True, exist_ok=True)

    core_pkgs = [
        "numpy>=2.0",
        "scipy",
        "soundfile",
        "librosa",
        "soxr",
        "pyloudnorm>=0.2.0",
        "onnxruntime>=1.18",
        "silero-vad>=6.0",
        "sherpa-onnx>=2.0",
        "torch",
        "torchaudio",
        "transformers>=5.0",
        "audiobox-aesthetics>=0.0.4",
        "matplotlib",
    ]

    if args.force or not (VENV_CORE / "bin" / "python").exists():
        print(f"Creating {VENV_CORE}...", file=sys.stderr)
        subprocess.run(["uv", "venv", "--python", "3.12", str(VENV_CORE)], check=True)
        subprocess.run(
            ["uv", "pip", "install", "--python", str(VENV_CORE / "bin" / "python"), *core_pkgs],
            check=True,
        )

    mlx_ready = False
    if is_apple_silicon() and not args.skip_mlx:
        if args.force or not (VENV_MLX / "bin" / "python").exists():
            print(f"Creating {VENV_MLX} (Apple Silicon MLX)...", file=sys.stderr)
            subprocess.run(["uv", "venv", "--python", "3.12", str(VENV_MLX)], check=True)
            res = subprocess.run(
                [
                    "uv",
                    "pip",
                    "install",
                    "--python",
                    str(VENV_MLX / "bin" / "python"),
                    "mlx-vlm==0.8.3",
                    "huggingface_hub",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            if res.returncode != 0 and "exclude-newer" in (res.stderr + res.stdout):
                subprocess.run(
                    [
                        "uv",
                        "pip",
                        "install",
                        "--python",
                        str(VENV_MLX / "bin" / "python"),
                        "--exclude-newer-package",
                        "mlx-vlm=2026-12-05T00:00:00Z",
                        "mlx-vlm==0.8.3",
                        "huggingface_hub",
                    ],
                    check=True,
                )
            elif res.returncode != 0:
                die(f"mlx-vlm install failed:\n{res.stderr[-1200:]}")
        mlx_ready = True

    if args.force or not WESPEAKER_PATH.exists():
        print("Downloading WeSpeaker-ResNet34-LM ONNX (26.5 MB)...", file=sys.stderr)
        download_file(WESPEAKER_URL, WESPEAKER_PATH)

    if mlx_ready:
        if args.force or not (JEV_CKPT_DIR / "config.json").exists():
            print("Downloading Qwen-Audio-3.1-Jev-Tiny (1.73 GiB)...", file=sys.stderr)
            subprocess.run(
                [
                    str(VENV_MLX / "bin" / "hf"),
                    "download",
                    JEV_REPO,
                    "--revision",
                    JEV_REV,
                    "--local-dir",
                    str(JEV_CKPT_DIR),
                ],
                check=True,
            )
        if args.force or not NISQA_HEAD_PATH.exists():
            print("Downloading Jev-Tiny-NISQA-Live 20 KB head...", file=sys.stderr)
            download_file(NISQA_HEAD_URL, NISQA_HEAD_PATH)

    print(
        json.dumps(
            {
                "status": "PASS",
                "cache_root": str(CACHE_ROOT),
                "venv_core": str(VENV_CORE),
                "venv_mlx": str(VENV_MLX) if mlx_ready else None,
                "wespeaker_model": str(WESPEAKER_PATH),
                "jev_ckpt": str(JEV_CKPT_DIR) if mlx_ready else None,
                "nisqa_head": str(NISQA_HEAD_PATH) if mlx_ready else None,
            },
            indent=2,
        )
    )
    return 0


# ------------------------------------------------------------------ dsp / vo / sfx / music / mix
def cmd_dsp(args: argparse.Namespace) -> int:
    need_bin("ffmpeg")
    wargs = ["dsp", str(Path(args.file).resolve())]
    if args.target_lufs is not None:
        wargs += ["--target-lufs", str(args.target_lufs)]
    if args.manifest:
        wargs += ["--manifest", str(Path(args.manifest).resolve())]
    if args.no_vad:
        wargs.append("--no-vad")
    res = run_worker(VENV_CORE, SCRIPTS_DIR / "core_worker.py", wargs)
    if not args.full_arc:
        res.pop("rms_arc_05s_dbfs", None)
    print(json.dumps(res, indent=2))
    return 0 if res["status"] != "FAIL" else 1


def cmd_vo(args: argparse.Namespace) -> int:
    need_bin("ffmpeg")
    resolved = [str(Path(f).resolve()) for f in args.files]
    wargs = ["vo-speaker", "--wespeaker-model", str(WESPEAKER_PATH)]
    if args.ref_voice:
        wargs += ["--ref-voice", str(Path(args.ref_voice).resolve())]
    wargs += resolved
    sv_res = run_worker(VENV_CORE, SCRIPTS_DIR / "core_worker.py", wargs)

    nisqa_map: dict[str, dict[str, Any]] = {}
    if not args.skip_nisqa and (VENV_MLX / "bin" / "python").exists() and NISQA_HEAD_PATH.exists():
        jargs = ["vo-nisqa", "--ckpt", str(JEV_CKPT_DIR), "--nisqa-head", str(NISQA_HEAD_PATH)]
        if args.manifest:
            jargs += ["--manifest", str(Path(args.manifest).resolve())]
        jargs += resolved
        jres = run_worker(VENV_MLX, SCRIPTS_DIR / "jev_worker.py", jargs)
        nisqa_map = {c["file"]: c for c in jres["clips"]}

    statuses = []
    for row in sv_res["clips"]:
        nr = nisqa_map.get(row["file"])
        if nr:
            row["nisqa_live"] = nr["nisqa_live"]
            row["nisqa_status"] = nr["status"]
            if "exempt_reason" in nr:
                row["exempt_reason"] = nr["exempt_reason"]
            row["status"] = combine_status([row["dsp_status"], row["speaker_status"], nr["status"]])
        statuses.append(row["status"])
    sv_res["nisqa_enabled"] = bool(nisqa_map)
    sv_res["status"] = combine_status(statuses)
    print(json.dumps(sv_res, indent=2))
    return 0 if sv_res["status"] != "FAIL" else 1


def cmd_sfx(args: argparse.Namespace) -> int:
    need_bin("ffmpeg")
    wargs = ["sfx", str(Path(args.target).resolve())]
    if args.prompt:
        wargs += ["--prompt", args.prompt]
    if args.prompts:
        wargs += ["--prompts", str(Path(args.prompts).resolve())]
    if args.negatives:
        wargs += ["--negatives", str(Path(args.negatives).resolve())]
    res = run_worker(VENV_CORE, SCRIPTS_DIR / "core_worker.py", wargs)
    print(json.dumps(res, indent=2))
    return 0 if res["status"] != "FAIL" else 1


def cmd_music(args: argparse.Namespace) -> int:
    need_bin("ffmpeg")
    wargs = ["music", str(Path(args.file).resolve())]
    if args.plan:
        wargs += ["--plan", str(Path(args.plan).resolve())]
    res = run_worker(VENV_CORE, SCRIPTS_DIR / "core_worker.py", wargs)
    if not args.full_arc:
        res.pop("rms_arc_05s_dbfs", None)
    print(json.dumps(res, indent=2))
    return 0 if res["status"] != "FAIL" else 1


def cmd_mix(args: argparse.Namespace) -> int:
    need_bin("ffmpeg")
    target = str(Path(args.file).resolve())
    dsp_args = ["dsp", target, "--no-vad"]
    if args.target_lufs is not None:
        dsp_args += ["--target-lufs", str(args.target_lufs)]
    if args.manifest:
        dsp_args += ["--manifest", str(Path(args.manifest).resolve())]
    dsp_res = run_worker(VENV_CORE, SCRIPTS_DIR / "core_worker.py", dsp_args)

    jev_res: dict[str, Any] | None = None
    if (
        not args.skip_jev
        and (VENV_MLX / "bin" / "python").exists()
        and (JEV_CKPT_DIR / "config.json").exists()
    ):
        jargs = ["mix-stream", target, "--ckpt", str(JEV_CKPT_DIR)]
        if args.timings:
            jargs += ["--timings", str(Path(args.timings).resolve())]
        if args.manifest:
            jargs += ["--manifest", str(Path(args.manifest).resolve())]
        if args.no_overlap:
            jargs.append("--no-overlap")
        if args.sheet:
            jargs.append("--include-series")
        jev_res = run_worker(VENV_MLX, SCRIPTS_DIR / "jev_worker.py", jargs)

    all_gates = list(dsp_res["gates"]) + (jev_res["gates"] if jev_res else [])
    overall = combine_status([g["status"] for g in all_gates])
    full_payload = {
        "file": target,
        "status": overall,
        "dsp": {k: v for k, v in dsp_res.items() if k != "rms_arc_05s_dbfs"},
        "jev_stream": jev_res,
        "gates": all_gates,
    }

    sheet_path = None
    if args.sheet:
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(full_payload, tf)
            tmp_json = tf.name
        try:
            sh = run_worker(
                VENV_CORE,
                SCRIPTS_DIR / "core_worker.py",
                [
                    "sheet",
                    target,
                    "--eval-json",
                    tmp_json,
                    "--out",
                    str(Path(args.sheet).resolve()),
                ],
            )
            sheet_path = sh["sheet"]
        finally:
            Path(tmp_json).unlink(missing_ok=True)

    # Keep stdout bounded: strip dense 160 ms series after plotting
    if jev_res is not None:
        jev_res.pop("vad_series", None)
        jev_res.pop("snr_series", None)
    if sheet_path:
        full_payload["sheet"] = sheet_path

    print(json.dumps(full_payload, indent=2))
    return 0 if overall != "FAIL" else 1


# ------------------------------------------------------------------ gallery (stdlib-only + ffmpeg LUFS)
def measure_lufs_ffmpeg(path: Path) -> float:
    cmd = [
        "ffmpeg",
        "-nostats",
        "-i",
        str(path),
        "-vn",
        "-filter_complex",
        "ebur128=peak=true",
        "-f",
        "null",
        "-",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    tail = (
        proc.stderr[proc.stderr.rfind("Summary:") :] if "Summary:" in proc.stderr else proc.stderr
    )
    m = re.search(r"I:\s*(-?\d+(?:\.\d+)?)\s*LUFS", tail)
    return float(m.group(1)) if m else -16.0


def cmd_gallery(args: argparse.Namespace) -> int:
    need_bin("ffmpeg")
    out_html = Path(args.output).resolve()
    out_html.parent.mkdir(parents=True, exist_ok=True)
    eval_map: dict[str, Any] = {}
    if args.eval_dir:
        for jp in Path(args.eval_dir).glob("*.json"):
            with contextlib.suppress(Exception):
                eval_map[jp.stem] = json.loads(jp.read_text())

    target_lufs = float(args.target_lufs)
    cards = []
    for idx, f in enumerate(args.files):
        fp = Path(f).resolve()
        if not fp.exists():
            die(f"file not found: {fp}")
        lufs = measure_lufs_ffmpeg(fp)
        gain_db = round(max(-18.0, min(18.0, target_lufs - lufs)), 2)
        gain_lin = round(10.0 ** (gain_db / 20.0), 4)
        # Convert to compact 128k MP3 data URI so HTML is 100% self-contained
        mp3_bytes = subprocess.check_output(
            [
                "ffmpeg",
                "-v",
                "error",
                "-i",
                str(fp),
                "-vn",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "128k",
                "-f",
                "mp3",
                "-",
            ]
        )
        data_uri = "data:audio/mpeg;base64," + base64.b64encode(mp3_bytes).decode("ascii")
        letter = chr(ord("A") + idx) if idx < 26 else f"C{idx + 1}"
        telem = eval_map.get(fp.stem)
        cards.append(
            {
                "id": f"Candidate {letter}",
                "real_name": fp.name,
                "real_path": str(fp),
                "lufs": round(lufs, 2),
                "gain_db": gain_db,
                "gain_lin": gain_lin,
                "src": data_uri,
                "telemetry": telem,
            }
        )

    cards_json = json.dumps(cards)
    title = html.escape(args.title or "audio-eval blind listening gallery")
    page = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title>
<style>
  :root {{ --bg:#0f1117; --card:#171b24; --bd:#2b3245; --fg:#e6edf7; --mut:#94a3b8; --acc:#38bdf8; --ok:#22c55e; --warn:#f59e0b; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; padding:24px; background:var(--bg); color:var(--fg); font:14px/1.5 -apple-system,BlinkMacSystemFont,sans-serif; max-width:960px; margin-inline:auto; }}
  h1 {{ font-size:20px; margin:0 0 6px; }}
  .bar {{ display:flex; gap:12px; align-items:center; flex-wrap:wrap; margin:12px 0 20px; color:var(--mut); }}
  button {{ background:#222838; color:var(--fg); border:1px solid var(--bd); border-radius:8px; padding:7px 12px; cursor:pointer; font-weight:600; }}
  button:hover {{ border-color:var(--acc); }}
  button.active {{ background:#0c4a6e; border-color:var(--acc); }}
  .grid {{ display:grid; gap:14px; }}
  .card {{ background:var(--card); border:1px solid var(--bd); border-radius:12px; padding:16px; }}
  .head {{ display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px; }}
  .badge {{ font-size:12px; padding:2px 8px; border-radius:999px; background:#222838; color:var(--mut); }}
  audio {{ width:100%; margin:8px 0; }}
  .meta {{ font-size:12px; color:var(--mut); margin-top:8px; display:none; }}
  .revealed .meta {{ display:block; }}
  pre {{ background:#0b0d12; padding:8px; border-radius:6px; overflow:auto; max-height:140px; font-size:11px; }}
</style>
</head>
<body>
<h1>{title}</h1>
<div class="bar">
  <label><input id="match" type="checkbox" checked> Auto-LUFS match to {target_lufs:.1f} LUFS (WebAudio)</label>
  <button id="reveal" type="button">Reveal filenames &amp; telemetry</button>
  <button id="stop" type="button">Stop all</button>
</div>
<div id="grid" class="grid"></div>
<script>
const CARDS = {cards_json};
let ctx = null;
const nodes = [];
const grid = document.getElementById("grid");

function ensureCtx() {{
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === "suspended") ctx.resume();
}}

function syncGains() {{
  const matched = document.getElementById("match").checked;
  nodes.forEach(({{ gain, card }}) => {{
    gain.gain.value = matched ? card.gain_lin : 1.0;
  }});
}}

CARDS.forEach((card, i) => {{
  const el = document.createElement("div");
  el.className = "card";
  el.innerHTML = `
    <div class="head">
      <strong class="label">${{card.id}}</strong>
      <div>
        <span class="badge">LUFS ${{card.lufs}} (trim ${{card.gain_db >= 0 ? "+" : ""}}${{card.gain_db}} dB)</span>
        <button type="button" class="pick">Pick winner</button>
      </div>
    </div>
    <audio controls preload="metadata" src="${{card.src}}"></audio>
    <div class="meta">
      <div><strong>File:</strong> <code>${{card.real_name}}</code> (${{card.real_path}})</div>
      ${{card.telemetry ? `<pre>${{JSON.stringify(card.telemetry, null, 2)}}</pre>` : ""}}
    </div>`;
  const audio = el.querySelector("audio");
  let wired = false;
  audio.addEventListener("play", () => {{
    ensureCtx();
    nodes.forEach((n) => {{ if (n.audio !== audio) n.audio.pause(); }});
    if (!wired) {{
      const src = ctx.createMediaElementSource(audio);
      const gain = ctx.createGain();
      src.connect(gain).connect(ctx.destination);
      nodes.push({{ audio, gain, card }});
      wired = true;
    }}
    syncGains();
  }});
  el.querySelector(".pick").addEventListener("click", (e) => {{
    document.querySelectorAll(".pick").forEach((b) => b.classList.remove("active"));
    e.target.classList.add("active");
    e.target.textContent = "Picked (" + card.id + ")";
  }});
  grid.appendChild(el);
}});

document.getElementById("match").addEventListener("change", syncGains);
document.getElementById("stop").addEventListener("click", () => nodes.forEach((n) => n.audio.pause()));
document.getElementById("reveal").addEventListener("click", () => {{
  document.body.classList.toggle("revealed");
}});
</script>
</body>
</html>"""
    out_html.write_text(page)
    print(
        json.dumps(
            {
                "status": "PASS",
                "gallery": str(out_html),
                "target_lufs": target_lufs,
                "candidates": [
                    {
                        "id": c["id"],
                        "file": c["real_name"],
                        "lufs": c["lufs"],
                        "gain_db": c["gain_db"],
                    }
                    for c in cards
                ],
            },
            indent=2,
        )
    )
    return 0


# ------------------------------------------------------------------ optional cloud-check
def cmd_cloud_check(args: argparse.Namespace) -> int:
    need_bin("ffmpeg")
    fp = Path(args.file).resolve()
    if not fp.exists():
        die(f"file not found: {fp}")
    # Compact MP3 audio (or 360p/2fps MP4 if --with-video)
    if args.with_video:
        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as tf:
            tmp_mp4 = Path(tf.name)
        try:
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-v",
                    "error",
                    "-i",
                    str(fp),
                    "-vf",
                    "scale=-2:360,fps=2",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "fast",
                    "-crf",
                    "30",
                    "-c:a",
                    "aac",
                    "-b:a",
                    "96k",
                    "-ac",
                    "1",
                    "-movflags",
                    "+faststart",
                    str(tmp_mp4),
                ],
                check=True,
            )
            media_bytes = tmp_mp4.read_bytes()
            mime = "video/mp4"
        finally:
            tmp_mp4.unlink(missing_ok=True)
    else:
        media_bytes = subprocess.check_output(
            [
                "ffmpeg",
                "-v",
                "error",
                "-i",
                str(fp),
                "-vn",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "96k",
                "-ac",
                "1",
                "-f",
                "mp3",
                "-",
            ]
        )
        mime = "audio/mpeg"
    b64 = base64.b64encode(media_bytes).decode("ascii")

    if args.mode == "voice-acting":
        questions = {
            "voice_acting": {
                "type": "score",
                "instructions": "Rate how natural, human, expressive, and well-paced the voiceover performance sounds (distinguishing flat robotic TTS from expressive human-like acting).",
                "criteria": [
                    "0: Flat robotic TTS",
                    "1: Slightly stiff synthetic",
                    "2: Natural enough",
                    "3: Expressive and engaging",
                    "4: Indistinguishable from great human voice acting",
                ],
            }
        }
        state_text = "Evaluate the voiceover expressiveness and naturalness."
    else:
        prompt = args.prompt or die("--prompt is required for --mode sfx")
        questions = {
            "matches_prompt": {
                "type": "noul",
                "instructions": f"Does this sound effect genuinely match the intended description: '{prompt}'?",
            }
        }
        state_text = f"Evaluate whether this sound effect matches: {prompt}"

    provider = args.provider or ("gemini" if args.mode == "voice-acting" else "clef")
    if provider == "gemini":
        key = os.environ.get("GEMINI_API_KEY")
        if not key:
            die("GEMINI_API_KEY is not set in environment (use fnox exec -- ...)")
        mtype = "video" if args.with_video else "audio"
        block: dict[str, Any] = {"type": mtype, "data": b64, "mime_type": mime}
        if args.with_video:
            block["resolution"] = "low"
        payload = {
            "model": "gemini-decision-1",
            "input": [block, {"type": "text", "text": state_text}],
            "questions": questions,
        }
        req = urllib.request.Request(
            "https://generativelanguage.googleapis.com/v1beta/decisions",
            data=json.dumps(payload).encode(),
            headers={"x-goog-api-key": key, "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=60) as r:
            resp = json.loads(r.read().decode())
        answers = resp["answers"]
        tokens = resp.get("usage", {}).get("total_input_tokens", 0)
    else:
        acct = os.environ.get("CLOUDFLARE_ACCOUNT_ID")
        tok = os.environ.get("CLOUDFLARE_AI_TOKEN")
        if not acct or not tok:
            die(
                "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN must be set in environment (use fnox -P cf-main-read exec -- ...)"
            )
        payload = {"model": "clef-omni", "state": state_text, "questions": questions}
        if args.with_video:
            payload["videos"] = [f"data:{mime};base64,{b64}"]
        else:
            payload["audio"] = [f"data:{mime};base64,{b64}"]
        req = urllib.request.Request(
            f"https://api.cloudflare.com/client/v4/accounts/{acct}/ai/run/@cf/cloudflare/clef-omni",
            data=json.dumps(payload).encode(),
            headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=60) as r:
            resp = json.loads(r.read().decode())["result"]
        answers = resp["answers"]
        tokens = resp.get("usage", {}).get("input_tokens", 0)

    if args.mode == "voice-acting":
        sc = float(answers["voice_acting"]["score"])
        st = "PASS" if sc >= 2.2 else ("WARN" if sc >= 1.7 else "FAIL")
    else:
        p_ok = float(answers["matches_prompt"]["noul"])
        st = "PASS" if p_ok >= 0.5 else ("WARN" if p_ok >= 0.25 else "FAIL")

    print(
        json.dumps(
            {
                "file": str(fp),
                "provider": provider,
                "mode": args.mode,
                "input_tokens": tokens,
                "answers": answers,
                "status": st,
            },
            indent=2,
        )
    )
    return 0 if st != "FAIL" else 1


def main() -> None:
    p = argparse.ArgumentParser(
        prog="audio_eval.py", description="Calibrated audio defect gates for video workflows"
    )
    sub = p.add_subparsers(dest="cmd", required=True)

    p_set = sub.add_parser("setup", help="Install cached venvs and pinned models")
    p_set.add_argument("--force", action="store_true")
    p_set.add_argument("--skip-mlx", action="store_true")

    p_dsp = sub.add_parser(
        "dsp", help="Deterministic LUFS, true peak, clipping, zero-drops, Silero VAD"
    )
    p_dsp.add_argument("file")
    p_dsp.add_argument("--target-lufs", type=float, default=None)
    p_dsp.add_argument("--manifest", default=None)
    p_dsp.add_argument("--no-vad", action="store_true")
    p_dsp.add_argument("--full-arc", action="store_true")

    p_vo = sub.add_parser(
        "vo", help="Dry VO stems: DSP + WeSpeaker identity + 20KB Jev-Tiny-NISQA-Live"
    )
    p_vo.add_argument("files", nargs="+")
    p_vo.add_argument("--ref-voice", default=None)
    p_vo.add_argument("--manifest", default=None)
    p_vo.add_argument("--skip-nisqa", action="store_true")

    p_sfx = sub.add_parser(
        "sfx", help="SFX gate: DSP + HF CLAP prompt alignment & distractor alarm"
    )
    p_sfx.add_argument("target")
    p_sfx.add_argument("--prompt", default=None)
    p_sfx.add_argument("--prompts", default=None)
    p_sfx.add_argument("--negatives", default=None)

    p_mus = sub.add_parser(
        "music", help="Music cue gate: RMS arc + Silero VAD vocal check + Audiobox CU/PQ floor"
    )
    p_mus.add_argument("file")
    p_mus.add_argument("--plan", default=None)
    p_mus.add_argument("--full-arc", action="store_true")

    p_mix = sub.add_parser(
        "mix", help="Full mix/MP4 gate: DSP + Jev-Tiny 160ms Streaming SNR/VAD + optional PNG sheet"
    )
    p_mix.add_argument("file")
    p_mix.add_argument("--timings", default=None)
    p_mix.add_argument("--manifest", default=None)
    p_mix.add_argument("--target-lufs", type=float, default=None)
    p_mix.add_argument("--sheet", default=None)
    p_mix.add_argument("--no-overlap", action="store_true")
    p_mix.add_argument("--skip-jev", action="store_true")

    p_gal = sub.add_parser(
        "gallery", help="Generate self-contained LUFS-matched blind A/B listening HTML"
    )
    p_gal.add_argument("files", nargs="+")
    p_gal.add_argument("-o", "--output", required=True)
    p_gal.add_argument("--eval-dir", default=None)
    p_gal.add_argument("--target-lufs", type=float, default=-16.0)
    p_gal.add_argument("--title", default=None)

    p_cc = sub.add_parser(
        "cloud-check", help="Optional pointwise semantic check (gemini-decision-1 or clef-omni)"
    )
    p_cc.add_argument("file")
    p_cc.add_argument("--mode", choices=["voice-acting", "sfx"], required=True)
    p_cc.add_argument("--prompt", default=None)
    p_cc.add_argument("--provider", choices=["gemini", "clef"], default=None)
    p_cc.add_argument("--with-video", action="store_true")

    args = p.parse_args()
    handlers = {
        "setup": cmd_setup,
        "dsp": cmd_dsp,
        "vo": cmd_vo,
        "sfx": cmd_sfx,
        "music": cmd_music,
        "mix": cmd_mix,
        "gallery": cmd_gallery,
        "cloud-check": cmd_cloud_check,
    }
    sys.exit(handlers[args.cmd](args))


if __name__ == "__main__":
    main()
