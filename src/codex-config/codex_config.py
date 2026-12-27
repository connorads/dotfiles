"""Overlay portable Codex defaults from base.toml onto ~/.codex/config.toml.

Preserves every machine-local section Codex CLI and Codex Desktop mutate in
~/.codex/config.toml (projects, hooks state, desktop preferences, account flags,
marketplaces, MCP servers, local model selection) while keeping portable
settings synced from ~/.config/codex/base.toml.
"""

from __future__ import annotations

import argparse
import copy
import datetime
import math
import os
import re
import sys
import tempfile
import tomllib
from pathlib import Path
from typing import cast

type TomlTable = dict[str, object]

DEFAULT_BASE_PATH = Path.home() / ".config/codex/base.toml"
DEFAULT_TARGET_PATH = Path.home() / ".codex/config.toml"

# Seeded only when absent so local /model picker choices survive activation.
SEED_ONLY_KEYS: frozenset[str] = frozenset(
    {
        "model",
        "model_reasoning_effort",
        "plan_mode_reasoning_effort",
    }
)

_BARE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_HEADER_COMMENT = "# Portable defaults overlaid from ~/.config/codex/base.toml.\n"


def _is_table_list(value: object) -> bool:
    return (
        isinstance(value, list) and len(value) > 0 and all(isinstance(item, dict) for item in value)
    )


def _merge_skills_config(existing: list[object], base: list[object]) -> list[object]:
    merged: list[object] = copy.deepcopy(existing)
    index_by_name: dict[str, int] = {}
    for idx, entry in enumerate(merged):
        if isinstance(entry, dict):
            name = entry.get("name")
            if isinstance(name, str):
                index_by_name[name] = idx

    for base_entry in base:
        if not isinstance(base_entry, dict):
            merged.append(copy.deepcopy(base_entry))
            continue
        name = base_entry.get("name")
        if isinstance(name, str) and name in index_by_name:
            target = cast(TomlTable, merged[index_by_name[name]])
            merged[index_by_name[name]] = merge_tables(
                target, cast(TomlTable, base_entry), ("skills", "config")
            )
        else:
            merged.append(copy.deepcopy(base_entry))
            if isinstance(name, str):
                index_by_name[name] = len(merged) - 1
    return merged


def merge_tables(
    existing: TomlTable,
    base: TomlTable,
    path: tuple[str, ...] = (),
) -> TomlTable:
    """Overlay portable base settings onto an existing Codex config table."""
    result: TomlTable = copy.deepcopy(existing)
    for key, base_val in base.items():
        if not path and key in SEED_ONLY_KEYS and key in result:
            continue
        cur_val = result.get(key)
        if (
            path == ("skills",)
            and key == "config"
            and isinstance(cur_val, list)
            and isinstance(base_val, list)
        ):
            result[key] = _merge_skills_config(cur_val, base_val)
        elif isinstance(cur_val, dict) and isinstance(base_val, dict):
            result[key] = merge_tables(
                cast(TomlTable, cur_val),
                cast(TomlTable, base_val),
                (*path, key),
            )
        else:
            result[key] = copy.deepcopy(base_val)
    return result


def _format_key(key: str) -> str:
    if _BARE_KEY_RE.fullmatch(key):
        return key
    return _format_str(key)


def _format_str(value: str) -> str:
    out = ['"']
    for ch in value:
        code = ord(ch)
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\b":
            out.append("\\b")
        elif ch == "\f":
            out.append("\\f")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif code < 0x20 or code == 0x7F:
            out.append(f"\\u{code:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _format_inline(value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if math.isnan(value):
            return "nan"
        if math.isinf(value):
            return "inf" if value > 0 else "-inf"
        return repr(value)
    if isinstance(value, str):
        return _format_str(value)
    if isinstance(value, datetime.datetime | datetime.date | datetime.time):
        return value.isoformat()
    if isinstance(value, list):
        inner = ", ".join(_format_inline(item) for item in value)
        return f"[{inner}]"
    if isinstance(value, dict):
        table = cast(TomlTable, value)
        parts = [f"{_format_key(k)} = {_format_inline(v)}" for k, v in table.items()]
        return "{ " + ", ".join(parts) + " }" if parts else "{}"
    msg = f"Unsupported TOML value type: {type(value).__name__}"
    raise TypeError(msg)


def _emit_table(table: TomlTable, path: tuple[str, ...], blocks: list[str]) -> None:
    scalars: list[tuple[str, object]] = []
    children: list[tuple[str, object]] = []
    for key, val in table.items():
        if isinstance(val, dict) or _is_table_list(val):
            children.append((key, val))
        else:
            scalars.append((key, val))

    lines: list[str] = []
    if path and (scalars or not children):
        header = ".".join(_format_key(part) for part in path)
        lines.append(f"[{header}]")
    for key, val in scalars:
        lines.append(f"{_format_key(key)} = {_format_inline(val)}")
    if lines:
        blocks.append("\n".join(lines))

    for key, val in children:
        child_path = (*path, key)
        if isinstance(val, dict):
            _emit_table(cast(TomlTable, val), child_path, blocks)
        elif isinstance(val, list):
            header = ".".join(_format_key(part) for part in child_path)
            for item in val:
                item_table = cast(TomlTable, item)
                entry_lines = [f"[[{header}]]"]
                for item_key, item_val in item_table.items():
                    entry_lines.append(f"{_format_key(item_key)} = {_format_inline(item_val)}")
                blocks.append("\n".join(entry_lines))


def dump_toml(table: TomlTable) -> str:
    """Serialise a TOML mapping back to valid TOML text."""
    blocks: list[str] = []
    _emit_table(table, (), blocks)
    body = "\n\n".join(blocks)
    if not body:
        return _HEADER_COMMENT
    return f"{_HEADER_COMMENT}\n{body}\n"


def apply_config(base_path: Path, target_path: Path, *, check: bool = False) -> bool:
    """Apply base_path onto target_path. Returns True when target changed or needs update."""
    base = cast(TomlTable, tomllib.loads(base_path.read_text(encoding="utf-8")))
    existed = target_path.exists()
    existing: TomlTable = (
        cast(TomlTable, tomllib.loads(target_path.read_text(encoding="utf-8"))) if existed else {}
    )
    merged = merge_tables(existing, base)
    if existed and existing == merged:
        return False
    if check:
        return True

    rendered = dump_toml(merged)
    if tomllib.loads(rendered) != merged:
        msg = "Rendered TOML failed round-trip verification"
        raise RuntimeError(msg)

    target_path.parent.mkdir(parents=True, exist_ok=True)
    mode = target_path.stat().st_mode if existed else 0o600
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        dir=target_path.parent,
        prefix=".config.toml.",
        delete=False,
    ) as tmp:
        tmp_path = Path(tmp.name)
        try:
            tmp.write(rendered)
            tmp.flush()
            os.chmod(tmp_path, mode)
            os.replace(tmp_path, target_path)
        finally:
            tmp_path.unlink(missing_ok=True)
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="codex-config-apply",
        description="Overlay portable Codex defaults from base.toml onto ~/.codex/config.toml.",
    )
    parser.add_argument(
        "--base",
        type=Path,
        default=DEFAULT_BASE_PATH,
        help="Path to the portable base TOML file.",
    )
    parser.add_argument(
        "--target",
        type=Path,
        default=DEFAULT_TARGET_PATH,
        help="Path to the target Codex config.toml file.",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Exit 1 if target needs updates without writing.",
    )
    args = parser.parse_args(argv)
    base_path = cast(Path, args.base)
    target_path = cast(Path, args.target)
    check = cast(bool, args.check)

    if not base_path.is_file():
        print(f"codex-config-apply: base file missing: {base_path}", file=sys.stderr)
        return 1

    changed = apply_config(base_path, target_path, check=check)
    if check and changed:
        print(f"codex-config-apply: {target_path} needs updates from {base_path}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
