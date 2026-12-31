"""Bump upstream binary pins in ~/.config/nix/packages/pins.json with a soak gate.

Reads declared release sources (GitHub Releases, Hex JSON manifests and Sparkle
appcasts), enforces the configured release-age quarantine (`minReleaseAgeDays`),
converts SHA-256 digests to Nix SRI hashes, and writes pins.json atomically.
"""

from __future__ import annotations

import argparse
import base64
import email.utils
import hashlib
import json
import os
import re
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal

DEFAULT_PINS_PATH = Path.home() / ".config/nix/packages/pins.json"
HTTP_TIMEOUT_SECONDS = 20
_HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_VERSION_RE = re.compile(r"^v?(\d+(?:\.\d+)*)$")
_PRERELEASE_VERSION_RE = re.compile(r"^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$")
_SPARKLE_NS = "http://www.andymatuschak.org/xml-namespaces/sparkle"

PrereleaseVersion = tuple[tuple[int, ...], int, tuple[tuple[int, int, str], ...]]

Status = Literal["updated", "held", "unchanged", "skipped"]
JsonObject = dict[str, object]
FetchJsonFn = Callable[[str], object]
FetchTextFn = Callable[[str], str]
HashAssetFn = Callable[[str], str]


@dataclass(frozen=True, slots=True)
class Outcome:
    """Result of evaluating one pinned package."""

    name: str
    status: Status
    detail: str
    updated: JsonObject | None = None


def hex_to_sri(digest: str) -> str:
    """Convert a 64-char SHA-256 hex digest (optionally prefixed) to Nix SRI."""
    raw = digest.strip()
    if ":" in raw:
        algo, _, value = raw.partition(":")
        if algo.lower() != "sha256":
            raise ValueError(f"unsupported digest algorithm: {algo}")
        raw = value
    if not _HEX64_RE.fullmatch(raw):
        raise ValueError(f"invalid SHA-256 hex digest: {digest!r}")
    encoded = base64.b64encode(bytes.fromhex(raw)).decode("ascii")
    return f"sha256-{encoded}"


def parse_version(raw: str) -> tuple[int, ...] | None:
    """Parse a clean dotted numeric version, stripping an optional leading 'v'."""
    match = _VERSION_RE.fullmatch(raw.strip())
    if not match:
        return None
    return tuple(int(part) for part in match.group(1).split("."))


def parse_prerelease_version(raw: str) -> PrereleaseVersion | None:
    """Parse a numeric version with optional SemVer 2.0.0 prerelease identifiers."""
    match = _PRERELEASE_VERSION_RE.fullmatch(raw.strip())
    if not match:
        return None
    core = tuple(int(part) for part in match.group(1).split("."))
    pre_raw = match.group(2)
    if pre_raw is None:
        return (core, 1, ())
    pre_parts = tuple(
        (0, int(part), "") if part.isdigit() else (1, 0, part) for part in pre_raw.split(".")
    )
    return (core, 0, pre_parts)


def strip_v(raw: str) -> str:
    """Strip a single leading 'v' from a version tag."""
    text = raw.strip()
    return text[1:] if text.startswith("v") else text


def parse_iso_utc(raw: str) -> datetime:
    """Parse an RFC 3339 timestamp with an explicit UTC or numeric offset."""
    dt = datetime.fromisoformat(raw.strip())
    if dt.tzinfo is None:
        raise ValueError(f"timestamp lacks timezone: {raw!r}")
    return dt.astimezone(UTC)


def parse_rfc2822_utc(raw: str) -> datetime:
    """Parse an RFC 2822 pubDate timestamp with an explicit timezone."""
    dt = email.utils.parsedate_to_datetime(raw.strip())
    if dt.tzinfo is None:
        raise ValueError(f"timestamp lacks timezone: {raw!r}")
    return dt.astimezone(UTC)


def _format_age_days(age: timedelta) -> str:
    return f"{age.total_seconds() / 86400:.1f}d"


def _require_str(mapping: JsonObject, key: str, context: str) -> str:
    value = mapping.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{context}: missing or non-string {key!r}")
    return value.strip()


def _require_obj(value: object, context: str) -> JsonObject:
    if not isinstance(value, dict):
        raise ValueError(f"{context}: expected JSON object")
    out: JsonObject = {}
    for k, v in value.items():
        if not isinstance(k, str):
            raise ValueError(f"{context}: non-string key")
        out[k] = v
    return out


def _resolve_https_url(base_url: str, candidate: str) -> str:
    resolved = urllib.parse.urljoin(base_url, candidate)
    parsed = urllib.parse.urlparse(resolved)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError(f"refusing non-HTTPS download URL: {resolved!r}")
    return resolved


def _clone_updated(
    entry: JsonObject,
    *,
    version: str,
    url: str,
    sri_hash: str,
    published_at: str,
) -> JsonObject:
    updated = dict(entry)
    updated["version"] = version
    updated["url"] = url
    updated["hash"] = sri_hash
    updated["publishedAt"] = published_at
    return updated


def evaluate_hex_manifest(
    name: str,
    entry: JsonObject,
    manifest: object,
    min_age_days: int,
    now: datetime,
) -> Outcome:
    """Evaluate a Hex desktop stable.json manifest against the current pin."""
    source = _require_obj(entry.get("source"), f"{name}.source")
    manifest_url = _require_str(source, "manifestUrl", f"{name}.source")
    target_key = _require_str(source, "target", f"{name}.source")
    allow_prerelease = source.get("allowPrerelease", False)
    if not isinstance(allow_prerelease, bool):
        raise ValueError(f"{name}.source: allowPrerelease must be a boolean")

    current_ver_str = _require_str(entry, "version", name)
    doc = _require_obj(manifest, f"{name} manifest")
    published_raw = _require_str(doc, "published_at", f"{name} manifest")
    published_at = parse_iso_utc(published_raw)

    release = _require_obj(doc.get("release"), f"{name} manifest.release")
    candidate_ver_str = strip_v(_require_str(release, "version", f"{name} manifest.release"))

    if allow_prerelease:
        current_pre = parse_prerelease_version(current_ver_str)
        if current_pre is None:
            raise ValueError(f"{name}: unparseable current version {current_ver_str!r}")
        candidate_pre = parse_prerelease_version(candidate_ver_str)
        if candidate_pre is None:
            return Outcome(name, "skipped", f"unparseable manifest version {candidate_ver_str!r}")
        is_up_to_date = candidate_pre <= current_pre
    else:
        current_ver = parse_version(current_ver_str)
        if current_ver is None:
            raise ValueError(f"{name}: unparseable current version {current_ver_str!r}")
        candidate_ver = parse_version(candidate_ver_str)
        if candidate_ver is None:
            return Outcome(name, "skipped", f"unparseable manifest version {candidate_ver_str!r}")
        is_up_to_date = candidate_ver <= current_ver

    if is_up_to_date:
        return Outcome(name, "unchanged", f"{current_ver_str} (up to date)")

    revoked_raw = release.get("revoked_versions")
    if isinstance(revoked_raw, list) and candidate_ver_str in revoked_raw:
        return Outcome(name, "held", f"{candidate_ver_str} is listed in revoked_versions")

    age = now - published_at
    if age < timedelta(days=min_age_days):
        return Outcome(
            name,
            "held",
            f"{candidate_ver_str} held by {min_age_days}d soak ({_format_age_days(age)} old)",
        )

    targets = _require_obj(release.get("targets"), f"{name} manifest.release.targets")
    target = _require_obj(targets.get(target_key), f"{name} target {target_key!r}")
    download_url = _resolve_https_url(
        manifest_url, _require_str(target, "url", f"{name} target {target_key!r}")
    )
    sri_hash = hex_to_sri(_require_str(target, "sha256", f"{name} target {target_key!r}"))

    updated = _clone_updated(
        entry,
        version=candidate_ver_str,
        url=download_url,
        sri_hash=sri_hash,
        published_at=published_raw,
    )
    return Outcome(
        name,
        "updated",
        f"{current_ver_str} -> {candidate_ver_str} ({_format_age_days(age)} old)",
        updated=updated,
    )


def _find_matching_asset(release: JsonObject, asset_name: str) -> JsonObject | None:
    assets_raw = release.get("assets")
    if not isinstance(assets_raw, list):
        return None
    for item in assets_raw:
        if not isinstance(item, dict):
            continue
        asset = _require_obj(item, "asset")
        if asset.get("name") == asset_name:
            return asset
    return None


def evaluate_github_releases(
    name: str,
    entry: JsonObject,
    releases: object,
    min_age_days: int,
    now: datetime,
    *,
    hash_asset: HashAssetFn,
) -> Outcome:
    """Select the newest strictly newer GitHub release that clears the soak window."""
    current_ver_str = _require_str(entry, "version", name)
    current_ver = parse_version(current_ver_str)
    if current_ver is None:
        raise ValueError(f"{name}: unparseable current version {current_ver_str!r}")

    source = _require_obj(entry.get("source"), f"{name}.source")
    asset_name = _require_str(source, "asset", f"{name}.source")

    if not isinstance(releases, list):
        raise ValueError(f"{name}: expected JSON array from GitHub releases API")

    min_age = timedelta(days=min_age_days)
    best_eligible: tuple[tuple[int, ...], str, str, timedelta, JsonObject] | None = None
    newest_held: tuple[tuple[int, ...], str, timedelta] | None = None

    for item in releases:
        if not isinstance(item, dict):
            continue
        rel = _require_obj(item, f"{name} release")
        if rel.get("draft") is True or rel.get("prerelease") is True:
            continue
        tag_raw = rel.get("tag_name")
        pub_raw = rel.get("published_at")
        if not isinstance(tag_raw, str) or not isinstance(pub_raw, str):
            continue
        ver_str = strip_v(tag_raw)
        ver = parse_version(ver_str)
        if ver is None or ver <= current_ver:
            continue
        asset = _find_matching_asset(rel, asset_name.replace("{version}", ver_str))
        if asset is None:
            continue

        published_at = parse_iso_utc(pub_raw)
        age = now - published_at
        if age < min_age:
            if newest_held is None or ver > newest_held[0]:
                newest_held = (ver, ver_str, age)
            continue
        if best_eligible is None or ver > best_eligible[0]:
            best_eligible = (ver, ver_str, pub_raw, age, asset)

    if best_eligible is None:
        if newest_held is not None:
            _, held_ver, held_age = newest_held
            return Outcome(
                name,
                "held",
                f"{held_ver} held by {min_age_days}d soak ({_format_age_days(held_age)} old)",
            )
        return Outcome(name, "unchanged", f"{current_ver_str} (up to date)")

    _, next_ver_str, next_pub_raw, next_age, asset = best_eligible
    download_url = _resolve_https_url(
        "https://github.com/", _require_str(asset, "browser_download_url", f"{name} asset")
    )
    digest_raw = asset.get("digest")
    if isinstance(digest_raw, str) and digest_raw.strip():
        sri_hash = hex_to_sri(digest_raw)
    else:
        sri_hash = hex_to_sri(hash_asset(download_url))

    updated = _clone_updated(
        entry,
        version=next_ver_str,
        url=download_url,
        sri_hash=sri_hash,
        published_at=next_pub_raw,
    )
    detail = f"{current_ver_str} -> {next_ver_str} ({_format_age_days(next_age)} old)"
    if newest_held is not None and newest_held[0] > best_eligible[0]:
        detail += f"; {newest_held[1]} held by {min_age_days}d soak ({_format_age_days(newest_held[2])} old)"
    return Outcome(name, "updated", detail, updated=updated)


def _child_text(parent: ET.Element, tag: str) -> str | None:
    child = parent.find(tag)
    if child is None or child.text is None:
        return None
    text = child.text.strip()
    return text or None


def _sparkle_field(item: ET.Element, enclosure: ET.Element, field: str) -> str | None:
    qualified = f"{{{_SPARKLE_NS}}}{field}"
    from_child = _child_text(item, qualified)
    if from_child is not None:
        return from_child
    from_attr = enclosure.attrib.get(qualified)
    if from_attr is None:
        return None
    text = from_attr.strip()
    return text or None


def _compose_sparkle_version(short_ver: str | None, build_ver: str | None) -> str | None:
    short = strip_v(short_ver) if short_ver else None
    build = strip_v(build_ver) if build_ver else None
    if short and build:
        if short == build or short.endswith(f".{build}"):
            return short
        return f"{short}.{build}"
    return short or build


def evaluate_sparkle_appcast(
    name: str,
    entry: JsonObject,
    appcast_xml: str,
    min_age_days: int,
    now: datetime,
    *,
    hash_asset: HashAssetFn,
) -> Outcome:
    """Select the newest strictly newer Sparkle appcast item past the soak window."""
    current_ver_str = _require_str(entry, "version", name)
    current_ver = parse_version(current_ver_str)
    if current_ver is None:
        raise ValueError(f"{name}: unparseable current version {current_ver_str!r}")

    source = _require_obj(entry.get("source"), f"{name}.source")
    feed_url = _require_str(source, "feedUrl", f"{name}.source")
    arch_raw = source.get("arch")
    required_arch = arch_raw.strip() if isinstance(arch_raw, str) and arch_raw.strip() else None

    try:
        root = ET.fromstring(appcast_xml)
    except ET.ParseError as exc:
        raise ValueError(f"{name}: invalid appcast XML: {exc}") from exc

    channel = root.find("channel")
    if channel is None:
        raise ValueError(f"{name}: appcast missing <channel>")

    min_age = timedelta(days=min_age_days)
    best_eligible: tuple[tuple[int, ...], str, str, timedelta, str] | None = None
    newest_held: tuple[tuple[int, ...], str, timedelta] | None = None

    for item in channel.findall("item"):
        enclosure = item.find("enclosure")
        if enclosure is None:
            continue
        raw_url = enclosure.attrib.get("url", "").strip()
        if not raw_url:
            continue

        if required_arch is not None:
            hw = _sparkle_field(item, enclosure, "hardwareRequirements")
            if hw is not None:
                tokens = [tok.strip() for tok in re.split(r"[\s,]+", hw) if tok.strip()]
                if required_arch not in tokens:
                    continue

        ver_str = _compose_sparkle_version(
            _sparkle_field(item, enclosure, "shortVersionString"),
            _sparkle_field(item, enclosure, "version"),
        )
        if ver_str is None:
            continue
        ver = parse_version(ver_str)
        if ver is None or ver <= current_ver:
            continue

        pub_raw = _child_text(item, "pubDate")
        if pub_raw is None:
            continue
        published_at = parse_rfc2822_utc(pub_raw)
        age = now - published_at
        if age < min_age:
            if newest_held is None or ver > newest_held[0]:
                newest_held = (ver, ver_str, age)
            continue

        pub_iso = published_at.strftime("%Y-%m-%dT%H:%M:%SZ")
        if best_eligible is None or ver > best_eligible[0]:
            best_eligible = (ver, ver_str, pub_iso, age, raw_url)

    if best_eligible is None:
        if newest_held is not None:
            _, held_ver, held_age = newest_held
            return Outcome(
                name,
                "held",
                f"{held_ver} held by {min_age_days}d soak ({_format_age_days(held_age)} old)",
            )
        return Outcome(name, "unchanged", f"{current_ver_str} (up to date)")

    _, next_ver_str, next_pub_iso, next_age, raw_url = best_eligible
    download_url = _resolve_https_url(feed_url, raw_url)
    sri_hash = hex_to_sri(hash_asset(download_url))

    updated = _clone_updated(
        entry,
        version=next_ver_str,
        url=download_url,
        sri_hash=sri_hash,
        published_at=next_pub_iso,
    )
    detail = f"{current_ver_str} -> {next_ver_str} ({_format_age_days(next_age)} old)"
    if newest_held is not None and newest_held[0] > best_eligible[0]:
        detail += f"; {newest_held[1]} held by {min_age_days}d soak ({_format_age_days(newest_held[2])} old)"
    return Outcome(name, "updated", detail, updated=updated)


def _github_headers() -> dict[str, str]:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "nix-pin-bump",
    }
    token = os.environ.get("MISE_GITHUB_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def fetch_text_http(url: str) -> str:
    """Fetch UTF-8 text over HTTPS, using GitHub token headers for api.github.com."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        raise ValueError(f"refusing non-HTTPS URL: {url!r}")
    headers = (
        _github_headers() if parsed.netloc == "api.github.com" else {"User-Agent": "nix-pin-bump"}
    )
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:
            return resp.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        if parsed.netloc == "api.github.com" and exc.code in (401, 403):
            status = "401 Unauthorized" if exc.code == 401 else "403 Forbidden"
            raise RuntimeError(f"HTTP status client error ({status}) for url ({url})") from exc
        raise RuntimeError(f"HTTP {exc.code} for {url}") from exc


def fetch_json_http(url: str) -> object:
    """Fetch JSON over HTTPS, using GitHub token headers for api.github.com."""
    return json.loads(fetch_text_http(url))


def hash_asset_http(url: str) -> str:
    """Stream an HTTPS asset and return its SHA-256 hex digest."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        raise ValueError(f"refusing non-HTTPS URL: {url!r}")
    req = urllib.request.Request(url, headers={"User-Agent": "nix-pin-bump"})
    hasher = hashlib.sha256()
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()


def _write_json_atomic(path: Path, data: JsonObject) -> None:
    payload = json.dumps(data, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        os.replace(tmp_path, path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def bump_pins(
    pins_path: Path,
    *,
    now: datetime | None = None,
    dry_run: bool = False,
    only: list[str] | None = None,
    fetch_json: FetchJsonFn = fetch_json_http,
    fetch_text: FetchTextFn = fetch_text_http,
    hash_asset: HashAssetFn = hash_asset_http,
) -> list[Outcome]:
    """Check every configured pin in pins_path and update eligible ones."""
    current_time = now or datetime.now(UTC)
    root = _require_obj(json.loads(pins_path.read_text(encoding="utf-8")), str(pins_path))
    min_age_raw = root.get("minReleaseAgeDays")
    if not isinstance(min_age_raw, int) or isinstance(min_age_raw, bool) or min_age_raw < 0:
        raise ValueError(f"{pins_path}: invalid minReleaseAgeDays {min_age_raw!r}")
    packages = _require_obj(root.get("packages"), f"{pins_path}.packages")

    selected = list(packages.keys())
    if only:
        unknown = [name for name in only if name not in packages]
        if unknown:
            raise ValueError(f"unknown package(s): {', '.join(unknown)}")
        selected = only

    outcomes: list[Outcome] = []
    changed = False

    for name in selected:
        entry = _require_obj(packages[name], f"packages.{name}")
        source = _require_obj(entry.get("source"), f"packages.{name}.source")
        kind = _require_str(source, "kind", f"packages.{name}.source")
        try:
            if kind == "hex-manifest":
                manifest_url = _require_str(source, "manifestUrl", f"packages.{name}.source")
                outcome = evaluate_hex_manifest(
                    name, entry, fetch_json(manifest_url), min_age_raw, current_time
                )
            elif kind == "github-release":
                repo = _require_str(source, "repo", f"packages.{name}.source")
                api_url = f"https://api.github.com/repos/{repo}/releases?per_page=20"
                outcome = evaluate_github_releases(
                    name,
                    entry,
                    fetch_json(api_url),
                    min_age_raw,
                    current_time,
                    hash_asset=hash_asset,
                )
            elif kind == "sparkle-appcast":
                feed_url = _require_str(source, "feedUrl", f"packages.{name}.source")
                outcome = evaluate_sparkle_appcast(
                    name,
                    entry,
                    fetch_text(feed_url),
                    min_age_raw,
                    current_time,
                    hash_asset=hash_asset,
                )
            else:
                raise ValueError(f"packages.{name}: unsupported source kind {kind!r}")
        except (OSError, RuntimeError, ValueError) as exc:
            outcome = Outcome(name, "skipped", str(exc))

        outcomes.append(outcome)
        if outcome.updated is not None:
            packages[name] = outcome.updated
            changed = True

    if changed and not dry_run:
        root["packages"] = packages
        _write_json_atomic(pins_path, root)

    return outcomes


def _parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="nix-pin-bump",
        description="Bump upstream Nix binary pins with a release-age quarantine.",
    )
    parser.add_argument(
        "--pins",
        type=Path,
        default=DEFAULT_PINS_PATH,
        help="Path to pins.json (default: ~/.config/nix/packages/pins.json)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Report eligible updates without modifying pins.json",
    )
    parser.add_argument(
        "--only",
        action="append",
        dest="only",
        help="Limit run to one or more named packages",
    )
    parser.add_argument(
        "--now",
        type=str,
        default=None,
        help="Override current UTC time (ISO 8601, for testing)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint."""
    args = _parse_args(sys.argv[1:] if argv is None else argv)
    try:
        now = parse_iso_utc(args.now) if args.now else None
        outcomes = bump_pins(args.pins, now=now, dry_run=args.dry_run, only=args.only)
    except (OSError, ValueError) as exc:
        print(f"nix-pin-bump: error: {exc}", file=sys.stderr)
        return 1

    tags = {
        "updated": "BUMP",
        "held": "HOLD",
        "unchanged": "OK  ",
        "skipped": "SKIP",
    }
    for outcome in outcomes:
        prefix = "DRY " if args.dry_run and outcome.status == "updated" else ""
        print(f"nix-pin-bump: {prefix}{tags[outcome.status]} {outcome.name} - {outcome.detail}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
