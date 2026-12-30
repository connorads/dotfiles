#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["fal-client", "requests"]
# ///
"""Generate a textured 3D GLB from multiview orthographic PNGs on fal.ai (Meshy 7.5 or Tripo H3.5).

Requires FAL_KEY in the environment (for example via `fnox exec --`). Never passes secrets in argv.

Usage:
    fnox exec -- fal_multiview_3d.py --provider meshy \
        --front views/front.png --right views/right.png --back views/back.png --left views/left.png \
        --out out/model.glb
"""

import argparse
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

ENDPOINTS = {
    "meshy": "meshy/v7.5/multi-image-to-3d",
    "tripo": "tripo3d/h3.5/multiview-to-3d",
}

VIEW_ORDER = {
    "meshy": ("front", "right", "back", "left"),
    "tripo": ("front", "left", "back", "right"),
}


def collect_views(args: argparse.Namespace) -> list[tuple[str, str]]:
    raw = {
        "front": args.front,
        "left": args.left,
        "back": args.back,
        "right": args.right,
    }
    ordered = []
    for name in VIEW_ORDER[args.provider]:
        path = raw.get(name)
        if path:
            if not os.path.isfile(path):
                raise FileNotFoundError(f"View '{name}' file not found: {path}")
            ordered.append((name, os.path.abspath(path)))
    if not any(name == "front" for name, _ in ordered):
        raise ValueError("--front is required")
    if args.provider == "tripo" and len(ordered) < 2:
        raise ValueError("Tripo multiview requires --front plus at least one additional view")
    return ordered


def build_arguments(provider: str, image_urls: list[str], args: argparse.Namespace) -> dict:
    if provider == "meshy":
        return {
            "image_urls": image_urls,
            "should_texture": True,
            "enable_pbr": True,
            "texture_resolution": args.texture_resolution,
            "should_remesh": False,
            "image_enhancement": False,
            "target_formats": ["glb"],
        }
    return {
        "image_urls": image_urls,
        "geometry_quality": args.geometry_quality,
        "texture": True,
        "pbr": True,
        "texture_quality": args.tripo_texture_quality,
        "texture_alignment": "original_image",
    }


def extract_glb_url(provider: str, result: dict) -> str:
    if provider == "meshy":
        info = result.get("model_glb") or {}
        if isinstance(info, dict) and info.get("url"):
            return info["url"]
        murls = result.get("model_urls") or {}
        if isinstance(murls, dict) and murls.get("glb"):
            return murls["glb"]
    else:
        info = result.get("model_mesh") or {}
        if isinstance(info, dict) and info.get("url"):
            return info["url"]
        murls = result.get("model_urls") or {}
        if isinstance(murls, dict):
            for k in ("glb", "pbr_model"):
                if murls.get(k):
                    return murls[k]
    raise RuntimeError(f"No GLB download URL in {provider} response keys: {sorted(result.keys())}")


def main() -> int:
    p = argparse.ArgumentParser(
        description="Run Meshy 7.5 or Tripo H3.5 multiview-to-3D on fal.ai."
    )
    p.add_argument(
        "--provider",
        choices=["meshy", "tripo"],
        default="meshy",
        help="3D generator (default: meshy)",
    )
    p.add_argument("--front", required=True, help="Front orthographic view image")
    p.add_argument("--right", default=None, help="Right profile view image")
    p.add_argument("--back", default=None, help="Back orthographic view image")
    p.add_argument("--left", default=None, help="Left profile view image")
    p.add_argument("--out", required=True, help="Destination .glb file path")
    p.add_argument(
        "--texture-resolution",
        choices=["2k", "4k", "8k"],
        default="2k",
        help="Meshy texture resolution",
    )
    p.add_argument(
        "--geometry-quality",
        choices=["standard", "detailed"],
        default="detailed",
        help="Tripo H3.5 geometry quality",
    )
    p.add_argument(
        "--tripo-texture-quality",
        choices=["standard", "detailed", "extreme"],
        default="standard",
        help="Tripo texture quality",
    )
    p.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate views and print request plan without uploading or spending credits",
    )
    args = p.parse_args()

    try:
        ordered_views = collect_views(args)
    except Exception as err:
        print(json.dumps({"ok": False, "error": str(err)}), file=sys.stderr)
        return 2

    endpoint = ENDPOINTS[args.provider]
    if args.dry_run:
        plan = {
            "ok": True,
            "dry_run": True,
            "provider": args.provider,
            "endpoint": endpoint,
            "ordered_views": [{"view": n, "path": pth} for n, pth in ordered_views],
            "arguments_preview": build_arguments(
                args.provider, [f"<upload:{n}>" for n, _ in ordered_views], args
            ),
            "out": os.path.abspath(args.out),
            "recommended_rot_y_deg": -90 if args.provider == "tripo" else 0,
        }
        print(json.dumps(plan, indent=2))
        return 0

    if not os.environ.get("FAL_KEY"):
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": "FAL_KEY not set in environment. Run via `fnox exec --` or export FAL_KEY.",
                }
            ),
            file=sys.stderr,
        )
        return 2

    import fal_client

    t0 = time.time()
    uploaded = [fal_client.upload_file(pth) for _, pth in ordered_views]
    payload = build_arguments(args.provider, uploaded, args)
    result = fal_client.subscribe(endpoint, arguments=payload, with_logs=False)
    glb_url = extract_glb_url(args.provider, result)

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    urllib.request.urlretrieve(glb_url, str(out_path))
    meta_path = out_path.with_suffix(".fal.json")
    meta_path.write_text(json.dumps(result, indent=2))

    summary = {
        "ok": True,
        "provider": args.provider,
        "endpoint": endpoint,
        "seconds": round(time.time() - t0, 1),
        "glb": str(out_path.resolve()),
        "bytes": out_path.stat().st_size,
        "meta_json": str(meta_path.resolve()),
        "recommended_rot_y_deg": -90 if args.provider == "tripo" else 0,
    }
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
