#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow", "numpy"]
# ///
"""Slice a single-sheet orthographic turnaround into padded square PNGs and report alignment drift.

Usage:
    slice_turnaround.py --sheet turnaround.jpg --views front,right,left,back --out-dir views/
"""

import argparse
import json
import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw


def foreground_mask(img: Image.Image, tol: float = 18.0) -> np.ndarray:
    rgba = np.asarray(img.convert("RGBA"), dtype=np.float32)
    alpha = rgba[:, :, 3]
    if alpha.min() < 245:
        return alpha > 20
    rgb = rgba[:, :, :3]
    corners = np.concatenate(
        [
            rgb[:10, :10].reshape(-1, 3),
            rgb[:10, -10:].reshape(-1, 3),
            rgb[-10:, :10].reshape(-1, 3),
            rgb[-10:, -10:].reshape(-1, 3),
        ],
        axis=0,
    )
    bg = np.median(corners, axis=0)
    return np.linalg.norm(rgb - bg, axis=2) > tol


def slice_sheet(sheet_path: str, views: list[str], out_dir: str, tol: float = 18.0) -> dict:
    if not os.path.isfile(sheet_path):
        raise FileNotFoundError(f"Sheet not found: {sheet_path}")
    if not views:
        raise ValueError("Provide at least one view name via --views")

    os.makedirs(out_dir, exist_ok=True)
    img = Image.open(sheet_path).convert("RGB")
    arr = np.asarray(img)
    h, w, _ = arr.shape
    mask = foreground_mask(img, tol=tol)

    n = len(views)
    col_density = mask.mean(axis=0)
    cuts = [0]
    for k in range(1, n):
        ideal = round(k * w / n)
        win = max(10, int(w * 0.08))
        lo, hi = max(1, ideal - win), min(w - 1, ideal + win)
        cuts.append(lo + int(np.argmin(col_density[lo:hi])))
    cuts.append(w)

    corners = np.concatenate(
        [arr[:8, :8].reshape(-1, 3), arr[:8, -8:].reshape(-1, 3)],
        axis=0,
    )
    bg_col = tuple(int(c) for c in np.median(corners, axis=0))

    diag = img.copy()
    draw = ImageDraw.Draw(diag)
    stats = []
    top_ys, bot_ys, heights = [], [], []

    for i, name in enumerate(views):
        x0, x1 = cuts[i], cuts[i + 1]
        sub_mask = mask[:, x0:x1]
        ys = np.where(sub_mask.any(axis=1))[0]
        xs = np.where(sub_mask.any(axis=0))[0]
        if len(ys) == 0 or len(xs) == 0:
            raise RuntimeError(f"No foreground detected in panel '{name}' (x={x0}..{x1})")
        y_top, y_bot = int(ys[0]), int(ys[-1])
        x_left, x_right = int(xs[0]) + x0, int(xs[-1]) + x0
        bh = y_bot - y_top + 1
        bw = x_right - x_left + 1
        top_ys.append(y_top)
        bot_ys.append(y_bot)
        heights.append(bh)

        pad = int(max(bh, bw) * 0.12)
        side = max(bh, bw) + 2 * pad
        crop = img.crop((x_left, y_top, x_right + 1, y_bot + 1))
        sq = Image.new("RGB", (side, side), bg_col)
        sq.paste(crop, ((side - bw) // 2, (side - bh) // 2))
        out_path = os.path.join(out_dir, f"{name}.png")
        sq.save(out_path)

        draw.rectangle([x_left, y_top, x_right, y_bot], outline=(220, 40, 40), width=2)
        if i > 0:
            draw.line([(x0, 0), (x0, h)], fill=(40, 120, 220), width=1)
        stats.append(
            {
                "view": name,
                "path": os.path.abspath(out_path),
                "bbox_px": [x_left, y_top, x_right, y_bot],
                "width_px": bw,
                "height_px": bh,
            }
        )

    med_top = int(np.median(top_ys))
    med_bot = int(np.median(bot_ys))
    draw.line([(0, med_top), (w, med_top)], fill=(30, 180, 70), width=2)
    draw.line([(0, med_bot), (w, med_bot)], fill=(30, 180, 70), width=2)
    diag_path = os.path.join(out_dir, "alignment_diagnostic.png")
    diag.save(diag_path)

    mean_h = float(np.mean(heights))
    summary = {
        "sheet": os.path.abspath(sheet_path),
        "sheet_size": [w, h],
        "diagnostic": os.path.abspath(diag_path),
        "top_drift_pct": round((max(top_ys) - min(top_ys)) / mean_h * 100.0, 2),
        "bottom_drift_pct": round((max(bot_ys) - min(bot_ys)) / mean_h * 100.0, 2),
        "height_spread_pct": round((max(heights) - min(heights)) / mean_h * 100.0, 2),
        "views": stats,
    }
    Path(os.path.join(out_dir, "alignment.json")).write_text(json.dumps(summary, indent=2))
    return summary


def main() -> int:
    p = argparse.ArgumentParser(
        description="Slice a single-sheet orthographic turnaround and measure drift."
    )
    p.add_argument("--sheet", required=True, help="Path to single-sheet turnaround image")
    p.add_argument(
        "--views",
        required=True,
        help="Comma-separated view names left-to-right (e.g. front,right,left,back)",
    )
    p.add_argument("--out-dir", required=True, help="Directory for sliced PNGs and alignment.json")
    p.add_argument(
        "--tol", type=float, default=18.0, help="Background RGB distance threshold (default: 18)"
    )
    args = p.parse_args()
    views = [v.strip() for v in args.views.split(",") if v.strip()]
    try:
        summary = slice_sheet(args.sheet, views, args.out_dir, tol=args.tol)
    except Exception as err:
        print(json.dumps({"ok": False, "error": str(err)}), file=sys.stderr)
        return 1
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
