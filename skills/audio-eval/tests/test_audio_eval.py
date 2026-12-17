"""Deterministic regression tests for audio-eval CLI and DSP gates."""

from __future__ import annotations

import json
import math
import struct
import subprocess
import wave
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parents[1]
CLI = SKILL_DIR / "scripts" / "audio_eval.py"


def write_sine_wav(
    path: Path,
    dur_s: float = 2.0,
    amp: float = 0.25,
    sr: int = 16000,
    zero_drop: tuple[float, float] | None = None,
) -> None:
    n = int(dur_s * sr)
    frames = bytearray()
    for i in range(n):
        t = i / sr
        val = amp * math.sin(2.0 * math.pi * 440.0 * t)
        if zero_drop and zero_drop[0] <= t <= zero_drop[1]:
            val = 0.0
        s = max(-1.0, min(1.0, val))
        frames += struct.pack("<h", round(s * 32767))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(bytes(frames))


def run_cli(*args: str) -> tuple[int, dict]:
    proc = subprocess.run([str(CLI), *args], capture_output=True, text=True, check=False)
    data = (
        json.loads(proc.stdout) if proc.stdout.strip().startswith("{") else {"stderr": proc.stderr}
    )
    return proc.returncode, data


def test_dsp_catches_quiet_and_clipping_and_zero_drops(tmp_path: Path) -> None:
    quiet = tmp_path / "quiet.wav"
    clipped = tmp_path / "clipped.wav"
    dropped = tmp_path / "dropped.wav"
    clean = tmp_path / "clean.wav"

    write_sine_wav(clean, dur_s=2.0, amp=0.25)
    write_sine_wav(quiet, dur_s=2.0, amp=0.01)
    write_sine_wav(clipped, dur_s=2.0, amp=2.5)
    write_sine_wav(dropped, dur_s=2.0, amp=0.25, zero_drop=(0.8, 1.0))

    rc_q, out_q = run_cli("dsp", str(quiet), "--target-lufs", "-15", "--no-vad")
    assert rc_q == 1
    assert out_q["status"] == "FAIL"
    assert out_q["lufs"] < -30.0

    rc_c, out_c = run_cli("dsp", str(clipped), "--target-lufs", "-15", "--no-vad")
    assert rc_c == 1
    assert out_c["clip_pct"] > 50.0

    rc_d, out_d = run_cli("dsp", str(dropped), "--target-lufs", "-15", "--no-vad")
    assert rc_d == 1
    assert len(out_d["zero_drops"]) == 1

    # Manifest exemption clears the planned silence drop
    manifest = tmp_path / "eval-manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "target_lufs": out_d["lufs"],
                "exempt_silences": [{"start": 0.8, "end": 1.0, "reason": "planned pause"}],
            }
        )
    )
    rc_ex, out_ex = run_cli("dsp", str(dropped), "--manifest", str(manifest), "--no-vad")
    assert rc_ex == 0
    assert out_ex["zero_drops"] == []


def test_gallery_builds_self_contained_lufs_matched_html(tmp_path: Path) -> None:
    a = tmp_path / "a.wav"
    b = tmp_path / "b.wav"
    write_sine_wav(a, dur_s=1.2, amp=0.25)
    write_sine_wav(b, dur_s=1.2, amp=0.08)
    out_html = tmp_path / "listen.html"

    rc, res = run_cli("gallery", str(a), str(b), "-o", str(out_html))
    assert rc == 0
    assert out_html.exists()
    text = out_html.read_text()
    assert "Candidate A" in text
    assert "Candidate B" in text
    assert "data:audio/mpeg;base64," in text
    assert "createGain" in text
    assert len(res["candidates"]) == 2
    assert res["candidates"][0]["gain_db"] != res["candidates"][1]["gain_db"]
