"""Minimal stdio JSON-RPC 2.0 client for `agy acp`.

Antigravity makes every authenticated request with its own sign-in, so callers never read
or copy its credentials.
"""

from __future__ import annotations

import contextlib
import json
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time
from collections import deque
from pathlib import Path

START_TIMEOUT_S = 60


class Fail(Exception):
    """Actionable error; message goes to stderr, code is the exit status."""

    def __init__(self, message: str, code: int = 1) -> None:
        super().__init__(message)
        self.code = code


def redact_urls(text: str) -> str:
    return re.sub(r"(https?://[^\s\"'<>?]+)\?[^\s\"'<>]+", r"\1?<redacted>", text)


def _format_rpc_error(method: str, error: object) -> Fail:
    if isinstance(error, dict):
        code = error.get("code")
        message = str(error.get("message") or "")
        low = message.lower()
        if code == -32000 or "authentication required" in low:
            return Fail("Antigravity has no sign-in here. Run `agy login` (or `agy acp --login`).")
        if "403" in low or "permission_denied" in low or "terms of service" in low:
            return Fail(f"Antigravity denied {method}: {redact_urls(message)[:500]}")
        if "429" in low or "resource_exhausted" in low or "quota" in low:
            return Fail(f"Antigravity quota is exhausted: {redact_urls(message)[:500]}")
    detail = redact_urls(json.dumps(error))[:500]
    return Fail(f"Antigravity rejected {method}: {detail}")


class AgyAcpClient:
    """One private `agy acp` process, signed in as whoever ran `agy login`."""

    def __init__(self, client_name: str, workdir: Path, *extra_args: str) -> None:
        agy = shutil.which("agy")
        if agy is None:
            raise Fail("agy is not on PATH. Install Antigravity CLI, then run `agy login`.")
        self._workdir = workdir
        self._stderr = tempfile.TemporaryFile()  # noqa: SIM115
        self._proc = subprocess.Popen(
            [agy, "acp", *extra_args],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self._stderr,
            text=True,
            encoding="utf-8",
            cwd=str(workdir),
        )
        self._lines: queue.Queue[str | None] = queue.Queue()
        self._pending: deque[dict[str, object]] = deque()
        self._next_id = 0
        threading.Thread(target=self._read_stdout, daemon=True).start()
        try:
            self.request(
                "initialize",
                {
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": {"name": client_name, "version": "1"},
                },
            )
        except BaseException:
            self.close()
            raise

    def __enter__(self) -> AgyAcpClient:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        self._proc.terminate()
        try:
            self._proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self._proc.kill()
            self._proc.wait()
        self._stderr.close()

    def new_session(
        self, cwd: Path | None = None, mcp_servers: list[dict[str, object]] | None = None
    ) -> dict[str, object]:
        """Start a fresh ACP session and return the session/new result."""
        params: dict[str, object] = {
            "cwd": str(cwd or self._workdir),
            "mcpServers": mcp_servers or [],
        }
        return self.request("session/new", params)

    def set_config_option(self, session_id: str, config_id: str, value: str) -> dict[str, object]:
        """Set one ACP session option without writing to settings.json."""
        return self.request(
            "session/set_config_option",
            {"sessionId": session_id, "configId": config_id, "value": value},
        )

    def prompt(
        self, session_id: str, text: str, timeout_s: float = 300.0
    ) -> tuple[dict[str, object], list[dict[str, object]]]:
        """Run one ACP prompt turn and return (result, session_updates)."""
        self._pending.clear()
        result = self.request(
            "session/prompt",
            {"sessionId": session_id, "prompt": [{"type": "text", "text": text}]},
            timeout_s=timeout_s,
        )
        updates = list(self._pending)
        self._pending.clear()
        return result, updates

    def request(
        self, method: str, params: dict[str, object], timeout_s: float = START_TIMEOUT_S
    ) -> dict[str, object]:
        self._next_id += 1
        req_id = self._next_id
        self._send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        deadline = time.monotonic() + timeout_s
        while True:
            msg = self._receive(deadline, method)
            if "method" in msg:
                self._pending.append(msg)
            elif msg.get("id") == req_id:
                if "error" in msg:
                    raise _format_rpc_error(method, msg["error"])
                result = msg.get("result")
                return result if isinstance(result, dict) else {}

    def _receive(self, deadline: float, waiting_for: str) -> dict[str, object]:
        while True:
            try:
                line = self._lines.get(timeout=max(0.0, deadline - time.monotonic()))
            except queue.Empty:
                raise Fail(f"Timed out waiting for Antigravity to answer {waiting_for}") from None
            if line is None:
                raise Fail(f"agy acp exited early. {self._stderr_tail()}")
            with contextlib.suppress(json.JSONDecodeError):
                raw = json.loads(line)
                if not isinstance(raw, dict):
                    continue
                if "method" in raw and "id" in raw:
                    # Approvals and forms need a person; refuse so the call fails, not hangs.
                    error = {"code": -32601, "message": "not supported by this client"}
                    self._send({"jsonrpc": "2.0", "id": raw["id"], "error": error})
                    continue
                return raw

    def _send(self, msg: dict[str, object]) -> None:
        assert self._proc.stdin is not None
        try:
            self._proc.stdin.write(json.dumps(msg) + "\n")
            self._proc.stdin.flush()
        except OSError as e:
            raise Fail(f"agy acp exited early. {self._stderr_tail()}") from e

    def _read_stdout(self) -> None:
        assert self._proc.stdout is not None
        for line in self._proc.stdout:
            self._lines.put(line)
        self._lines.put(None)

    def _stderr_tail(self) -> str:
        self._stderr.seek(0)
        return redact_urls(self._stderr.read().decode(errors="replace").strip()[-500:])
