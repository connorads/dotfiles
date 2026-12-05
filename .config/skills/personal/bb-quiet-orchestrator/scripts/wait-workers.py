#!/usr/bin/env python3
"""Wait for one or more BB worker threads without hanging on blockers.

Polls `bb thread show --json` and `bb thread interactions list --json`,
returns compact bounded JSON, and exits:
  0  all workers reached idle
  1  at least one worker is blocked (pending interaction), errored, or archived
  2  timeout reached while workers are still running (prints remaining_active)
  3  usage or missing bb CLI error
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any


def resolve_bb_cli() -> str | None:
    env_cli = os.environ.get("BB_CLI", "").strip()
    if env_cli and Path(env_cli).exists():
        return env_cli
    return shutil.which("bb")


def run_bb(bb_cli: str, args: list[str]) -> tuple[int, str, str]:
    proc = subprocess.run(
        [bb_cli, *args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.returncode, proc.stdout, proc.stderr


def summarise_interaction(item: dict[str, Any]) -> dict[str, Any]:
    payload = item.get("payload") or {}
    kind = payload.get("kind") or "unknown"
    summary = ""
    if kind == "user_question":
        questions = payload.get("questions") or []
        prompts = [
            q.get("shortLabel") or q.get("prompt") or "" for q in questions if isinstance(q, dict)
        ]
        summary = "; ".join(p.strip().splitlines()[0] for p in prompts if p.strip())
    elif kind == "approval":
        subject = payload.get("subject") or {}
        summary = (
            subject.get("command")
            or subject.get("title")
            or subject.get("name")
            or subject.get("toolName")
            or subject.get("kind")
            or ""
        )
    else:
        summary = str(payload.get("title") or payload.get("reason") or "")
    if len(summary) > 160:
        summary = summary[:159] + "..."
    return {
        "id": item.get("id"),
        "kind": kind,
        "summary": summary,
    }


def clip_output(text: str, max_chars: int) -> tuple[str, bool]:
    stripped = text.strip()
    if len(stripped) <= max_chars:
        return stripped, False
    return stripped[:max_chars].rstrip() + "\n...[truncated]", True


def save_output(output_dir: Path | None, thread_id: str, text: str) -> str | None:
    if output_dir is None:
        return None
    output_dir.mkdir(parents=True, exist_ok=True)
    path = output_dir / f"{thread_id}.txt"
    path.write_text(text, encoding="utf-8")
    return str(path)


def inspect_worker(
    thread_id: str,
    runner: Callable[[list[str]], tuple[int, str, str]],
) -> dict[str, Any]:
    rc, out, err = runner(["thread", "show", thread_id, "--json"])
    if rc != 0:
        return {
            "id": thread_id,
            "state": "error",
            "error": (err or out or f"bb thread show exited {rc}").strip()[:300],
        }
    try:
        data = json.loads(out)
    except json.JSONDecodeError as exc:
        return {
            "id": thread_id,
            "state": "error",
            "error": f"invalid JSON from bb thread show: {exc}",
        }

    thread = data.get("thread") or {}
    status = thread.get("status") or "unknown"
    title = thread.get("title") or thread.get("titleFallback") or ""
    queued = int(thread.get("queuedMessageCount") or 0)

    if thread.get("archivedAt") is not None:
        return {"id": thread_id, "title": title, "state": "archived", "status": status}

    if status == "idle":
        return {"id": thread_id, "title": title, "state": "idle", "status": status}

    if status == "error":
        if queued > 0:
            return {
                "id": thread_id,
                "title": title,
                "state": "retrying",
                "status": status,
                "queued_messages": queued,
            }
        return {"id": thread_id, "title": title, "state": "error", "status": status}

    if status == "active":
        irc, iout, _ = runner(["thread", "interactions", "list", thread_id, "--json"])
        if irc == 0 and iout.strip():
            try:
                interactions = json.loads(iout)
            except json.JSONDecodeError:
                interactions = []
            pending = [
                summarise_interaction(item)
                for item in interactions
                if isinstance(item, dict) and item.get("status") == "pending"
            ]
            if pending:
                return {
                    "id": thread_id,
                    "title": title,
                    "state": "blocked",
                    "status": status,
                    "pending_interactions": pending,
                }

    return {"id": thread_id, "title": title, "state": "running", "status": status}


def wait_for_workers(
    thread_ids: list[str],
    runner: Callable[[list[str]], tuple[int, str, str]],
    *,
    timeout: float = 300.0,
    poll: float = 2.0,
    max_chars: int = 1200,
    output_dir: Path | None = None,
    monotonic: Callable[[], float] = time.monotonic,
    sleeper: Callable[[float], None] = time.sleep,
) -> tuple[int, dict[str, Any]]:
    start = monotonic()
    deadline = start + timeout
    settled: dict[str, dict[str, Any]] = {}
    latest: dict[str, dict[str, Any]] = {}

    def attach_output(info: dict[str, Any]) -> dict[str, Any]:
        tid = info["id"]
        rc, out, err = runner(["thread", "output", tid])
        raw = out if rc == 0 else (err or out or f"bb thread output exited {rc}")
        preview, truncated = clip_output(raw, max_chars)
        saved = save_output(output_dir, tid, raw) if rc == 0 else None
        enriched = dict(info)
        enriched["elapsed_s"] = round(monotonic() - start, 1)
        enriched["output_preview"] = preview
        enriched["output_truncated"] = truncated
        if saved:
            enriched["output_file"] = saved
        return enriched

    while True:
        any_problem = False
        for tid in thread_ids:
            if tid in settled:
                continue
            info = inspect_worker(tid, runner)
            latest[tid] = info
            state = info["state"]
            if state == "idle":
                settled[tid] = attach_output(info)
            elif state in ("blocked", "error", "archived"):
                any_problem = True

        ordered = [settled.get(tid) or latest[tid] for tid in thread_ids]
        remaining = [w["id"] for w in ordered if w["state"] in ("running", "retrying")]

        if any_problem:
            return 1, {
                "all_idle": False,
                "timed_out": False,
                "elapsed_s": round(monotonic() - start, 1),
                "remaining_active": remaining,
                "workers": ordered,
            }

        if not remaining:
            return 0, {
                "all_idle": True,
                "timed_out": False,
                "elapsed_s": round(monotonic() - start, 1),
                "remaining_active": [],
                "workers": ordered,
            }

        now = monotonic()
        if now >= deadline:
            return 2, {
                "all_idle": False,
                "timed_out": True,
                "elapsed_s": round(now - start, 1),
                "remaining_active": remaining,
                "workers": ordered,
            }

        sleeper(min(poll, max(0.0, deadline - now)))


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Wait for BB worker threads and fail fast on blockers or errors."
    )
    parser.add_argument("thread_ids", nargs="+", help="One or more BB thread IDs.")
    parser.add_argument(
        "--timeout",
        type=float,
        default=300.0,
        help="Seconds to wait before returning exit 2 with remaining IDs (default: 300).",
    )
    parser.add_argument(
        "--poll",
        type=float,
        default=2.0,
        help="Polling interval in seconds (default: 2).",
    )
    parser.add_argument(
        "--max-chars",
        type=int,
        default=1200,
        help="Max inline characters per worker output preview (default: 1200).",
    )
    parser.add_argument(
        "--output-dir",
        type=str,
        default="",
        help="Directory for full worker outputs (defaults to $BB_THREAD_STORAGE/workers).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    bb_cli = resolve_bb_cli()
    if not bb_cli:
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": "bb CLI not found in BB_CLI or PATH",
                }
            ),
            file=sys.stderr,
        )
        return 3

    out_dir_str = args.output_dir.strip()
    if not out_dir_str and os.environ.get("BB_THREAD_STORAGE"):
        out_dir_str = str(Path(os.environ["BB_THREAD_STORAGE"]) / "workers")
    output_dir = Path(out_dir_str) if out_dir_str else None

    code, payload = wait_for_workers(
        args.thread_ids,
        lambda cmd_args: run_bb(bb_cli, cmd_args),
        timeout=args.timeout,
        poll=args.poll,
        max_chars=args.max_chars,
        output_dir=output_dir,
    )
    print(json.dumps(payload, indent=2))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
