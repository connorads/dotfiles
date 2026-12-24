#!/usr/bin/env python3
"""Generate or edit an image with Codex's built-in image tool on its ChatGPT plan.

Runs one minimal `codex app-server` turn whose only job is a single image_gen call, so Codex
uses its own login. Stdlib only (Python 3.9+). Prints one JSON line on stdout; errors go to stderr.
"""

from __future__ import annotations

import argparse
import base64
import json
import struct
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from codex_app_server import CodexAppServer, Fail, redact_urls

MAX_REFS = 5
# GifOptions ranges in codex-rs/codex-api/src/images.rs; the server defaults to 9 x 200 ms.
GIF_FRAMES = range(2, 17)
GIF_FRAME_MS = range(20, 2001)
GIF_FEATURE = "image_generation_animation"
TIMEOUT_S = 300
INSTRUCTIONS = (
    "The user message is a JSON object holding the arguments for one image_gen.imagegen call. "
    "Call that tool exactly once with exactly those arguments, copying every string character "
    "for character. Do not call any other tool. If the call fails, reply with its error text "
    "word for word and do not retry. Otherwise write no reply."
)
# Leaves out everything the turn does not need, which cuts most of its input tokens.
LEAN_CONFIG = {
    "features.apps": False,
    "features.plugins": False,
    "include_apps_instructions": False,
    "include_environment_context": False,
    "include_permissions_instructions": False,
    "project_doc_max_bytes": 0,
    "web_search": "disabled",
}


def pick_model(codex: CodexAppServer) -> str:
    """The newest luna copies arguments as well as larger models and is the cheapest."""
    models = codex.request("model/list", {}).get("data") or []
    for model in models:
        if model["id"].endswith("-luna"):
            return model["id"]
    for model in models:
        if model.get("isDefault"):
            return model["id"]
    raise Fail("Codex offers no models for this sign-in.")


def image_size(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 24:
        width, height = struct.unpack_from(">II", data, 16)
    elif data.startswith(b"GIF8") and len(data) >= 10:
        width, height = struct.unpack_from("<HH", data, 6)
    else:
        return None
    return f"{width}x{height}"


def failure_message(item: dict[str, Any] | None, detail: str) -> str:
    failure = (item or {}).get("failure") or {}
    if failure.get("type") == "usageLimitExceeded":
        resets_at = failure.get("resetsAt")
        # timezone.utc, not UTC: macOS /usr/bin/python3 is 3.9.
        when = (
            f" It resets at {datetime.fromtimestamp(resets_at, timezone.utc).isoformat()}."  # noqa: UP017
            if resets_at
            else ""
        )
        return f"The plan's image quota is used up.{when}"
    hint = ""
    if "invalid_image_file" in detail:
        hint = " A reference image was rejected; re-save it as an 8-bit PNG."
    return f"Codex made no image: {redact_urls(detail)[:500] or 'no reason given'}{hint}"


def request_image(
    codex: CodexAppServer, thread_id: str, call: dict[str, Any]
) -> tuple[dict[str, Any], bytes]:
    text = json.dumps(call, ensure_ascii=False)
    deadline = time.monotonic() + TIMEOUT_S
    codex.request(
        "turn/start",
        {"threadId": thread_id, "effort": "low", "input": [{"type": "text", "text": text}]},
    )
    failed: dict[str, Any] | None = None
    detail = ""
    while True:
        msg = codex.next_notification(deadline)
        params = msg.get("params") or {}
        if msg["method"] == "item/completed":
            item = params["item"]
            if item["type"] == "agentMessage":
                detail = item.get("text") or detail
            elif item["type"] == "imageGeneration":
                if item.get("result"):
                    return item, base64.b64decode(item["result"])
                if item.get("status") == "completed" and item.get("savedPath"):
                    return item, Path(item["savedPath"]).read_bytes()
                failed = item
        elif msg["method"] == "turn/completed":
            error = params["turn"].get("error") or {}
            raise Fail(failure_message(failed, error.get("message") or detail))


def build_call(args: argparse.Namespace, out: Path) -> dict[str, Any]:
    if out.exists() and not args.force:
        raise Fail(f"{out} exists; pick a new path or pass --force.", 2)
    prompt = sys.stdin.read() if args.prompt == "-" else args.prompt
    if not prompt.strip():
        raise Fail("empty prompt", 2)
    refs = [Path(r).expanduser().resolve() for r in args.ref]
    if len(refs) > MAX_REFS:
        raise Fail(f"at most {MAX_REFS} --ref images", 2)
    for ref in refs:
        if not ref.is_file():
            raise Fail(f"reference image not found: {ref}", 2)
    if args.gif != (out.suffix.lower() == ".gif"):
        raise Fail("--gif and a .gif --out go together", 2)
    if not args.gif and (args.frames or args.frame_ms):
        raise Fail("--frames and --frame-ms need --gif", 2)
    if args.frames is not None and args.frames not in GIF_FRAMES:
        raise Fail("--frames must be 2-16", 2)
    if args.frame_ms is not None and args.frame_ms not in GIF_FRAME_MS:
        raise Fail("--frame-ms must be 20-2000", 2)

    call: dict[str, Any] = {
        "prompt": prompt,
        "transparent_background": args.background == "transparent",
    }
    if refs:
        call["referenced_image_paths"] = [str(r) for r in refs]
    if args.gif:
        frames = {"frame_count": args.frames, "frame_duration_ms": args.frame_ms}
        call["gif"] = {k: v for k, v in frames.items() if v is not None}
    return call


def run(args: argparse.Namespace) -> dict[str, Any]:
    out = Path(args.out).expanduser()
    call = build_call(args, out)
    started = time.monotonic()
    feature_args = ("--enable", GIF_FEATURE) if args.gif else ()
    with CodexAppServer("codex-imagegen", *feature_args) as codex:
        model = pick_model(codex)
        thread: dict[str, Any] = {
            "model": model,
            "baseInstructions": INSTRUCTIONS,
            "config": LEAN_CONFIG,
        }
        if not args.ref:
            # Codex reads reference files through an environment; without refs none is needed.
            thread["environments"] = []
        item, data = request_image(codex, codex.start_thread(thread), call)

    if args.gif and not data.startswith(b"GIF8"):
        raise Fail("Codex returned a still image instead of a GIF.")
    verbatim = item.get("revisedPrompt") == call["prompt"]
    if not verbatim:
        print(f"codex_imagegen: prompt sent as: {item.get('revisedPrompt')}", file=sys.stderr)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)
    transparent = item.get("transparentBackground")
    return {
        "path": str(out.resolve()),
        "mode": "edit" if args.ref else "generate",
        "size": image_size(data),
        "background": {True: "transparent", False: "opaque"}.get(transparent),
        "prompt_verbatim": verbatim,
        "model": model,
        "seconds": round(time.monotonic() - started, 1),
    }


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("prompt", help="image prompt, or - to read it from stdin")
    p.add_argument("-o", "--out", required=True, help="output path: .png, or .gif with --gif")
    p.add_argument(
        "-r", "--ref", action="append", default=[], help="reference/edit image (repeatable, max 5)"
    )
    p.add_argument("--background", default="opaque", choices=["opaque", "transparent"])
    p.add_argument("--gif", action="store_true", help="animated looping GIF (2-16 frames)")
    p.add_argument("--frames", type=int, help="GIF frame count, 2-16 (server default 9)")
    p.add_argument("--frame-ms", type=int, help="GIF frame duration in ms, 20-2000 (default 200)")
    p.add_argument("--force", action="store_true", help="overwrite --out if it exists")
    try:
        print(json.dumps(run(p.parse_args())))
    except Fail as e:
        print(f"codex_imagegen: {e}", file=sys.stderr)
        return e.code
    return 0


if __name__ == "__main__":
    sys.exit(main())
