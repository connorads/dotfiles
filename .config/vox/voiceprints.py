#!/usr/bin/env python3
"""On-device speaker voiceprints for vox, built on FluidAudio's WeSpeaker embeddings.

Reads the 256-d cluster embeddings FluidAudio already writes to `*.diar.json`,
stores per-recording exemplars in `~/.local/share/vox/voiceprints.json` (never
one overwritten running average), and writes per-recording `speakers.json` maps
consumed by `merge.py --speaker-map`.

Stdlib only. Eligible for the pyrefly strict gate and runnable from any Python
on the machine with nothing installed.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import tempfile
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

MODEL_ID = "fluidaudio-wespeaker-256"
STORE_VERSION = 1

# Empirical gates calibrated via LOOCV against real vox recordings:
# - Real speakers consistently run ~2.9-4.8 words/sec; backchannel over-splits
#   ("Um / Mm-hmm") run ~1.5 wps and poison nearest-exemplar matching if enrolled.
# - Nearest-exemplar cosine distance <= 0.30 with runner-up margin >= 0.08 hit
#   100% precision (0 wrong labels, 0 false positives across 96 negative controls).
MIN_ENROLL_DURATION = 15.0
MIN_ENROLL_WORDS = 30
MIN_ENROLL_WPS = 2.0
MIN_MATCH_DURATION = 10.0
AUTO_THRESHOLD = 0.30
SUGGEST_THRESHOLD = 0.38
MIN_MARGIN = 0.08

_STAMP_PREFIX = re.compile(r"^(\d{4}-\d{2}-\d{2}-\d{6})(?:-|$)")
_SPEAKER_NUM = re.compile(r"^(?:[sS]|Speaker\s+)?(\d+)$")


@dataclass(frozen=True)
class TrackSpeaker:
    """One diarised speaker cluster extracted from `<track>.diar.json` + `<track>.json`."""

    speaker_id: str
    duration: float
    words: int
    wps: float
    embedding: list[float]  # L2-normalized unit vector


@dataclass(frozen=True)
class Exemplar:
    """One enrolled voiceprint observation tied to a specific recording and speaker."""

    recording: str
    track: str
    speaker_id: str
    name: str
    model: str
    duration: float
    words: int
    wps: float
    created_at: str
    embedding: list[float]  # L2-normalized unit vector

    def to_dict(self) -> dict[str, object]:
        return {
            "recording": self.recording,
            "track": self.track,
            "speaker_id": self.speaker_id,
            "name": self.name,
            "model": self.model,
            "duration": round(self.duration, 2),
            "words": self.words,
            "wps": round(self.wps, 2),
            "created_at": self.created_at,
            "embedding": [round(x, 6) for x in self.embedding],
        }


@dataclass(frozen=True)
class MatchScore:
    """Best candidate match for one speaker against the voiceprint store."""

    name: str
    distance: float
    runner_up: float
    runner_up_name: str
    margin: float
    samples: int


@dataclass(frozen=True)
class SpeakerAssignment:
    """Resolved label for one speaker in a recording's `speakers.json`."""

    name: str
    source: str  # "manual" or "auto"
    distance: float | None = None
    runner_up: float | None = None
    runner_up_name: str = ""
    samples: int | None = None

    def to_dict(self) -> dict[str, object]:
        out: dict[str, object] = {"name": self.name, "source": self.source}
        if self.distance is not None:
            out["distance"] = round(self.distance, 4)
        if self.runner_up is not None:
            out["runner_up"] = round(self.runner_up, 4)
        if self.runner_up_name:
            out["runner_up_name"] = self.runner_up_name
        if self.samples is not None:
            out["samples"] = self.samples
        return out


@dataclass(frozen=True)
class MatchOutcome:
    """Full result of matching one recording: saved assignments + lower-confidence hints."""

    track: str
    speakers: list[TrackSpeaker]
    assignments: dict[str, SpeakerAssignment]
    suggestions: dict[str, MatchScore]
    newly_matched: dict[str, SpeakerAssignment]


def default_store_path() -> Path:
    env = os.environ.get("VOX_VOICEPRINTS", "").strip()
    if env:
        return Path(env).expanduser()
    return Path.home() / ".local" / "share" / "vox" / "voiceprints.json"


def canonical_speaker_id(raw: str) -> str:
    """Normalize `S1`, `s1`, `1`, or `Speaker 1` to `S1`."""
    cleaned = raw.strip()
    match = _SPEAKER_NUM.match(cleaned)
    if match:
        return f"S{int(match.group(1))}"
    return cleaned


def display_speaker_label(speaker_id: str) -> str:
    """Turn `S1` into `Speaker 1` to match `segments.py`."""
    match = _SPEAKER_NUM.match(speaker_id.strip())
    if match:
        return f"Speaker {int(match.group(1))}"
    return speaker_id


def recording_identity(recording_name: str) -> str:
    """Stable identity across `vox rename`: the timestamp prefix when present."""
    match = _STAMP_PREFIX.match(recording_name)
    return match.group(1) if match else recording_name


def normalize_vector(vec: list[float]) -> list[float] | None:
    norm = math.sqrt(sum(x * x for x in vec))
    if norm <= 0.0:
        return None
    return [x / norm for x in vec]


def cosine_distance(a: list[float], b: list[float]) -> float:
    """Cosine distance (0 = identical, 1 = orthogonal) for unit vectors."""
    if len(a) != len(b) or not a:
        return 1.0
    dot = sum(x * y for x, y in zip(a, b, strict=True))
    return max(0.0, min(2.0, 1.0 - dot))


def _atomic_write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2, ensure_ascii=False)
            fh.write("\n")
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def detect_diar_track(rec_dir: Path, preferred: str | None = None) -> str | None:
    """Pick the diarised track in `rec_dir` (`sys` for live calls, `mic` for imported files)."""
    if preferred:
        return preferred if (rec_dir / f"{preferred}.diar.json").is_file() else None
    for track in ("sys", "mic"):
        if (rec_dir / f"{track}.diar.json").is_file():
            return track
    return None


def _float_list(raw: object) -> list[float] | None:
    if not isinstance(raw, list) or not raw:
        return None
    out: list[float] = []
    for item in raw:
        if isinstance(item, (int, float)) and not isinstance(item, bool):
            out.append(float(item))
        else:
            return None
    return out


def extract_track_speakers(rec_dir: Path, track: str) -> list[TrackSpeaker]:
    """Load diarised speaker embeddings and speech stats from a recording directory."""
    diar_path = rec_dir / f"{track}.diar.json"
    if not diar_path.is_file() or diar_path.stat().st_size == 0:
        return []
    raw_diar: object = json.loads(diar_path.read_text(encoding="utf-8"))
    if not isinstance(raw_diar, dict):
        return []
    raw_segments = raw_diar.get("segments")
    if not isinstance(raw_segments, list):
        return []

    # Optional per-speaker word counts from `<track>.json`.
    words_by_label: dict[str, int] = {}
    seg_path = rec_dir / f"{track}.json"
    if seg_path.is_file() and seg_path.stat().st_size > 0:
        raw_seg_file: object = json.loads(seg_path.read_text(encoding="utf-8"))
        if isinstance(raw_seg_file, dict):
            seg_list = raw_seg_file.get("segments")
            if isinstance(seg_list, list):
                for item in seg_list:
                    if not isinstance(item, dict):
                        continue
                    sp = item.get("speaker")
                    txt = item.get("text")
                    if isinstance(sp, str) and isinstance(txt, str):
                        words_by_label[sp] = words_by_label.get(sp, 0) + len(txt.split())

    durations: dict[str, float] = {}
    embeddings: dict[str, list[float]] = {}
    for seg in raw_segments:
        if not isinstance(seg, dict):
            continue
        raw_sid = seg.get("speakerId")
        if not isinstance(raw_sid, str) or not raw_sid.strip():
            continue
        sid = canonical_speaker_id(raw_sid)
        start = seg.get("startTimeSeconds")
        end = seg.get("endTimeSeconds")
        if isinstance(start, (int, float)) and isinstance(end, (int, float)):
            durations[sid] = durations.get(sid, 0.0) + max(0.0, float(end) - float(start))
        if sid not in embeddings:
            vec = _float_list(seg.get("embedding"))
            if vec is not None:
                unit = normalize_vector(vec)
                if unit is not None:
                    embeddings[sid] = unit

    speakers: list[TrackSpeaker] = []
    for sid, unit in embeddings.items():
        dur = durations.get(sid, 0.0)
        lbl = display_speaker_label(sid)
        words = words_by_label.get(lbl, words_by_label.get(sid, 0))
        wps = (words / dur) if dur > 0.0 else 0.0
        speakers.append(
            TrackSpeaker(
                speaker_id=sid,
                duration=dur,
                words=words,
                wps=wps,
                embedding=unit,
            )
        )
    speakers.sort(key=lambda s: -s.duration)
    return speakers


def load_store(path: Path) -> list[Exemplar]:
    """Load voiceprint exemplars from `voiceprints.json`; missing file yields `[]`."""
    if not path.is_file() or path.stat().st_size == 0:
        return []
    raw: object = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        return []
    items = raw.get("exemplars")
    if not isinstance(items, list):
        return []

    exemplars: list[Exemplar] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        rec = item.get("recording")
        track = item.get("track")
        sid = item.get("speaker_id")
        name = item.get("name")
        model = item.get("model", MODEL_ID)
        dur = item.get("duration", 0.0)
        words = item.get("words", 0)
        wps = item.get("wps", 0.0)
        created_at = item.get("created_at", "")
        vec = _float_list(item.get("embedding"))
        if (
            not isinstance(rec, str)
            or not isinstance(track, str)
            or not isinstance(sid, str)
            or not isinstance(name, str)
            or not isinstance(model, str)
            or vec is None
        ):
            continue
        unit = normalize_vector(vec)
        if unit is None:
            continue
        exemplars.append(
            Exemplar(
                recording=rec,
                track=track,
                speaker_id=canonical_speaker_id(sid),
                name=name.strip(),
                model=model,
                duration=float(dur) if isinstance(dur, (int, float)) else 0.0,
                words=int(words) if isinstance(words, (int, float)) else 0,
                wps=float(wps) if isinstance(wps, (int, float)) else 0.0,
                created_at=str(created_at),
                embedding=unit,
            )
        )
    return exemplars


def save_store(path: Path, exemplars: list[Exemplar]) -> None:
    payload: dict[str, object] = {
        "version": STORE_VERSION,
        "model": MODEL_ID,
        "exemplars": [e.to_dict() for e in exemplars],
    }
    _atomic_write_json(path, payload)


def load_recording_speakers(rec_dir: Path) -> dict[str, SpeakerAssignment]:
    """Read existing `<rec>/speakers.json`, preserving manual vs auto provenance."""
    path = rec_dir / "speakers.json"
    if not path.is_file() or path.stat().st_size == 0:
        return {}
    raw: object = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        return {}
    entries = raw.get("speakers", raw)
    if not isinstance(entries, dict):
        return {}

    result: dict[str, SpeakerAssignment] = {}
    for raw_sid, value in entries.items():
        if not isinstance(raw_sid, str):
            continue
        sid = canonical_speaker_id(raw_sid)
        if isinstance(value, str) and value.strip():
            result[sid] = SpeakerAssignment(name=value.strip(), source="manual")
        elif isinstance(value, dict):
            name = value.get("name")
            if not isinstance(name, str) or not name.strip():
                continue
            source = value.get("source")
            dist = value.get("distance")
            runner = value.get("runner_up")
            runner_name = value.get("runner_up_name")
            samples = value.get("samples")
            result[sid] = SpeakerAssignment(
                name=name.strip(),
                source=source
                if isinstance(source, str) and source in ("manual", "auto")
                else "manual",
                distance=float(dist) if isinstance(dist, (int, float)) else None,
                runner_up=float(runner) if isinstance(runner, (int, float)) else None,
                runner_up_name=runner_name if isinstance(runner_name, str) else "",
                samples=samples
                if isinstance(samples, int) and not isinstance(samples, bool)
                else None,
            )
    return result


def save_recording_speakers(
    rec_dir: Path, track: str, assignments: dict[str, SpeakerAssignment]
) -> None:
    path = rec_dir / "speakers.json"
    if not assignments:
        path.unlink(missing_ok=True)
        return
    ordered = {sid: assignments[sid].to_dict() for sid in sorted(assignments)}
    payload: dict[str, object] = {
        "version": STORE_VERSION,
        "track": track,
        "speakers": ordered,
    }
    _atomic_write_json(path, payload)


def check_enrollment_quality(speaker: TrackSpeaker) -> str | None:
    """Return a rejection reason if `speaker` is too short/noisy to enroll, else `None`."""
    if speaker.duration < MIN_ENROLL_DURATION:
        return f"too short ({speaker.duration:.1f}s < {MIN_ENROLL_DURATION:.0f}s)"
    if speaker.words > 0:
        if speaker.words < MIN_ENROLL_WORDS:
            return f"too few words ({speaker.words} < {MIN_ENROLL_WORDS})"
        if speaker.wps < MIN_ENROLL_WPS:
            return f"low speech rate ({speaker.wps:.2f} wps < {MIN_ENROLL_WPS:.1f}; likely backchannel/noise)"
    return None


def upsert_exemplar(
    exemplars: list[Exemplar],
    recording: str,
    track: str,
    speaker: TrackSpeaker,
    name: str,
) -> list[Exemplar]:
    """Insert or replace the exemplar for `(recording, track, speaker_id)`."""
    rec_id = recording_identity(recording)
    now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    fresh = Exemplar(
        recording=recording,
        track=track,
        speaker_id=speaker.speaker_id,
        name=name.strip(),
        model=MODEL_ID,
        duration=speaker.duration,
        words=speaker.words,
        wps=speaker.wps,
        created_at=now,
        embedding=speaker.embedding,
    )
    kept = [
        e
        for e in exemplars
        if not (
            recording_identity(e.recording) == rec_id
            and e.track == track
            and e.speaker_id == speaker.speaker_id
            and e.model == MODEL_ID
        )
    ]
    kept.append(fresh)
    return kept


def remove_recording_exemplar(
    exemplars: list[Exemplar], recording: str, track: str, speaker_id: str
) -> list[Exemplar]:
    rec_id = recording_identity(recording)
    sid = canonical_speaker_id(speaker_id)
    return [
        e
        for e in exemplars
        if not (
            recording_identity(e.recording) == rec_id and e.track == track and e.speaker_id == sid
        )
    ]


def score_speaker(
    speaker: TrackSpeaker,
    exemplars: list[Exemplar],
    exclude_recording: str,
) -> MatchScore | None:
    """Compute nearest-exemplar distance and runner-up margin against known people."""
    exclude_id = recording_identity(exclude_recording)
    by_person: dict[str, list[Exemplar]] = {}
    for ex in exemplars:
        if ex.model != MODEL_ID:
            continue
        if recording_identity(ex.recording) == exclude_id:
            continue
        by_person.setdefault(ex.name, []).append(ex)

    if not by_person:
        return None

    ranked: list[tuple[float, str, int]] = []
    for person, person_exs in by_person.items():
        best_d = min(cosine_distance(speaker.embedding, ex.embedding) for ex in person_exs)
        ranked.append((best_d, person, len(person_exs)))
    ranked.sort(key=lambda item: (item[0], item[1]))

    best_d, best_name, sample_count = ranked[0]
    if len(ranked) > 1:
        runner_d, runner_name, _ = ranked[1]
    else:
        runner_d, runner_name = 1.0, ""
    return MatchScore(
        name=best_name,
        distance=best_d,
        runner_up=runner_d,
        runner_up_name=runner_name,
        margin=runner_d - best_d,
        samples=sample_count,
    )


def match_recording(
    rec_dir: Path,
    exemplars: list[Exemplar],
    *,
    track: str | None = None,
    auto_threshold: float = AUTO_THRESHOLD,
    suggest_threshold: float = SUGGEST_THRESHOLD,
    min_margin: float = MIN_MARGIN,
    min_duration: float = MIN_MATCH_DURATION,
) -> MatchOutcome | None:
    """Match diarised speakers in `rec_dir`, preserving manual labels and 1-to-1 uniqueness."""
    resolved_track = detect_diar_track(rec_dir, track)
    if resolved_track is None:
        return None

    speakers = extract_track_speakers(rec_dir, resolved_track)
    existing = load_recording_speakers(rec_dir)

    # Preserve every manual assignment verbatim; auto entries are recomputed cleanly.
    assignments: dict[str, SpeakerAssignment] = {
        sid: a for sid, a in existing.items() if a.source == "manual"
    }
    claimed_people: set[str] = {a.name for a in assignments.values()}

    scored: list[tuple[float, TrackSpeaker, MatchScore]] = []
    for sp in speakers:
        if sp.speaker_id in assignments:
            continue
        if sp.duration < min_duration:
            continue
        score = score_speaker(sp, exemplars, exclude_recording=rec_dir.name)
        if score is not None:
            scored.append((score.distance, sp, score))

    # Greedy 1-to-1 assignment, closest voice match first.
    scored.sort(key=lambda item: item[0])
    suggestions: dict[str, MatchScore] = {}
    newly_matched: dict[str, SpeakerAssignment] = {}

    for _, sp, score in scored:
        if (
            score.distance <= auto_threshold
            and score.margin >= min_margin
            and score.name not in claimed_people
        ):
            assigned = SpeakerAssignment(
                name=score.name,
                source="auto",
                distance=score.distance,
                runner_up=score.runner_up,
                runner_up_name=score.runner_up_name,
                samples=score.samples,
            )
            assignments[sp.speaker_id] = assigned
            newly_matched[sp.speaker_id] = assigned
            claimed_people.add(score.name)
        elif score.distance <= suggest_threshold:
            suggestions[sp.speaker_id] = score

    return MatchOutcome(
        track=resolved_track,
        speakers=speakers,
        assignments=assignments,
        suggestions=suggestions,
        newly_matched=newly_matched,
    )


def _cmd_show(args: argparse.Namespace) -> int:
    rec_dir: Path = args.recording
    store_path: Path = args.store
    exemplars = load_store(store_path)
    outcome = match_recording(
        rec_dir,
        exemplars,
        track=args.track,
        auto_threshold=args.threshold,
        suggest_threshold=args.suggest_threshold,
        min_margin=args.margin,
    )
    if outcome is None:
        print(f"No diarisation file found in {rec_dir}", file=sys.stderr)
        return 1

    existing = load_recording_speakers(rec_dir)
    print(f"{rec_dir.name} ({outcome.track})")
    for sp in outcome.speakers:
        cur = existing.get(sp.speaker_id)
        score = score_speaker(sp, exemplars, exclude_recording=rec_dir.name)
        status = "-"
        if cur is not None:
            if cur.source == "manual":
                status = f"{cur.name} [manual]"
            else:
                d_str = f"d={cur.distance:.3f}" if cur.distance is not None else ""
                status = f"{cur.name} [auto {d_str}]".strip()
        elif sp.speaker_id in outcome.newly_matched:
            a = outcome.newly_matched[sp.speaker_id]
            d_str = f"d={a.distance:.3f}" if a.distance is not None else ""
            status = f"-> {a.name} [would auto-match {d_str}]"
        elif sp.speaker_id in outcome.suggestions:
            s = outcome.suggestions[sp.speaker_id]
            status = f"~ {s.name}? [suggest d={s.distance:.3f}, runner={s.runner_up_name or '-'} {s.runner_up:.3f}]"
        elif score is not None:
            status = f"(no match; closest {score.name} d={score.distance:.3f})"
        print(
            f"  {sp.speaker_id:4s}  {sp.duration:6.1f}s  {sp.words:5d}w  {sp.wps:4.1f}wps  {status}"
        )
    return 0


def _cmd_set(args: argparse.Namespace) -> int:
    rec_dir: Path = args.recording
    store_path: Path = args.store
    track = detect_diar_track(rec_dir, args.track)
    if track is None:
        print(f"No diarisation file found in {rec_dir}", file=sys.stderr)
        return 1

    speakers_by_id = {sp.speaker_id: sp for sp in extract_track_speakers(rec_dir, track)}
    existing = load_recording_speakers(rec_dir)
    exemplars = load_store(store_path)

    for pair in args.assignments:
        if "=" not in pair:
            print(f"Expected S1=Name, got: {pair}", file=sys.stderr)
            return 2
        raw_sid, raw_name = pair.split("=", 1)
        sid = canonical_speaker_id(raw_sid)
        name = raw_name.strip()
        if not name:
            print(f"Empty name for {sid}", file=sys.stderr)
            return 2
        existing[sid] = SpeakerAssignment(name=name, source="manual")

        if args.no_enroll:
            continue
        sp = speakers_by_id.get(sid)
        if sp is None:
            print(
                f"note: {sid} has no embedding in {track}.diar.json (labelled without enrolling)",
                file=sys.stderr,
            )
            continue
        reason = check_enrollment_quality(sp)
        if reason is not None and not args.force:
            print(
                f"note: labelled {sid}={name} but skipped voiceprint enrollment ({reason}; pass --force to enroll anyway)",
                file=sys.stderr,
            )
            continue
        exemplars = upsert_exemplar(exemplars, rec_dir.name, track, sp, name)
        print(
            f"enrolled {rec_dir.name}:{sid} -> {name} ({sp.duration:.1f}s, {sp.words}w)",
            file=sys.stderr,
        )

    save_recording_speakers(rec_dir, track, existing)
    if not args.no_enroll:
        save_store(store_path, exemplars)
    return 0


def _cmd_unset(args: argparse.Namespace) -> int:
    rec_dir: Path = args.recording
    store_path: Path = args.store
    track = detect_diar_track(rec_dir, args.track) or "sys"
    existing = load_recording_speakers(rec_dir)
    exemplars = load_store(store_path)
    changed_store = False

    for raw_sid in args.speakers:
        sid = canonical_speaker_id(raw_sid)
        existing.pop(sid, None)
        updated = remove_recording_exemplar(exemplars, rec_dir.name, track, sid)
        if len(updated) != len(exemplars):
            changed_store = True
            exemplars = updated

    save_recording_speakers(rec_dir, track, existing)
    if changed_store:
        save_store(store_path, exemplars)
    return 0


def _cmd_match(args: argparse.Namespace) -> int:
    rec_dir: Path = args.recording
    store_path: Path = args.store
    exemplars = load_store(store_path)
    if not exemplars:
        return 0

    outcome = match_recording(
        rec_dir,
        exemplars,
        track=args.track,
        auto_threshold=args.threshold,
        suggest_threshold=args.suggest_threshold,
        min_margin=args.margin,
    )
    if outcome is None:
        return 0

    if args.write and not args.dry_run and outcome.assignments:
        save_recording_speakers(rec_dir, outcome.track, outcome.assignments)

    if not args.quiet:
        for sid, a in sorted(outcome.newly_matched.items()):
            d_str = f"{a.distance:.3f}" if a.distance is not None else "?"
            r_str = f"{a.runner_up:.3f}" if a.runner_up is not None else "?"
            prefix = "[dry-run] " if args.dry_run else ""
            print(
                f"{prefix}{rec_dir.name} {sid} -> {a.name} (d={d_str}, runner={a.runner_up_name or '-'} {r_str}, n={a.samples})",
                file=sys.stderr,
            )
        for sid, s in sorted(outcome.suggestions.items()):
            print(
                f"hint: {rec_dir.name} {sid} looks like {s.name}? (d={s.distance:.3f}, runner={s.runner_up_name or '-'} {s.runner_up:.3f})",
                file=sys.stderr,
            )
    return 0


def _cmd_match_all(args: argparse.Namespace) -> int:
    store_dir: Path = args.store_dir
    store_path: Path = args.store
    exemplars = load_store(store_path)
    if not exemplars:
        print("No voiceprints enrolled yet.", file=sys.stderr)
        return 0

    rec_dirs = sorted(p for p in store_dir.iterdir() if p.is_dir())
    matched_recs: list[Path] = []
    auto_count = 0
    suggest_count = 0

    for rec_dir in rec_dirs:
        outcome = match_recording(
            rec_dir,
            exemplars,
            auto_threshold=args.threshold,
            suggest_threshold=args.suggest_threshold,
            min_margin=args.margin,
        )
        if outcome is None:
            continue
        if outcome.newly_matched:
            matched_recs.append(rec_dir)
            auto_count += len(outcome.newly_matched)
            if args.write and not args.dry_run:
                save_recording_speakers(rec_dir, outcome.track, outcome.assignments)
            for sid, a in sorted(outcome.newly_matched.items()):
                d_str = f"{a.distance:.3f}" if a.distance is not None else "?"
                r_str = f"{a.runner_up:.3f}" if a.runner_up is not None else "?"
                prefix = "[dry-run] " if args.dry_run else ""
                print(
                    f"{prefix}{rec_dir.name} {sid} -> {a.name} (d={d_str}, runner={a.runner_up_name or '-'} {r_str}, n={a.samples})",
                    file=sys.stderr,
                )
        for sid, s in sorted(outcome.suggestions.items()):
            suggest_count += 1
            print(
                f"hint: {rec_dir.name} {sid} looks like {s.name}? (d={s.distance:.3f}, runner={s.runner_up_name or '-'} {s.runner_up:.3f})",
                file=sys.stderr,
            )

    # Print matched recording paths on stdout so callers (like `vox speakers match --all`)
    # can re-merge exactly the recordings whose `speakers.json` changed.
    for rec_dir in matched_recs:
        print(str(rec_dir))

    mode = "dry-run: would match" if args.dry_run else "matched"
    print(
        f"voiceprints: {mode} {auto_count} speaker(s) across {len(matched_recs)} recording(s); {suggest_count} suggestion(s)",
        file=sys.stderr,
    )
    return 0


def _cmd_list(args: argparse.Namespace) -> int:
    exemplars = load_store(args.store)
    if not exemplars:
        print("No voiceprints enrolled.", file=sys.stderr)
        return 0

    by_person: dict[str, list[Exemplar]] = {}
    for ex in exemplars:
        by_person.setdefault(ex.name, []).append(ex)

    rows = sorted(
        by_person.items(),
        key=lambda kv: (-len(kv[1]), -sum(e.duration for e in kv[1]), kv[0]),
    )
    for name, exs in rows:
        mins = sum(e.duration for e in exs) / 60.0
        print(f"{name:24s}  {len(exs):2d} sample(s)  {mins:5.1f}m")
    return 0


def _cmd_forget(args: argparse.Namespace) -> int:
    target = args.name.strip().lower()
    exemplars = load_store(args.store)
    kept = [e for e in exemplars if e.name.lower() != target]
    removed = len(exemplars) - len(kept)
    if removed == 0:
        print(f"No voiceprints found for {args.name!r}", file=sys.stderr)
        return 1
    save_store(args.store, kept)
    print(f"Removed {removed} voiceprint sample(s) for {args.name}", file=sys.stderr)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--store",
        type=Path,
        default=default_store_path(),
        help="path to voiceprints.json (default $VOX_VOICEPRINTS or ~/.local/share/vox/voiceprints.json)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_match_flags(p: argparse.ArgumentParser) -> None:
        p.add_argument("--threshold", type=float, default=AUTO_THRESHOLD)
        p.add_argument("--suggest-threshold", type=float, default=SUGGEST_THRESHOLD)
        p.add_argument("--margin", type=float, default=MIN_MARGIN)

    p_show = sub.add_parser("show", help="inspect speakers and voiceprint matches for a recording")
    p_show.add_argument("recording", type=Path)
    p_show.add_argument("--track", choices=("sys", "mic"), default=None)
    add_match_flags(p_show)
    p_show.set_defaults(func=_cmd_show)

    p_set = sub.add_parser("set", help="assign speaker name(s) and enroll their voiceprint(s)")
    p_set.add_argument("recording", type=Path)
    p_set.add_argument("assignments", nargs="+", help="S1=Name [S2=Name ...]")
    p_set.add_argument("--track", choices=("sys", "mic"), default=None)
    p_set.add_argument("--no-enroll", action="store_true", help="label this recording only")
    p_set.add_argument("--force", action="store_true", help="bypass speech-quality enrollment gate")
    p_set.set_defaults(func=_cmd_set)

    p_unset = sub.add_parser("unset", help="remove speaker label(s) and recording exemplar(s)")
    p_unset.add_argument("recording", type=Path)
    p_unset.add_argument("speakers", nargs="+", help="S1 [S2 ...]")
    p_unset.add_argument("--track", choices=("sys", "mic"), default=None)
    p_unset.set_defaults(func=_cmd_unset)

    p_match = sub.add_parser("match", help="match diarised speakers in one recording")
    p_match.add_argument("recording", type=Path)
    p_match.add_argument("--track", choices=("sys", "mic"), default=None)
    p_match.add_argument("--write", action="store_true", help="write speakers.json")
    p_match.add_argument("--dry-run", action="store_true")
    p_match.add_argument("--quiet", action="store_true")
    add_match_flags(p_match)
    p_match.set_defaults(func=_cmd_match)

    p_all = sub.add_parser("match-all", help="match speakers across all recordings in a store dir")
    p_all.add_argument("store_dir", type=Path)
    p_all.add_argument(
        "--write", action="store_true", help="write speakers.json for matched recordings"
    )
    p_all.add_argument("--dry-run", action="store_true")
    add_match_flags(p_all)
    p_all.set_defaults(func=_cmd_match_all)

    p_list = sub.add_parser("list", help="list enrolled people and sample counts")
    p_list.set_defaults(func=_cmd_list)

    p_forget = sub.add_parser("forget", help="delete all stored voiceprints for a person")
    p_forget.add_argument("name")
    p_forget.set_defaults(func=_cmd_forget)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
