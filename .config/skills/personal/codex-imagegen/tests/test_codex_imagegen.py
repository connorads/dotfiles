"""CLI contract for scripts/codex_imagegen.py against a fake `codex app-server`."""

from __future__ import annotations

import base64
import json
import struct
import subprocess
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

SKILL = Path(__file__).resolve().parents[1]
SCRIPT = SKILL / "scripts" / "codex_imagegen.py"
CLIENT = SKILL / "scripts" / "codex_app_server.py"
PNG = b"\x89PNG\r\n\x1a\n" + struct.pack(">I4sII", 13, b"IHDR", 1536, 1024) + b"rest"
GIF = b"GIF89a" + struct.pack("<HH", 440, 330) + b"rest"

# Stands in for the codex binary: relays each stdio JSON-RPC line to the test's HTTP server.
FAKE_CODEX = f"""#!{sys.executable}
import json, os, sys, urllib.request
for line in sys.stdin:
    body = json.dumps({{"argv": sys.argv[1:], "msg": json.loads(line)}}).encode()
    with urllib.request.urlopen(os.environ["FAKE_CODEX_URL"], data=body) as resp:
        for msg in json.loads(resp.read()):
            print(json.dumps(msg), flush=True)
"""


class Codex:
    def __init__(self) -> None:
        self.argv: list[str] = []
        self.messages: list[dict[str, Any]] = []
        self.account: dict[str, Any] | None = {"type": "chatgpt"}
        self.models = [("gpt-9-astra", True), ("gpt-9-luna", False), ("gpt-8-luna", False)]
        self.image = PNG
        self.item: dict[str, Any] = {}
        self.reply = ""
        self.turn_error: dict[str, Any] | None = None

    def sent(self, method: str) -> dict[str, Any]:
        [msg] = [m for m in self.messages if m.get("method") == method]
        return msg["params"]

    def call_args(self) -> dict[str, Any]:
        return json.loads(self.sent("turn/start")["input"][0]["text"])

    def handle(self, argv: list[str], msg: dict[str, Any]) -> list[dict[str, Any]]:
        self.argv = argv
        self.messages.append(msg)
        if "id" not in msg:
            return []
        results: dict[str, dict[str, Any]] = {
            "account/read": {"account": self.account, "requiresOpenaiAuth": True},
            "model/list": {"data": [{"id": i, "isDefault": d} for i, d in self.models]},
            "thread/start": {"thread": {"id": "thread-1"}},
        }
        out = [{"id": msg["id"], "result": results.get(msg["method"], {})}]
        if msg["method"] == "turn/start":
            out += self.turn()
        return out

    def turn(self) -> list[dict[str, Any]]:
        if self.turn_error:
            turn = {"status": "failed", "error": self.turn_error}
            return [{"method": "turn/completed", "params": {"turn": turn}}]
        args = self.call_args()
        image = {
            "type": "imageGeneration",
            "status": "completed",
            "revisedPrompt": args["prompt"],
            "result": base64.b64encode(self.image).decode(),
            "transparentBackground": args["transparent_background"],
            "failure": None,
            **self.item,
        }
        items = [{"type": "reasoning"}, image, {"type": "agentMessage", "text": self.reply}]
        done = {"status": "completed", "error": None}
        return [
            *({"method": "item/completed", "params": {"item": i}} for i in items),
            {"method": "turn/completed", "params": {"turn": done}},
        ]


@pytest.fixture
def codex() -> Iterator[tuple[Codex, str]]:
    state = Codex()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            raw = json.dumps(state.handle(body["argv"], body["msg"])).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *_: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield state, f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


@pytest.fixture
def bin_dir(tmp_path: Path) -> Path:
    path = tmp_path / "bin"
    path.mkdir()
    (path / "codex").write_text(FAKE_CODEX)
    (path / "codex").chmod(0o755)
    return path


def run(url: str, bin_dir: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = {
        "PATH": f"{bin_dir}:/usr/bin:/bin",
        "HOME": str(bin_dir.parent),
        "FAKE_CODEX_URL": url,
    }
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args], capture_output=True, text=True, env=env, timeout=30
    )


def test_generate_asks_codex_for_one_image_and_writes_it(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    out = tmp_path / "out" / "img.png"
    prompt = 'Text: "It\'s 5"\n`C:\\new` ${x} 🦊\n'
    res = run(url, bin_dir, prompt, "-o", str(out))
    assert res.returncode == 0, res.stderr
    assert out.read_bytes() == PNG
    info = json.loads(res.stdout)
    assert info.pop("seconds") >= 0
    assert info == {
        "path": str(out.resolve()),
        "mode": "generate",
        "size": "1536x1024",
        "background": "opaque",
        "prompt_verbatim": True,
        "model": "gpt-9-luna",
    }
    assert state.call_args() == {"prompt": prompt, "transparent_background": False}
    thread = state.sent("thread/start")
    assert thread["ephemeral"] is True
    assert thread["sandbox"] == "read-only"
    assert thread["environments"] == []


def test_falls_back_to_the_default_model_when_no_luna_is_offered(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    state.models = [("gpt-9-sol", False), ("gpt-9-astra", True)]
    res = run(url, bin_dir, "a fox", "-o", str(tmp_path / "i.png"))
    assert res.returncode == 0, res.stderr
    assert state.sent("thread/start")["model"] == "gpt-9-astra"


def test_refs_are_passed_as_absolute_paths_with_a_file_environment(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG)
    res = run(url, bin_dir, "make it snow", "-r", str(ref), "-o", str(tmp_path / "e.png"))
    assert res.returncode == 0, res.stderr
    assert json.loads(res.stdout)["mode"] == "edit"
    assert state.call_args()["referenced_image_paths"] == [str(ref.resolve())]
    assert "environments" not in state.sent("thread/start")


def test_transparent_background_is_requested_and_reported(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    args = ["a sticker", "-o", str(tmp_path / "s.png"), "--background", "transparent"]
    res = run(url, bin_dir, *args)
    assert res.returncode == 0, res.stderr
    assert state.call_args()["transparent_background"] is True
    assert json.loads(res.stdout)["background"] == "transparent"


def test_a_rewritten_prompt_is_flagged(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    state.item = {"revisedPrompt": "a nicer fox"}
    res = run(url, bin_dir, "a fox", "-o", str(tmp_path / "i.png"))
    assert res.returncode == 0
    assert json.loads(res.stdout)["prompt_verbatim"] is False
    assert "a nicer fox" in res.stderr


def test_image_is_read_from_saved_path_when_not_inline(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    saved = tmp_path / "saved.png"
    saved.write_bytes(PNG)
    state.item = {"result": "", "fileId": "f1", "savedPath": str(saved)}
    out = tmp_path / "i.png"
    res = run(url, bin_dir, "a fox", "-o", str(out))
    assert res.returncode == 0, res.stderr
    assert out.read_bytes() == PNG


def test_gif_enables_the_feature_and_passes_frame_controls(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    state.image = GIF
    out = tmp_path / "loop.gif"
    res = run(url, bin_dir, "ball", "-o", str(out), "--gif", "--frames", "4", "--frame-ms", "250")
    assert res.returncode == 0, res.stderr
    assert json.loads(res.stdout)["size"] == "440x330"
    assert state.call_args()["gif"] == {"frame_count": 4, "frame_duration_ms": 250}
    assert state.argv == ["app-server", "--enable", "image_generation_animation"]


def test_gif_defaults_leave_frame_controls_to_the_server(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    state.image = GIF
    res = run(url, bin_dir, "ball", "-o", str(tmp_path / "loop.gif"), "--gif")
    assert res.returncode == 0, res.stderr
    assert state.call_args()["gif"] == {}


def test_still_image_returned_for_a_gif_request_is_an_error(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    _, url = codex
    out = tmp_path / "loop.gif"
    res = run(url, bin_dir, "ball", "-o", str(out), "--gif")
    assert res.returncode == 1
    assert not out.exists()


def test_existing_output_is_not_overwritten(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    out = tmp_path / "img.png"
    out.write_bytes(b"keep")
    res = run(url, bin_dir, "a fox", "-o", str(out))
    assert res.returncode == 2
    assert out.read_bytes() == b"keep"
    assert state.messages == []


def test_used_up_quota_is_reported_with_its_reset_time(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    failure = {"type": "usageLimitExceeded", "limitId": "image_gen", "resetsAt": 1800000000}
    state.item = {"status": "failed", "result": "", "failure": failure}
    res = run(url, bin_dir, "a fox", "-o", str(tmp_path / "f.png"))
    assert res.returncode == 1
    assert "quota" in res.stderr
    assert "2027-01-15T08:00:00+00:00" in res.stderr


def test_rejected_input_image_is_not_reported_as_quota(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    state.item = {"status": "failed", "result": ""}
    state.reply = "image generation failed: invalid_image_file"
    ref = tmp_path / "ref.jpg"
    ref.write_bytes(PNG)
    res = run(url, bin_dir, "edit", "-r", str(ref), "-o", str(tmp_path / "e.png"))
    assert res.returncode == 1
    assert "quota" not in res.stderr
    assert "8-bit PNG" in res.stderr


def test_failed_turn_reports_the_codex_error(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    state.turn_error = {"message": "model is not supported", "codexErrorInfo": "modelNotFound"}
    res = run(url, bin_dir, "a fox", "-o", str(tmp_path / "f.png"))
    assert res.returncode == 1
    assert "model is not supported" in res.stderr


def test_missing_login_says_codex_login(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path
) -> None:
    state, url = codex
    state.account = None
    res = run(url, bin_dir, "a fox", "-o", str(tmp_path / "f.png"))
    assert res.returncode == 1
    assert "codex login" in res.stderr


@pytest.mark.parametrize(
    "args",
    [
        ["-o", "loop.png", "--gif"],
        ["-o", "loop.gif"],
        ["-o", "loop.gif", "--gif", "--frames", "17"],
        ["-o", "loop.gif", "--gif", "--frame-ms", "10"],
        ["-o", "img.png", "--frames", "4"],
        ["-o", "img.png", "--quality", "low"],
        ["-o", "img.png", "-r", "missing.png"],
    ],
)
def test_bad_arguments_are_rejected_before_starting_codex(
    codex: tuple[Codex, str], bin_dir: Path, tmp_path: Path, args: list[str]
) -> None:
    state, url = codex
    fixed = [str(tmp_path / a) if a.endswith((".gif", ".png")) else a for a in args]
    res = run(url, bin_dir, "a fox", *fixed)
    assert res.returncode == 2
    assert state.messages == []


def test_scripts_never_touch_codex_credentials() -> None:
    for path in (SCRIPT, CLIENT):
        source = path.read_text()
        assert "auth.json" not in source
        assert "access_token" not in source


def test_client_matches_the_codex_audiogen_copy() -> None:
    twin = SKILL.parent / "codex-audiogen" / "scripts" / CLIENT.name
    if not twin.exists():
        pytest.skip("codex-audiogen is not installed beside this skill")
    assert CLIENT.read_bytes() == twin.read_bytes()
