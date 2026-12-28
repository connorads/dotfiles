"""CLI contract for scripts/agy_imagegen.py against a fake `agy` executable."""

from __future__ import annotations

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
SCRIPT = SKILL / "scripts" / "agy_imagegen.py"
CLIENT = SKILL / "scripts" / "agy_acp.py"


def _minimal_jpeg(width: int, height: int) -> bytes:
    sof0_payload = (
        struct.pack(">BHHB", 8, height, width, 3) + b"\x01\x11\x00\x02\x11\x00\x03\x11\x00"
    )
    return (
        b"\xff\xd8\xff\xc0" + struct.pack(">H", len(sof0_payload) + 2) + sof0_payload + b"\xff\xd9"
    )


def _minimal_png(width: int, height: int, color_type: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n" + struct.pack(">I4s", len(ihdr), b"IHDR") + ihdr + b"\x00\x00\x00\x00"
    )


JPG_16_9 = _minimal_jpeg(1344, 756)
PNG_RGB_1_1 = _minimal_png(1024, 1024, color_type=2)
PNG_RGBA_1_1 = _minimal_png(1024, 1024, color_type=6)

# Stands in for the agy binary: handles `agy acp` JSON-RPC and `agy conversations clean`.
FAKE_AGY = f"""#!{sys.executable}
import json, os, sys, urllib.request

url = os.environ["FAKE_AGY_URL"]
if len(sys.argv) >= 2 and sys.argv[1] == "conversations":
    body = json.dumps({{"kind": "cli", "argv": sys.argv[1:], "cwd": os.getcwd()}}).encode()
    urllib.request.urlopen(url, data=body).read()
    sys.exit(0)

for line in sys.stdin:
    body = json.dumps({{
        "kind": "acp",
        "argv": sys.argv[1:],
        "cwd": os.getcwd(),
        "msg": json.loads(line),
    }}).encode()
    with urllib.request.urlopen(url, data=body) as resp:
        for msg in json.loads(resp.read()):
            print(json.dumps(msg), flush=True)
"""


class FakeAgy:
    def __init__(self, home: Path) -> None:
        self.home = home
        self.argv: list[str] = []
        self.cwd: str = ""
        self.agent_md: str = ""
        self.messages: list[dict[str, Any]] = []
        self.cleaned: list[list[str]] = []
        self.session_id = "sess-1234"
        self.models = [
            ("gemini-4-neon-high", "Gemini Neon (High)"),
            ("gemini-4-carbon-low", "Gemini Carbon (Low)"),
            ("gemini-helium-low", "Gemini Helium (Low)"),
            ("gemini-4-hydrogen-low", "Gemini Hydrogen (Low)"),
        ]
        self.config_options: list[dict[str, Any]] = [
            {
                "id": "model",
                "currentValue": "gemini-4-neon",
                "options": [
                    {"value": "gemini-4-neon"},
                    {"value": "gemini-4-carbon"},
                    {"value": "gemini-helium"},
                    {"value": "gemini-4-hydrogen"},
                ],
            },
            {
                "id": "thought_level",
                "currentValue": "high",
                "options": [{"value": "low"}, {"value": "high"}],
            },
        ]
        self.auth_error: dict[str, Any] | None = None
        self.image: bytes | None = JPG_16_9
        self.image_ext = ".jpg"
        self.override_tool_input: dict[str, Any] = {}
        self.tool_status = "completed"
        self.reply_override: str | None = None
        self.omit_reply_path = False

    def sent(self, method: str) -> list[dict[str, Any]]:
        return [m["params"] for m in self.messages if m.get("method") == method]

    def handle(self, payload: dict[str, Any]) -> list[dict[str, Any]]:
        if payload["kind"] == "cli":
            self.cleaned.append(payload["argv"])
            return []
        self.argv = payload["argv"]
        self.cwd = payload["cwd"]
        agent_file = Path(self.cwd) / ".agents" / "agents" / "imagegen.md"
        if agent_file.is_file():
            self.agent_md = agent_file.read_text(encoding="utf-8")
        msg = payload["msg"]
        self.messages.append(msg)
        method = msg.get("method")
        req_id = msg.get("id")
        if method == "initialize":
            return [{"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": 1}}]
        if method == "session/new":
            if self.auth_error:
                return [{"jsonrpc": "2.0", "id": req_id, "error": self.auth_error}]
            return [
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "sessionId": self.session_id,
                        "models": {
                            "availableModels": [
                                {"modelId": mid, "name": name} for mid, name in self.models
                            ]
                        },
                        "configOptions": self.config_options,
                    },
                }
            ]
        if method == "session/set_config_option":
            return [{"jsonrpc": "2.0", "id": req_id, "result": {"configOptions": []}}]
        if method == "session/prompt":
            return self._prompt(req_id, msg["params"])
        return [{"jsonrpc": "2.0", "id": req_id, "result": {}}]

    def _prompt(self, req_id: int, params: dict[str, Any]) -> list[dict[str, Any]]:
        call = json.loads(params["prompt"][0]["text"])
        raw_input = {**call, **self.override_tool_input}
        out: list[dict[str, Any]] = []
        saved_path = ""
        if self.image is not None and self.tool_status == "completed":
            brain_dir = self.home / ".gemini" / "antigravity-cli" / "brain" / self.session_id
            brain_dir.mkdir(parents=True, exist_ok=True)
            saved = brain_dir / f"{call['ImageName']}_1700000000000{self.image_ext}"
            saved.write_bytes(self.image)
            saved_path = str(saved)
        out.append(
            {
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": self.session_id,
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "name": "generate_image",
                        "status": self.tool_status,
                        "rawInput": raw_input,
                    },
                },
            }
        )
        reply = self.reply_override if self.reply_override is not None else saved_path
        if self.omit_reply_path:
            reply = "Done."
        if reply:
            out.append(
                {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": self.session_id,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": reply},
                        },
                    },
                }
            )
        out.append({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
        return out


@pytest.fixture
def fake_home(tmp_path: Path) -> Path:
    home = tmp_path / "home"
    home.mkdir()
    return home


@pytest.fixture
def agy(fake_home: Path) -> Iterator[tuple[FakeAgy, str]]:
    state = FakeAgy(fake_home)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            raw = json.dumps(state.handle(body)).encode()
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
    exe = path / "agy"
    exe.write_text(FAKE_AGY)
    exe.chmod(0o755)
    return path


def run(
    url: str, bin_dir: Path, fake_home: Path, *args: str, stdin_text: str | None = None
) -> subprocess.CompletedProcess[str]:
    env = {
        "PATH": f"{bin_dir}:/usr/bin:/bin",
        "HOME": str(fake_home),
        "FAKE_AGY_URL": url,
    }
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        input=stdin_text,
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )


def test_generate_writes_jpeg_picks_helium_low_and_cleans_session(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    out = tmp_path / "out" / "hero-fox.jpg"
    prompt = 'Origami fox: "red"\n`studio` 🦊\n'
    res = run(url, bin_dir, fake_home, prompt, "-o", str(out), "--aspect", "16:9")
    assert res.returncode == 0, res.stderr
    assert out.read_bytes() == JPG_16_9
    info = json.loads(res.stdout)
    assert info.pop("seconds") >= 0
    assert info == {
        "path": str(out.resolve()),
        "mode": "generate",
        "format": "jpeg",
        "size": "1344x756",
        "aspect": "16:9",
        "background": "opaque",
        "prompt_verbatim": True,
        "model": "gemini-helium-low",
    }
    assert state.argv == ["acp", "--agent", "imagegen"]
    assert "excludeDefaultComponents: true" in state.agent_md
    assert "- generate_image" in state.agent_md
    assert state.sent("session/set_config_option") == [
        {"sessionId": "sess-1234", "configId": "model", "value": "gemini-helium-low"}
    ]
    assert state.cleaned == [["conversations", "clean", "-y", "sess-1234"]]


def test_transparent_background_returns_rgba_png_and_adds_prompt_hint(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    state.image = PNG_RGBA_1_1
    state.image_ext = ".png"
    out = tmp_path / "sticker.png"
    res = run(
        url,
        bin_dir,
        fake_home,
        "a glossy red apple sticker",
        "-o",
        str(out),
        "--background",
        "transparent",
    )
    assert res.returncode == 0, res.stderr
    assert out.read_bytes() == PNG_RGBA_1_1
    info = json.loads(res.stdout)
    assert info["format"] == "png"
    assert info["size"] == "1024x1024"
    assert info["background"] == "transparent"
    sent_call = json.loads(state.sent("session/prompt")[0]["prompt"][0]["text"])
    assert "transparent background" in sent_call["Prompt"].lower()


def test_transparent_background_fails_if_model_returns_opaque_image(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    state.image = PNG_RGB_1_1
    state.image_ext = ".png"
    out = tmp_path / "sticker.png"
    res = run(
        url,
        bin_dir,
        fake_home,
        "a sticker on transparent background",
        "-o",
        str(out),
        "--background",
        "transparent",
    )
    assert res.returncode == 1
    assert not out.exists()
    assert "opaque png" in res.stderr


def test_falls_back_to_hydrogen_low_when_no_helium_low(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    state.models = [
        ("gemini-4-neon-high", "Gemini Neon (High)"),
        ("gemini-4-carbon-low", "Gemini Carbon (Low)"),
        ("gemini-4-hydrogen-low", "Gemini Hydrogen (Low)"),
    ]
    res = run(url, bin_dir, fake_home, "a fox", "-o", str(tmp_path / "f.jpg"))
    assert res.returncode == 0, res.stderr
    assert json.loads(res.stdout)["model"] == "gemini-4-hydrogen-low"


def test_falls_back_to_config_option_plus_low_thought_when_no_low_slugs(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    state.models = []
    res = run(url, bin_dir, fake_home, "a fox", "-o", str(tmp_path / "f.jpg"))
    assert res.returncode == 0, res.stderr
    assert state.sent("session/set_config_option") == [
        {"sessionId": "sess-1234", "configId": "model", "value": "gemini-helium"},
        {"sessionId": "sess-1234", "configId": "thought_level", "value": "low"},
    ]


def test_refs_pass_absolute_image_paths_in_edit_mode(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    ref = tmp_path / "source.png"
    ref.write_bytes(PNG_RGB_1_1)
    res = run(
        url, bin_dir, fake_home, "recolour blue", "-r", str(ref), "-o", str(tmp_path / "e.jpg")
    )
    assert res.returncode == 0, res.stderr
    assert json.loads(res.stdout)["mode"] == "edit"
    sent_call = json.loads(state.sent("session/prompt")[0]["prompt"][0]["text"])
    assert sent_call["ImagePaths"] == [str(ref.resolve())]


def test_stdin_prompt_and_keep_session(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    out = tmp_path / "stdin.jpg"
    res = run(
        url,
        bin_dir,
        fake_home,
        "-",
        "-o",
        str(out),
        "--keep-session",
        stdin_text="a calm coastal lighthouse",
    )
    assert res.returncode == 0, res.stderr
    assert out.is_file()
    assert state.cleaned == []


def test_rewritten_prompt_is_flagged_on_stderr(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    state.override_tool_input = {"Prompt": "a nicer fox"}
    res = run(url, bin_dir, fake_home, "a fox", "-o", str(tmp_path / "f.jpg"))
    assert res.returncode == 0
    assert json.loads(res.stdout)["prompt_verbatim"] is False
    assert "a nicer fox" in res.stderr


def test_finds_saved_image_in_brain_dir_when_reply_omits_path(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    state.omit_reply_path = True
    out = tmp_path / "found.jpg"
    res = run(url, bin_dir, fake_home, "a leaf", "-o", str(out))
    assert res.returncode == 0, res.stderr
    assert out.read_bytes() == JPG_16_9


def test_missing_login_says_agy_login(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    state.auth_error = {"code": -32000, "message": "Authentication required"}
    res = run(url, bin_dir, fake_home, "a fox", "-o", str(tmp_path / "f.jpg"))
    assert res.returncode == 1
    assert "agy login" in res.stderr


def test_quota_failure_is_reported_clearly(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    state.image = None
    state.tool_status = "failed"
    state.reply_override = "429 RESOURCE_EXHAUSTED: image quota reached"
    out = tmp_path / "f.jpg"
    res = run(url, bin_dir, fake_home, "a fox", "-o", str(out))
    assert res.returncode == 1
    assert not out.exists()
    assert "quota" in res.stderr.lower()


def test_existing_output_is_not_overwritten_without_force(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    out = tmp_path / "keep.jpg"
    out.write_bytes(b"keep")
    res = run(url, bin_dir, fake_home, "a fox", "-o", str(out))
    assert res.returncode == 2
    assert out.read_bytes() == b"keep"
    assert state.messages == []


def test_corrupt_reference_image_is_rejected_before_starting_agy(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path
) -> None:
    state, url = agy
    bad = tmp_path / "corrupt.png"
    bad.write_bytes(b"not an image")
    res = run(url, bin_dir, fake_home, "edit", "-r", str(bad), "-o", str(tmp_path / "e.jpg"))
    assert res.returncode == 2
    assert "not a valid" in res.stderr
    assert state.messages == []


@pytest.mark.parametrize(
    "args",
    [
        ["-o", "img.png"],
        ["-o", "img.jpg", "--background", "transparent"],
        ["-o", "img.gif"],
        ["-o", "img.jpg", "--aspect", "21:9"],
        ["-o", "img.jpg", "-r", "missing.png"],
    ],
)
def test_bad_arguments_are_rejected_before_starting_agy(
    agy: tuple[FakeAgy, str], bin_dir: Path, fake_home: Path, tmp_path: Path, args: list[str]
) -> None:
    state, url = agy
    fixed = [str(tmp_path / a) if a.endswith((".gif", ".png", ".jpg")) else a for a in args]
    res = run(url, bin_dir, fake_home, "a fox", *fixed)
    assert res.returncode == 2
    assert state.messages == []


def test_scripts_never_touch_agy_credentials() -> None:
    for path in (SCRIPT, CLIENT):
        source = path.read_text(encoding="utf-8")
        assert "antigravity-oauth-token" not in source
        assert "access_token" not in source
