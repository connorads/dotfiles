#!/usr/bin/env python3
"""Core PyTorch/ONNX/DSP worker invoked by scripts/audio_eval.py inside venv-core."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
from pathlib import Path
from typing import Any

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np
import pyloudnorm as pyln
import soundfile as sf

DEFAULT_SFX_NEGATIVES = [
    "loud brass trumpet fanfare horn blast",
    "human voice speaking or singing",
    "harsh loud white noise static distortion",
    "long ringing orchestral chord",
]


def load_audio_mono(path: Path, target_sr: int = 16000) -> tuple[np.ndarray, int]:
    """Decode any audio or video file to mono float32 at target_sr using ffmpeg."""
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
        str(target_sr),
        "-f",
        "f32le",
        "-",
    ]
    raw = subprocess.check_output(cmd)
    wav = np.frombuffer(raw, dtype=np.float32).copy()
    return wav, target_sr


def load_audio_native_float(path: Path) -> tuple[np.ndarray, int]:
    """Load audio at 48 kHz stereo/mono via soundfile (fallback ffmpeg for MP4/MP3)."""
    try:
        data, sr = sf.read(str(path), dtype="float32", always_2d=False)
        return np.asarray(data, dtype=np.float32), int(sr)
    except Exception:
        cmd = [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(path),
            "-vn",
            "-ac",
            "2",
            "-ar",
            "48000",
            "-f",
            "f32le",
            "-",
        ]
        raw = subprocess.check_output(cmd)
        wav = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).copy()
        return wav, 48000


def ffmpeg_ebur128(path: Path) -> dict[str, float | None]:
    """Extract ITU-R BS.1770-4 integrated LUFS, LRA, and true peak (dBTP) via ffmpeg."""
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
    text = proc.stderr

    def grab(pattern: str) -> float | None:
        matches = re.findall(pattern, text)
        return float(matches[-1]) if matches else None

    # Parse the final Summary block when present
    summary_idx = text.rfind("Summary:")
    tail = text[summary_idx:] if summary_idx != -1 else text
    lufs = None
    lra = None
    tp = None
    m_i = re.search(r"I:\s*(-?\d+(?:\.\d+)?)\s*LUFS", tail)
    if m_i:
        lufs = float(m_i.group(1))
    m_lra = re.search(r"LRA:\s*(-?\d+(?:\.\d+)?)\s*LU", tail)
    if m_lra:
        lra = float(m_lra.group(1))
    m_tp = re.search(r"Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS", tail)
    if m_tp:
        tp = float(m_tp.group(1))
    if lufs is None:
        lufs = grab(r"I:\s*(-?\d+(?:\.\d+)?)\s*LUFS")
    return {"lufs_ffmpeg": lufs, "lra_lu": lra, "true_peak_dbtp": tp}


def detect_zero_drops(
    wav_mono: np.ndarray,
    sr: int,
    min_ms: float = 100.0,
    exempt_silences: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Find sudden internal digital silence/zero-drop spans >= min_ms (ignoring edges and exemptions)."""
    if len(wav_mono) == 0:
        return []
    frame = max(1, int(sr * 0.01))  # 10 ms hop
    n = len(wav_mono) // frame
    if n < 15:
        return []
    frames = wav_mono[: n * frame].reshape(n, frame)
    rms_f = np.sqrt(np.mean(frames.astype(np.float64) ** 2, axis=1))
    # Active audio bounds (skip leading/trailing silence)
    active = np.where(rms_f > 1e-4)[0]
    if len(active) < 2:
        return []
    first_act, last_act = int(active[0]), int(active[-1])
    silent = rms_f < 1e-5  # < -100 dBFS digital zero-drop
    min_frames = max(1, round(min_ms / 10.0))

    drops: list[dict[str, Any]] = []
    i = first_act
    while i <= last_act:
        if silent[i]:
            j = i
            while j <= last_act and silent[j]:
                j += 1
            if (j - i) >= min_frames:
                t0 = round(i * 0.01, 3)
                t1 = round(j * 0.01, 3)
                is_exempt = False
                for ex in exempt_silences or []:
                    ex0 = float(ex.get("start", -1))
                    ex1 = float(ex.get("end", -1))
                    if t0 >= ex0 - 0.15 and t1 <= ex1 + 0.15:
                        is_exempt = True
                        break
                if not is_exempt:
                    drops.append(
                        {"start_s": t0, "end_s": t1, "duration_ms": round((t1 - t0) * 1000, 1)}
                    )
            i = j
        else:
            i += 1
    return drops


def compute_rms_arc(wav_mono: np.ndarray, sr: int, bin_s: float = 0.5) -> tuple[list[float], float]:
    """Compute per-0.5s RMS dBFS profile and trailing silence duration (< -45 dBFS)."""
    hop = max(1, int(sr * bin_s))
    n = max(1, len(wav_mono) // hop)
    bins_db: list[float] = []
    for i in range(n):
        seg = wav_mono[i * hop : (i + 1) * hop]
        r = float(np.sqrt(np.mean(seg.astype(np.float64) ** 2)) + 1e-12)
        bins_db.append(round(20.0 * np.log10(r), 1))
    # Trailing silence < -45 dBFS
    tail_bins = 0
    for db in reversed(bins_db):
        if db < -45.0:
            tail_bins += 1
        else:
            break
    return bins_db, round(tail_bins * bin_s, 2)


def run_silero_vad(wav_16k: np.ndarray) -> dict[str, Any]:
    """Run Silero VAD ONNX at 16 kHz and return speech ratio + spans."""
    import torch
    from silero_vad import get_speech_timestamps, load_silero_vad

    model = load_silero_vad(onnx=True)
    tensor = torch.from_numpy(wav_16k.astype(np.float32))
    ts = get_speech_timestamps(tensor, model, sampling_rate=16000, return_seconds=True)
    dur = len(wav_16k) / 16000.0
    speech_s = sum(max(0.0, float(s["end"]) - float(s["start"])) for s in ts)
    ratio = round(speech_s / dur, 4) if dur > 0 else 0.0
    return {
        "speech_ratio": ratio,
        "speech_seconds": round(speech_s, 2),
        "segments": [
            {"start": round(float(s["start"]), 2), "end": round(float(s["end"]), 2)}
            for s in ts[:40]
        ],
    }


def analyze_dsp(
    path: Path,
    target_lufs: float | None = -15.0,
    manifest: dict[str, Any] | None = None,
    with_vad: bool = True,
    check_loudness_gate: bool = True,
) -> dict[str, Any]:
    manifest = manifest or {}
    if target_lufs is None:
        target_lufs = float(manifest.get("target_lufs", -15.0))
    max_tp = float(manifest.get("max_true_peak_dbtp", -1.0))
    exempt_silences = manifest.get("exempt_silences", [])

    wav_nat, sr_nat = load_audio_native_float(path)
    wav_16k, _ = load_audio_mono(path, 16000)
    dur_s = round(len(wav_16k) / 16000.0, 3)

    # pyloudnorm integrated LUFS (handle clips < 0.4 s cleanly)
    lufs_pyln: float | None = None
    try:
        meter = pyln.Meter(sr_nat)
        if len(wav_nat) >= int(sr_nat * 0.45):
            val = float(meter.integrated_loudness(wav_nat))
            if np.isfinite(val):
                lufs_pyln = round(val, 2)
    except Exception:
        lufs_pyln = None

    ebur = ffmpeg_ebur128(path)
    lufs = ebur["lufs_ffmpeg"] if ebur["lufs_ffmpeg"] is not None else lufs_pyln
    true_peak = ebur["true_peak_dbtp"]
    lra = ebur["lra_lu"]

    flat = wav_nat.reshape(-1)
    clip_pct = round(float(np.mean(np.abs(flat) >= 0.995) * 100.0), 4) if len(flat) else 0.0
    peak_dbfs = (
        round(float(20.0 * np.log10(float(np.max(np.abs(flat))) + 1e-12)), 2)
        if len(flat)
        else -120.0
    )
    rms_dbfs = (
        round(
            float(20.0 * np.log10(float(np.sqrt(np.mean(flat.astype(np.float64) ** 2))) + 1e-12)), 2
        )
        if len(flat)
        else -120.0
    )
    drops = detect_zero_drops(wav_16k, 16000, min_ms=100.0, exempt_silences=exempt_silences)
    rms_arc, silent_tail_s = compute_rms_arc(wav_16k, 16000)
    vad = run_silero_vad(wav_16k) if with_vad else None

    gates: list[dict[str, Any]] = []
    if check_loudness_gate and lufs is not None:
        diff = abs(lufs - target_lufs)
        st = "PASS" if diff <= 1.5 else ("WARN" if diff <= 2.5 else "FAIL")
        gates.append({"gate": "lufs", "status": st, "value": round(lufs, 2), "target": target_lufs})
    elif check_loudness_gate:
        gates.append(
            {
                "gate": "lufs",
                "status": "WARN",
                "value": None,
                "target": target_lufs,
                "note": "clip too short for integrated LUFS",
            }
        )

    if true_peak is not None:
        st = "PASS" if true_peak <= max_tp else ("WARN" if true_peak <= -0.5 else "FAIL")
        gates.append(
            {"gate": "true_peak_dbtp", "status": st, "value": round(true_peak, 2), "limit": max_tp}
        )

    st_clip = "PASS" if clip_pct == 0.0 else ("WARN" if clip_pct <= 0.05 else "FAIL")
    gates.append({"gate": "clip_pct", "status": st_clip, "value": clip_pct, "limit": 0.05})

    st_drop = "PASS" if len(drops) == 0 else "FAIL"
    gates.append(
        {"gate": "zero_drops", "status": st_drop, "count": len(drops), "spans": drops[:10]}
    )

    overall = combine_status([g["status"] for g in gates])
    return {
        "file": str(path),
        "duration_s": dur_s,
        "lufs": round(lufs, 2) if lufs is not None else None,
        "lufs_pyloudnorm": lufs_pyln,
        "lra_lu": round(lra, 2) if lra is not None else None,
        "true_peak_dbtp": round(true_peak, 2) if true_peak is not None else None,
        "peak_dbfs": peak_dbfs,
        "rms_dbfs": rms_dbfs,
        "clip_pct": clip_pct,
        "zero_drops": drops[:10],
        "silent_tail_s": silent_tail_s,
        "rms_arc_05s_dbfs": rms_arc,
        "silero_vad": vad,
        "gates": gates,
        "status": overall,
    }


def combine_status(statuses: list[str]) -> str:
    if any(s == "FAIL" for s in statuses):
        return "FAIL"
    if any(s == "WARN" for s in statuses):
        return "WARN"
    return "PASS"


# ------------------------------------------------------------------ WeSpeaker
def cmd_vo_speaker(args: argparse.Namespace) -> dict[str, Any]:
    import sherpa_onnx

    model_path = Path(args.wespeaker_model)
    if not model_path.exists():
        raise FileNotFoundError(
            f"WeSpeaker model missing at {model_path}. Run: scripts/audio_eval.py setup"
        )

    cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=str(model_path),
        num_threads=4,
        debug=False,
        provider="cpu",
    )
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)

    def embed(p: Path) -> np.ndarray:
        wav, _ = load_audio_mono(p, 16000)
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=16000, waveform=wav)
        stream.input_finished()
        v = np.asarray(extractor.compute(stream), dtype=np.float32)
        return v / (float(np.linalg.norm(v)) + 1e-12)

    files = [Path(f) for f in args.files]
    ref_path = Path(args.ref_voice) if args.ref_voice else files[0]
    ref_emb = embed(ref_path)

    rows = []
    statuses = []
    for f in files:
        dsp = analyze_dsp(
            f, target_lufs=None, manifest=None, with_vad=False, check_loudness_gate=False
        )
        emb = ref_emb if f.resolve() == ref_path.resolve() else embed(f)
        cos = round(float(np.dot(ref_emb, emb)), 4)
        st_sv = "PASS" if cos >= 0.55 else ("WARN" if cos >= 0.50 else "FAIL")
        st_row = combine_status([dsp["status"], st_sv])
        statuses.append(st_row)
        rows.append(
            {
                "file": str(f),
                "duration_s": dsp["duration_s"],
                "lufs": dsp["lufs"],
                "true_peak_dbtp": dsp["true_peak_dbtp"],
                "clip_pct": dsp["clip_pct"],
                "zero_drops": dsp["zero_drops"],
                "wespeaker_cos": cos,
                "speaker_status": st_sv,
                "dsp_status": dsp["status"],
                "status": st_row,
            }
        )
    return {
        "anchor": str(ref_path),
        "threshold_pass": 0.55,
        "threshold_warn": 0.50,
        "clips": rows,
        "status": combine_status(statuses),
    }


# ------------------------------------------------------------------ HF CLAP SFX
def cmd_sfx(args: argparse.Namespace) -> dict[str, Any]:
    import torch
    from transformers import ClapModel, ClapProcessor

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model_id = "laion/clap-htsat-fused"
    processor = ClapProcessor.from_pretrained(model_id)
    model = ClapModel.from_pretrained(model_id).to(device)
    model.eval()

    negatives = DEFAULT_SFX_NEGATIVES
    if args.negatives:
        neg_p = Path(args.negatives)
        if neg_p.exists():
            negatives = json.loads(neg_p.read_text())

    # Build list of (path, prompt)
    items: list[tuple[Path, str]] = []
    target = Path(args.target)
    if args.prompts:
        pmap = json.loads(Path(args.prompts).read_text())
        if target.is_dir():
            for k, pr in pmap.items():
                fp = target / k
                if fp.exists():
                    items.append((fp, str(pr)))
        else:
            pr = pmap.get(target.name) or pmap.get(target.stem) or next(iter(pmap.values()))
            items.append((target, str(pr)))
    else:
        if not args.prompt:
            raise ValueError("Provide --prompt or --prompts")
        items.append((target, args.prompt))

    def text_embs(texts: list[str]) -> np.ndarray:
        inp = processor(text=texts, return_tensors="pt", padding=True).to(device)
        with torch.no_grad():
            feat = model.get_text_features(**inp)
            if hasattr(feat, "pooler_output"):
                feat = feat.pooler_output
            arr = feat.detach().cpu().numpy().astype(np.float32)
        return arr / (np.linalg.norm(arr, axis=-1, keepdims=True) + 1e-12)

    neg_embs = text_embs(negatives)

    rows = []
    statuses = []
    for fp, prompt in items:
        dsp = analyze_dsp(
            fp, target_lufs=None, manifest=None, with_vad=False, check_loudness_gate=False
        )
        wav_48k, _ = load_audio_mono(fp, 48000)
        inp_a = processor(audio=wav_48k, sampling_rate=48000, return_tensors="pt").to(device)
        with torch.no_grad():
            af = model.get_audio_features(**inp_a)
            if hasattr(af, "pooler_output"):
                af = af.pooler_output
            a_emb = af.detach().cpu().numpy().astype(np.float32)[0]
        a_emb = a_emb / (float(np.linalg.norm(a_emb)) + 1e-12)

        p_emb = text_embs([prompt])[0]
        cos_prompt = round(float(np.dot(a_emb, p_emb)), 4)
        neg_scores = {
            negatives[i]: round(float(np.dot(a_emb, neg_embs[i])), 4) for i in range(len(negatives))
        }
        worst_neg_label, worst_neg_cos = max(neg_scores.items(), key=lambda kv: kv[1])

        short_ui = dsp["duration_s"] < 0.5
        if short_ui:
            # Sub-second UI clicks: negative-distractor alarm only
            clap_st = (
                "FAIL" if (worst_neg_cos - cos_prompt >= 0.15 and worst_neg_cos >= 0.18) else "PASS"
            )
            note = "sub-0.5s transient: distractor alarm only"
        else:
            if cos_prompt < 0.05 or (worst_neg_cos - cos_prompt >= 0.08 and worst_neg_cos >= 0.15):
                clap_st = "FAIL"
            elif cos_prompt < 0.15 or worst_neg_cos > cos_prompt:
                clap_st = "WARN"
            else:
                clap_st = "PASS"
            note = None

        st_row = combine_status([dsp["status"], clap_st])
        statuses.append(st_row)
        rows.append(
            {
                "file": str(fp),
                "duration_s": dsp["duration_s"],
                "prompt": prompt,
                "clap_prompt_cos": cos_prompt,
                "top_distractor": worst_neg_label,
                "top_distractor_cos": worst_neg_cos,
                "clap_status": clap_st,
                "dsp_status": dsp["status"],
                "true_peak_dbtp": dsp["true_peak_dbtp"],
                "clip_pct": dsp["clip_pct"],
                "note": note,
                "status": st_row,
            }
        )
    if device == "mps":
        torch.mps.empty_cache()
    return {"model": model_id, "items": rows, "status": combine_status(statuses)}


# ------------------------------------------------------------------ Music Cue
def cmd_music(args: argparse.Namespace) -> dict[str, Any]:
    import torch
    from audiobox_aesthetics.infer import initialize_predictor

    fp = Path(args.file)
    dsp = analyze_dsp(fp, target_lufs=None, manifest=None, with_vad=True, check_loudness_gate=False)

    # Pre-decode with soundfile/ffmpeg so torchaudio.info() is never called; batch_size=1 on MPS
    wav_48k, _ = load_audio_mono(fp, 48000)
    predictor = initialize_predictor()
    tensor = torch.from_numpy(wav_48k.astype(np.float32)).unsqueeze(0)
    res = predictor.forward([{"path": tensor, "sample_rate": 48000}])[0]
    if torch.backends.mps.is_available():
        torch.mps.empty_cache()

    # Deliberately omit PC (Production Complexity) - proven inverted on music & speech
    cu = round(float(res["CU"]), 3)
    pq = round(float(res["PQ"]), 3)
    ce = round(float(res["CE"]), 3)

    vad_ratio = dsp["silero_vad"]["speech_ratio"] if dsp["silero_vad"] else 0.0
    st_vocal = "PASS" if vad_ratio <= 0.03 else ("WARN" if vad_ratio <= 0.08 else "FAIL")
    st_floor = (
        "PASS" if (cu >= 6.5 and pq >= 7.0) else ("WARN" if (cu >= 5.8 and pq >= 6.3) else "FAIL")
    )
    tail_s = dsp["silent_tail_s"]
    st_tail = "PASS" if tail_s <= 1.0 else ("WARN" if tail_s <= 2.0 else "FAIL")

    gates = [
        *dsp["gates"],
        {"gate": "music_vocal_leak", "status": st_vocal, "speech_ratio": vad_ratio},
        {"gate": "audiobox_floor", "status": st_floor, "CU": cu, "PQ": pq, "CE_info_only": ce},
        {"gate": "early_silent_tail_s", "status": st_tail, "value": tail_s},
    ]

    # Optional section RMS arc check from --plan
    section_summary = None
    if args.plan:
        plan = json.loads(Path(args.plan).read_text())
        arc = dsp["rms_arc_05s_dbfs"]
        section_summary = []
        for sec in plan if isinstance(plan, list) else plan.get("sections", []):
            i0 = max(0, int(float(sec["start"]) / 0.5))
            i1 = min(len(arc), max(i0 + 1, int(float(sec["end"]) / 0.5)))
            mean_db = round(float(np.mean(arc[i0:i1])), 1) if i1 > i0 else -120.0
            section_summary.append(
                {"name": sec.get("name", f"{sec['start']}-{sec['end']}s"), "mean_rms_dbfs": mean_db}
            )

    overall = combine_status([g["status"] for g in gates])
    return {
        "file": str(fp),
        "duration_s": dsp["duration_s"],
        "lufs": dsp["lufs"],
        "lra_lu": dsp["lra_lu"],
        "true_peak_dbtp": dsp["true_peak_dbtp"],
        "silent_tail_s": tail_s,
        "silero_vad_ratio": vad_ratio,
        "audiobox_floor": {
            "CU": cu,
            "PQ": pq,
            "CE_info_only": ce,
            "note": "floor only, never maximise; PC omitted",
        },
        "sections": section_summary,
        "rms_arc_05s_dbfs": dsp["rms_arc_05s_dbfs"],
        "gates": gates,
        "status": overall,
    }


# ------------------------------------------------------------------ Audio Sheet PNG
def cmd_sheet(args: argparse.Namespace) -> dict[str, Any]:
    import librosa
    import librosa.display
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fp = Path(args.file)
    out_png = Path(args.out)
    out_png.parent.mkdir(parents=True, exist_ok=True)
    eval_data = json.loads(Path(args.eval_json).read_text())

    wav, sr = load_audio_mono(fp, 16000)
    dur = len(wav) / sr
    t_wav = np.linspace(0, dur, len(wav), endpoint=False)

    fig, axes = plt.subplots(
        4, 1, figsize=(14, 9.5), sharex=True, gridspec_kw={"height_ratios": [1.0, 1.3, 1.2, 1.1]}
    )
    fig.patch.set_facecolor("#111318")
    for ax in axes:
        ax.set_facecolor("#161922")
        ax.tick_params(colors="#cbd5e1", labelsize=8)
        for sp in ax.spines.values():
            sp.set_color("#334155")

    # 1. Waveform
    step = max(1, len(wav) // 4000)
    axes[0].plot(t_wav[::step], wav[::step], color="#38bdf8", linewidth=0.6)
    axes[0].axhline(0.995, color="#ef4444", linestyle="--", linewidth=0.6, alpha=0.7)
    axes[0].axhline(-0.995, color="#ef4444", linestyle="--", linewidth=0.6, alpha=0.7)
    dsp = eval_data.get("dsp", {})
    axes[0].set_ylabel("Amp", color="#e2e8f0", fontsize=9)
    axes[0].set_title(
        f"audio-eval sheet: {fp.name} | {dur:.1f}s | LUFS {dsp.get('lufs')} | TP {dsp.get('true_peak_dbtp')} dBTP | Clip {dsp.get('clip_pct')}% | Status: {eval_data.get('status')}",
        color="#f8fafc",
        fontsize=10,
        pad=8,
    )

    # 2. Log-mel spectrogram
    S = librosa.feature.melspectrogram(y=wav, sr=sr, n_mels=64, fmax=8000)
    S_db = librosa.power_to_db(S, ref=np.max)
    librosa.display.specshow(
        S_db, sr=sr, x_axis="time", y_axis="mel", fmax=8000, ax=axes[1], cmap="magma"
    )
    axes[1].set_xlabel("")
    axes[1].set_ylabel("Hz", color="#e2e8f0", fontsize=9)

    # 3. 160 ms Jev-Tiny Streaming SNR
    jev = eval_data.get("jev_stream") or {}
    snr_pts = jev.get("snr_series") or []
    if snr_pts:
        ts = [p[0] for p in snr_pts]
        vals = [p[1] for p in snr_pts]
        axes[2].axhspan(-12, 4, color="#ef4444", alpha=0.14)
        axes[2].axhspan(4, 8, color="#f59e0b", alpha=0.10)
        axes[2].plot(ts, vals, color="#34d399", linewidth=1.2, label="160ms SNR (dB)")
        axes[2].axhline(4, color="#ef4444", linestyle=":", linewidth=0.8)
        axes[2].axhline(8, color="#f59e0b", linestyle=":", linewidth=0.8)
        axes[2].set_ylim(-11, 36)
    axes[2].set_ylabel("SNR dB", color="#e2e8f0", fontsize=9)

    # 4. VAD + Line spans + defect markers
    vad_pts = jev.get("vad_series") or []
    if vad_pts:
        ts = [p[0] for p in vad_pts]
        vals = [p[1] for p in vad_pts]
        axes[3].fill_between(ts, 0, vals, color="#818cf8", alpha=0.45, label="VAD")
        axes[3].plot(ts, vals, color="#a5b4fc", linewidth=0.9)
    for ln in jev.get("per_line") or []:
        c = (
            "#22c55e"
            if ln["status"] == "PASS"
            else ("#f59e0b" if ln["status"] == "WARN" else "#ef4444")
        )
        axes[3].hlines(1.06, ln["start"], ln["end"], colors=c, linewidth=4.0)
        if ln["status"] != "PASS":
            axes[3].axvspan(ln["start"], ln["end"], color=c, alpha=0.18)
            axes[2].axvspan(ln["start"], ln["end"], color=c, alpha=0.18)
            axes[3].text(ln["start"], 1.12, ln["id"], color=c, fontsize=7, clip_on=True)
    for drop in dsp.get("zero_drops") or []:
        for ax in (axes[0], axes[3]):
            ax.axvspan(drop["start_s"], drop["end_s"], color="#ef4444", alpha=0.35)
    axes[3].set_ylim(-0.05, 1.25)
    axes[3].set_ylabel("VAD / Lines", color="#e2e8f0", fontsize=9)
    axes[3].set_xlabel("Time (s)", color="#e2e8f0", fontsize=9)

    plt.tight_layout()
    fig.savefig(out_png, dpi=140, facecolor=fig.get_facecolor())
    plt.close(fig)
    return {"sheet": str(out_png)}


def main() -> None:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    p_dsp = sub.add_parser("dsp")
    p_dsp.add_argument("file")
    p_dsp.add_argument("--target-lufs", type=float, default=None)
    p_dsp.add_argument("--manifest", default=None)
    p_dsp.add_argument("--no-vad", action="store_true")
    p_dsp.add_argument("--no-lufs-gate", action="store_true")

    p_sv = sub.add_parser("vo-speaker")
    p_sv.add_argument("--wespeaker-model", required=True)
    p_sv.add_argument("--ref-voice", default=None)
    p_sv.add_argument("files", nargs="+")

    p_sfx = sub.add_parser("sfx")
    p_sfx.add_argument("target")
    p_sfx.add_argument("--prompt", default=None)
    p_sfx.add_argument("--prompts", default=None)
    p_sfx.add_argument("--negatives", default=None)

    p_mus = sub.add_parser("music")
    p_mus.add_argument("file")
    p_mus.add_argument("--plan", default=None)

    p_sh = sub.add_parser("sheet")
    p_sh.add_argument("file")
    p_sh.add_argument("--eval-json", required=True)
    p_sh.add_argument("--out", required=True)

    args = p.parse_args()
    if args.cmd == "dsp":
        manifest = json.loads(Path(args.manifest).read_text()) if args.manifest else None
        out = analyze_dsp(
            Path(args.file),
            target_lufs=args.target_lufs,
            manifest=manifest,
            with_vad=not args.no_vad,
            check_loudness_gate=not args.no_lufs_gate,
        )
    elif args.cmd == "vo-speaker":
        out = cmd_vo_speaker(args)
    elif args.cmd == "sfx":
        out = cmd_sfx(args)
    elif args.cmd == "music":
        out = cmd_music(args)
    elif args.cmd == "sheet":
        out = cmd_sheet(args)
    else:
        raise ValueError(f"Unknown command: {args.cmd}")

    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
