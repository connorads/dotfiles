#!/usr/bin/env python3
"""MLX Qwen-Audio-3.1-Jev-Tiny worker invoked by scripts/audio_eval.py inside venv-mlx."""

from __future__ import annotations

import argparse
import json
import subprocess
from pathlib import Path
from typing import Any

import mlx.core as mx
import numpy as np
from mlx_vlm import load, predict
from mlx_vlm.models.qwen_audio_jev import JevStreamingSession

VAD_Q = {"type": "noul", "instructions": "Is human speech active now?"}
SNR_Q = {
    "type": "score",
    "instructions": (
        "Score speech SNR over the past 1.28 seconds in ten levels 0 to 9.\n"
        "SNR boundaries in dB, from 0 to 9: -10, -5, 0, 5, 10, 15, 20, 25, 30."
    ),
    "criteria": [f"SNR level {i}." for i in range(10)],
    "score_values": [-10, -5, 0, 5, 10, 15, 20, 25, 30, 35],
}
NISQA_Q = {
    "type": "score",
    "instructions": "Rate the overall perceptual speech quality from 1 to 5.",
    "criteria": ["Very poor (1)", "Poor (2)", "Fair (3)", "Good (4)", "Excellent (5)"],
    "score_values": [1, 2, 3, 4, 5],
}
OVERLAP_Q = {
    "type": "noul",
    "instructions": "Does this audio contain at least 0.2 seconds of two or more distinct speakers uttering words simultaneously?",
    "criteria": {"true": "Yes.", "false": "No."},
}


def decode_16k_mono(path: Path) -> np.ndarray:
    """Decode audio or video to 16 kHz mono float32 via ffmpeg."""
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        str(path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "f32le",
        "-",
    ]
    raw = subprocess.check_output(cmd)
    return np.frombuffer(raw, dtype=np.float32).copy()


def run_stream_chunked(
    model: object, processor: object, wav: np.ndarray, name: str, question: dict[str, Any]
) -> list[tuple[float, float]]:
    """Stream in bounded <= 120s segments so context never exceeds max_length=2048."""
    sr = 16000
    max_seg_samples = 120 * sr  # 750 steps = 1500 tokens < 2048
    out: list[tuple[float, float]] = []
    offset_s = 0.0
    pos = 0
    while pos < len(wav):
        seg = wav[pos : pos + max_seg_samples]
        sess = JevStreamingSession(model, processor, name, question)
        steps = []
        step_sz = 2560 * 10
        for i in range(0, len(seg), step_sz):
            steps.extend(sess.push(seg[i : i + step_sz]))
        steps.extend(sess.finish(pad_final_chunk=True))
        for st in steps:
            t_s = round(offset_s + float(st["time_seconds"]), 3)
            ans = st["response"]["answers"][name]
            val = (
                float(ans["probability"])
                if question["type"] == "noul"
                else float(ans["metadata"]["mapped_score"])
            )
            out.append((t_s, round(val, 4)))
        offset_s += len(seg) / sr
        pos += max_seg_samples
    return out


def parse_lines(timings_path: Path | None) -> list[dict[str, Any]]:
    if not timings_path or not timings_path.exists():
        return []
    data = json.loads(timings_path.read_text())
    raw_lines = data.get("lines", data if isinstance(data, list) else [])
    if isinstance(raw_lines, dict):
        raw_lines = [{"id": k, **v} for k, v in raw_lines.items()]
    lines = []
    for i, ln in enumerate(raw_lines):
        if isinstance(ln, dict) and "start" in ln and "end" in ln:
            lines.append(
                {
                    "id": str(ln.get("id", f"line-{i + 1:02d}")),
                    "start": float(ln["start"]),
                    "end": float(ln["end"]),
                    "speaker": str(ln.get("speaker", "")),
                    "text": str(ln.get("caption", ln.get("text", "")))[:60],
                }
            )
    return lines


def cmd_vo_nisqa(args: argparse.Namespace) -> dict[str, Any]:
    model, processor = load(args.ckpt)
    tuned = mx.load(args.nisqa_head)
    model.jev_decision_head.score.weight = tuned["jev_decision_head.score.weight"].astype(
        model.jev_decision_head.score.weight.dtype
    )
    model.jev_decision_head.score.bias = tuned["jev_decision_head.score.bias"].astype(
        model.jev_decision_head.score.bias.dtype
    )
    mx.eval(model.jev_decision_head.score.weight, model.jev_decision_head.score.bias)

    manifest = json.loads(Path(args.manifest).read_text()) if args.manifest else {}
    exempt_ids = {
        str(e.get("id", "")): e.get("reason", "") for e in manifest.get("exempt_stylized_vo", [])
    }

    rows = []
    for f in args.files:
        fp = Path(f)
        if fp.stem in exempt_ids or fp.name in exempt_ids:
            reason = exempt_ids.get(fp.stem) or exempt_ids.get(fp.name)
            rows.append(
                {"file": str(fp), "nisqa_live": None, "status": "PASS", "exempt_reason": reason}
            )
            continue
        wav = decode_16k_mono(fp)
        # Keep within 30 s per clip for single-pass safety
        ans = predict(model, processor, None, {"quality": NISQA_Q}, audio=[wav[: 16000 * 30]])[
            "answers"
        ]["quality"]
        score = round(float(ans["metadata"]["mapped_score"]), 3)
        st = "PASS" if score >= 3.4 else ("WARN" if score >= 3.0 else "FAIL")
        rows.append({"file": str(fp), "nisqa_live": score, "status": st})
    return {"head": "Jev-Tiny-NISQA-Live-20KB", "clips": rows}


def cmd_mix_stream(args: argparse.Namespace) -> dict[str, Any]:
    model, processor = load(args.ckpt)
    fp = Path(args.file)
    wav = decode_16k_mono(fp)
    dur_s = round(len(wav) / 16000.0, 3)

    vad_series = run_stream_chunked(model, processor, wav, "streaming_vad", VAD_Q)
    snr_series = run_stream_chunked(model, processor, wav, "streaming_snr", SNR_Q)

    manifest = json.loads(Path(args.manifest).read_text()) if args.manifest else {}
    exempt_low_snr = {
        str(e.get("id", "")): e.get("reason", "") for e in manifest.get("exempt_low_snr_lines", [])
    }
    exempt_silences = manifest.get("exempt_silences", [])
    exempt_overlaps = manifest.get("exempt_overlaps", [])

    lines = parse_lines(Path(args.timings) if args.timings else None)
    per_line = []
    gates = []

    if lines:
        for ln in lines:
            s, e = ln["start"], ln["end"]
            pv = [p for t, p in vad_series if s <= (t - 0.08) <= e]
            ps = [db for t, db in snr_series if s <= (t - 0.08) <= e]
            vad_mean = round(float(np.mean(pv)), 3) if pv else 0.0
            snr_mean = round(float(np.mean(ps)), 1) if ps else 0.0
            snr_min = round(float(np.min(ps)), 1) if ps else 0.0

            st_vad = "PASS" if vad_mean >= 0.35 else ("WARN" if vad_mean >= 0.20 else "FAIL")
            if ln["id"] in exempt_low_snr:
                st_snr = "PASS"
                exempt_reason = exempt_low_snr[ln["id"]]
            else:
                st_snr = "PASS" if snr_mean >= 8.0 else ("WARN" if snr_mean >= 4.0 else "FAIL")
                exempt_reason = None

            st_line = (
                "FAIL"
                if "FAIL" in (st_vad, st_snr)
                else ("WARN" if "WARN" in (st_vad, st_snr) else "PASS")
            )
            per_line.append(
                {
                    "id": ln["id"],
                    "start": s,
                    "end": e,
                    "vad_mean": vad_mean,
                    "snr_mean_db": snr_mean,
                    "snr_min_db": snr_min,
                    "vad_status": st_vad,
                    "snr_status": st_snr,
                    "exempt_reason": exempt_reason,
                    "status": st_line,
                    "text": ln["text"],
                }
            )
        fail_lines = [r["id"] for r in per_line if r["snr_status"] == "FAIL"]
        warn_lines = [r["id"] for r in per_line if r["snr_status"] == "WARN"]
        miss_lines = [r["id"] for r in per_line if r["vad_status"] == "FAIL"]
        gates.append(
            {
                "gate": "per_line_snr",
                "status": "FAIL" if fail_lines else ("WARN" if warn_lines else "PASS"),
                "fail_lines": fail_lines,
                "warn_lines": warn_lines,
            }
        )
        gates.append(
            {
                "gate": "missing_vo_lines",
                "status": "FAIL" if miss_lines else "PASS",
                "missing_lines": miss_lines,
            }
        )
    else:
        # Stem-free fallback: compute SNR across VAD-active speech windows
        active_snrs = [
            db for (_, p), (_, db) in zip(vad_series, snr_series, strict=False) if p >= 0.5
        ]
        mean_active = round(float(np.mean(active_snrs)), 1) if active_snrs else None
        p10_active = round(float(np.percentile(active_snrs, 10)), 1) if active_snrs else None
        if mean_active is None:
            st_a = "WARN"
        elif mean_active >= 8.0:
            st_a = "PASS"
        elif mean_active >= 4.0:
            st_a = "WARN"
        else:
            st_a = "FAIL"
        gates.append(
            {
                "gate": "active_speech_snr",
                "status": st_a,
                "mean_db": mean_active,
                "p10_db": p10_active,
            }
        )

    # Silence-gap bleed checks from manifest
    silence_checks = []
    for ex in exempt_silences:
        s0, s1 = float(ex["start"]), float(ex["end"])
        pv = [p for t, p in vad_series if (s0 + 0.16) <= (t - 0.08) <= (s1 - 0.08)]
        max_p = round(float(np.max(pv)), 3) if pv else 0.0
        st_sil = "PASS" if max_p <= 0.30 else ("WARN" if max_p <= 0.50 else "FAIL")
        silence_checks.append(
            {
                "start": s0,
                "end": s1,
                "max_vad": max_p,
                "status": st_sil,
                "reason": ex.get("reason", ""),
            }
        )
    if silence_checks:
        st_s = (
            "FAIL"
            if any(c["status"] == "FAIL" for c in silence_checks)
            else ("WARN" if any(c["status"] == "WARN" for c in silence_checks) else "PASS")
        )
        gates.append({"gate": "planned_silence_bleed", "status": st_s, "checks": silence_checks})

    # Boundary overlap warnings (optional, when lines are known and speakers change or gaps < 0.25s)
    overlap_warnings = []
    if lines and not args.no_overlap:
        for i in range(len(lines) - 1):
            a, b = lines[i], lines[i + 1]
            gap = b["start"] - a["end"]
            if gap < 0.20:
                mid = 0.5 * (a["end"] + b["start"])
                is_exempt = any(
                    float(ex["start"]) - 0.25 <= mid <= float(ex["end"]) + 0.25
                    for ex in exempt_overlaps
                )
                if is_exempt:
                    continue
                w0 = max(0, int((mid - 1.5) * 16000))
                w1 = min(len(wav), int((mid + 1.5) * 16000))
                if w1 - w0 >= 8000:
                    ans = predict(model, processor, None, {"ov": OVERLAP_Q}, audio=[wav[w0:w1]])[
                        "answers"
                    ]["ov"]
                    p_ov = round(float(ans["probability"]), 3)
                    if p_ov >= 0.85:
                        overlap_warnings.append(
                            {
                                "between": f"{a['id']}->{b['id']}",
                                "at_s": round(mid, 2),
                                "gap_ms": round(gap * 1000, 1),
                                "p_overlap": p_ov,
                            }
                        )
        if overlap_warnings:
            gates.append(
                {"gate": "boundary_overlap", "status": "WARN", "warnings": overlap_warnings}
            )

    # Worst 5 active-speech SNR dips
    dips = sorted(
        [(t, db, p) for (t, p), (_, db) in zip(vad_series, snr_series, strict=False) if p >= 0.5],
        key=lambda x: x[1],
    )[:5]

    active_snrs_all = [
        db for (_, p), (_, db) in zip(vad_series, snr_series, strict=False) if p >= 0.5
    ]
    return {
        "duration_s": dur_s,
        "steps": len(vad_series),
        "active_snr_mean_db": round(float(np.mean(active_snrs_all)), 1)
        if active_snrs_all
        else None,
        "worst_active_dips": [
            {"t_s": t, "snr_db": round(db, 1), "vad": round(p, 3)} for t, db, p in dips
        ],
        "per_line": per_line,
        "silence_checks": silence_checks,
        "overlap_warnings": overlap_warnings,
        "gates": gates,
        "vad_series": vad_series if args.include_series else [],
        "snr_series": snr_series if args.include_series else [],
    }


def main() -> None:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    p_vo = sub.add_parser("vo-nisqa")
    p_vo.add_argument("--ckpt", required=True)
    p_vo.add_argument("--nisqa-head", required=True)
    p_vo.add_argument("--manifest", default=None)
    p_vo.add_argument("files", nargs="+")

    p_mix = sub.add_parser("mix-stream")
    p_mix.add_argument("file")
    p_mix.add_argument("--ckpt", required=True)
    p_mix.add_argument("--timings", default=None)
    p_mix.add_argument("--manifest", default=None)
    p_mix.add_argument("--no-overlap", action="store_true")
    p_mix.add_argument("--include-series", action="store_true")

    args = p.parse_args()
    if args.cmd == "vo-nisqa":
        out = cmd_vo_nisqa(args)
    elif args.cmd == "mix-stream":
        out = cmd_mix_stream(args)
    else:
        raise ValueError(f"Unknown command: {args.cmd}")
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
