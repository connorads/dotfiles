"""Pre-commit guard: verify the installed pnpm binary enforces our supply-chain policy.

Static config checks (and even `pnpm config get`) can stay green while a major
pnpm release silently ignores a global YAML key or changes a security default.
This checker runs the real installed `pnpm` binary inside an isolated temporary
HOME/XDG_CONFIG_HOME seeded from the tracked `.config/pnpm/config.yaml` and
asserts three runtime behaviours without touching the network:

1. `blockExoticSubdeps` default blocks transitive URL subdependencies at install.
2. `ignoreScripts: true` prevents a root `postinstall` script from executing.
3. `minimumReleaseAge` rejects a freshly published package served from a local
   127.0.0.1 loopback registry without writing `node_modules` or `pnpm-lock.yaml`.

Exit codes: 0 = all three contracts enforced, 1 = missing tool/config or breach.

Tests: uv run --with pytest pytest ~/.hk-hooks/test_pnpm_policy_contract.py -v
"""

from __future__ import annotations

import base64
import hashlib
import http.server
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import override

CONFIG_REL = ".config/pnpm/config.yaml"

EXOTIC_LOCKFILE = """\
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      a:
        specifier: 1.0.0
        version: 1.0.0
packages:
  a@1.0.0:
    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}
  b@https://example.com/b.tgz:
    resolution: {tarball: https://example.com/b.tgz, integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}
snapshots:
  a@1.0.0:
    dependencies:
      b: https://example.com/b.tgz
  b@https://example.com/b.tgz: {}
"""


def _resolve_config(config_path: Path | None = None) -> Path:
    """Prefer explicit path, then cwd-relative (hk test sandbox), then $HOME."""
    if config_path is not None:
        return config_path
    local = Path(CONFIG_REL)
    return local if local.exists() else Path.home() / CONFIG_REL


def resolve_pnpm_binary() -> str:
    """Resolve the direct pnpm binary so overriding HOME does not break mise shims."""
    mise = shutil.which("mise")
    if mise is not None:
        probe = subprocess.run(
            [mise, "which", "pnpm"],
            capture_output=True,
            text=True,
            check=False,
        )
        candidate = probe.stdout.strip()
        if probe.returncode == 0 and candidate and Path(candidate).is_file():
            return candidate
    found = shutil.which("pnpm")
    if found is None:
        raise FileNotFoundError("pnpm not found on PATH")
    return str(Path(found).resolve())


def _sandbox_env(root: Path, config_text: str) -> dict[str, str]:
    """Build an isolated env with the tracked config in both XDG and macOS paths."""
    home = root / "home"
    xdg = root / "xdg"
    for dest in (xdg / "pnpm", home / "Library" / "Preferences" / "pnpm"):
        dest.mkdir(parents=True, exist_ok=True)
        (dest / "config.yaml").write_text(config_text, encoding="utf-8")
    env = dict(os.environ)
    env["CI"] = "true"
    env["HOME"] = str(home)
    env["PNPM_HOME"] = str(root / "pnpm-home")
    env["XDG_CONFIG_HOME"] = str(xdg)
    env["XDG_CACHE_HOME"] = str(root / "cache")
    env["XDG_DATA_HOME"] = str(root / "data")
    env["XDG_STATE_HOME"] = str(root / "state")
    return env


def check_exotic_subdeps(pnpm: str, root: Path, env: dict[str, str]) -> str | None:
    proj = root / "exotic"
    proj.mkdir()
    (proj / "package.json").write_text(
        json.dumps({"name": "probe-exotic", "version": "1.0.0", "dependencies": {"a": "1.0.0"}}),
        encoding="utf-8",
    )
    (proj / "pnpm-lock.yaml").write_text(EXOTIC_LOCKFILE, encoding="utf-8")
    res = subprocess.run(
        [pnpm, "install", "--frozen-lockfile", "--offline", "--store-dir", str(root / "store")],
        cwd=proj,
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    output = res.stdout + res.stderr
    if res.returncode == 0 or "ERR_PNPM_EXOTIC_SUBDEP" not in output:
        return (
            "blockExoticSubdeps default did not reject transitive URL subdep "
            f"(exit={res.returncode}): {output.strip()[:240]}"
        )
    return None


def check_ignore_scripts(pnpm: str, root: Path, env: dict[str, str]) -> str | None:
    proj = root / "scripts"
    proj.mkdir()
    sentinel = proj / "postinstall-ran"
    (proj / "package.json").write_text(
        json.dumps(
            {
                "name": "probe-scripts",
                "version": "1.0.0",
                "scripts": {"postinstall": "touch postinstall-ran"},
            }
        ),
        encoding="utf-8",
    )
    res = subprocess.run(
        [pnpm, "install", "--offline", "--store-dir", str(root / "store")],
        cwd=proj,
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    if sentinel.exists():
        return "ignoreScripts failed: root postinstall script executed during pnpm install"
    if res.returncode != 0:
        output = (res.stdout + res.stderr).strip()[:240]
        return f"ignoreScripts probe install failed unexpectedly (exit={res.returncode}): {output}"
    return None


def _build_probe_tarball() -> tuple[bytes, str]:
    """Build a valid fresh-probe@1.0.0 tarball and its matching SHA-512 SRI."""
    buf = io.BytesIO()
    pkg = json.dumps({"name": "fresh-probe", "version": "1.0.0"}).encode("utf-8")
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        info = tarfile.TarInfo("package/package.json")
        info.size = len(pkg)
        tf.addfile(info, io.BytesIO(pkg))
    raw = buf.getvalue()
    sri = "sha512-" + base64.b64encode(hashlib.sha512(raw).digest()).decode("ascii")
    return raw, sri


@dataclass
class _RegistryState:
    port: int = 0


def check_release_age(pnpm: str, root: Path, env: dict[str, str]) -> str | None:
    published = (datetime.now(UTC) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    tarball_bytes, tarball_sri = _build_probe_tarball()
    state = _RegistryState()

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/fresh-probe-1.0.0.tgz":
                self.send_response(200)
                self.send_header("Content-Type", "application/gzip")
                self.send_header("Content-Length", str(len(tarball_bytes)))
                self.end_headers()
                self.wfile.write(tarball_bytes)
                return
            if self.path != "/fresh-probe":
                self.send_response(404)
                self.end_headers()
                return
            packument = {
                "name": "fresh-probe",
                "dist-tags": {"latest": "1.0.0"},
                "time": {"created": published, "modified": published, "1.0.0": published},
                "versions": {
                    "1.0.0": {
                        "name": "fresh-probe",
                        "version": "1.0.0",
                        "dist": {
                            "tarball": f"http://127.0.0.1:{state.port}/fresh-probe-1.0.0.tgz",
                            "integrity": tarball_sri,
                        },
                    }
                },
            }
            payload = json.dumps(packument).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        @override
        def log_message(self, format: str, *args: object) -> None:
            _ = (format, args)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    state.port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        proj = root / "age"
        proj.mkdir()
        (proj / "package.json").write_text(
            json.dumps(
                {
                    "name": "probe-age",
                    "version": "1.0.0",
                    "dependencies": {"fresh-probe": "1.0.0"},
                }
            ),
            encoding="utf-8",
        )
        res = subprocess.run(
            [
                pnpm,
                "install",
                "--registry",
                f"http://127.0.0.1:{state.port}",
                "--store-dir",
                str(root / "store"),
            ],
            cwd=proj,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=False,
        )
    finally:
        server.shutdown()
        server.server_close()

    output = res.stdout + res.stderr
    # pnpm 12's PrefetchingResolver spawns a detached tarball download before
    # enforce_resolution_policies() rejects minimumReleaseAge violations, so
    # serving a real tarball and asserting rejection plus absent outputs avoids
    # racing that background fetch while still proving the install was blocked.
    installed = (proj / "node_modules").exists() or (proj / "pnpm-lock.yaml").exists()
    if (
        res.returncode == 0
        or installed
        or "ERR_PNPM_NO_MATURE_MATCHING_VERSION" not in output
        or "minimumReleaseAge" not in output
    ):
        return (
            "minimumReleaseAge failed to reject a 1-hour-old package "
            f"(exit={res.returncode}, installed={installed}): "
            f"{output.strip()[:240]}"
        )
    return None


def verify_contract(config_path: Path | None = None, pnpm: str | None = None) -> list[str]:
    path = _resolve_config(config_path)
    try:
        config_text = path.read_text(encoding="utf-8")
    except OSError as exc:
        return [f"{path}: cannot read pnpm config ({exc})"]

    try:
        binary = pnpm if pnpm is not None else resolve_pnpm_binary()
    except FileNotFoundError as exc:
        return [str(exc)]

    errors: list[str] = []
    with tempfile.TemporaryDirectory(prefix="pnpm-policy-contract-") as tmp:
        root = Path(tmp)
        env = _sandbox_env(root, config_text)
        for check in (check_exotic_subdeps, check_ignore_scripts, check_release_age):
            err = check(binary, root, env)
            if err is not None:
                errors.append(err)
    return errors


def main() -> int:
    errors = verify_contract()
    if errors:
        print("pnpm-policy-contract: runtime enforcement failed:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
