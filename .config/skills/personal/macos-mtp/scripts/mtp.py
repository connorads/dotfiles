#!/usr/bin/env python3
"""Atomic CLI for macOS MTP file operations backed by Calibre's libmtp driver."""

from __future__ import annotations

import argparse
import contextlib
import fnmatch
import io
import json
import os
import shutil
import sys
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import BinaryIO, Protocol

DEFAULT_EXCLUDES = (".DS_Store", "__pycache__", ".git", "*.pyc")
CALIBRE_APP_DEBUG = "/Applications/calibre.app/Contents/MacOS/calibre-debug"

type JsonValue = str | int | float | bool | list[JsonValue] | dict[str, JsonValue] | None


class PrefsLike(Protocol):
    def __getitem__(self, key: str) -> object: ...
    def get(self, key: str, default: object = None) -> object: ...
    def __contains__(self, key: str) -> bool: ...


class MTPNode(Protocol):
    name: str
    is_folder: bool
    folders: Sequence[MTPNode]
    files: Sequence[MTPNode]

    def folder_named(self, name: str) -> MTPNode | None: ...
    def file_named(self, name: str) -> MTPNode | None: ...


class FilesystemCacheLike(Protocol):
    entries: dict[int, MTPNode] | Sequence[MTPNode]


class MTPScanner(Protocol):
    devices: object

    def scan(self) -> None: ...


class MTPDriver(Protocol):
    filesystem_cache: FilesystemCacheLike

    def startup(self) -> None: ...
    def detect_managed_devices(self, devices: object) -> object: ...
    def open(self, device: object, library_uuid: str | None) -> None: ...
    def free_space(self) -> Sequence[int]: ...
    def total_space(self) -> Sequence[int]: ...
    def create_folder(self, parent: MTPNode, name: str) -> MTPNode: ...
    def put_file(
        self,
        parent: MTPNode,
        name: str,
        stream: BinaryIO,
        size: int,
        callback: object,
        replace: bool,
    ) -> MTPNode: ...
    def get_mtp_file(self, node: MTPNode, stream: BinaryIO) -> None: ...
    def delete_file_or_folder(self, node: MTPNode) -> None: ...
    def eject(self) -> None: ...
    def shutdown(self) -> None: ...


def _emit(payload: dict[str, JsonValue], exit_code: int = 0) -> None:
    print(json.dumps(payload, indent=2, sort_keys=True))
    raise SystemExit(exit_code)


def _find_calibre_debug() -> str | None:
    found = shutil.which("calibre-debug")
    if found:
        return found
    if os.path.isfile(CALIBRE_APP_DEBUG) and os.access(CALIBRE_APP_DEBUG, os.X_OK):
        return CALIBRE_APP_DEBUG
    return None


def _ensure_calibre_runtime() -> None:
    try:
        import calibre.devices.mtp.driver  # noqa: F401

        return
    except ImportError:
        pass

    calibre_debug = _find_calibre_debug()
    if not calibre_debug:
        _emit(
            {
                "ok": False,
                "error": "missing_calibre_debug",
                "message": (
                    "calibre-debug not found on PATH or at "
                    f"{CALIBRE_APP_DEBUG}. Install Calibre or libmtp first."
                ),
            },
            exit_code=2,
        )

    assert calibre_debug is not None
    os.execv(
        calibre_debug,
        [calibre_debug, "-e", os.path.abspath(__file__), "--", *sys.argv[1:]],
    )


def _split_remote_path(remote_path: str) -> list[str]:
    cleaned = remote_path.strip().strip("/")
    if not cleaned:
        return []
    parts = [part for part in cleaned.split("/") if part and part != "."]
    if any(part == ".." for part in parts):
        raise ValueError(f"Parent traversal '..' is not allowed: {remote_path}")
    return parts


class _PrefsProxy:
    def __init__(self, real_prefs: PrefsLike) -> None:
        self._real = real_prefs

    def __getitem__(self, key: str) -> object:
        return [] if key == "blacklist" else self._real[key]

    def get(self, key: str, default: object = None) -> object:
        return [] if key == "blacklist" else self._real.get(key, default)

    def __setitem__(self, key: str, value: object) -> None:
        # Keep the user's Calibre preferences untouched.
        return None

    def __contains__(self, key: str) -> bool:
        return key in self._real

    def __getattr__(self, name: str) -> object:
        return getattr(self._real, name)


def _make_prefs_proxy(real_prefs: PrefsLike) -> _PrefsProxy:
    return _PrefsProxy(real_prefs)


def _create_calibre_driver() -> tuple[MTPScanner, MTPDriver]:
    from calibre.devices.mtp.driver import MTP_DEVICE
    from calibre.devices.scanner import DeviceScanner

    class _NoBlacklistMTP(MTP_DEVICE):
        @property
        def prefs(self) -> _PrefsProxy:
            return _make_prefs_proxy(super().prefs)

    scanner: MTPScanner = DeviceScanner()
    driver = _NoBlacklistMTP(None)
    driver.blacklisted_devices = set()
    return scanner, driver


def _get_storages(driver: MTPDriver) -> list[MTPNode]:
    entries = driver.filesystem_cache.entries
    if isinstance(entries, dict):
        return list(entries.values())
    return list(entries)


def _select_device(devices: object, serial_prefix: str | None) -> object | None:
    if devices is None:
        return None
    dev_list = list(devices) if isinstance(devices, (list, tuple)) else [devices]
    if not dev_list:
        return None
    if not serial_prefix:
        return dev_list[0]
    prefix = serial_prefix.upper()
    for dev in dev_list:
        serial = str(getattr(dev, "serial", "") or "").upper()
        if serial.startswith(prefix):
            return dev
    return None


def _ensure_remote_dir(driver: MTPDriver, root: MTPNode, parts: list[str]) -> MTPNode:
    current = root
    for part in parts:
        existing = current.folder_named(part)
        if existing is None:
            existing = driver.create_folder(current, part)
        current = existing
    return current


def _resolve_remote_node(root: MTPNode, parts: list[str]) -> MTPNode | None:
    if not parts:
        return root
    current = root
    for idx, part in enumerate(parts):
        folder = current.folder_named(part)
        if folder is not None:
            current = folder
            continue
        if idx == len(parts) - 1:
            return current.file_named(part)
        return None
    return current


def _is_excluded(name: str, excludes: tuple[str, ...]) -> bool:
    return any(fnmatch.fnmatch(name, pat) for pat in excludes)


def _upload_tree(
    driver: MTPDriver,
    local_dir: Path,
    remote_parent: MTPNode,
    excludes: tuple[str, ...],
    uploaded: list[dict[str, JsonValue]],
) -> int:
    total_bytes = 0
    for entry in sorted(local_dir.iterdir(), key=lambda p: p.name):
        if _is_excluded(entry.name, excludes):
            continue
        if entry.is_dir():
            sub = _ensure_remote_dir(driver, remote_parent, [entry.name])
            total_bytes += _upload_tree(driver, entry, sub, excludes, uploaded)
        elif entry.is_file():
            size = entry.stat().st_size
            with entry.open("rb") as fh:
                driver.put_file(remote_parent, entry.name, fh, size, None, True)
            total_bytes += size
            uploaded.append({"name": entry.name, "bytes": size})
    return total_bytes


def _download_node(
    driver: MTPDriver,
    node: MTPNode,
    local_target: Path,
    force: bool,
    downloaded: list[dict[str, JsonValue]],
) -> int:
    if getattr(node, "is_folder", False):
        local_target.mkdir(parents=True, exist_ok=True)
        total = 0
        for folder in sorted(getattr(node, "folders", []), key=lambda f: f.name):
            total += _download_node(driver, folder, local_target / folder.name, force, downloaded)
        for file_obj in sorted(getattr(node, "files", []), key=lambda f: f.name):
            total += _download_node(
                driver, file_obj, local_target / file_obj.name, force, downloaded
            )
        return total

    if local_target.exists() and not force:
        raise FileExistsError(
            f"Local target already exists (pass --force to overwrite): {local_target}"
        )
    local_target.parent.mkdir(parents=True, exist_ok=True)
    with local_target.open("wb") as fh:
        driver.get_mtp_file(node, fh)
    size = local_target.stat().st_size
    downloaded.append({"path": str(local_target), "bytes": size})
    return size


def _str_or_none(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _int_or_none(value: object) -> int | None:
    return value if isinstance(value, int) else None


def run_command(
    args: argparse.Namespace,
    driver_factory: Callable[[], tuple[MTPScanner, MTPDriver]] = _create_calibre_driver,
) -> dict[str, JsonValue]:
    scanner, driver = driver_factory()
    noise = io.StringIO()
    opened = False
    try:
        with contextlib.redirect_stdout(noise), contextlib.redirect_stderr(noise):
            scanner.scan()
            driver.startup()
            detected = driver.detect_managed_devices(scanner.devices)
            dev = _select_device(detected, args.serial)
            if dev is None:
                return {
                    "ok": False,
                    "error": "no_device",
                    "message": (
                        "No matching MTP device found. Check `ioreg -p IOUSB -w0`, "
                        "wake/unlock the device, and replug if a hub dropped it."
                    ),
                }
            driver.open(dev, None)
            opened = True
            storages = _get_storages(driver)

        if args.storage < 0 or args.storage >= len(storages):
            return {
                "ok": False,
                "error": "invalid_storage",
                "message": f"Storage index {args.storage} out of range (found {len(storages)}).",
            }
        storage = storages[args.storage]

        if args.cmd == "info":
            free_list = [round(x / (1024 * 1024), 1) for x in driver.free_space()]
            total_list = [round(x / (1024 * 1024), 1) for x in driver.total_space()]
            storage_entries: list[JsonValue] = [
                {
                    "index": i,
                    "name": getattr(st, "name", f"storage-{i}"),
                    "free_mb": free_list[i] if i < len(free_list) else None,
                    "total_mb": total_list[i] if i < len(total_list) else None,
                }
                for i, st in enumerate(storages)
            ]
            return {
                "ok": True,
                "device": {
                    "manufacturer": _str_or_none(getattr(dev, "manufacturer", None)),
                    "product": _str_or_none(getattr(dev, "product", None)),
                    "serial": _str_or_none(getattr(dev, "serial", None)),
                    "vendor_id": _int_or_none(getattr(dev, "vendor_id", None)),
                    "product_id": _int_or_none(getattr(dev, "product_id", None)),
                },
                "storages": storage_entries,
            }

        if args.cmd == "ls":
            parts = _split_remote_path(args.remote_path)
            node = _resolve_remote_node(storage, parts)
            if node is None:
                return {
                    "ok": False,
                    "error": "not_found",
                    "path": "/" + "/".join(parts),
                }
            if not getattr(node, "is_folder", True):
                return {
                    "ok": True,
                    "path": "/" + "/".join(parts),
                    "type": "file",
                    "bytes": _int_or_none(getattr(node, "size", None)),
                }
            folders: list[JsonValue] = sorted(c.name for c in getattr(node, "folders", []))
            files: list[JsonValue] = [
                {"name": c.name, "bytes": _int_or_none(getattr(c, "size", None))}
                for c in sorted(getattr(node, "files", []), key=lambda x: x.name)
            ]
            limit = max(1, args.limit)
            truncated = len(folders) + len(files) > limit
            shown_folders = folders[:limit]
            rem = max(0, limit - len(shown_folders))
            shown_files = files[:rem]
            return {
                "ok": True,
                "path": "/" + "/".join(parts),
                "folders": shown_folders,
                "files": shown_files,
                "total_folders": len(folders),
                "total_files": len(files),
                "truncated": truncated,
            }

        if args.cmd == "mkdir":
            parts = _split_remote_path(args.remote_path)
            if not parts:
                return {
                    "ok": False,
                    "error": "invalid_path",
                    "message": "Provide a non-root directory path.",
                }
            _ensure_remote_dir(driver, storage, parts)
            return {"ok": True, "created": "/" + "/".join(parts)}

        if args.cmd == "put":
            local_path = Path(args.local_path).expanduser().resolve()
            if not local_path.exists():
                return {
                    "ok": False,
                    "error": "local_not_found",
                    "message": f"Local path does not exist: {local_path}",
                }
            parts = _split_remote_path(args.remote_path)
            excludes = DEFAULT_EXCLUDES + tuple(args.exclude or ())
            uploaded: list[dict[str, JsonValue]] = []
            if local_path.is_dir():
                target_dir = _ensure_remote_dir(driver, storage, parts)
                total_bytes = _upload_tree(driver, local_path, target_dir, excludes, uploaded)
                remote_dest = "/" + "/".join(parts)
            else:
                if not parts:
                    parent = storage
                    filename = local_path.name
                    remote_dest = "/" + filename
                else:
                    existing_dir = _resolve_remote_node(storage, parts)
                    if existing_dir is not None and getattr(existing_dir, "is_folder", False):
                        parent = existing_dir
                        filename = local_path.name
                        remote_dest = "/" + "/".join([*parts, filename])
                    else:
                        parent = _ensure_remote_dir(driver, storage, parts[:-1])
                        filename = parts[-1]
                        remote_dest = "/" + "/".join(parts)
                total_bytes = local_path.stat().st_size
                with local_path.open("rb") as fh:
                    driver.put_file(parent, filename, fh, total_bytes, None, True)
                uploaded.append({"name": filename, "bytes": total_bytes})

            uploaded_view: list[JsonValue] = list(uploaded[:50])
            return {
                "ok": True,
                "remote_path": remote_dest,
                "file_count": len(uploaded),
                "total_bytes": total_bytes,
                "files": uploaded_view,
                "truncated": len(uploaded) > 50,
            }

        if args.cmd == "get":
            parts = _split_remote_path(args.remote_path)
            node = _resolve_remote_node(storage, parts)
            if node is None:
                return {"ok": False, "error": "not_found", "path": "/" + "/".join(parts)}
            local_target = Path(args.local_path).expanduser().resolve()
            if local_target.is_dir() and not getattr(node, "is_folder", False):
                local_target = local_target / node.name
            downloaded: list[dict[str, JsonValue]] = []
            total_bytes = _download_node(driver, node, local_target, args.force, downloaded)
            downloaded_view: list[JsonValue] = list(downloaded[:50])
            return {
                "ok": True,
                "local_path": str(local_target),
                "file_count": len(downloaded),
                "total_bytes": total_bytes,
                "files": downloaded_view,
                "truncated": len(downloaded) > 50,
            }

        if args.cmd == "rm":
            if not args.yes:
                return {
                    "ok": False,
                    "error": "confirmation_required",
                    "message": "Pass --yes to confirm deleting a remote MTP file or folder.",
                }
            parts = _split_remote_path(args.remote_path)
            if not parts:
                return {
                    "ok": False,
                    "error": "invalid_path",
                    "message": "Refusing to delete storage root.",
                }
            node = _resolve_remote_node(storage, parts)
            if node is None:
                return {"ok": False, "error": "not_found", "path": "/" + "/".join(parts)}
            driver.delete_file_or_folder(node)
            return {"ok": True, "deleted": "/" + "/".join(parts)}

        return {"ok": False, "error": "unknown_command", "message": str(args.cmd)}
    except Exception as exc:
        driver_log: list[JsonValue] = list(noise.getvalue().splitlines()[-10:])
        return {
            "ok": False,
            "error": type(exc).__name__,
            "message": str(exc),
            "driver_log": driver_log,
        }
    finally:
        with contextlib.redirect_stdout(noise), contextlib.redirect_stderr(noise):
            if opened and not args.no_eject:
                with contextlib.suppress(Exception):
                    driver.eject()
            with contextlib.suppress(Exception):
                driver.shutdown()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mtp.py",
        description="Atomic macOS MTP file tool backed by Calibre's libmtp driver.",
    )
    parser.add_argument("--serial", help="Match device whose serial starts with PREFIX.")
    parser.add_argument("--storage", type=int, default=0, help="Storage index (default: 0).")
    parser.add_argument("--no-eject", action="store_true", help="Skip eject on exit.")

    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("info", help="Show connected MTP device and storage stats.")

    p_ls = sub.add_parser("ls", help="List files and folders at REMOTE_PATH.")
    p_ls.add_argument("remote_path", nargs="?", default="/")
    p_ls.add_argument("--limit", type=int, default=200)

    p_mkdir = sub.add_parser("mkdir", help="Create REMOTE_PATH and missing parents.")
    p_mkdir.add_argument("remote_path")

    p_put = sub.add_parser("put", help="Upload a local file or directory to REMOTE_PATH.")
    p_put.add_argument("local_path")
    p_put.add_argument("remote_path")
    p_put.add_argument("--exclude", action="append", default=[], help="Glob pattern to skip.")

    p_get = sub.add_parser("get", help="Download a remote file or directory to LOCAL_PATH.")
    p_get.add_argument("remote_path")
    p_get.add_argument("local_path")
    p_get.add_argument("--force", action="store_true", help="Overwrite existing local files.")

    p_rm = sub.add_parser("rm", help="Delete a remote file or folder.")
    p_rm.add_argument("remote_path")
    p_rm.add_argument("--yes", action="store_true", help="Confirm deletion.")
    return parser


def main(argv: list[str] | None = None) -> None:
    parser = build_parser()
    args = parser.parse_args(argv)
    _ensure_calibre_runtime()
    result = run_command(args)
    _emit(result, exit_code=0 if result.get("ok") else 1)


if __name__ == "__main__":
    main()
