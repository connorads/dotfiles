#!/usr/bin/env python3
"""Fetch official Steam gameplay trailer and 1080p screenshots for extract-game-taste.

Uses Steam's public Store API (no login or scraping) plus ffmpeg on PATH.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path


def require_binaries() -> None:
    missing = [b for b in ("ffmpeg", "ffprobe") if shutil.which(b) is None]
    if missing:
        sys.stderr.write(f"error: missing required binaries: {', '.join(missing)}\n")
        sys.exit(2)


def parse_appid(raw: str) -> str:
    if raw.isdigit():
        return raw
    m = re.search(r"/app/(\d+)", raw)
    if m:
        return m.group(1)
    sys.stderr.write(f"error: expected numeric Steam AppID or store URL, got '{raw}'\n")
    sys.exit(2)


def fetch_json(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "extract-game-taste/1.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def download_file(url: str, dest: Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "extract-game-taste/1.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        dest.write_bytes(resp.read())


def pick_movie(movies: list[dict], index: int | None) -> dict | None:
    if not movies:
        return None
    if index is not None:
        if 0 <= index < len(movies):
            return movies[index]
        sys.stderr.write(f"error: --movie-index {index} out of range (0..{len(movies) - 1})\n")
        sys.exit(2)
    for m in movies:
        if "gameplay" in (m.get("name") or "").lower():
            return m
    return movies[0]


def pick_stream_url(movie: dict) -> tuple[str, str] | None:
    mp4 = (movie.get("mp4") or {}).get("max") or (movie.get("mp4") or {}).get("480")
    if mp4:
        return mp4, "mp4"
    if movie.get("hls_h264"):
        return movie["hls_h264"], "mp4"
    if movie.get("dash_h264"):
        return movie["dash_h264"], "mp4"
    webm = (movie.get("webm") or {}).get("max")
    if webm:
        return webm, "webm"
    return None


def main() -> None:
    require_binaries()
    parser = argparse.ArgumentParser(
        description="Download Steam trailer & stills for game taste boards."
    )
    parser.add_argument("target", help="Numeric Steam AppID (e.g. 1145360) or Steam store URL")
    parser.add_argument("--out", required=True, help="Output scratch directory")
    parser.add_argument(
        "--shots", type=int, default=4, help="Number of 1080p screenshots (default 4)"
    )
    parser.add_argument(
        "--movie-index",
        type=int,
        default=None,
        help="Explicit movie index (default: gameplay trailer)",
    )
    parser.add_argument(
        "--max-sheets",
        type=int,
        default=2,
        help="Max 20-tile inspection sheets (default 2)",
    )
    parser.add_argument(
        "--interval",
        type=float,
        default=None,
        help="Override inspection sheet interval in seconds",
    )
    parser.add_argument(
        "--skip-video", action="store_true", help="Only fetch metadata and screenshots"
    )
    args = parser.parse_args()

    appid = parse_appid(args.target)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    api_url = f"https://store.steampowered.com/api/appdetails?appids={appid}"
    payload = fetch_json(api_url)
    entry = payload.get(appid, {})
    if not entry.get("success") or "data" not in entry:
        sys.stderr.write(f"error: Steam API returned no data for appid {appid}\n")
        sys.exit(1)

    data = entry["data"]
    name = data.get("name", f"app-{appid}")
    genres = [g.get("description") for g in data.get("genres", []) if g.get("description")]

    saved_shots: list[str] = []
    for idx, shot in enumerate(data.get("screenshots", [])[: max(0, args.shots)], start=1):
        url = shot.get("path_full")
        if not url:
            continue
        dest = out_dir / f"ss{idx}.jpg"
        download_file(url, dest)
        saved_shots.append(str(dest))

    movies = data.get("movies", [])
    chosen = pick_movie(movies, args.movie_index)
    trailer_path: str | None = None
    sheet_paths: list[str] = []
    duration: float | None = None

    if chosen and not args.skip_video:
        picked = pick_stream_url(chosen)
        if picked:
            stream_url, ext = picked
            dest_vid = out_dir / f"trailer.{ext}"
            proc = subprocess.run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-y",
                    "-i",
                    stream_url,
                    "-c",
                    "copy",
                    str(dest_vid),
                ],
                capture_output=True,
                check=False,
            )
            if proc.returncode != 0:
                err = proc.stderr.decode("utf-8", errors="replace")[:300]
                sys.stderr.write(f"error downloading trailer stream: {err}\n")
                sys.exit(1)
            trailer_path = str(dest_vid)

            p_dur = subprocess.run(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "default=noprint_wrappers=1:nokey=1",
                    str(dest_vid),
                ],
                capture_output=True,
                check=False,
            )
            if p_dur.returncode == 0 and p_dur.stdout.strip():
                duration = round(float(p_dur.stdout.decode().strip()), 2)

            tiles_total = max(1, args.max_sheets) * 20
            interval = (
                args.interval
                if (args.interval and args.interval > 0)
                else max(1.0, (duration or 60.0) / tiles_total)
            )
            dest_sheet_pat = out_dir / "trailer-sheet-%02d.jpg"
            subprocess.run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-y",
                    "-i",
                    str(dest_vid),
                    "-vf",
                    (
                        f"fps=1/{interval:.3f},scale=480:-2,"
                        "drawtext=text='%{pts\\:flt}s':x=8:y=8:fontsize=20:fontcolor=white:"
                        "box=1:boxcolor=black@0.7,tile=5x4:margin=3:padding=3"
                    ),
                    "-frames:v",
                    str(max(1, args.max_sheets)),
                    str(dest_sheet_pat),
                ],
                capture_output=True,
                check=False,
            )
            sheet_paths = sorted(str(p) for p in out_dir.glob("trailer-sheet-*.jpg"))

    result = {
        "appid": appid,
        "name": name,
        "genres": genres,
        "movieChosen": chosen.get("name") if chosen else None,
        "availableMovies": [m.get("name") for m in movies[:6]],
        "trailerPath": trailer_path,
        "trailerDuration": duration,
        "inspectSheets": sheet_paths,
        "screenshots": saved_shots,
    }
    meta_path = out_dir / "steam-meta.json"
    meta_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
