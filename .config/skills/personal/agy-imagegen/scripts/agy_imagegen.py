#!/usr/bin/env python3
"""Generate or edit an image with Google Nano Banana through `agy acp`.

Runs one minimal `agy acp` turn using a throwaway custom agent restricted to `generate_image`,
so Antigravity uses its own Google sign-in. Stdlib only (Python 3.9+). Prints one JSON line on
stdout; errors go to stderr.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import unquote, urlparse

from agy_acp import AgyAcpClient, Fail, redact_urls

ASPECT_RATIOS = ("1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9")
OPAQUE_OUT_SUFFIXES = (".jpg", ".jpeg")
IMAGE_SUFFIXES = (".jpg", ".jpeg", ".png", ".webp")
MAX_REFS = 5
TIMEOUT_S = 300.0
AGENT_NAME = "imagegen"
TRANSPARENT_HINT = "Render on a transparent background (PNG with alpha transparency)."
AGENT_MD = """\
---
name: imagegen
description: Minimal single-shot image generation wrapper
tools:
  - generate_image
excludeDefaultComponents: true
---
The user message is a JSON object holding the exact arguments for one generate_image call.
Call generate_image exactly once with every key and value from the JSON object copied verbatim.
Do not call any other tool.
If the call fails, reply with its error text word for word and do not retry.
Otherwise reply with only the saved file path.
"""

# JPEG SOF markers that carry width and height (exclude DHT=C4, JPG=C8, DAC=CC).
_JPEG_SOF_MARKERS = frozenset(
    {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
)


def sniff_image_format(data: bytes) -> str | None:
    if data.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    return None


def _jpeg_size(data: bytes) -> str | None:
    i = 2
    n = len(data)
    while i < n:
        while i < n and data[i] == 0xFF:
            i += 1
        if i >= n:
            return None
        marker = data[i]
        i += 1
        if marker in (0xD8, 0xD9, 0x01) or 0xD0 <= marker <= 0xD7:
            continue
        if i + 2 > n:
            return None
        length = struct.unpack_from(">H", data, i)[0]
        if length < 2 or i + length > n:
            return None
        if marker in _JPEG_SOF_MARKERS and length >= 7:
            height, width = struct.unpack_from(">HH", data, i + 3)
            return f"{width}x{height}"
        i += length
    return None


def _webp_size(data: bytes) -> str | None:
    if len(data) < 30:
        return None
    chunk = data[12:16]
    if chunk == b"VP8X":
        width = int.from_bytes(data[24:27], "little") + 1
        height = int.from_bytes(data[27:30], "little") + 1
        return f"{width}x{height}"
    if chunk == b"VP8 " and data[23:26] == b"\x9d\x01\x2a":
        width, height = struct.unpack_from("<HH", data, 26)
        return f"{width & 0x3FFF}x{height & 0x3FFF}"
    if chunk == b"VP8L" and data[20] == 0x2F:
        bits = struct.unpack_from("<I", data, 21)[0]
        return f"{(bits & 0x3FFF) + 1}x{((bits >> 14) & 0x3FFF) + 1}"
    return None


def _png_has_alpha(data: bytes) -> bool:
    if len(data) < 26:
        return False
    color_type = data[25]
    if color_type in (4, 6):
        return True
    pos = 8
    n = len(data)
    while pos + 8 <= n:
        length, chunk_type = struct.unpack_from(">I4s", data, pos)
        if chunk_type == b"tRNS":
            return True
        if chunk_type == b"IDAT":
            break
        pos += 12 + length
    return False


def image_info(data: bytes) -> tuple[str | None, str | None, bool]:
    fmt = sniff_image_format(data)
    if fmt == "jpeg":
        return fmt, _jpeg_size(data), False
    if fmt == "png" and len(data) >= 26:
        width, height = struct.unpack_from(">II", data, 16)
        return fmt, f"{width}x{height}", _png_has_alpha(data)
    if fmt == "webp":
        has_alpha = len(data) >= 21 and (
            (data[12:16] == b"VP8X" and bool(data[20] & 0x10)) or data[12:16] == b"VP8L"
        )
        return fmt, _webp_size(data), has_alpha
    if fmt == "gif" and len(data) >= 10:
        width, height = struct.unpack_from("<HH", data, 6)
        return fmt, f"{width}x{height}", False
    return fmt, None, False


def _available_model_ids(session: dict[str, object]) -> list[str]:
    models_obj = session.get("models")
    if not isinstance(models_obj, dict):
        return []
    entries = models_obj.get("availableModels")
    if not isinstance(entries, list):
        return []
    return [
        str(entry["modelId"])
        for entry in entries
        if isinstance(entry, dict) and entry.get("modelId")
    ]


def _config_option(session: dict[str, object], option_id: str) -> dict[str, object] | None:
    options = session.get("configOptions")
    if not isinstance(options, list):
        return None
    for opt in options:
        if isinstance(opt, dict) and opt.get("id") == option_id:
            return opt
    return None


def _option_values(option: dict[str, object] | None) -> list[str]:
    if not option:
        return []
    raw = option.get("options")
    if not isinstance(raw, list):
        return []
    return [str(item["value"]) for item in raw if isinstance(item, dict) and item.get("value")]


def pick_model(session: dict[str, object], requested: str | None) -> tuple[str | None, str | None]:
    """Choose the newest fast low-effort Gemini model for copying JSON tool arguments."""
    available = _available_model_ids(session)
    model_opt = _config_option(session, "model")
    opt_values = _option_values(model_opt)
    current = str(model_opt.get("currentValue") or "") if model_opt else ""

    if requested:
        known = set(available) | set(opt_values)
        if known and requested not in known:
            raise Fail(f"Antigravity does not offer model {requested!r} for this sign-in.", 2)
        return requested, None

    for pattern in (
        r"^gemini-.*helium.*-low$",
        r"^gemini-.*-hydrogen-low$",
        r"^gemini-.*-carbon-low$",
        r"^gemini-.*-low$",
    ):
        for model_id in available:
            if re.match(pattern, model_id):
                return model_id, None

    thought_values = _option_values(_config_option(session, "thought_level"))
    low_thought = "low" if "low" in thought_values else None
    for pattern in (r"^gemini-.*helium$", r"^gemini-.*-hydrogen$", r"^gemini-.*-carbon$"):
        for value in opt_values:
            if re.match(pattern, value):
                return value, low_thought

    return (current or None), None


def safe_image_name(out: Path) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", out.stem).strip("_")[:48]
    return slug or "image"


def build_call(args: argparse.Namespace, out: Path) -> dict[str, object]:
    if out.exists() and not args.force:
        raise Fail(f"{out} exists; pick a new path or pass --force.", 2)
    suffix = out.suffix.lower()
    if args.background == "transparent":
        if suffix != ".png":
            raise Fail("--background transparent requires a .png --out path", 2)
    elif suffix not in OPAQUE_OUT_SUFFIXES:
        raise Fail(
            f"{out} must end in .jpg or .jpeg for opaque output; pass --background transparent "
            "for a .png cutout, or convert afterwards with `sips -s format png` or `magick`.",
            2,
        )
    prompt = sys.stdin.read() if args.prompt == "-" else args.prompt
    if not prompt.strip():
        raise Fail("empty prompt", 2)
    if args.background == "transparent" and "transparent" not in prompt.lower():
        prompt = f"{prompt.rstrip()}\n\n{TRANSPARENT_HINT}"
    refs = [Path(r).expanduser().resolve() for r in args.ref]
    if len(refs) > MAX_REFS:
        raise Fail(f"at most {MAX_REFS} --ref images", 2)
    for ref in refs:
        if not ref.is_file():
            raise Fail(f"reference image not found: {ref}", 2)
        if sniff_image_format(ref.read_bytes()[:16]) is None:
            raise Fail(f"reference image is not a valid JPEG, PNG, WebP or GIF file: {ref}", 2)

    call: dict[str, object] = {
        "Prompt": prompt,
        "ImageName": safe_image_name(out),
        "AspectRatio": args.aspect,
    }
    if refs:
        call["ImagePaths"] = [str(r) for r in refs]
    return call


def _parse_updates(
    updates: list[dict[str, object]],
) -> tuple[dict[str, object] | None, str | None, str]:
    tool_input: dict[str, object] | None = None
    tool_status: str | None = None
    chunks: list[str] = []
    for msg in updates:
        if msg.get("method") != "session/update":
            continue
        params = msg.get("params")
        if not isinstance(params, dict):
            continue
        update = params.get("update")
        if not isinstance(update, dict):
            continue
        kind = update.get("sessionUpdate")
        if kind in ("tool_call", "tool_call_update") and update.get("name") == "generate_image":
            raw_in = update.get("rawInput") or update.get("args")
            if isinstance(raw_in, dict):
                tool_input = raw_in
            if isinstance(update.get("status"), str):
                tool_status = str(update["status"])
        elif kind == "agent_message_chunk":
            content = update.get("content")
            if isinstance(content, dict) and content.get("type") == "text":
                text = content.get("text")
                if isinstance(text, str):
                    chunks.append(text)
    return tool_input, tool_status, "".join(chunks).strip()


def _path_from_uri(uri: str) -> Path | None:
    parsed = urlparse(uri)
    if parsed.scheme != "file" or not parsed.path:
        return None
    return Path(unquote(parsed.path))


def _is_within(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
    except ValueError:
        return False
    return True


def locate_saved_image(reply: str, session_id: str, image_name: str, home: Path) -> Path | None:
    brain_dir = home / ".gemini" / "antigravity-cli" / "brain" / session_id
    # 1. Prefer an explicit path in the reply inside this session's brain directory.
    candidates = re.findall(r"/[^\s\"'`<>]+\.(?:jpe?g|png|webp)", reply, flags=re.IGNORECASE)
    for raw in reversed(candidates):
        path = Path(raw)
        if path.is_file() and (not brain_dir.exists() or _is_within(path, brain_dir)):
            return path

    # 2. Check the session transcript's recorded media URIs.
    transcript = brain_dir / ".system_generated" / "logs" / "transcript.jsonl"
    if transcript.is_file():
        for line in reversed(transcript.read_text(encoding="utf-8", errors="replace").splitlines()):
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            media = entry.get("media") if isinstance(entry, dict) else None
            if not isinstance(media, list):
                continue
            for item in reversed(media):
                if isinstance(item, dict) and isinstance(item.get("uri"), str):
                    path = _path_from_uri(item["uri"])
                    if path and path.is_file():
                        return path

    # 3. Scan the session's brain directory for the saved image file.
    if brain_dir.is_dir():
        images = [
            p for p in brain_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_SUFFIXES
        ]
        matching = [p for p in images if p.name.startswith(f"{image_name}_")]
        pool = matching or images
        if pool:
            return max(pool, key=lambda p: p.stat().st_mtime)
    return None


def cleanup_conversation(session_id: str) -> None:
    agy = shutil.which("agy")
    if not agy or not session_id:
        return
    with contextlib.suppress(OSError, subprocess.TimeoutExpired):
        subprocess.run(
            [agy, "conversations", "clean", "-y", session_id],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
            check=False,
        )


def failure_message(detail: str) -> str:
    low = detail.lower()
    if "429" in low or "resource_exhausted" in low or "quota" in low:
        return f"Antigravity image quota is used up: {redact_urls(detail)[:500]}"
    if "403" in low or "permission_denied" in low or "terms of service" in low:
        return f"Antigravity denied the request: {redact_urls(detail)[:500]}"
    return f"Antigravity made no image: {redact_urls(detail)[:500] or 'no reason given'}"


def _prepare_agent_workspace() -> tempfile.TemporaryDirectory[str]:
    workdir = tempfile.TemporaryDirectory(prefix="agy-imagegen-")
    agents_dir = Path(workdir.name) / ".agents" / "agents"
    agents_dir.mkdir(parents=True)
    (agents_dir / f"{AGENT_NAME}.md").write_text(AGENT_MD, encoding="utf-8")
    return workdir


def run(args: argparse.Namespace) -> dict[str, object]:
    out = Path(args.out).expanduser()
    call = build_call(args, out)
    started = time.monotonic()
    home = Path(os.environ.get("HOME") or Path.home())

    session_id = ""
    chosen_model: str | None = None
    with _prepare_agent_workspace() as workdir_str:
        workdir = Path(workdir_str)
        with AgyAcpClient("agy-imagegen", workdir, "--agent", AGENT_NAME) as agy:
            session = agy.new_session(cwd=workdir)
            session_id = str(session.get("sessionId") or "")
            if not session_id:
                raise Fail("Antigravity returned no sessionId from session/new.")
            chosen_model, thought_level = pick_model(session, args.model)
            if chosen_model:
                agy.set_config_option(session_id, "model", chosen_model)
            if thought_level:
                agy.set_config_option(session_id, "thought_level", thought_level)
            _, updates = agy.prompt(
                session_id,
                json.dumps(call, ensure_ascii=False),
                timeout_s=TIMEOUT_S,
            )

    tool_input, tool_status, reply = _parse_updates(updates)
    saved = locate_saved_image(reply, session_id, str(call["ImageName"]), home)
    if saved is None or tool_status in ("failed", "error"):
        if not args.keep_session:
            cleanup_conversation(session_id)
        raise Fail(failure_message(reply))

    data = saved.read_bytes()
    fmt, size, has_alpha = image_info(data)
    if fmt is None:
        if not args.keep_session:
            cleanup_conversation(session_id)
        raise Fail(f"Antigravity wrote an unreadable image file at {saved}")

    if args.background == "transparent" and (fmt != "png" or not has_alpha):
        if not args.keep_session:
            cleanup_conversation(session_id)
        raise Fail(f"Antigravity returned an opaque {fmt} instead of a transparent PNG.")

    expected_fmt = "png" if out.suffix.lower() == ".png" else "jpeg"
    if fmt != expected_fmt:
        print(
            f"agy_imagegen: warning: expected {expected_fmt} bytes for {out.name}, got {fmt}",
            file=sys.stderr,
        )

    sent_prompt = tool_input.get("Prompt") if tool_input else None
    verbatim = sent_prompt == call["Prompt"]
    if not verbatim:
        print(f"agy_imagegen: prompt sent as: {sent_prompt}", file=sys.stderr)
    sent_aspect = tool_input.get("AspectRatio") if tool_input else None
    if sent_aspect and sent_aspect != call["AspectRatio"]:
        print(f"agy_imagegen: aspect ratio sent as: {sent_aspect}", file=sys.stderr)

    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)
    if not args.keep_session:
        cleanup_conversation(session_id)

    return {
        "path": str(out.resolve()),
        "mode": "edit" if args.ref else "generate",
        "format": fmt,
        "size": size,
        "aspect": sent_aspect or call["AspectRatio"],
        "background": "transparent" if has_alpha else "opaque",
        "prompt_verbatim": verbatim,
        "model": chosen_model,
        "seconds": round(time.monotonic() - started, 1),
    }


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("prompt", help="image prompt, or - to read it from stdin")
    p.add_argument(
        "-o",
        "--out",
        required=True,
        help="output path: .jpg/.jpeg, or .png with --background transparent",
    )
    p.add_argument(
        "-r", "--ref", action="append", default=[], help="reference/edit image (repeatable, max 5)"
    )
    p.add_argument("-a", "--aspect", default="1:1", choices=ASPECT_RATIOS, help="aspect ratio")
    p.add_argument("--background", default="opaque", choices=["opaque", "transparent"])
    p.add_argument(
        "--model", help="Antigravity model slug override (default: newest fast Gemini low)"
    )
    p.add_argument(
        "--keep-session",
        action="store_true",
        help="keep the throwaway Antigravity conversation instead of cleaning it up",
    )
    p.add_argument("--force", action="store_true", help="overwrite --out if it exists")
    try:
        print(json.dumps(run(p.parse_args())))
    except Fail as e:
        print(f"agy_imagegen: {e}", file=sys.stderr)
        return e.code
    return 0


if __name__ == "__main__":
    sys.exit(main())
