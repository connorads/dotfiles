#!/usr/bin/env python3
"""Merge two per-track vox transcripts into one interleaved markdown script.

A real Unix filter: it reads the two per-track JSON files vox keeps beside the
audio, writes markdown to stdout, and has no other side effects. That makes it
usable on its own and testable without any audio.

    merge.py --me mic.json --them sys.json > transcript.md

Input schema (segments.py's output; recordings from before it hold the
MacWhisper CLI's `mw transcribe --format json`, the same shape):

    {"segments": [{"id", "start", "end", "text", "words": [...]}]}

`start`/`end` are integer **milliseconds**. `speaker` is present only on a
diarised track, so it is treated as optional throughout.
vox diarises only the system track (the mic is definitionally you).

Output is one line per utterance, sorted by start time:

    [00:00:04] Me: right, shall we start
    [00:00:07] Speaker 1: yes, go ahead

Stdlib only. That keeps this directory eligible for the pyrefly gate, and the
filter runnable from any Python on the machine with nothing installed.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from operator import attrgetter
from pathlib import Path
from typing import NamedTuple

# Consecutive same-speaker segments closer together than this are one utterance.
# Whisper-family models split on breath pauses, so without this a single
# sentence arrives as three timestamped lines.
DEFAULT_GAP_MS = 1500

_SHORT_SPEAKER_ID = re.compile(r"^S(\d+)$")


class Segment(NamedTuple):
    """One utterance: milliseconds since the start of the recording."""

    start: int
    end: int
    speaker: str
    text: str


def format_timestamp(ms: int) -> str:
    """Render milliseconds as [hh:mm:ss]-style hh:mm:ss (hours never truncated)."""
    total = max(0, ms) // 1000
    return f"{total // 3600:02d}:{(total % 3600) // 60:02d}:{total % 60:02d}"


def load_segments(payload: object, default_speaker: str) -> list[Segment]:
    """Extract segments from a per-track vox transcript payload.

    `speaker` is optional (absent under `--no-speakers`) and may be blank, so
    the caller's track name is the fallback. Segments with no text are dropped:
    they carry no information and would render as an empty line.
    """
    raw = payload.get("segments") if isinstance(payload, dict) else None
    if not isinstance(raw, list):
        return []

    segments: list[Segment] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text", "")).strip()
        if not text:
            continue
        start = int(item.get("start", 0) or 0)
        end = int(item.get("end", start) or start)
        speaker = str(item.get("speaker") or "").strip() or default_speaker
        segments.append(Segment(start, max(start, end), speaker, text))
    return segments


def interleave(tracks: list[list[Segment]]) -> list[Segment]:
    """Merge the tracks into one timeline, ordered by start then end.

    Python's sort is stable, so segments sharing a start keep their track order
    rather than shuffling between runs.
    """
    combined = [segment for track in tracks for segment in track]
    return sorted(combined, key=attrgetter("start", "end"))


def merge_gaps(segments: list[Segment], gap_ms: int = DEFAULT_GAP_MS) -> list[Segment]:
    """Join runs of same-speaker segments separated by less than `gap_ms`.

    Applied *after* interleaving, so an interjection from the other side sits
    between two of your segments and correctly stops them merging across it.
    """
    merged: list[Segment] = []
    for segment in segments:
        if merged:
            previous = merged[-1]
            if previous.speaker == segment.speaker and segment.start - previous.end < gap_ms:
                merged[-1] = previous._replace(
                    end=max(previous.end, segment.end),
                    text=f"{previous.text} {segment.text}",
                )
                continue
        merged.append(segment)
    return merged


def render(segments: list[Segment]) -> str:
    """Render the timeline as `[hh:mm:ss] Speaker: text` lines."""
    return "".join(f"[{format_timestamp(s.start)}] {s.speaker}: {s.text}\n" for s in segments)


def read_track(path: Path | None, speaker: str) -> list[Segment]:
    """Load one track's segments; a missing or empty path contributes nothing."""
    if path is None or not path.is_file() or path.stat().st_size == 0:
        return []
    return load_segments(json.loads(path.read_text(encoding="utf-8")), speaker)


def load_speaker_map(path: Path | None) -> dict[str, str]:
    """Read a speaker-label map from JSON; missing or empty yields `{}`.

    Accepts either a recording's `speakers.json` (`{"speakers": {"S1": {"name": ...}}}`)
    or a flat `{"S1": "Alice Smith"}` / `{"Speaker 1": "Alice Smith"}` object.
    `S<n>` keys are registered under both `S<n>` and `Speaker <n>` so they match
    `segments.py`'s display labels as well as raw FluidAudio IDs.
    """
    if path is None or not path.is_file() or path.stat().st_size == 0:
        return {}
    raw: object = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        return {}
    entries: object = raw.get("speakers", raw)
    if not isinstance(entries, dict):
        return {}

    mapping: dict[str, str] = {}
    for key, value in entries.items():
        if not isinstance(key, str):
            continue
        name = ""
        if isinstance(value, str):
            name = value.strip()
        elif isinstance(value, dict):
            raw_name = value.get("name")
            if isinstance(raw_name, str):
                name = raw_name.strip()
        if not name:
            continue
        mapping[key] = name
        match = _SHORT_SPEAKER_ID.match(key)
        if match:
            mapping[f"Speaker {match.group(1)}"] = name
    return mapping


def apply_speaker_map(segments: list[Segment], speaker_map: dict[str, str] | None) -> list[Segment]:
    """Replace diarised speaker labels according to `speaker_map`."""
    if not speaker_map:
        return segments
    return [
        s._replace(speaker=speaker_map[s.speaker]) if s.speaker in speaker_map else s
        for s in segments
    ]


def build(
    me: Path | None,
    them: Path | None,
    me_name: str,
    them_name: str,
    gap_ms: int = DEFAULT_GAP_MS,
    speaker_map: dict[str, str] | None = None,
) -> str:
    """The whole filter as one pure-ish function: paths in, markdown out."""
    tracks = [
        apply_speaker_map(read_track(me, me_name), speaker_map),
        apply_speaker_map(read_track(them, them_name), speaker_map),
    ]
    timeline = merge_gaps(interleave(tracks), gap_ms)
    return render(timeline)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--me", type=Path, help="JSON transcript of the mic track")
    parser.add_argument("--them", type=Path, help="JSON transcript of the system track")
    parser.add_argument("--me-name", default="Me", help="label for the mic track")
    parser.add_argument("--them-name", default="Them", help="label for the system track")
    parser.add_argument(
        "--gap-ms",
        type=int,
        default=DEFAULT_GAP_MS,
        help=f"join same-speaker segments closer than this (default {DEFAULT_GAP_MS})",
    )
    parser.add_argument(
        "--speaker-map",
        type=Path,
        help="JSON speaker map (e.g. speakers.json) to rename diarised speakers",
    )
    args = parser.parse_args(argv)

    if args.me is None and args.them is None:
        parser.error("at least one of --me/--them is required")

    speaker_map = load_speaker_map(args.speaker_map)
    sys.stdout.write(
        build(args.me, args.them, args.me_name, args.them_name, args.gap_ms, speaker_map)
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
