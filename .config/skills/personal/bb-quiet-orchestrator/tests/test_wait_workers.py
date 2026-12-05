#!/usr/bin/env python3
"""Unit tests for scripts/wait-workers.py."""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "scripts" / "wait-workers.py"
SPEC = importlib.util.spec_from_file_location("wait_workers", SCRIPT_PATH)
assert SPEC is not None
assert SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class WaitWorkersTests(unittest.TestCase):
    def test_all_idle_saves_full_output_and_truncates_preview(self) -> None:
        calls: dict[str, int] = {"w1": 0, "w2": 0}
        clock = [0.0]

        def runner(args: list[str]) -> tuple[int, str, str]:
            if args[:2] == ["thread", "show"]:
                tid = args[2]
                calls[tid] += 1
                status = "active" if (tid == "w2" and calls[tid] == 1) else "idle"
                return (
                    0,
                    json.dumps(
                        {
                            "thread": {
                                "id": tid,
                                "title": f"Worker {tid}",
                                "status": status,
                                "archivedAt": None,
                                "queuedMessageCount": 0,
                            }
                        }
                    ),
                    "",
                )
            if args[:3] == ["thread", "interactions", "list"]:
                return 0, "[]", ""
            if args[:2] == ["thread", "output"]:
                tid = args[2]
                text = ("A" * 50) if tid == "w1" else "short ok"
                return 0, text, ""
            raise AssertionError(f"unexpected args: {args}")

        def sleep(dt: float) -> None:
            clock[0] += dt

        with tempfile.TemporaryDirectory() as td:
            out_dir = Path(td)
            code, payload = MOD.wait_for_workers(
                ["w1", "w2"],
                runner,
                timeout=30,
                poll=2,
                max_chars=20,
                output_dir=out_dir,
                monotonic=lambda: clock[0],
                sleeper=sleep,
            )
            assert code == 0
            assert payload["all_idle"]
            assert payload["remaining_active"] == []
            w1, w2 = payload["workers"]
            assert w1["output_truncated"]
            assert Path(w1["output_file"]).read_text() == "A" * 50
            assert not w2["output_truncated"]
            assert w2["output_preview"] == "short ok"

    def test_blocked_pending_interaction_fails_fast(self) -> None:
        def runner(args: list[str]) -> tuple[int, str, str]:
            if args[:2] == ["thread", "show"]:
                tid = args[2]
                return (
                    0,
                    json.dumps(
                        {
                            "thread": {
                                "id": tid,
                                "title": f"Worker {tid}",
                                "status": "active",
                                "archivedAt": None,
                                "queuedMessageCount": 0,
                            }
                        }
                    ),
                    "",
                )
            if args[:3] == ["thread", "interactions", "list"]:
                tid = args[3]
                if tid == "w1":
                    return (
                        0,
                        json.dumps(
                            [
                                {
                                    "id": "pint_123",
                                    "status": "pending",
                                    "payload": {
                                        "kind": "user_question",
                                        "questions": [{"shortLabel": "Pick A or B"}],
                                    },
                                }
                            ]
                        ),
                        "",
                    )
                return 0, "[]", ""
            raise AssertionError(f"unexpected args: {args}")

        code, payload = MOD.wait_for_workers(
            ["w1", "w2"],
            runner,
            timeout=60,
            poll=2,
            monotonic=lambda: 0.0,
            sleeper=lambda _: None,
        )
        assert code == 1
        assert not payload["all_idle"]
        assert payload["remaining_active"] == ["w2"]
        assert payload["workers"][0]["state"] == "blocked"
        assert payload["workers"][0]["pending_interactions"][0]["id"] == "pint_123"
        assert payload["workers"][0]["pending_interactions"][0]["summary"] == "Pick A or B"

    def test_error_with_queued_retry_keeps_waiting(self) -> None:
        ticks = [0]
        clock = [0.0]

        def runner(args: list[str]) -> tuple[int, str, str]:
            if args[:2] == ["thread", "show"]:
                ticks[0] += 1
                if ticks[0] == 1:
                    thread = {
                        "id": "w1",
                        "title": "W1",
                        "status": "error",
                        "archivedAt": None,
                        "queuedMessageCount": 1,
                    }
                else:
                    thread = {
                        "id": "w1",
                        "title": "W1",
                        "status": "idle",
                        "archivedAt": None,
                        "queuedMessageCount": 0,
                    }
                return 0, json.dumps({"thread": thread}), ""
            if args[:2] == ["thread", "output"]:
                return 0, "recovered", ""
            raise AssertionError(f"unexpected args: {args}")

        def sleep(dt: float) -> None:
            clock[0] += dt

        code, payload = MOD.wait_for_workers(
            ["w1"],
            runner,
            timeout=30,
            poll=1,
            monotonic=lambda: clock[0],
            sleeper=sleep,
        )
        assert code == 0
        assert payload["workers"][0]["output_preview"] == "recovered"

    def test_timeout_returns_exit_2_and_remaining_ids(self) -> None:
        clock = [0.0]

        def runner(args: list[str]) -> tuple[int, str, str]:
            if args[:2] == ["thread", "show"]:
                return (
                    0,
                    json.dumps(
                        {
                            "thread": {
                                "id": args[2],
                                "title": "Slow",
                                "status": "active",
                                "archivedAt": None,
                                "queuedMessageCount": 0,
                            }
                        }
                    ),
                    "",
                )
            if args[:3] == ["thread", "interactions", "list"]:
                return 0, "[]", ""
            raise AssertionError(f"unexpected args: {args}")

        def sleep(dt: float) -> None:
            clock[0] += dt

        code, payload = MOD.wait_for_workers(
            ["w1"],
            runner,
            timeout=4,
            poll=2,
            monotonic=lambda: clock[0],
            sleeper=sleep,
        )
        assert code == 2
        assert payload["timed_out"]
        assert payload["remaining_active"] == ["w1"]


if __name__ == "__main__":
    unittest.main()
