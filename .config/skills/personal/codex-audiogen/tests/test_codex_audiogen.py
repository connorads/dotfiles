"""CLI contract for scripts/codex_audiogen.py against a fake `codex app-server`."""

from __future__ import annotations

import base64
import importlib.util
import json
import ssl
import struct
import subprocess
import sys
import threading
import wave
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from typing import Any

import pytest

SKILL = Path(__file__).resolve().parents[1]
SCRIPT = SKILL / "scripts" / "codex_audiogen.py"
CLIENT = SKILL / "scripts" / "codex_app_server.py"

# Stands in for the codex binary: relays each stdio JSON-RPC line to the test's HTTP server.
FAKE_CODEX = f"""#!{sys.executable}
import json, os, sys, urllib.request
for line in sys.stdin:
    body = json.dumps({{"argv": sys.argv[1:], "msg": json.loads(line)}}).encode()
    with urllib.request.urlopen(os.environ["FAKE_CODEX_URL"], data=body) as resp:
        for msg in json.loads(resp.read()):
            print(json.dumps(msg), flush=True)
"""


def make_wav(
    duration_s: float = 0.25, rate: int = 48000, channels: int = 2, amp: int = 4000
) -> bytes:
    frames = int(rate * duration_s)
    buf = BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        sample = struct.pack("<h", amp) * channels
        w.writeframes(sample * frames)
    return buf.getvalue()


WAV_A = make_wav(0.25, amp=4000)
WAV_B = make_wav(0.25, amp=8000)


def make_float32_wav(
    duration_s: float = 0.25, rate: int = 48000, channels: int = 1, amp: float = 0.25
) -> bytes:
    frames = int(rate * duration_s)
    data = struct.pack("<f", amp) * (frames * channels)
    stride = channels * 4
    fmt = struct.pack("<HHIIHH", 3, channels, rate, rate * stride, stride, 32)
    body = (
        b"WAVE"
        + b"fmt "
        + struct.pack("<I", len(fmt))
        + fmt
        + b"data"
        + struct.pack("<I", len(data))
        + data
    )
    return b"RIFF" + struct.pack("<I", len(body)) + body


WAV_FLOAT32 = make_float32_wav(0.25, amp=0.25)
DAT_A = b"signed-dat-payload-a"
DAT_B = b"signed-dat-payload-b"


class FakeBackend:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url
        self.requests: list[dict[str, Any]] = []
        self.pending_polls = 0
        self.account: dict[str, Any] | None = {"type": "chatgpt"}
        self.rpc_error: dict[str, Any] | None = None
        self.server_request: dict[str, Any] | None = None
        self.held: list[dict[str, Any]] = []
        self.tool_error: dict[str, Any] | None = None
        self.blobs: dict[str, bytes] = {
            "/download/a.wav": WAV_A,
            "/download/a.dat": DAT_A,
            "/download/b.wav": WAV_B,
            "/download/b.dat": DAT_B,
            "/download/preview.wav": WAV_A,
        }

    def _completed_clip(
        self,
        task_id: str,
        wav_path: str,
        dat_path: str,
        *,
        is_extension: bool = False,
    ) -> dict[str, Any]:
        wav_bytes = self.blobs[wav_path]
        dat_bytes = self.blobs[dat_path]
        content: list[dict[str, Any]] = [
            {
                "type": "resource_link",
                "name": "music-3s-aabbccddeeff.wav",
                "uri": "sediment://file_00000000000000000000000000000001",
                "mimeType": "audio/wav",
                "size": len(wav_bytes),
                "_meta": {"openai/downloadUrl": f"{self.base_url}{wav_path}?sig=secret-token"},
            },
            {
                "type": "resource_link",
                "name": "music-3s-aabbccddeeff.dat",
                "uri": "sediment://file_00000000000000000000000000000002",
                "mimeType": "application/octet-stream",
                "size": len(dat_bytes),
                "_meta": {"openai/downloadUrl": f"{self.base_url}{dat_path}?sig=secret-token"},
            },
        ]
        if is_extension:
            content.append(
                {
                    "type": "text",
                    "text": (
                        "This WAV contains only the extension. Append it to the previous "
                        "recording for full playback."
                    ),
                }
            )
        content.append({"type": "text", "text": f"Task ID: {task_id}"})
        return {"content": content, "isError": False, "structuredContent": None}

    def _handle_tool_call(self, params: dict[str, Any]) -> dict[str, Any]:
        if self.tool_error is not None:
            return self.tool_error
        name = params["name"]
        args = params.get("arguments") or {}

        if name == "sound.list_voices":
            source = args.get("source", "personal")
            voices = [
                {"voice_id": "voice_vc_1", "description": "Warm British narrator in his 30s."},
                {"voice_id": "voice_vc_2", "description": "Raspy Bronx detective in his 50s."},
            ]
            payload = {"source": source, "total": len(voices), "voices": voices, "next_after": None}
            return {
                "content": [{"type": "text", "text": json.dumps(payload)}],
                "structuredContent": payload,
                "isError": False,
            }

        if name == "sound.get_voice":
            vid = args["voice_id"]
            content: list[dict[str, Any]] = [
                {
                    "type": "text",
                    "text": json.dumps({"voice_id": vid, "description": "Warm British narrator."}),
                }
            ]
            if args.get("include_preview"):
                content.append(
                    {
                        "type": "audio",
                        "mimeType": "audio/wav",
                        "data": base64.b64encode(WAV_FLOAT32).decode(),
                    }
                )
            return {
                "content": content,
                "structuredContent": {"voice_id": vid, "description": "Warm British narrator."},
                "isError": False,
            }

        if name == "sound.create_voice":
            payload = {"voice_id": "voice_personal_99", "description": args["description"]}
            return {
                "content": [{"type": "text", "text": json.dumps(payload)}],
                "structuredContent": payload,
                "isError": False,
            }

        if name == "sound.list_generations":
            payload = {
                "generations": [
                    {
                        "task_id": "audiogen_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        "created_at": "2026-12-24T12:00:00Z",
                        "prompt_preview": "Rain on a windowpane",
                    }
                ],
                "next_cursor": None,
            }
            return {
                "content": [{"type": "text", "text": json.dumps(payload)}],
                "structuredContent": payload,
                "isError": False,
            }

        if name == "sound.generate_audio":
            task_id = "audiogen_11111111111111111111111111111111"
            if self.pending_polls > 0:
                return {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(
                                {"status": "pending", "task_id": task_id, "poll_after_seconds": 1}
                            ),
                        }
                    ],
                    "structuredContent": {"status": "pending", "task_id": task_id},
                    "isError": False,
                }
            return self._completed_clip(task_id, "/download/a.wav", "/download/a.dat")

        if name == "sound.extend_audio":
            is_ext = "source_state" in args
            task_id = "audiogen_22222222222222222222222222222222"
            return self._completed_clip(
                task_id,
                "/download/b.wav" if is_ext else "/download/a.wav",
                "/download/b.dat" if is_ext else "/download/a.dat",
                is_extension=is_ext,
            )

        if name == "sound.get_audio_result":
            task_id = args["task_id"]
            if self.pending_polls > 0:
                self.pending_polls -= 1
                if self.pending_polls > 0:
                    return {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps({"status": "pending", "task_id": task_id}),
                            }
                        ],
                        "structuredContent": {"status": "pending", "task_id": task_id},
                        "isError": False,
                    }
            return self._completed_clip(task_id, "/download/a.wav", "/download/a.dat")

        return {"content": [{"type": "text", "text": f"Unknown tool: {name}"}], "isError": True}

    def handle_rpc(self, msg: dict[str, Any]) -> list[dict[str, Any]]:
        self.requests.append({"method": "RPC", "path": "rpc", "msg": msg})
        if "method" not in msg:
            return self.held  # The client answered server_request, so the call can finish.
        if "id" not in msg:
            return []
        method = msg["method"]
        result: dict[str, Any] = {}
        if method == "account/read":
            result = {"account": self.account, "requiresOpenaiAuth": True}
        elif method == "thread/start":
            result = {"thread": {"id": "thread-1"}}
        elif method == "mcpServer/tool/call":
            if self.rpc_error is not None:
                return [{"id": msg["id"], "error": self.rpc_error}]
            result = {
                "structuredContent": None,
                **self._handle_tool_call({**msg["params"], "name": msg["params"]["tool"]}),
            }
        reply = {"id": msg["id"], "result": result}
        if method == "mcpServer/tool/call" and self.server_request is not None:
            self.held = [reply]
            return [self.server_request]
        return [{"method": "some/notification", "params": {}}, reply]

    def tool_calls(self) -> list[dict[str, Any]]:
        return [
            r["msg"]["params"]
            for r in self.requests
            if r["method"] == "RPC" and r["msg"].get("method") == "mcpServer/tool/call"
        ]

    def handle_get(self, h: BaseHTTPRequestHandler) -> tuple[int, dict[str, str], bytes]:
        path = h.path.split("?", 1)[0]
        self.requests.append({"method": "GET", "path": path})
        if path in self.blobs:
            return 200, {"Content-Type": "application/octet-stream"}, self.blobs[path]
        return 404, {}, b"not found"


@pytest.fixture
def backend() -> Iterator[tuple[FakeBackend, str]]:
    state_holder: list[FakeBackend] = []

    class Handler(BaseHTTPRequestHandler):
        def _write(self, status: int, headers: dict[str, str], body: bytes) -> None:
            self.send_response(status)
            for k, v in headers.items():
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self) -> None:
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            replies = state_holder[0].handle_rpc(json.loads(raw)["msg"])
            self._write(200, {}, json.dumps(replies).encode())

        def do_GET(self) -> None:
            self._write(*state_holder[0].handle_get(self))

        def log_message(self, *_: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    base_url = f"http://127.0.0.1:{server.server_port}"
    state = FakeBackend(base_url)
    state_holder.append(state)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield state, base_url
    server.shutdown()


@pytest.fixture
def codex_bin(tmp_path: Path) -> Path:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    codex = bin_dir / "codex"
    codex.write_text(FAKE_CODEX)
    codex.chmod(0o755)
    return bin_dir


def run_cli(
    base_url: str, bin_dir: Path, *args: str, stdin: str | None = None
) -> subprocess.CompletedProcess[str]:
    env = {
        "PATH": f"{bin_dir}:/usr/bin:/bin",
        "HOME": str(bin_dir.parent),
        "FAKE_CODEX_URL": f"{base_url}/rpc",
        "CODEX_AUDIOGEN_LOOPBACK_DOWNLOADS": "1",
        "CODEX_AUDIOGEN_POLL_INTERVAL_S": "0.01",
    }
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        check=False,
        input=stdin,
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )


def test_generate_calls_sound_through_codex_and_writes_wav_and_dat(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    out = tmp_path / "clips" / "rain.wav"
    res = run_cli(
        url,
        codex_bin,
        "generate",
        "Gentle rain on a roof",
        "-o",
        str(out),
        "--seconds",
        "3",
        "--genre",
        "ambient",
        "--keyword",
        "cozy",
        "--seed",
        "42",
    )
    assert res.returncode == 0, res.stderr
    assert out.read_bytes() == WAV_A
    assert out.with_suffix(".dat").read_bytes() == DAT_A
    info = json.loads(res.stdout)
    assert info["mode"] == "generate"
    assert info["path"] == str(out.resolve())
    assert info["dat_path"] == str(out.with_suffix(".dat").resolve())
    assert info["task_id"] == "audiogen_11111111111111111111111111111111"
    assert info["duration_s"] == 0.25
    assert info["sample_rate"] == 48000
    assert info["channels"] == 2
    assert info["near_silent"] is False

    [call] = state.tool_calls()
    assert call == {
        "threadId": "thread-1",
        "server": "codex_apps",
        "tool": "sound.generate_audio",
        "arguments": {
            "seconds": 3.0,
            "caption": {
                "description": "Gentle rain on a roof",
                "genres": ["ambient"],
                "keywords": ["cozy"],
            },
            "seed": 42,
        },
    }


def test_generate_polls_until_the_clip_is_ready(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    state.pending_polls = 2
    out = tmp_path / "polled.wav"
    res = run_cli(
        url, codex_bin, "generate", "-", "-o", str(out), "--seconds", "10", stdin="Ocean waves"
    )
    assert res.returncode == 0, res.stderr
    assert out.read_bytes() == WAV_A
    tool_names = [c["tool"] for c in state.tool_calls()]
    assert tool_names == [
        "sound.generate_audio",
        "sound.get_audio_result",
        "sound.get_audio_result",
    ]


def test_speak_calls_extend_audio_with_voice_id_and_timed_transcript(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    out = tmp_path / "line.wav"
    res = run_cli(
        url,
        codex_bin,
        "speak",
        "Welcome aboard.",
        "--voice",
        "voice_vc_1",
        "--description",
        "Warm close-miked studio read.",
        "--seconds",
        "4",
        "-o",
        str(out),
    )
    assert res.returncode == 0, res.stderr
    assert out.read_bytes() == WAV_A
    assert json.loads(res.stdout)["mode"] == "speak"
    [call] = state.tool_calls()
    assert call["tool"] == "sound.extend_audio"
    args = call["arguments"]
    assert args["voice_id"] == "voice_vc_1"
    assert args["caption"]["description"] == "Warm close-miked studio read."
    assert args["transcript"] == [{"start": 0.0, "end": 3.8, "text": "Welcome aboard."}]


def test_extend_finds_the_dat_in_history_and_optionally_joins_wav(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    prev_wav = tmp_path / "prev.wav"
    prev_dat = tmp_path / "prev.dat"
    prev_wav.write_bytes(WAV_A)
    prev_dat.write_bytes(DAT_A)
    out = tmp_path / "joined.wav"

    res = run_cli(
        url,
        codex_bin,
        "extend",
        "Add distant thunder",
        "--from",
        str(prev_dat),
        "--join",
        str(prev_wav),
        "--seconds",
        "3",
        "-o",
        str(out),
    )
    assert res.returncode == 0, res.stderr
    info = json.loads(res.stdout)
    assert info["mode"] == "extend"
    assert info["is_extension_clip"] is True
    assert info["joined"] is True
    assert info["duration_s"] == 0.5
    assert out.with_suffix(".dat").read_bytes() == DAT_B

    calls = state.tool_calls()
    assert [c["tool"] for c in calls] == [
        "sound.list_generations",
        "sound.get_audio_result",
        "sound.extend_audio",
    ]
    assert calls[2]["arguments"]["source_state"] == {
        "file_id": "file_00000000000000000000000000000002",
        "download_url": f"{url}/download/a.dat?sig=secret-token",
        "file_name": "music-3s-aabbccddeeff.dat",
        "mime_type": "application/octet-stream",
    }


def test_extend_accepts_a_task_id_without_searching_history(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    task = "audiogen_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    args = ["extend", "More", "--from", task, "--seconds", "3", "-o", str(tmp_path / "n.wav")]
    res = run_cli(url, codex_bin, *args)
    assert res.returncode == 0, res.stderr
    calls = state.tool_calls()
    assert [c["tool"] for c in calls] == ["sound.get_audio_result", "sound.extend_audio"]
    assert calls[0]["arguments"] == {"task_id": task}


def test_extend_with_a_dat_missing_from_history_stops_before_generating(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    dat = tmp_path / "other.dat"
    dat.write_bytes(b"x" * len(DAT_A))
    args = ["extend", "More", "--from", str(dat), "--seconds", "3", "-o", str(tmp_path / "n.wav")]
    res = run_cli(url, codex_bin, *args)
    assert res.returncode == 1
    assert "task_id" in res.stderr
    assert "sound.extend_audio" not in [c["tool"] for c in state.tool_calls()]


def test_extend_rejects_wav_file_before_network_call(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    wav_file = tmp_path / "clip.wav"
    wav_file.write_bytes(WAV_A)
    res = run_cli(
        url,
        codex_bin,
        "extend",
        "Keep going",
        "--from",
        str(wav_file),
        "--seconds",
        "3",
        "-o",
        str(tmp_path / "next.wav"),
    )
    assert res.returncode == 2
    assert ".dat" in res.stderr
    assert state.requests == []


@pytest.mark.parametrize("account", [None, {"type": "apiKey"}])
def test_missing_chatgpt_login_says_codex_login(
    backend: tuple[FakeBackend, str],
    codex_bin: Path,
    account: dict[str, Any] | None,
) -> None:
    state, url = backend
    state.account = account
    res = run_cli(url, codex_bin, "history")
    assert res.returncode == 1
    assert "codex login" in res.stderr
    assert state.tool_calls() == []


def test_missing_codex_binary_is_reported(backend: tuple[FakeBackend, str], tmp_path: Path) -> None:
    _, url = backend
    res = run_cli(url, tmp_path / "nothing", "history")
    assert res.returncode == 1
    assert "codex is not on PATH" in res.stderr


def test_rpc_errors_are_reported_without_signed_urls(
    backend: tuple[FakeBackend, str], codex_bin: Path
) -> None:
    state, url = backend
    state.rpc_error = {"code": -32000, "message": "boom https://x.test/f?sig=secret-token"}
    res = run_cli(url, codex_bin, "history")
    assert res.returncode == 1
    assert "boom" in res.stderr
    assert "secret-token" not in res.stderr


def test_server_requests_are_refused_so_calls_cannot_hang(
    backend: tuple[FakeBackend, str], codex_bin: Path
) -> None:
    state, url = backend
    state.server_request = {"id": "srv-1", "method": "mcpServer/elicitation/request", "params": {}}
    res = run_cli(url, codex_bin, "history")
    assert res.returncode == 0, res.stderr
    replies = [r["msg"] for r in state.requests if r["msg"].get("id") == "srv-1"]
    assert [r["error"]["code"] for r in replies] == [-32601]


def test_scripts_never_touch_codex_credentials() -> None:
    for path in (SCRIPT, CLIENT):
        source = path.read_text()
        assert "auth.json" not in source
        assert "access_token" not in source


def test_client_matches_the_codex_imagegen_copy() -> None:
    twin = SKILL.parent / "codex-imagegen" / "scripts" / CLIENT.name
    if not twin.exists():
        pytest.skip("codex-imagegen is not installed beside this skill")
    assert CLIENT.read_bytes() == twin.read_bytes()


def test_voices_query_and_voice_preview_download(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    _, url = backend
    res = run_cli(url, codex_bin, "voices", "--query", "british")
    assert res.returncode == 0, res.stderr
    data = json.loads(res.stdout)
    assert data["total"] == 2
    assert data["matched"] == 1
    assert data["voices"][0]["voice_id"] == "voice_vc_1"

    preview = tmp_path / "audition.wav"
    res2 = run_cli(url, codex_bin, "voice", "voice_vc_1", "--preview", str(preview))
    assert res2.returncode == 0, res2.stderr
    assert preview.read_bytes() == WAV_FLOAT32
    preview_info = json.loads(res2.stdout)
    assert preview_info["preview_path"] == str(preview.resolve())
    assert preview_info["duration_s"] == 0.25
    assert preview_info["channels"] == 1
    assert preview_info["peak_dbfs"] == -12.04


def test_history_and_create_voice_and_get(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    _, url = backend
    hist = run_cli(url, codex_bin, "history", "--limit", "5")
    assert hist.returncode == 0, hist.stderr
    assert (
        json.loads(hist.stdout)["generations"][0]["task_id"]
        == "audiogen_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    )

    created = run_cli(
        url,
        codex_bin,
        "create-voice",
        "--description",
        "Calm Scottish radio host",
        "--script-hint",
        "Good evening from Edinburgh, where the harbour lights are reflecting across calm water tonight.",
    )
    assert created.returncode == 0, created.stderr
    assert json.loads(created.stdout)["voice_id"] == "voice_personal_99"

    fetched = tmp_path / "fetched.wav"
    got = run_cli(
        url, codex_bin, "get", "audiogen_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "-o", str(fetched)
    )
    assert got.returncode == 0, got.stderr
    assert fetched.read_bytes() == WAV_A


def test_existing_output_not_overwritten_without_force(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    out = tmp_path / "exists.wav"
    out.write_bytes(b"keep")
    res = run_cli(url, codex_bin, "generate", "Rain", "-o", str(out), "--seconds", "2")
    assert res.returncode == 2
    assert "codex_audiogen:" in res.stderr
    assert out.read_bytes() == b"keep"
    assert state.requests == []


def test_tool_errors_surface_actionable_hints_and_never_leak_tokens(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    state.tool_error = {
        "content": [
            {"type": "text", "text": "voice_required: speech must use extend_audio with voice_id"}
        ],
        "isError": True,
    }
    res = run_cli(
        url, codex_bin, "generate", "Hello world", "-o", str(tmp_path / "s.wav"), "--seconds", "3"
    )
    assert res.returncode == 1
    assert "speak --voice" in res.stderr
    assert "sig=secret-token" not in res.stderr


@pytest.mark.parametrize(
    "args",
    [
        ["generate", "rain", "-o", "clip.mp3", "--seconds", "3"],
        ["generate", "rain", "-o", "clip.wav", "--seconds", "0"],
        ["generate", "rain", "-o", "clip.wav", "--seconds", "181"],
        ["generate", "rain", "-o", "clip.wav", "--seconds", "3", "--transcript-mode", "transcript"],
        ["speak", "hello", "-o", "clip.wav", "--voice", "bad_id", "--seconds", "3"],
    ],
)
def test_argument_validation_rejects_bad_inputs_before_any_request(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path, args: list[str]
) -> None:
    state, url = backend
    fixed = [str(tmp_path / a) if a.startswith("clip.") else a for a in args]
    res = run_cli(url, codex_bin, *fixed)
    assert res.returncode == 2
    assert "codex_audiogen:" in res.stderr
    assert state.requests == []


def test_unexpected_download_host_is_rejected(
    backend: tuple[FakeBackend, str], codex_bin: Path, tmp_path: Path
) -> None:
    state, url = backend
    state.tool_error = {
        "content": [
            {
                "type": "resource_link",
                "name": "music-3s-aabbccddeeff.wav",
                "uri": "sediment://file_00000000000000000000000000000001",
                "mimeType": "audio/wav",
                "size": len(WAV_A),
                "_meta": {"openai/downloadUrl": "https://evil.example.com/clip.wav?sig=leak"},
            }
        ],
        "isError": False,
        "structuredContent": None,
    }
    res = run_cli(
        url, codex_bin, "generate", "Rain", "-o", str(tmp_path / "x.wav"), "--seconds", "2"
    )
    assert res.returncode == 1
    assert "Unexpected audio download host" in res.stderr
    assert "sig=leak" not in res.stderr


def load_module() -> Any:
    sys.path.insert(0, str(SCRIPT.parent))
    spec = importlib.util.spec_from_file_location("codex_audiogen", SCRIPT)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_fallback_cafile_uses_nix_bundle_when_default_cafile_missing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    mod = load_module()
    bundle = tmp_path / "ca-certificates.crt"
    bundle.write_text("dummy")

    monkeypatch.delenv("SSL_CERT_FILE", raising=False)
    monkeypatch.delenv("SSL_CERT_DIR", raising=False)
    monkeypatch.setenv("NIX_SSL_CERT_FILE", str(bundle))
    monkeypatch.setattr(
        ssl,
        "get_default_verify_paths",
        lambda: ssl.DefaultVerifyPaths(
            None,
            "/etc/ssl/certs",
            "SSL_CERT_FILE",
            "/etc/ssl/cert.pem",
            "SSL_CERT_DIR",
            "/etc/ssl/certs",
        ),
    )

    assert mod.fallback_cafile() == str(bundle)

    monkeypatch.setenv("SSL_CERT_FILE", str(bundle))
    assert mod.fallback_cafile() is None
