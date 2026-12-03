"""Tests for voiceprints.py: enrolment gates, matching, 1-to-1 assignment, persistence."""

from __future__ import annotations

import json
import math
import subprocess
import sys
from pathlib import Path

import voiceprints as vp

VP_PY = Path(__file__).with_name("voiceprints.py")


def _basis(angle_deg: float, dim: int = 8) -> list[float]:
    rad = math.radians(angle_deg)
    vec = [0.0] * dim
    vec[0] = math.cos(rad)
    vec[1] = math.sin(rad)
    return vec


def _make_recording(
    root: Path,
    name: str,
    speakers: dict[str, tuple[float, int, list[float]]],
    track: str = "sys",
) -> Path:
    rec = root / name
    rec.mkdir(parents=True, exist_ok=True)
    diar_segs = []
    asr_segs = []
    t = 0.0
    for sid, (dur, words, emb) in speakers.items():
        diar_segs.append(
            {
                "speakerId": sid,
                "startTimeSeconds": t,
                "endTimeSeconds": t + dur,
                "qualityScore": 0.9,
                "embedding": emb,
            }
        )
        asr_segs.append(
            {
                "start": int(t * 1000),
                "end": int((t + dur) * 1000),
                "speaker": vp.display_speaker_label(sid),
                "text": " ".join(["word"] * words),
            }
        )
        t += dur + 1.0
    (rec / f"{track}.diar.json").write_text(json.dumps({"segments": diar_segs}), encoding="utf-8")
    (rec / f"{track}.json").write_text(json.dumps({"segments": asr_segs}), encoding="utf-8")
    return rec


def _run_cli(store: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(VP_PY), "--store", str(store), *args],
        capture_output=True,
        text=True,
        check=False,
    )


def test_speaker_id_and_recording_identity_normalisation() -> None:
    assert vp.canonical_speaker_id("s1") == "S1"
    assert vp.canonical_speaker_id("Speaker 2") == "S2"
    assert vp.canonical_speaker_id("3") == "S3"
    assert vp.recording_identity("2026-11-27-145452-alpha-call") == "2026-11-27-145452"
    assert vp.recording_identity("2026-11-27-145452-renamed") == "2026-11-27-145452"
    assert vp.recording_identity("custom-dir") == "custom-dir"


def test_enrollment_gate_rejects_short_or_low_wps_backchannels(tmp_path: Path) -> None:
    store = tmp_path / "vp.json"
    rec = _make_recording(
        tmp_path,
        "2026-11-01-100000-call",
        {
            "S1": (10.0, 40, _basis(0)),  # too short (< 15s)
            "S2": (60.0, 90, _basis(45)),  # low wps (1.5 < 2.0, backchannel)
            "S3": (30.0, 100, _basis(90)),  # clean (3.33 wps)
        },
    )

    res = _run_cli(store, "set", str(rec), "S1=Short", "S2=Backchannel", "S3=Clean")
    assert res.returncode == 0

    # All three get manual labels in speakers.json, but only S3 is enrolled as a voiceprint.
    saved = vp.load_recording_speakers(rec)
    assert set(saved.keys()) == {"S1", "S2", "S3"}
    exemplars = vp.load_store(store)
    assert [e.name for e in exemplars] == ["Clean"]

    # --force overrides the speech-quality gate when explicitly requested.
    res_force = _run_cli(store, "set", str(rec), "S1=Short", "--force")
    assert res_force.returncode == 0
    assert {e.name for e in vp.load_store(store)} == {"Clean", "Short"}


def test_match_respects_distance_margin_and_self_exclusion_after_rename(tmp_path: Path) -> None:
    store = tmp_path / "vp.json"
    rec_a = _make_recording(
        tmp_path,
        "2026-11-01-100000-alice",
        {"S1": (60.0, 200, _basis(0))},
    )
    rec_b = _make_recording(
        tmp_path,
        "2026-11-02-100000-bob",
        {"S1": (60.0, 200, _basis(90))},
    )
    assert _run_cli(store, "set", str(rec_a), "S1=Alice").returncode == 0
    assert _run_cli(store, "set", str(rec_b), "S1=Bob").returncode == 0

    # New call close to Alice (angle 15 deg => cos_dist ~ 0.034, runner-up Bob ~ 0.74)
    rec_new = _make_recording(
        tmp_path,
        "2026-11-05-100000-unnamed",
        {"S1": (60.0, 200, _basis(15))},
    )
    res = _run_cli(store, "match", str(rec_new), "--write")
    assert res.returncode == 0
    assigned = vp.load_recording_speakers(rec_new)
    assert assigned["S1"].name == "Alice"
    assert assigned["S1"].source == "auto"
    assert assigned["S1"].distance is not None
    assert assigned["S1"].distance < 0.05

    # Ambiguous voice halfway between Alice (0) and Bob (90) at 45 deg: margin = 0 -> no auto match.
    rec_ambig = _make_recording(
        tmp_path,
        "2026-11-06-100000-ambig",
        {"S1": (60.0, 200, _basis(45))},
    )
    res_ambig = _run_cli(store, "match", str(rec_ambig), "--write")
    assert res_ambig.returncode == 0
    assert vp.load_recording_speakers(rec_ambig) == {}

    # Renamed copy of rec_a (same timestamp prefix!) must NOT match its own stored exemplar.
    rec_a_renamed = _make_recording(
        tmp_path,
        "2026-11-01-100000-alice-renamed",
        {"S1": (60.0, 200, _basis(0))},
    )
    outcome = vp.match_recording(rec_a_renamed, vp.load_store(store))
    assert outcome is not None
    assert "S1" not in outcome.newly_matched


def test_one_to_one_assignment_and_manual_preservation(tmp_path: Path) -> None:
    store = tmp_path / "vp.json"
    rec_alice = _make_recording(tmp_path, "2026-11-01-100000-alice", {"S1": (60.0, 200, _basis(0))})
    assert _run_cli(store, "set", str(rec_alice), "S1=Alice").returncode == 0

    # Two speakers in the same call both close to Alice: only the closer one claims Alice.
    rec_two = _make_recording(
        tmp_path,
        "2026-11-05-100000-call",
        {
            "S1": (60.0, 200, _basis(20)),
            "S2": (60.0, 200, _basis(5)),
        },
    )
    assert _run_cli(store, "match", str(rec_two), "--write").returncode == 0
    assigned = vp.load_recording_speakers(rec_two)
    assert set(assigned.keys()) == {"S2"}
    assert assigned["S2"].name == "Alice"

    # Manual label on S2 must never be overwritten by a subsequent match pass.
    assert _run_cli(store, "set", str(rec_two), "S2=Manual Override", "--no-enroll").returncode == 0
    assert _run_cli(store, "match", str(rec_two), "--write").returncode == 0
    assigned2 = vp.load_recording_speakers(rec_two)
    assert assigned2["S2"].name == "Manual Override"
    assert assigned2["S2"].source == "manual"


def test_unset_and_forget_clean_up_store(tmp_path: Path) -> None:
    store = tmp_path / "vp.json"
    rec = _make_recording(tmp_path, "2026-11-01-100000-alice", {"S1": (60.0, 200, _basis(0))})
    assert _run_cli(store, "set", str(rec), "S1=Alice").returncode == 0
    assert len(vp.load_store(store)) == 1

    assert _run_cli(store, "unset", str(rec), "S1").returncode == 0
    assert vp.load_recording_speakers(rec) == {}
    assert vp.load_store(store) == []

    # Re-enroll then forget by name (case-insensitive).
    assert _run_cli(store, "set", str(rec), "S1=Alice Smith").returncode == 0
    assert _run_cli(store, "forget", "alice smith").returncode == 0
    assert vp.load_store(store) == []
