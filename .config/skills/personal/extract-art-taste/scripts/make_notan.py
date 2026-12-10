#!/usr/bin/env python3
"""Rec. 709 luminance, 3-tone Notan massing, and 1:1 native crop generator for extract-art-taste.

Requires ffmpeg and ffprobe on PATH. Uses Python standard library only.
"""

from __future__ import annotations

import argparse
import json
import math
import shutil
import subprocess
import sys
from pathlib import Path

# Rec. 709 luminance weights (Y = 0.2126 R + 0.7152 G + 0.0722 B)
REC709_FILTER = (
    "format=rgb24,colorchannelmixer=.2126:.7152:.0722:0:.2126:.7152:.0722:0:.2126:.7152:.0722"
)


def require_binaries() -> None:
    missing = [b for b in ("ffmpeg", "ffprobe") if shutil.which(b) is None]
    if missing:
        sys.stderr.write(f"error: missing required binaries: {', '.join(missing)}\n")
        sys.exit(2)


def run(cmd: list[str]) -> subprocess.CompletedProcess[bytes]:
    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace") if proc.stderr else ""
        sys.stderr.write(f"error running {' '.join(cmd[:5])}: {err[:400]}\n")
        sys.exit(proc.returncode or 1)
    return proc


def probe_image(path: Path) -> dict:
    proc = run(
        [
            "ffprobe",
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_streams",
            str(path),
        ]
    )
    data = json.loads(proc.stdout.decode("utf-8"))
    stream = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), None)
    if not stream or not stream.get("width") or not stream.get("height"):
        sys.stderr.write(f"error: could not read image dimensions from {path}\n")
        sys.exit(2)
    w = int(stream["width"])
    h = int(stream["height"])
    return {
        "width": w,
        "height": h,
        "longestEdge": max(w, h),
        "meetsMinResolution": max(w, h) >= 2000,
        "pixFmt": stream.get("pix_fmt"),
        "sizeBytes": path.stat().st_size,
    }


def scaled_dims(width: int, height: int, max_width: int) -> tuple[int, int]:
    if width <= max_width:
        w = width - (width % 2) if width >= 2 else width
        h = height - (height % 2) if height >= 2 else height
        return max(2, w), max(2, h)
    scale = max_width / float(width)
    w = max(2, max_width - (max_width % 2))
    h = max(2, round(height * scale))
    h = h - (h % 2) if h > 2 else 2
    return w, h


def read_gray_buffer(path: Path, vf: str) -> bytes:
    proc = run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(path),
            "-vf",
            f"{vf},format=gray",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "-",
        ]
    )
    return proc.stdout


def histogram_percentile(hist: list[int], total: int, q: float) -> float:
    target = q * total
    acc = 0
    for val, count in enumerate(hist):
        acc += count
        if acc >= target:
            return round(val / 255.0, 3)
    return 1.0


def compute_luma_stats(buf: bytes, width: int, height: int) -> dict:
    total = len(buf)
    if total == 0:
        return {}
    hist = [0] * 256
    for b in buf:
        hist[b] += 1

    mean_u8 = sum(i * c for i, c in enumerate(hist)) / total
    var_u8 = sum(((i - mean_u8) ** 2) * c for i, c in enumerate(hist)) / total

    p05 = histogram_percentile(hist, total, 0.05)
    p25 = histogram_percentile(hist, total, 0.25)
    p50 = histogram_percentile(hist, total, 0.50)
    p75 = histogram_percentile(hist, total, 0.75)
    p95 = histogram_percentile(hist, total, 0.95)

    def band_mean(y0_frac: float, y1_frac: float) -> float:
        r0 = max(0, min(height - 1, round(y0_frac * height)))
        r1 = max(r0 + 1, min(height, round(y1_frac * height)))
        chunk = buf[r0 * width : r1 * width]
        if not chunk:
            return 0.0
        return round((sum(chunk) / len(chunk)) / 255.0, 3)

    return {
        "mean": round(mean_u8 / 255.0, 3),
        "stdev": round(math.sqrt(var_u8) / 255.0, 3),
        "p05": p05,
        "p25": p25,
        "p50": p50,
        "p75": p75,
        "p95": p95,
        "dynamicRange": round(p95 - p05, 3),
        "bands": {
            "top8PctMean": band_mean(0.0, 0.08),
            "upperThirdMean": band_mean(0.0, 1.0 / 3.0),
            "middleThirdMean": band_mean(1.0 / 3.0, 2.0 / 3.0),
            "lowerThirdMean": band_mean(2.0 / 3.0, 1.0),
            "bottom8PctMean": band_mean(0.92, 1.0),
        },
    }


def compute_notan_distribution(
    blurred_buf: bytes, low: float, high: float
) -> tuple[dict, int, int]:
    total = len(blurred_buf)
    if total == 0:
        return {}, 97, 163
    low_u8 = max(1, min(254, round(low * 255)))
    high_u8 = max(low_u8 + 1, min(255, round(high * 255)))
    dark = mid = light = 0
    for b in blurred_buf:
        if b < low_u8:
            dark += 1
        elif b < high_u8:
            mid += 1
        else:
            light += 1
    return (
        {
            "lowThreshold": round(low_u8 / 255.0, 3),
            "highThreshold": round(high_u8 / 255.0, 3),
            "darkPct": round((dark / total) * 100, 1),
            "midPct": round((mid / total) * 100, 1),
            "lightPct": round((light / total) * 100, 1),
        },
        low_u8,
        high_u8,
    )


def parse_crop_spec(spec: str) -> tuple[str, int, int, int, int]:
    parts = spec.split(":")
    if len(parts) != 5 or not parts[0]:
        sys.stderr.write(f"error: invalid crop '{spec}'; expected name:x:y:w:h (native pixels)\n")
        sys.exit(2)
    name = parts[0]
    try:
        x, y, w, h = (int(p) for p in parts[1:])
    except ValueError:
        sys.stderr.write(f"error: crop coordinates must be integers in '{spec}'\n")
        sys.exit(2)
    return name, x, y, w, h


def main() -> None:
    require_binaries()
    parser = argparse.ArgumentParser(
        description="Generate Rec. 709 luminance WebP, 3-tone Notan massing WebP, 1:1 native crops, and luminance stats JSON."
    )
    parser.add_argument("image", help="Path to high-resolution source plate image")
    parser.add_argument("--out", required=True, help="Output directory for WebPs and JSON")
    parser.add_argument(
        "--max-width",
        type=int,
        default=1200,
        help="Max width in px for value-luma.webp and value-notan.webp (default: 1200)",
    )
    parser.add_argument(
        "--blur",
        type=float,
        default=7.0,
        help="Gaussian blur sigma in px before Notan thresholding (default: 7.0)",
    )
    parser.add_argument(
        "--low",
        type=float,
        default=0.38,
        help="Dark/mid Rec. 709 luminance threshold in 0..1 (default: 0.38)",
    )
    parser.add_argument(
        "--high",
        type=float,
        default=0.64,
        help="Mid/light Rec. 709 luminance threshold in 0..1 (default: 0.64)",
    )
    parser.add_argument(
        "--auto-thresholds",
        action="store_true",
        help="Derive low/high thresholds from 33rd and 67th percentiles of blurred luminance",
    )
    parser.add_argument(
        "--crop",
        action="append",
        help="Repeatable 1:1 native pixel crop spec: name:x:y:w:h (unscaled)",
    )
    parser.add_argument(
        "--quality",
        type=int,
        default=84,
        help="WebP encoding quality 1-100 (default: 84)",
    )
    args = parser.parse_args()

    src = Path(args.image)
    if not src.is_file():
        sys.stderr.write(f"error: file not found: {src}\n")
        sys.exit(2)

    if not (0.0 < args.low < args.high < 1.0):
        sys.stderr.write("error: thresholds must satisfy 0 < --low < --high < 1\n")
        sys.exit(2)

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    meta = probe_image(src)
    w, h = scaled_dims(meta["width"], meta["height"], args.max_width)
    scale_filter = f"scale={w}:{h}:flags=lanczos"

    # 1. Rec. 709 luminance WebP
    luma_path = out_dir / "value-luma.webp"
    luma_vf = f"{REC709_FILTER},{scale_filter}"
    run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-i",
            str(src),
            "-vf",
            luma_vf,
            "-frames:v",
            "1",
            "-c:v",
            "libwebp",
            "-q:v",
            str(args.quality),
            str(luma_path),
        ]
    )

    # 2. Compute luminance stats on unblurred Rec. 709 pixels
    luma_buf = read_gray_buffer(src, luma_vf)
    luma_stats = compute_luma_stats(luma_buf, w, h)

    # 3. Compute blurred luminance for Notan massing
    blur_vf = f"{luma_vf},gblur=sigma={args.blur:.2f}"
    blurred_buf = read_gray_buffer(src, blur_vf)

    low_t, high_t = args.low, args.high
    if args.auto_thresholds and blurred_buf:
        b_hist = [0] * 256
        for px in blurred_buf:
            b_hist[px] += 1
        low_t = histogram_percentile(b_hist, len(blurred_buf), 1.0 / 3.0)
        high_t = histogram_percentile(b_hist, len(blurred_buf), 2.0 / 3.0)
        if high_t <= low_t:
            low_t, high_t = args.low, args.high

    notan_stats, low_u8, high_u8 = compute_notan_distribution(blurred_buf, low_t, high_t)
    notan_stats["blurSigma"] = args.blur

    # 4. Write 3-tone Notan massing WebP (dark=22, mid=128, light=238)
    notan_path = out_dir / "value-notan.webp"
    lut_expr = f"if(lt(val,{low_u8}),22,if(lt(val,{high_u8}),128,238))"
    notan_vf = f"{blur_vf},format=rgb24,lutrgb=r='{lut_expr}':g='{lut_expr}':b='{lut_expr}'"
    run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-i",
            str(src),
            "-vf",
            notan_vf,
            "-frames:v",
            "1",
            "-c:v",
            "libwebp",
            "-q:v",
            str(args.quality),
            str(notan_path),
        ]
    )

    # 5. Optional 1:1 native pixel crops (strictly unscaled)
    crops_out: list[dict] = []
    for spec in args.crop or []:
        name, x, y, cw, ch = parse_crop_spec(spec)
        if x < 0 or y < 0 or cw <= 0 or ch <= 0:
            sys.stderr.write(f"error: negative or zero crop dimensions in '{spec}'\n")
            sys.exit(2)
        if x + cw > meta["width"] or y + ch > meta["height"]:
            sys.stderr.write(
                f"error: crop '{spec}' exceeds native plate bounds {meta['width']}x{meta['height']}\n"
            )
            sys.exit(2)
        dest = out_dir / f"crop-{name}.webp"
        run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                str(src),
                "-vf",
                f"crop={cw}:{ch}:{x}:{y}",
                "-frames:v",
                "1",
                "-c:v",
                "libwebp",
                "-q:v",
                str(min(92, args.quality + 4)),
                str(dest),
            ]
        )
        crops_out.append(
            {
                "name": name,
                "path": str(dest),
                "x": x,
                "y": y,
                "width": cw,
                "height": ch,
                "sizeBytes": dest.stat().st_size,
            }
        )

    payload = {
        "source": str(src),
        "native": meta,
        "studyDimensions": {"width": w, "height": h},
        "outputs": {
            "lumaWebp": str(luma_path),
            "lumaBytes": luma_path.stat().st_size,
            "notanWebp": str(notan_path),
            "notanBytes": notan_path.stat().st_size,
            "crops": crops_out,
        },
        "luminance": luma_stats,
        "notan": notan_stats,
    }
    stats_path = out_dir / "value-stats.json"
    stats_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(payload, indent=2))


if __name__ == "__main__":
    main()
