#!/usr/bin/env python3
"""Deterministic video probe and media slicer for extract-video-taste.

Requires ffmpeg and ffprobe on PATH. Uses Python standard library only.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import struct
import subprocess
import sys
from pathlib import Path


def require_binaries() -> None:
    missing = [b for b in ("ffmpeg", "ffprobe") if shutil.which(b) is None]
    if missing:
        sys.stderr.write(f"error: missing required binaries: {', '.join(missing)}\n")
        sys.exit(2)


def run(cmd: list[str], capture: bool = True) -> subprocess.CompletedProcess[bytes]:
    proc = subprocess.run(cmd, capture_output=capture, check=False)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace") if proc.stderr else ""
        sys.stderr.write(f"error running {' '.join(cmd[:4])}: {err[:400]}\n")
        sys.exit(proc.returncode or 1)
    return proc


def ffprobe_meta(video: Path) -> dict:
    proc = run(
        [
            "ffprobe",
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(video),
        ]
    )
    data = json.loads(proc.stdout.decode("utf-8"))
    fmt = data.get("format", {})
    vstream = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), {})
    astream = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), None)
    fps_raw = vstream.get("avg_frame_rate") or vstream.get("r_frame_rate", "0/1")
    num, _, den = fps_raw.partition("/")
    if float(num or 0.0) <= 0.0:
        fps_raw = vstream.get("r_frame_rate", "0/1")
        num, _, den = fps_raw.partition("/")
    fps = round(float(num) / max(1.0, float(den or 1.0)), 3)
    return {
        "duration": round(float(fmt.get("duration", 0.0)), 3),
        "sizeBytes": int(fmt.get("size", 0)),
        "width": int(vstream.get("width", 0)),
        "height": int(vstream.get("height", 0)),
        "fps": fps,
        "hasAudio": astream is not None,
    }


def detect_silences(video: Path, noise_db: float, min_dur: float) -> list[dict]:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-i",
            str(video),
            "-af",
            f"silencedetect=noise={noise_db}dB:d={min_dur}",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        check=False,
    )
    text = proc.stderr.decode("utf-8", errors="replace")
    silences: list[dict] = []
    start: float | None = None
    for line in text.splitlines():
        m_start = re.search(r"silence_start:\s*([0-9.]+)", line)
        if m_start:
            start = float(m_start.group(1))
        m_end = re.search(r"silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)", line)
        if m_end:
            end = float(m_end.group(1))
            dur = float(m_end.group(2))
            silences.append(
                {
                    "start": round(start if start is not None else max(0.0, end - dur), 3),
                    "end": round(end, 3),
                    "duration": round(dur, 3),
                }
            )
            start = None
    return silences


def detect_scene_cuts(video: Path, threshold: float, limit: int = 80) -> list[float]:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-i",
            str(video),
            "-vf",
            f"select='gt(scene,{threshold})',showinfo",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        check=False,
    )
    text = proc.stderr.decode("utf-8", errors="replace")
    cuts = [round(float(m), 3) for m in re.findall(r"pts_time:([0-9.]+)", text)]
    return cuts[:limit]


def rms_waveform(video: Path, buckets: int = 96) -> list[float]:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(video),
            "-ac",
            "1",
            "-ar",
            "4000",
            "-f",
            "s16le",
            "-",
        ],
        capture_output=True,
        check=False,
    )
    raw = proc.stdout
    count = len(raw) // 2
    if count == 0:
        return []
    samples = struct.unpack(f"<{count}h", raw[: count * 2])
    step = max(1, count // buckets)
    vals: list[float] = []
    for i in range(buckets):
        chunk = samples[i * step : (i + 1) * step]
        if not chunk:
            vals.append(0.0)
            continue
        rms = math.sqrt(sum(s * s for s in chunk) / len(chunk)) / 32768.0
        vals.append(rms)
    peak = max(vals) or 1.0
    return [round(v / peak, 3) for v in vals]


def generate_sheets(
    video: Path,
    duration: float,
    out_dir: Path,
    max_sheets: int,
    interval_override: float | None = None,
) -> list[str]:
    tiles_per_sheet = 20  # 5x4
    if interval_override is not None and interval_override > 0:
        interval = interval_override
    elif duration <= 30.0:
        interval = max(0.25, duration / tiles_per_sheet)
    else:
        target_frames = min(max_sheets * tiles_per_sheet, max(20, round(duration / 2.5)))
        interval = max(0.5, duration / max(1, target_frames))
    sheet_pattern = out_dir / "inspect-sheet-%02d.jpg"
    run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-i",
            str(video),
            "-vf",
            (
                f"fps=1/{interval:.3f},scale=480:-2,"
                "drawtext=text='%{pts\\:flt}s':x=8:y=8:fontsize=20:fontcolor=white:"
                "box=1:boxcolor=black@0.7,tile=5x4:margin=3:padding=3"
            ),
            "-frames:v",
            str(max_sheets),
            str(sheet_pattern),
        ]
    )
    return sorted(str(p) for p in out_dir.glob("inspect-sheet-*.jpg"))


def cmd_probe(args: argparse.Namespace) -> None:
    video = Path(args.video)
    if not video.is_file():
        sys.stderr.write(f"error: file not found: {video}\n")
        sys.exit(2)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    meta = ffprobe_meta(video)
    silences = detect_silences(video, args.silence_db, args.silence_min) if meta["hasAudio"] else []
    cuts = detect_scene_cuts(video, args.scene_threshold)
    waveform = rms_waveform(video, args.buckets) if meta["hasAudio"] else []
    sheets = generate_sheets(video, meta["duration"], out_dir, args.max_sheets, args.interval)

    payload = {
        "source": str(video),
        "meta": meta,
        "silences": silences,
        "sceneCuts": cuts,
        "waveform": {"buckets": len(waveform), "bars": waveform},
        "inspectSheets": sheets,
    }
    probe_path = out_dir / "probe.json"
    probe_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    summary = {
        "probeJson": str(probe_path),
        "meta": meta,
        "silenceCount": len(silences),
        "silences": silences[:12],
        "sceneCutCount": len(cuts),
        "inspectSheets": sheets,
    }
    print(json.dumps(summary, indent=2))


def parse_range_spec(spec: str) -> tuple[str, str, str]:
    parts = spec.split(":")
    if len(parts) != 3 or not parts[0]:
        sys.stderr.write(f"error: invalid range '{spec}'; expected name:start:end\n")
        sys.exit(2)
    return parts[0], parts[1], parts[2]


def cmd_slice(args: argparse.Namespace) -> None:
    video = Path(args.video)
    if not video.is_file():
        sys.stderr.write(f"error: file not found: {video}\n")
        sys.exit(2)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    created: dict[str, list[str] | str] = {"beats": [], "clips": [], "audio": []}

    if args.full:
        dest = out_dir / "full.mp4"
        run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                str(video),
                "-vf",
                f"scale={args.full_width}:-2",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                str(args.crf),
                "-c:a",
                "aac",
                "-b:a",
                "112k",
                "-movflags",
                "+faststart",
                str(dest),
            ]
        )
        created["full"] = str(dest)

    if args.beats:
        beats_dir = out_dir / "beats"
        beats_dir.mkdir(parents=True, exist_ok=True)
        times = [t.strip() for t in args.beats.split(",") if t.strip()]
        for idx, ts in enumerate(times, start=1):
            dest = beats_dir / f"b{idx:02d}.webp"
            run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-y",
                    "-ss",
                    ts,
                    "-i",
                    str(video),
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale=480:-2",
                    "-q:v",
                    "84",
                    str(dest),
                ]
            )
            created["beats"].append(str(dest))  # type: ignore[union-attr]

    for spec in args.clip or []:
        name, start, end = parse_range_spec(spec)
        dest = out_dir / f"clip-{name}.mp4"
        run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-ss",
                start,
                "-to",
                end,
                "-i",
                str(video),
                "-vf",
                f"scale={args.clip_width}:-2",
                "-pix_fmt",
                "yuv420p",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                str(args.crf),
                "-c:a",
                "aac",
                "-b:a",
                "112k",
                "-movflags",
                "+faststart",
                str(dest),
            ]
        )
        created["clips"].append(str(dest))  # type: ignore[union-attr]

    for spec in args.audio or []:
        name, start, end = parse_range_spec(spec)
        audio_dir = out_dir / "audio"
        audio_dir.mkdir(parents=True, exist_ok=True)
        dest = audio_dir / f"{name}.m4a"
        run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-ss",
                start,
                "-to",
                end,
                "-i",
                str(video),
                "-vn",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
                str(dest),
            ]
        )
        created["audio"].append(str(dest))  # type: ignore[union-attr]

    print(json.dumps(created, indent=2))


def main() -> None:
    require_binaries()
    parser = argparse.ArgumentParser(description="Probe and slice video assets for taste boards.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_probe = sub.add_parser("probe", help="Inspect metadata, silences, cuts, waveform, and sheets")
    p_probe.add_argument("video", help="Path to local video file")
    p_probe.add_argument("--out", required=True, help="Output directory for probe.json and sheets")
    p_probe.add_argument("--silence-db", type=float, default=-35.0)
    p_probe.add_argument("--silence-min", type=float, default=0.35)
    p_probe.add_argument("--scene-threshold", type=float, default=0.30)
    p_probe.add_argument("--buckets", type=int, default=96)
    p_probe.add_argument("--max-sheets", type=int, default=2)
    p_probe.add_argument(
        "--interval",
        type=float,
        default=None,
        help="Override contact-sheet frame interval in seconds",
    )
    p_probe.set_defaults(func=cmd_probe)

    p_slice = sub.add_parser("slice", help="Export full clip, WebP beat stills, clips, and audio")
    p_slice.add_argument("video", help="Path to local video file")
    p_slice.add_argument("--out", required=True, help="Target media/ directory")
    p_slice.add_argument(
        "--full", action="store_true", help="Also write compressed faststart full.mp4"
    )
    p_slice.add_argument("--full-width", type=int, default=960)
    p_slice.add_argument(
        "--clip-width",
        type=int,
        default=768,
        help="Target width for clip MP4s (768 keeps exact 16:9 SAR)",
    )
    p_slice.add_argument("--crf", type=int, default=26)
    p_slice.add_argument("--beats", help="Comma-separated timestamps in seconds for WebP stills")
    p_slice.add_argument(
        "--clip", action="append", help="name:start:end range for playable MP4 clip"
    )
    p_slice.add_argument(
        "--audio", action="append", help="name:start:end range for audio-only .m4a"
    )
    p_slice.set_defaults(func=cmd_slice)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
