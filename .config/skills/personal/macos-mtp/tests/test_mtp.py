"""Unit tests for macos-mtp scripts/mtp.py using an in-memory fake MTP driver."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import SimpleNamespace
from typing import BinaryIO

import pytest

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "scripts" / "mtp.py"
SPEC = importlib.util.spec_from_file_location("macos_mtp_script", SCRIPT_PATH)
assert SPEC is not None
assert SPEC.loader is not None
mtp = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mtp)


class FakeNode:
    def __init__(self, name: str, *, is_folder: bool, data: bytes = b"") -> None:
        self.name = name
        self.is_folder = is_folder
        self.folders: list[FakeNode] = []
        self.files: list[FakeNode] = []
        self.data = data
        self.parent: FakeNode | None = None

    @property
    def size(self) -> int:
        return len(self.data)

    def folder_named(self, name: str) -> FakeNode | None:
        return next((f for f in self.folders if f.name == name), None)

    def file_named(self, name: str) -> FakeNode | None:
        return next((f for f in self.files if f.name == name), None)

    def add_folder(self, name: str) -> FakeNode:
        child = FakeNode(name, is_folder=True)
        child.parent = self
        self.folders.append(child)
        return child

    def put_file(self, name: str, data: bytes) -> FakeNode:
        existing = self.file_named(name)
        if existing is not None:
            existing.data = data
            return existing
        child = FakeNode(name, is_folder=False, data=data)
        child.parent = self
        self.files.append(child)
        return child


class FakeDriver:
    def __init__(self, devices: list[SimpleNamespace] | None = None) -> None:
        self._devices = (
            devices
            if devices is not None
            else [
                SimpleNamespace(
                    manufacturer="ExampleCorp",
                    product="Reader G090AA0000000001",
                    serial="G090AA0000000001",
                    vendor_id=0x1949,
                    product_id=0x9981,
                )
            ]
        )
        self.root = FakeNode("Internal Storage", is_folder=True)
        self.filesystem_cache = SimpleNamespace(entries={1: self.root})
        self.ejected = False
        self.shut_down = False

    def startup(self) -> None:
        pass

    def detect_managed_devices(self, devs: object) -> object:
        return self._devices[0] if self._devices else None

    def open(self, dev: object, library_uuid: str | None) -> None:
        print("MTP: Loading filesystem metadata...")

    def free_space(self) -> list[int]:
        return [8 * 1024 * 1024 * 1024]

    def total_space(self) -> list[int]:
        return [16 * 1024 * 1024 * 1024]

    def create_folder(self, parent: FakeNode, name: str) -> FakeNode:
        return parent.add_folder(name)

    def put_file(
        self,
        parent: FakeNode,
        name: str,
        stream: BinaryIO,
        size: int,
        cb: object,
        replace: bool,
    ) -> FakeNode:
        data = stream.read()
        assert len(data) == size
        return parent.put_file(name, data)

    def get_mtp_file(self, node: FakeNode, stream: BinaryIO) -> None:
        stream.write(node.data)

    def delete_file_or_folder(self, node: FakeNode) -> None:
        assert node.parent is not None
        if node.is_folder:
            node.parent.folders.remove(node)
        else:
            node.parent.files.remove(node)

    def eject(self) -> None:
        self.ejected = True

    def shutdown(self) -> None:
        self.shut_down = True


class FakeScanner:
    def __init__(self) -> None:
        self.devices: list[object] = []

    def scan(self) -> None:
        pass


def _run(driver: FakeDriver, argv: list[str]) -> dict[str, object]:
    args = mtp.build_parser().parse_args(argv)
    return mtp.run_command(args, driver_factory=lambda: (FakeScanner(), driver))


def test_info_and_clean_eject() -> None:
    driver = FakeDriver()
    res = _run(driver, ["info"])
    assert res["ok"] is True
    assert res["device"]["serial"] == "G090AA0000000001"  # type: ignore[index]
    assert res["storages"][0]["free_mb"] == 8192.0  # type: ignore[index]
    assert driver.ejected is True
    assert driver.shut_down is True


def test_no_device_returns_actionable_error() -> None:
    driver = FakeDriver(devices=[])
    res = _run(driver, ["info"])
    assert res["ok"] is False
    assert res["error"] == "no_device"
    assert driver.shut_down is True


def test_put_directory_excludes_junk_and_ls_lists_it(tmp_path: Path) -> None:
    src = tmp_path / "plugin"
    (src / "sub").mkdir(parents=True)
    (src / "main.lua").write_text("return true\n")
    (src / "sub" / "en.lua").write_text("return {}\n")
    (src / ".DS_Store").write_bytes(b"junk")
    (src / "README.md").write_text("skip me\n")

    driver = FakeDriver()
    res = _run(
        driver,
        ["put", str(src), "/koreader/plugins/demo.koplugin", "--exclude", "README.md"],
    )
    assert res["ok"] is True
    assert res["file_count"] == 2
    assert {f["name"] for f in res["files"]} == {"main.lua", "en.lua"}  # type: ignore[union-attr]

    ls_res = _run(driver, ["ls", "/koreader/plugins/demo.koplugin"])
    assert ls_res["ok"] is True
    assert ls_res["folders"] == ["sub"]
    assert [f["name"] for f in ls_res["files"]] == ["main.lua"]  # type: ignore[union-attr]


def test_get_respects_force_and_downloads_content(tmp_path: Path) -> None:
    driver = FakeDriver()
    books = driver.root.add_folder("books")
    books.put_file("sample.epub", b"EPUBDATA")

    dest = tmp_path / "sample.epub"
    res1 = _run(driver, ["get", "/books/sample.epub", str(dest)])
    assert res1["ok"] is True
    assert dest.read_bytes() == b"EPUBDATA"

    res2 = _run(driver, ["get", "/books/sample.epub", str(dest)])
    assert res2["ok"] is False
    assert res2["error"] == "FileExistsError"

    res3 = _run(driver, ["get", "/books/sample.epub", str(dest), "--force"])
    assert res3["ok"] is True


def test_rm_requires_yes_and_blocks_root() -> None:
    driver = FakeDriver()
    driver.root.put_file("update.bin", b"123")

    res1 = _run(driver, ["rm", "/update.bin"])
    assert res1["ok"] is False
    assert res1["error"] == "confirmation_required"

    res2 = _run(driver, ["rm", "/", "--yes"])
    assert res2["ok"] is False
    assert res2["error"] == "invalid_path"

    res3 = _run(driver, ["rm", "/update.bin", "--yes"])
    assert res3["ok"] is True
    assert driver.root.file_named("update.bin") is None


def test_prefs_proxy_overrides_only_blacklist() -> None:
    real = {"blacklist": ["G090AA0000000001"], "ignored_folders": {"a": ["x"]}}
    proxy = mtp._make_prefs_proxy(real)
    assert proxy["blacklist"] == []
    assert proxy.get("blacklist") == []
    assert proxy["ignored_folders"] == {"a": ["x"]}
    proxy["blacklist"] = ["NEW"]
    assert real["blacklist"] == ["G090AA0000000001"]


def test_parent_traversal_rejected() -> None:
    with pytest.raises(ValueError, match="Parent traversal"):
        mtp._split_remote_path("/books/../secret")
