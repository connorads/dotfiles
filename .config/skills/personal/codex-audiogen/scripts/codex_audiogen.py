#!/usr/bin/env python3
"""Generate, speak and extend audio with OpenAI Codex Sound on a ChatGPT plan.

Calls Codex's hosted Sound tools through `codex app-server`, so Codex uses its own login.
Stdlib only (Python 3.9+). Prints one JSON line per run on stdout; errors go to stderr.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import json
import math
import os
import re
import signal
import ssl
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
from array import array
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from codex_app_server import CodexAppServer, Fail, redact_urls

CONNECTOR_SERVER = "codex_apps"
TOOL_TIMEOUT_S = 300
HTTP_TIMEOUT_S = 180
HISTORY_PAGE = 20
HISTORY_SEARCH_LIMIT = 100
DEFAULT_POLL_TIMEOUT_S = 960
_POLL_OVERRIDE = os.environ.get("CODEX_AUDIOGEN_POLL_INTERVAL_S")
DEFAULT_POLL_INTERVAL_S = float(_POLL_OVERRIDE) if _POLL_OVERRIDE else 3.0
MAX_SEED = 9007199254740991
MAX_TAG_ITEMS = 5
MAX_WAV_BYTES = 116_000_000
MAX_DAT_BYTES = 10 * 1024 * 1024
DAT_MIME = "application/octet-stream"
WAV_MIME = "audio/wav"
VOICE_ID_RE = re.compile(r"^voice_[A-Za-z0-9_-]+$")
TASK_ID_RE = re.compile(r"^(?:ag|audiogen)_[a-f0-9]{32}$")
SEDIMENT_HOST_RE = re.compile(r"^sdmnt[a-z0-9]+\.oaiusercontent\.com$")
PCM_SUBTYPE = bytes.fromhex("0100000000001000800000aa00389b71")
FLOAT_SUBTYPE = bytes.fromhex("0300000000001000800000aa00389b71")
FALLBACK_CA_BUNDLES = (
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/ssl/certs/ca-bundle.crt",
)


def fallback_cafile() -> str | None:
    if (
        os.environ.get("SSL_CERT_FILE")
        or os.environ.get("SSL_CERT_DIR")
        or ssl.get_default_verify_paths().cafile is not None
    ):
        return None
    for candidate in (os.environ.get("NIX_SSL_CERT_FILE"), *FALLBACK_CA_BUNDLES):
        if candidate and Path(candidate).is_file():
            return candidate
    return None


def ssl_context() -> ssl.SSLContext:
    cafile = fallback_cafile()
    return ssl.create_default_context(cafile=cafile) if cafile else ssl.create_default_context()


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: object,
        code: int,
        msg: str,
        headers: object,
        newurl: str,
    ) -> urllib.request.Request | None:
        raise Fail("Unexpected redirect while downloading audio file")


def allows_loopback_downloads() -> bool:
    return os.environ.get("CODEX_AUDIOGEN_LOOPBACK_DOWNLOADS") == "1"


def validate_download_url(url: str) -> None:
    parsed = urllib.parse.urlsplit(url)
    if (
        allows_loopback_downloads()
        and parsed.scheme == "http"
        and parsed.hostname in ("127.0.0.1", "localhost")
    ):
        return
    if parsed.scheme != "https" or not SEDIMENT_HOST_RE.fullmatch(parsed.netloc):
        raise Fail("Unexpected audio download host")


class SoundClient:
    def __init__(self) -> None:
        self._codex = CodexAppServer("codex-audiogen")
        self._thread_id = ""

    def __enter__(self) -> SoundClient:
        return self

    def __exit__(self, *_: object) -> None:
        self._codex.close()

    def call_tool(self, action: str, arguments: dict[str, Any]) -> dict[str, Any]:
        if not self._thread_id:
            self._thread_id = self._codex.start_thread()
        result = self._codex.request(
            "mcpServer/tool/call",
            {
                "threadId": self._thread_id,
                "server": CONNECTOR_SERVER,
                "tool": f"sound.{action}",
                "arguments": arguments,
            },
            TOOL_TIMEOUT_S,
        )
        if result.get("isError"):
            raise Fail(format_tool_error(action, result))
        return result


Connect = Callable[[], SoundClient]


def text_blocks(result: dict[str, Any]) -> list[str]:
    return [
        str(b.get("text", ""))
        for b in (result.get("content") or [])
        if isinstance(b, dict) and b.get("type") == "text"
    ]


def parse_result_payload(result: dict[str, Any]) -> dict[str, Any]:
    sc = result.get("structuredContent")
    if isinstance(sc, dict):
        return sc
    for text in text_blocks(result):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            continue
    return {}


def format_tool_error(action: str, result: dict[str, Any]) -> str:
    combined = redact_urls(" ".join(text_blocks(result)).strip() or json.dumps(result))[:500]
    hint = ""
    if "voice_required" in combined:
        hint = " Speech requires a reference voice; run `voices` then `speak --voice <voice_id>`."
    elif "moderation_blocked" in combined or "content_policy_violation" in combined:
        hint = " Sound blocked this request. Do not retry or rephrase to bypass the block."
    elif "duration_exceeded" in combined:
        hint = " Total audio including reference exceeds 180 seconds; shorten --seconds."
    elif "resource_exhausted" in combined or "rate limit" in combined.lower():
        hint = " Sound quota or rate limit reached; do not retry in a loop."
    return f"sound.{action} failed: {combined}{hint}"


def extract_task_id(result: dict[str, Any]) -> str | None:
    payload = parse_result_payload(result)
    if isinstance(payload.get("task_id"), str):
        return payload["task_id"]
    for text in text_blocks(result):
        m = re.search(r"\b(?:ag|audiogen)_[a-f0-9]{32}\b", text)
        if m:
            return m.group(0)
    return None


def extract_status(result: dict[str, Any]) -> str | None:
    payload = parse_result_payload(result)
    if isinstance(payload.get("status"), str):
        return payload["status"]
    return None


def resource_links(result: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        b
        for b in (result.get("content") or [])
        if isinstance(b, dict) and b.get("type") == "resource_link"
    ]


def download_bytes(url: str, max_bytes: int, expected_size: int | None = None) -> bytes:
    validate_download_url(url)
    opener = urllib.request.build_opener(
        NoRedirects(), urllib.request.HTTPSHandler(context=ssl_context())
    )
    try:
        with opener.open(url, timeout=HTTP_TIMEOUT_S) as resp:
            if resp.status != 200:
                raise Fail(f"Audio download failed (HTTP {resp.status})")
            chunks: list[bytes] = []
            total = 0
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise Fail("Downloaded audio exceeded maximum expected size")
                chunks.append(chunk)
    except urllib.error.HTTPError as e:
        raise Fail(f"Audio download failed (HTTP {e.code})") from e
    data = b"".join(chunks)
    if expected_size is not None and len(data) != expected_size:
        raise Fail(f"Downloaded byte count mismatch: got {len(data)}, expected {expected_size}")
    return data


def linked_file(result: dict[str, Any], mime_type: str) -> dict[str, Any] | None:
    return next((b for b in resource_links(result) if b.get("mimeType") == mime_type), None)


def download_link(link: dict[str, Any], max_bytes: int) -> bytes:
    url = (link.get("_meta") or {}).get("openai/downloadUrl")
    if not isinstance(url, str):
        raise Fail(f"{link.get('mimeType')} link is missing openai/downloadUrl")
    size = link.get("size")
    return download_bytes(url, max_bytes, size if isinstance(size, int) else None)


def clip_age_gap(clip: dict[str, Any], saved_at: float) -> float:
    try:
        # Python 3.9 does not parse a trailing Z.
        created = datetime.fromisoformat(str(clip.get("created_at")).replace("Z", "+00:00"))
    except ValueError:
        return math.inf
    return abs(created.timestamp() - saved_at)


def find_in_history(client: SoundClient, dat_file: Path) -> dict[str, Any]:
    """Return Sound's stored copy of a local .dat, trying clips made nearest its mtime first."""
    wanted = dat_file.read_bytes()
    clips: list[dict[str, Any]] = []
    params: dict[str, Any] = {"limit": HISTORY_PAGE}
    while len(clips) < HISTORY_SEARCH_LIMIT:
        page = parse_result_payload(client.call_tool("list_generations", params))
        clips += page.get("generations") or []
        if not page.get("next_cursor"):
            break
        params["after"] = page["next_cursor"]
    saved_at = dat_file.stat().st_mtime
    for clip in sorted(clips, key=lambda c: clip_age_gap(c, saved_at)):
        try:
            result = client.call_tool("get_audio_result", {"task_id": clip["task_id"]})
        except Fail:
            continue  # A clip that failed to generate has no files to compare.
        link = linked_file(result, DAT_MIME)
        if (
            link
            and link.get("size") == len(wanted)
            and download_link(link, MAX_DAT_BYTES) == wanted
        ):
            return link
    raise Fail(
        f"{dat_file} is not among the last {len(clips)} clips in Sound history. "
        "Pass the clip's task_id to --from instead."
    )


def continuation_state(client: SoundClient, source: str) -> dict[str, Any]:
    if TASK_ID_RE.fullmatch(source):
        link = linked_file(client.call_tool("get_audio_result", {"task_id": source}), DAT_MIME)
        if link is None:
            raise Fail(f"{source} has no continuation file; check it with `get {source}`.")
    else:
        link = find_in_history(client, Path(source).expanduser())
    return {
        "file_id": str(link["uri"]).rsplit("/", 1)[-1],
        "download_url": link["_meta"]["openai/downloadUrl"],
        "file_name": link["name"],
        "mime_type": DAT_MIME,
    }


def read_wav(data: bytes) -> tuple[int, int, int, int, bytes]:
    if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise Fail("Output is not a valid RIFF WAVE file")
    pos = 12
    end = len(data)
    encoding = bits = rate = channels = stride = 0
    payload = b""
    while pos + 8 <= end:
        name = data[pos : pos + 4]
        length = struct.unpack_from("<I", data, pos + 4)[0]
        body_start = pos + 8
        body_end = body_start + length
        if body_end > end:
            raise Fail("Truncated WAV chunk")
        if name == b"fmt ":
            if length < 16:
                raise Fail("Invalid WAV fmt chunk")
            encoding, channels, rate, _, stride, bits = struct.unpack_from(
                "<HHIIHH", data, body_start
            )
            if encoding == 0xFFFE and length >= 40:
                extra, valid_bits, _, subtype = struct.unpack_from("<HHI16s", data, body_start + 16)
                if extra == 22 and valid_bits in (0, 16) and subtype == PCM_SUBTYPE:
                    encoding = 1
                elif extra == 22 and valid_bits in (0, 32) and subtype == FLOAT_SUBTYPE:
                    encoding = 3
            valid_pcm16 = encoding == 1 and bits == 16 and stride == channels * 2
            valid_f32 = encoding == 3 and bits == 32 and stride == channels * 4
            if channels not in (1, 2) or not (valid_pcm16 or valid_f32):
                raise Fail("Expected mono or stereo PCM16 or float32 WAV")
        elif name == b"data":
            payload = data[body_start:body_end]
        pos = body_end + (length & 1)
    if not rate or not payload or len(payload) % stride != 0:
        raise Fail("WAV has missing or misaligned audio frames")
    return encoding, bits, rate, channels, payload


def read_pcm16_wav(data: bytes) -> tuple[int, int, bytes]:
    encoding, bits, rate, channels, pcm = read_wav(data)
    if encoding != 1 or bits != 16:
        raise Fail("Expected mono or stereo PCM16 WAV")
    return rate, channels, pcm


def _dbfs(level: float, full_scale: float) -> float | None:
    return round(20 * math.log10(level / full_scale), 2) if level else None


def measure_wav(data: bytes) -> dict[str, Any]:
    encoding, _, rate, channels, payload = read_wav(data)
    if encoding == 1:
        samples = array("h")
        full_scale = 32768.0
    else:
        samples = array("f")
        full_scale = 1.0
    samples.frombytes(payload)
    if sys.byteorder == "big":
        samples.byteswap()
    frames = len(samples) // channels
    peak = max((abs(s) for s in samples), default=0.0)
    rms = math.sqrt(sum(s * s for s in samples) / len(samples)) if samples else 0.0
    return {
        "duration_s": round(frames / rate, 4),
        "sample_rate": rate,
        "channels": channels,
        "peak_dbfs": _dbfs(peak, full_scale),
        "rms_dbfs": _dbfs(rms, full_scale),
        "near_silent": peak < full_scale * 10 ** (-70 / 20),
    }


def join_pcm16_wavs(first_path: Path, second_bytes: bytes, dest: Path) -> bytes:
    if not first_path.is_file():
        raise Fail(f"--join WAV not found: {first_path}", 2)
    r1, c1, pcm1 = read_pcm16_wav(first_path.read_bytes())
    r2, c2, pcm2 = read_pcm16_wav(second_bytes)
    if (r1, c1) != (r2, c2):
        raise Fail(f"Cannot join mismatched WAV formats: ({r1}Hz/{c1}ch) vs ({r2}Hz/{c2}ch)")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(dest), "wb") as w:
        w.setnchannels(c1)
        w.setsampwidth(2)
        w.setframerate(r1)
        w.writeframes(pcm1 + pcm2)
    return dest.read_bytes()


def load_json_arg(raw: str, label: str) -> object:
    text = Path(raw[1:]).expanduser().read_text() if raw.startswith("@") else raw
    try:
        return json.loads(text)
    except json.JSONDecodeError as e:
        raise Fail(f"invalid JSON for {label}: {e}", 2) from e


def validate_out_wav(out: Path, force: bool) -> None:
    if out.suffix.lower() != ".wav":
        raise Fail("--out must end in .wav", 2)
    if out.exists() and not force:
        raise Fail(f"{out} exists; pick a new path or pass --force.", 2)
    dat = out.with_suffix(".dat")
    if dat.exists() and not force:
        raise Fail(f"{dat} exists; pick a new path or pass --force.", 2)


def validate_seconds(seconds: float) -> float:
    if not math.isfinite(seconds) or seconds < 0.1 or seconds > 180.0:
        raise Fail("--seconds must be between 0.1 and 180", 2)
    return round(seconds, 1)


def build_common_args(
    args: argparse.Namespace, description: str, transcript: list[dict[str, Any]] | None
) -> dict[str, Any]:
    caption: dict[str, Any] = {"description": description}
    for flag, key in (("genre", "genres"), ("instrument", "instruments"), ("keyword", "keywords")):
        vals = getattr(args, flag, None) or []
        if len(vals) > MAX_TAG_ITEMS:
            raise Fail(f"at most {MAX_TAG_ITEMS} --{flag} values", 2)
        if vals:
            caption[key] = vals
    if getattr(args, "language", None):
        caption["language"] = args.language

    body: dict[str, Any] = {
        "seconds": validate_seconds(args.seconds),
        "caption": caption,
    }
    if getattr(args, "sections_json", None):
        sections = load_json_arg(args.sections_json, "--sections-json")
        if not isinstance(sections, list) or not sections:
            raise Fail("--sections-json must be a non-empty JSON array", 2)
        body["sections"] = sections
    if transcript is not None:
        body["transcript"] = transcript
    if getattr(args, "transcript_mode", None):
        if transcript is None:
            raise Fail("--transcript-mode requires a transcript", 2)
        body["transcript_mode"] = args.transcript_mode
    if getattr(args, "seed", None) is not None:
        if not (0 <= args.seed <= MAX_SEED):
            raise Fail(f"--seed must be 0..{MAX_SEED}", 2)
        body["seed"] = args.seed
    if getattr(args, "sampling_json", None) and getattr(args, "guidance", None) is not None:
        raise Fail("pass either --guidance or --sampling-json, not both", 2)
    if getattr(args, "sampling_json", None):
        sampling = load_json_arg(args.sampling_json, "--sampling-json")
        if not isinstance(sampling, dict):
            raise Fail("--sampling-json must be a JSON object", 2)
        body["sampling"] = sampling
    elif getattr(args, "guidance", None) is not None:
        if not (0.0 <= args.guidance <= 5.0):
            raise Fail("--guidance must be between 0 and 5", 2)
        body["sampling"] = {"audio_guidance": args.guidance}
    if getattr(args, "retry_task_id", None):
        if not TASK_ID_RE.fullmatch(args.retry_task_id):
            raise Fail("--retry-task-id must match ^(ag|audiogen)_[a-f0-9]{32}$", 2)
        body["retry_task_id"] = args.retry_task_id
    return body


def resolve_clip_result(
    client: SoundClient,
    initial: dict[str, Any],
    *,
    wait: bool,
    timeout_s: float,
) -> tuple[str | None, dict[str, Any]]:
    task_id = extract_task_id(initial)
    if not wait or resource_links(initial) or not task_id:
        return task_id, initial
    status = extract_status(initial)
    if status == "unconfirmed":
        raise Fail(
            f"Task {task_id} is unconfirmed. Re-submit once within 10 minutes with --retry-task-id {task_id}."
        )
    if status and status not in ("pending", "queued", "running", "in_progress", "processing"):
        return task_id, initial

    deadline = time.monotonic() + timeout_s
    latest = initial
    while time.monotonic() < deadline:
        payload = parse_result_payload(latest)
        suggested = payload.get("poll_after_seconds")
        delay = DEFAULT_POLL_INTERVAL_S
        if _POLL_OVERRIDE is None and isinstance(suggested, (int, float)) and suggested > 0:
            delay = min(max(float(suggested), DEFAULT_POLL_INTERVAL_S), 30.0)
        time.sleep(delay)
        latest = client.call_tool("get_audio_result", {"task_id": task_id})
        if resource_links(latest):
            return task_id, latest
        st = extract_status(latest)
        if st and st not in ("pending", "queued", "running", "in_progress", "processing"):
            return task_id, latest
    raise Fail(
        f"Task {task_id} is still pending after {int(timeout_s)}s; fetch later with `get {task_id}`."
    )


def save_clip_outputs(
    result: dict[str, Any],
    out_wav: Path,
    *,
    join_with: Path | None = None,
) -> dict[str, Any]:
    wav_link = linked_file(result, WAV_MIME)
    if not wav_link:
        raise Fail("Completed Sound result contained no audio/wav link")
    wav_bytes = download_link(wav_link, MAX_WAV_BYTES)

    out_wav.parent.mkdir(parents=True, exist_ok=True)
    if join_with is not None:
        final_wav_bytes = join_pcm16_wavs(join_with, wav_bytes, out_wav)
    else:
        out_wav.write_bytes(wav_bytes)
        final_wav_bytes = wav_bytes

    dat_path: str | None = None
    if dat_link := linked_file(result, DAT_MIME):
        dest_dat = out_wav.with_suffix(".dat")
        dest_dat.write_bytes(download_link(dat_link, MAX_DAT_BYTES))
        dat_path = str(dest_dat.resolve())

    metrics = measure_wav(final_wav_bytes)
    is_extension = any("only the extension" in t.lower() for t in text_blocks(result))
    return {
        "path": str(out_wav.resolve()),
        "dat_path": dat_path,
        "bytes": len(final_wav_bytes),
        "is_extension_clip": is_extension,
        "joined": join_with is not None,
        **metrics,
    }


def read_text_arg(value: str, label: str) -> str:
    text = sys.stdin.read() if value == "-" else value
    if not text.strip():
        raise Fail(f"empty {label}", 2)
    return text.strip()


def cmd_generate(args: argparse.Namespace, connect: Connect) -> dict[str, Any]:
    out = Path(args.out).expanduser()
    validate_out_wav(out, args.force)
    prompt = read_text_arg(args.prompt, "prompt")
    transcript = (
        load_json_arg(args.transcript_json, "--transcript-json") if args.transcript_json else None
    )
    if transcript is not None and (not isinstance(transcript, list) or not transcript):
        raise Fail("--transcript-json must be a non-empty JSON array", 2)
    body = build_common_args(args, prompt, transcript)

    started = time.monotonic()
    client = connect()
    initial = client.call_tool("generate_audio", body)
    task_id, final = resolve_clip_result(
        client, initial, wait=not args.no_wait, timeout_s=args.timeout
    )
    if args.no_wait and not resource_links(final):
        return {
            "mode": "generate",
            "task_id": task_id,
            "status": extract_status(final) or "pending",
            "seconds_elapsed": round(time.monotonic() - started, 1),
        }
    saved = save_clip_outputs(final, out)
    return {
        "mode": "generate",
        "task_id": task_id,
        **saved,
        "seconds_elapsed": round(time.monotonic() - started, 1),
    }


def cmd_speak(args: argparse.Namespace, connect: Connect) -> dict[str, Any]:
    out = Path(args.out).expanduser()
    validate_out_wav(out, args.force)
    if not VOICE_ID_RE.fullmatch(args.voice):
        raise Fail("--voice must match ^voice_[A-Za-z0-9_-]+$", 2)
    seconds = validate_seconds(args.seconds)
    if args.transcript_json:
        transcript = load_json_arg(args.transcript_json, "--transcript-json")
        if not isinstance(transcript, list) or not transcript:
            raise Fail("--transcript-json must be a non-empty JSON array", 2)
    else:
        spoken = read_text_arg(args.text, "speech text")
        end_s = round(max(0.1, seconds - 0.2), 2)
        transcript = [{"start": 0.0, "end": end_s, "text": spoken}]
    body = build_common_args(args, args.description, transcript)
    body["voice_id"] = args.voice

    started = time.monotonic()
    client = connect()
    initial = client.call_tool("extend_audio", body)
    task_id, final = resolve_clip_result(
        client, initial, wait=not args.no_wait, timeout_s=args.timeout
    )
    if args.no_wait and not resource_links(final):
        return {
            "mode": "speak",
            "voice_id": args.voice,
            "task_id": task_id,
            "status": extract_status(final) or "pending",
            "seconds_elapsed": round(time.monotonic() - started, 1),
        }
    saved = save_clip_outputs(final, out)
    return {
        "mode": "speak",
        "voice_id": args.voice,
        "task_id": task_id,
        **saved,
        "seconds_elapsed": round(time.monotonic() - started, 1),
    }


def cmd_extend(args: argparse.Namespace, connect: Connect) -> dict[str, Any]:
    out = Path(args.out).expanduser()
    validate_out_wav(out, args.force)
    if not TASK_ID_RE.fullmatch(args.source):
        dat_file = Path(args.source).expanduser()
        if dat_file.suffix.lower() == ".wav":
            raise Fail("Pass the matching signed .dat continuation file to --from, not a .wav.", 2)
        if not dat_file.is_file():
            raise Fail(f"continuation file not found: {dat_file}", 2)
    join_with = Path(args.join).expanduser() if args.join else None
    if join_with is not None and not join_with.is_file():
        raise Fail(f"--join WAV not found: {join_with}", 2)

    prompt = read_text_arg(args.prompt, "prompt")
    transcript = (
        load_json_arg(args.transcript_json, "--transcript-json") if args.transcript_json else None
    )
    if transcript is not None and (not isinstance(transcript, list) or not transcript):
        raise Fail("--transcript-json must be a non-empty JSON array", 2)
    body = build_common_args(args, prompt, transcript)

    started = time.monotonic()
    client = connect()
    body["source_state"] = continuation_state(client, args.source)
    initial = client.call_tool("extend_audio", body)
    task_id, final = resolve_clip_result(
        client, initial, wait=not args.no_wait, timeout_s=args.timeout
    )
    if args.no_wait and not resource_links(final):
        return {
            "mode": "extend",
            "task_id": task_id,
            "status": extract_status(final) or "pending",
            "seconds_elapsed": round(time.monotonic() - started, 1),
        }
    saved = save_clip_outputs(final, out, join_with=join_with)
    return {
        "mode": "extend",
        "task_id": task_id,
        **saved,
        "seconds_elapsed": round(time.monotonic() - started, 1),
    }


def cmd_voices(args: argparse.Namespace, connect: Connect) -> dict[str, Any]:
    source = "personal" if args.personal else "voicecaster"
    params: dict[str, Any] = {"source": source}
    if args.personal:
        if args.limit is not None:
            params["limit"] = args.limit
        if args.after:
            if not VOICE_ID_RE.fullmatch(args.after):
                raise Fail("--after must match ^voice_[A-Za-z0-9_-]+$", 2)
            params["after"] = args.after
    client = connect()
    res = client.call_tool("list_voices", params)
    payload = parse_result_payload(res)
    voices = payload.get("voices") or []
    total = payload.get("total", len(voices))
    if args.query:
        needle = args.query.lower()
        voices = [v for v in voices if needle in json.dumps(v).lower()]
    if args.max_results is not None:
        voices = voices[: args.max_results]
    return {
        "source": payload.get("source", source),
        "total": total,
        "matched": len(voices),
        "next_after": payload.get("next_after"),
        "voices": voices,
    }


def cmd_voice(args: argparse.Namespace, connect: Connect) -> dict[str, Any]:
    if not VOICE_ID_RE.fullmatch(args.voice_id):
        raise Fail("voice_id must match ^voice_[A-Za-z0-9_-]+$", 2)
    preview_path = Path(args.preview).expanduser() if args.preview else None
    if preview_path is not None:
        if preview_path.suffix.lower() != ".wav":
            raise Fail("--preview must end in .wav", 2)
        if preview_path.exists() and not args.force:
            raise Fail(f"{preview_path} exists; pick a new path or pass --force.", 2)

    client = connect()
    res = client.call_tool(
        "get_voice", {"voice_id": args.voice_id, "include_preview": preview_path is not None}
    )
    payload = dict(parse_result_payload(res))
    if preview_path is not None:
        wav_bytes: bytes | None = None
        for block in res.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "audio" and isinstance(block.get("data"), str):
                wav_bytes = base64.b64decode(block["data"])
                break
            if block.get("type") == "resource_link" and block.get("mimeType") == "audio/wav":
                url = (block.get("_meta") or {}).get("openai/downloadUrl")
                if isinstance(url, str):
                    wav_bytes = download_bytes(url, MAX_WAV_BYTES)
                    break
        if wav_bytes is None:
            raise Fail(f"No preview audio returned for {args.voice_id}")
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(wav_bytes)
        payload["preview_path"] = str(preview_path.resolve())
        payload.update(measure_wav(wav_bytes))
    return payload


def cmd_create_voice(args: argparse.Namespace, connect: Connect) -> dict[str, Any]:
    desc = read_text_arg(args.description, "description")
    hint = read_text_arg(args.script_hint, "script_hint")
    client = connect()
    res = client.call_tool("create_voice", {"description": desc, "script_hint": hint})
    return parse_result_payload(res) or {"text": "\n".join(text_blocks(res))}


def cmd_history(args: argparse.Namespace, connect: Connect) -> dict[str, Any]:
    if not (1 <= args.limit <= 20):
        raise Fail("--limit must be 1..20", 2)
    params: dict[str, Any] = {"limit": args.limit}
    if args.after:
        params["after"] = args.after
    client = connect()
    res = client.call_tool("list_generations", params)
    return parse_result_payload(res) or {"text": "\n".join(text_blocks(res))}


def cmd_get(args: argparse.Namespace, connect: Connect) -> dict[str, Any]:
    if not TASK_ID_RE.fullmatch(args.task_id):
        raise Fail("task_id must match ^(ag|audiogen)_[a-f0-9]{32}$", 2)
    out = Path(args.out).expanduser() if args.out else None
    if out is not None:
        validate_out_wav(out, args.force)

    started = time.monotonic()
    client = connect()
    initial = client.call_tool("get_audio_result", {"task_id": args.task_id})
    task_id, final = resolve_clip_result(client, initial, wait=args.wait, timeout_s=args.timeout)
    if out is not None and resource_links(final):
        saved = save_clip_outputs(final, out)
        return {
            "mode": "get",
            "task_id": task_id,
            **saved,
            "seconds_elapsed": round(time.monotonic() - started, 1),
        }
    return {
        "mode": "get",
        "task_id": task_id,
        "status": extract_status(final) or ("completed" if resource_links(final) else "unknown"),
        "files": [
            {"name": b.get("name"), "mimeType": b.get("mimeType"), "size": b.get("size")}
            for b in resource_links(final)
        ],
        "seconds_elapsed": round(time.monotonic() - started, 1),
    }


def add_audio_flags(p: argparse.ArgumentParser, *, include_tags: bool) -> None:
    p.add_argument("-o", "--out", required=True, help="output .wav path (sibling .dat saved too)")
    p.add_argument("--seconds", type=float, required=True, help="new audio duration, 0.1-180s")
    if include_tags:
        p.add_argument(
            "--genre", action="append", default=[], help="music genre (repeatable, max 5)"
        )
        p.add_argument(
            "--instrument", action="append", default=[], help="instrument (repeatable, max 5)"
        )
        p.add_argument(
            "--keyword", action="append", default=[], help="style cue (repeatable, max 5)"
        )
    p.add_argument("--language", help="language cue for speech")
    p.add_argument("--sections-json", help="sections JSON array or @file")
    p.add_argument("--transcript-json", help="transcript JSON array or @file")
    p.add_argument("--transcript-mode", choices=["transcript", "description"])
    p.add_argument("--seed", type=int, help="integer seed for repeatable takes")
    p.add_argument("--guidance", type=float, help="constant audio_guidance scale, 0-5")
    p.add_argument("--sampling-json", help="full AudiogenSampling JSON object or @file")
    p.add_argument("--retry-task-id", help="resume an unconfirmed task within 10 minutes")
    p.add_argument("--no-wait", action="store_true", help="return immediately without polling")
    p.add_argument(
        "--timeout", type=float, default=DEFAULT_POLL_TIMEOUT_S, help="poll timeout in s"
    )
    p.add_argument("--force", action="store_true", help="overwrite existing --out and .dat")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="cmd", required=True)

    pg = sub.add_parser("generate", help="generate SFX, ambience or instrumental music")
    pg.add_argument("prompt", help="clip description, or - to read from stdin")
    add_audio_flags(pg, include_tags=True)
    pg.set_defaults(func=cmd_generate)

    ps = sub.add_parser("speak", help="generate speech with a VoiceCaster or personal voice_id")
    ps.add_argument("text", help="spoken words, or - to read from stdin")
    ps.add_argument("--voice", required=True, help="voice_id from `voices` or `create-voice`")
    ps.add_argument(
        "--description",
        default="Clear, natural studio narration.",
        help="delivery, prosody and mic perspective (do not repeat the voice profile)",
    )
    add_audio_flags(ps, include_tags=False)
    ps.set_defaults(func=cmd_speak)

    pe = sub.add_parser("extend", help="extend an earlier clip using its signed .dat file")
    pe.add_argument("prompt", help="describe prior and continuing audio, or - for stdin")
    pe.add_argument(
        "--from", dest="source", required=True, help="previous .dat file or its task_id"
    )
    pe.add_argument("--join", help="optional previous .wav to concatenate with the extension")
    add_audio_flags(pe, include_tags=True)
    pe.set_defaults(func=cmd_extend)

    pv = sub.add_parser("voices", help="list VoiceCaster catalog or personal saved voices")
    pv.add_argument("--personal", action="store_true", help="list workspace personal voices")
    pv.add_argument("--query", help="case-insensitive substring filter")
    pv.add_argument("--max-results", type=int, help="truncate returned voice list")
    pv.add_argument("--limit", type=int, help="page size (1-10, personal library only)")
    pv.add_argument("--after", help="pagination cursor (personal library only)")
    pv.set_defaults(func=cmd_voices)

    pvo = sub.add_parser("voice", help="inspect a voice and optionally save its audition WAV")
    pvo.add_argument("voice_id")
    pvo.add_argument("--preview", help="save audition preview WAV to this path")
    pvo.add_argument("--force", action="store_true", help="overwrite existing --preview")
    pvo.set_defaults(func=cmd_voice)

    pc = sub.add_parser("create-voice", help="create and save a private prompt-to-voice profile")
    pc.add_argument("--description", required=True, help="voice character description")
    pc.add_argument(
        "--script-hint", required=True, help="8-12s spoken sample sentence (~25-30 words)"
    )
    pc.set_defaults(func=cmd_create_voice)

    ph = sub.add_parser("history", help="list saved Sound generations in this workspace")
    ph.add_argument("--limit", type=int, default=10, help="clips per page (1-20)")
    ph.add_argument("--after", help="next_cursor from previous page")
    ph.set_defaults(func=cmd_history)

    pr = sub.add_parser("get", help="fetch a task by task_id and optionally save WAV + .dat")
    pr.add_argument("task_id")
    pr.add_argument("-o", "--out", help="optional .wav path to save completed audio")
    pr.add_argument("--wait", action="store_true", help="poll while pending")
    pr.add_argument(
        "--timeout", type=float, default=DEFAULT_POLL_TIMEOUT_S, help="poll timeout in s"
    )
    pr.add_argument("--force", action="store_true", help="overwrite existing --out and .dat")
    pr.set_defaults(func=cmd_get)

    return p


def main() -> int:
    if hasattr(signal, "SIGPIPE"):
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    args = build_parser().parse_args()
    try:
        with contextlib.ExitStack() as stack:
            result = args.func(args, lambda: stack.enter_context(SoundClient()))
        print(json.dumps(result))
    except Fail as e:
        print(f"codex_audiogen: {e}", file=sys.stderr)
        return e.code
    return 0


if __name__ == "__main__":
    sys.exit(main())
