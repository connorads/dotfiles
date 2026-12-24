"""Minimal stdio JSON-RPC client for `codex app-server`.

Codex makes every authenticated request with its own login, so callers never read its
credentials. codex-audiogen and codex-imagegen each ship an identical copy because skills
install one directory at a time; their tests compare the two.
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
from typing import Any

START_TIMEOUT_S = 60


class Fail(Exception):
    """Actionable error; message goes to stderr, code is the exit status."""

    def __init__(self, message: str, code: int = 1) -> None:
        super().__init__(message)
        self.code = code


def redact_urls(text: str) -> str:
    return re.sub(r"(https?://[^\s\"'<>?]+)\?[^\s\"'<>]+", r"\1?<redacted>", text)


class CodexAppServer:
    """One private app-server process, signed in as whoever ran `codex login`."""

    def __init__(self, client_name: str, *extra_args: str) -> None:
        codex = shutil.which("codex")
        if codex is None:
            raise Fail("codex is not on PATH. Install Codex, then run `codex login`.")
        self._workdir = tempfile.TemporaryDirectory(prefix=f"{client_name}-")
        self._stderr = tempfile.TemporaryFile()  # noqa: SIM115
        self._proc = subprocess.Popen(
            [codex, "app-server", *extra_args],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self._stderr,
            text=True,
            encoding="utf-8",
        )
        self._lines: queue.Queue[str | None] = queue.Queue()
        self._pending: deque[dict[str, Any]] = deque()
        self._next_id = 0
        threading.Thread(target=self._read_stdout, daemon=True).start()
        try:
            info = {"name": client_name, "version": "1"}
            capabilities = {"experimentalApi": True}
            self.request("initialize", {"clientInfo": info, "capabilities": capabilities})
            self._send({"method": "initialized"})
            account = self.request("account/read", {}).get("account") or {}
            if account.get("type") != "chatgpt":
                raise Fail("Codex has no ChatGPT sign-in here. Run `codex login`.")
        except BaseException:
            self.close()
            raise

    def __enter__(self) -> CodexAppServer:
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
        self._workdir.cleanup()

    def start_thread(self, overrides: dict[str, Any] | None = None) -> str:
        """Start an unsaved, read-only thread in an empty directory and return its id."""
        params = {
            "ephemeral": True,
            "cwd": self._workdir.name,
            "sandbox": "read-only",
            "approvalPolicy": "never",
            **(overrides or {}),
        }
        return self.request("thread/start", params)["thread"]["id"]

    def request(
        self, method: str, params: dict[str, Any], timeout_s: float = START_TIMEOUT_S
    ) -> dict[str, Any]:
        self._next_id += 1
        req_id = self._next_id
        self._send({"id": req_id, "method": method, "params": params})
        deadline = time.monotonic() + timeout_s
        while True:
            msg = self._receive(deadline, method)
            if "method" in msg:
                self._pending.append(msg)
            elif msg.get("id") == req_id:
                if "error" in msg:
                    detail = redact_urls(json.dumps(msg["error"]))[:500]
                    raise Fail(f"Codex rejected {method}: {detail}")
                return msg.get("result") or {}

    def next_notification(self, deadline: float) -> dict[str, Any]:
        """Return the next server notification, including any queued during a request."""
        while True:
            msg = self._pending.popleft() if self._pending else self._receive(deadline, "a result")
            if "method" in msg:
                return msg

    def _receive(self, deadline: float, waiting_for: str) -> dict[str, Any]:
        while True:
            try:
                line = self._lines.get(timeout=max(0.0, deadline - time.monotonic()))
            except queue.Empty:
                raise Fail(f"Timed out waiting for Codex to answer {waiting_for}") from None
            if line is None:
                raise Fail(f"codex app-server exited early. {self._stderr_tail()}")
            with contextlib.suppress(json.JSONDecodeError):
                msg = json.loads(line)
                if "method" in msg and "id" in msg:
                    # Approvals and forms need a person; refuse so the call fails, not hangs.
                    error = {"code": -32601, "message": "not supported by this client"}
                    self._send({"id": msg["id"], "error": error})
                    continue
                return msg

    def _send(self, msg: dict[str, Any]) -> None:
        assert self._proc.stdin is not None
        try:
            self._proc.stdin.write(json.dumps(msg) + "\n")
            self._proc.stdin.flush()
        except OSError as e:
            raise Fail(f"codex app-server exited early. {self._stderr_tail()}") from e

    def _read_stdout(self) -> None:
        assert self._proc.stdout is not None
        for line in self._proc.stdout:
            self._lines.put(line)
        self._lines.put(None)

    def _stderr_tail(self) -> str:
        self._stderr.seek(0)
        return redact_urls(self._stderr.read().decode(errors="replace").strip()[-500:])
