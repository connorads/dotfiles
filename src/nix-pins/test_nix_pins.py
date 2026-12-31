from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import nix_pins
import pytest

NOW = datetime(2026, 12, 14, 16, 0, 0, tzinfo=UTC)
HEX_SHA = "dc6046879d69053b1766a3e4dd67eaa85726104b294eae6ef82be9555740a648"
HEX_SRI = "sha256-3GBGh51pBTsXZqPk3WfqqFcmEEspTq5u+CvpVVdApkg="
NEW_SHA = "71fb7dd90a9bb96de2990499da280ce03e13cbd559a77477515191864977a65c"
NEW_SRI = nix_pins.hex_to_sri(NEW_SHA)


def _sample_pins() -> dict[str, Any]:
    return {
        "minReleaseAgeDays": 4,
        "packages": {
            "hex": {
                "version": "3.8.1",
                "url": f"https://anoma.ly/release/hex/files/{HEX_SHA}/Hex.zip",
                "hash": HEX_SRI,
                "publishedAt": "2026-12-11T03:14:37Z",
                "source": {
                    "kind": "hex-manifest",
                    "manifestUrl": "https://anoma.ly/release/hex/desktop/stable.json",
                    "target": "macos-arm64",
                },
            },
            "keycastr": {
                "version": "0.10.5",
                "url": "https://github.com/keycastr/keycastr/releases/download/v0.10.5/KeyCastr.app.zip",
                "hash": "sha256-yXxj6tv0MEwEgCwMg3XJm1gIRYS+MU6WTINm7KMYt1I=",
                "publishedAt": "2025-11-24T03:50:37Z",
                "source": {
                    "kind": "github-release",
                    "repo": "keycastr/keycastr",
                    "asset": "KeyCastr.app.zip",
                },
            },
        },
    }


def test_hex_to_sri_matches_nix_hash_convert() -> None:
    assert nix_pins.hex_to_sri(HEX_SHA) == HEX_SRI
    assert nix_pins.hex_to_sri(f"sha256:{HEX_SHA.upper()}") == HEX_SRI


@pytest.mark.parametrize("bad", ["", "abc", "sha512:" + HEX_SHA, "z" * 64])
def test_hex_to_sri_rejects_invalid_digests(bad: str) -> None:
    with pytest.raises(ValueError, match=r"(invalid SHA-256|unsupported digest)"):
        nix_pins.hex_to_sri(bad)


def test_parse_version_handles_v_prefix_and_rejects_prereleases() -> None:
    assert nix_pins.parse_version("v0.11.1") == (0, 11, 1)
    assert nix_pins.parse_version("18.28.0") == (18, 28, 0)
    assert nix_pins.parse_version("v1.2.3-rc1") is None
    assert nix_pins.parse_version("nightly") is None


def test_hex_manifest_holds_release_younger_than_four_days() -> None:
    entry = _sample_pins()["packages"]["hex"]
    manifest = {
        "published_at": "2026-12-12T16:00:00Z",
        "release": {
            "version": "3.8.2",
            "revoked_versions": [],
            "targets": {
                "macos-arm64": {
                    "url": f"/release/hex/files/{NEW_SHA}/Hex.zip",
                    "sha256": NEW_SHA,
                }
            },
        },
    }

    outcome = nix_pins.evaluate_hex_manifest("hex", entry, manifest, 4, NOW)
    assert outcome.status == "held"
    assert outcome.updated is None
    assert "3.8.2" in outcome.detail
    assert "4d soak" in outcome.detail


def test_hex_manifest_updates_eligible_release_and_resolves_relative_url() -> None:
    entry = _sample_pins()["packages"]["hex"]
    manifest = {
        "published_at": "2026-12-09T10:00:00Z",
        "release": {
            "version": "3.9.0",
            "revoked_versions": [],
            "targets": {
                "macos-arm64": {
                    "url": f"/release/hex/files/{NEW_SHA}/Hex.zip",
                    "sha256": NEW_SHA,
                }
            },
        },
    }

    outcome = nix_pins.evaluate_hex_manifest("hex", entry, manifest, 4, NOW)
    assert outcome.status == "updated"
    assert outcome.updated is not None
    assert outcome.updated["version"] == "3.9.0"
    assert outcome.updated["url"] == f"https://anoma.ly/release/hex/files/{NEW_SHA}/Hex.zip"
    assert outcome.updated["hash"] == NEW_SRI
    assert outcome.updated["publishedAt"] == "2026-12-09T10:00:00Z"


def test_hex_manifest_rejects_revoked_version() -> None:
    entry = _sample_pins()["packages"]["hex"]
    manifest = {
        "published_at": "2026-12-01T10:00:00Z",
        "release": {
            "version": "3.9.0",
            "revoked_versions": ["3.9.0"],
            "targets": {
                "macos-arm64": {
                    "url": f"/release/hex/files/{NEW_SHA}/Hex.zip",
                    "sha256": NEW_SHA,
                }
            },
        },
    }

    outcome = nix_pins.evaluate_hex_manifest("hex", entry, manifest, 4, NOW)
    assert outcome.status == "held"
    assert outcome.updated is None
    assert "revoked" in outcome.detail


def test_hex_manifest_never_downgrades() -> None:
    entry = _sample_pins()["packages"]["hex"]
    manifest = {
        "published_at": "2026-12-01T10:00:00Z",
        "release": {
            "version": "3.8.0",
            "revoked_versions": [],
            "targets": {
                "macos-arm64": {
                    "url": f"/release/hex/files/{NEW_SHA}/Hex.zip",
                    "sha256": NEW_SHA,
                }
            },
        },
    }

    outcome = nix_pins.evaluate_hex_manifest("hex", entry, manifest, 4, NOW)
    assert outcome.status == "unchanged"
    assert outcome.updated is None


def test_github_release_picks_older_eligible_when_latest_is_in_soak() -> None:
    entry = _sample_pins()["packages"]["keycastr"]
    older_sha = "5cd735f8522a202249b371707dab09bd78669c557fac6c31360878fe7a861c34"
    releases = [
        {
            "tag_name": "v0.12.0",
            "draft": False,
            "prerelease": False,
            "published_at": "2026-12-13T12:00:00Z",
            "assets": [
                {
                    "name": "KeyCastr.app.zip",
                    "browser_download_url": "https://github.com/keycastr/keycastr/releases/download/v0.12.0/KeyCastr.app.zip",
                    "digest": f"sha256:{NEW_SHA}",
                }
            ],
        },
        {
            "tag_name": "v0.11.2-rc1",
            "draft": False,
            "prerelease": True,
            "published_at": "2026-12-01T12:00:00Z",
            "assets": [
                {
                    "name": "KeyCastr.app.zip",
                    "browser_download_url": "https://github.com/keycastr/keycastr/releases/download/v0.11.2-rc1/KeyCastr.app.zip",
                    "digest": f"sha256:{NEW_SHA}",
                }
            ],
        },
        {
            "tag_name": "v0.11.1",
            "draft": False,
            "prerelease": False,
            "published_at": "2026-12-08T12:00:00Z",
            "assets": [
                {
                    "name": "KeyCastr.app.zip",
                    "browser_download_url": "https://github.com/keycastr/keycastr/releases/download/v0.11.1/KeyCastr.app.zip",
                    "digest": f"sha256:{older_sha}",
                }
            ],
        },
    ]

    outcome = nix_pins.evaluate_github_releases(
        "keycastr",
        entry,
        releases,
        4,
        NOW,
        hash_asset=lambda _url: pytest.fail("should use digest"),
    )
    assert outcome.status == "updated"
    assert outcome.updated is not None
    assert outcome.updated["version"] == "0.11.1"
    assert outcome.updated["hash"] == nix_pins.hex_to_sri(older_sha)
    assert "0.12.0 held" in outcome.detail


def test_github_release_falls_back_to_hashing_asset_when_digest_absent() -> None:
    entry = _sample_pins()["packages"]["keycastr"]
    seen_urls: list[str] = []
    releases = [
        {
            "tag_name": "v0.11.1",
            "draft": False,
            "prerelease": False,
            "published_at": "2026-12-01T00:00:00Z",
            "assets": [
                {
                    "name": "KeyCastr.app.zip",
                    "browser_download_url": "https://github.com/keycastr/keycastr/releases/download/v0.11.1/KeyCastr.app.zip",
                    "digest": None,
                }
            ],
        }
    ]

    def fake_hash(url: str) -> str:
        seen_urls.append(url)
        return NEW_SHA

    outcome = nix_pins.evaluate_github_releases(
        "keycastr", entry, releases, 4, NOW, hash_asset=fake_hash
    )
    assert outcome.status == "updated"
    assert seen_urls == [
        "https://github.com/keycastr/keycastr/releases/download/v0.11.1/KeyCastr.app.zip"
    ]
    assert outcome.updated is not None
    assert outcome.updated["hash"] == NEW_SRI


def test_github_release_expands_version_placeholder_in_asset_name() -> None:
    entry: dict[str, Any] = {
        "version": "0.3.0",
        "url": "https://github.com/PycKamil/skyfall/releases/download/v0.3.0/Skyfall-0.3.0.dmg",
        "hash": HEX_SRI,
        "publishedAt": "2026-12-01T00:00:00Z",
        "source": {
            "kind": "github-release",
            "repo": "PycKamil/skyfall",
            "asset": "Skyfall-{version}.dmg",
        },
    }
    releases = [
        {
            "tag_name": "v0.3.1",
            "draft": False,
            "prerelease": False,
            "published_at": "2026-12-08T00:00:00Z",
            "assets": [
                {
                    "name": "Skyfall-0.3.1.dmg",
                    "browser_download_url": "https://github.com/PycKamil/skyfall/releases/download/v0.3.1/Skyfall-0.3.1.dmg",
                    "digest": f"sha256:{NEW_SHA}",
                }
            ],
        }
    ]

    outcome = nix_pins.evaluate_github_releases(
        "skyfall",
        entry,
        releases,
        4,
        NOW,
        hash_asset=lambda _url: pytest.fail("should use digest"),
    )
    assert outcome.status == "updated"
    assert outcome.updated is not None
    assert outcome.updated["version"] == "0.3.1"
    assert (
        outcome.updated["url"]
        == "https://github.com/PycKamil/skyfall/releases/download/v0.3.1/Skyfall-0.3.1.dmg"
    )
    assert outcome.updated["hash"] == NEW_SRI


def test_run_writes_updates_atomically_and_respects_dry_run(tmp_path: Path) -> None:
    pins_path = tmp_path / "pins.json"
    original_text = json.dumps(_sample_pins(), indent=2) + "\n"
    pins_path.write_text(original_text)

    def fake_fetch_json(url: str) -> Any:
        if "stable.json" in url:
            return {
                "published_at": "2026-12-11T03:14:37Z",
                "release": {
                    "version": "3.8.1",
                    "revoked_versions": [],
                    "targets": {
                        "macos-arm64": {
                            "url": f"/release/hex/files/{HEX_SHA}/Hex.zip",
                            "sha256": HEX_SHA,
                        }
                    },
                },
            }
        return [
            {
                "tag_name": "v0.11.1",
                "draft": False,
                "prerelease": False,
                "published_at": "2026-09-07T02:02:43Z",
                "assets": [
                    {
                        "name": "KeyCastr.app.zip",
                        "browser_download_url": "https://github.com/keycastr/keycastr/releases/download/v0.11.1/KeyCastr.app.zip",
                        "digest": f"sha256:{NEW_SHA}",
                    }
                ],
            }
        ]

    dry_outcomes = nix_pins.bump_pins(
        pins_path,
        now=NOW,
        dry_run=True,
        fetch_json=fake_fetch_json,
        hash_asset=lambda _url: NEW_SHA,
    )
    assert [o.status for o in dry_outcomes] == ["unchanged", "updated"]
    assert pins_path.read_text() == original_text

    real_outcomes = nix_pins.bump_pins(
        pins_path,
        now=NOW,
        dry_run=False,
        fetch_json=fake_fetch_json,
        hash_asset=lambda _url: NEW_SHA,
    )
    assert [o.status for o in real_outcomes] == ["unchanged", "updated"]
    saved = json.loads(pins_path.read_text())
    assert saved["packages"]["keycastr"]["version"] == "0.11.1"
    assert saved["packages"]["keycastr"]["hash"] == NEW_SRI
    assert saved["packages"]["hex"]["version"] == "3.8.1"


def test_run_skips_single_package_network_error_without_failing_others(tmp_path: Path) -> None:
    pins_path = tmp_path / "pins.json"
    pins_path.write_text(json.dumps(_sample_pins(), indent=2) + "\n")

    def flaky_fetch(url: str) -> Any:
        if "stable.json" in url:
            raise OSError("temporary network outage")
        return [
            {
                "tag_name": "v0.11.1",
                "draft": False,
                "prerelease": False,
                "published_at": "2026-09-07T02:02:43Z",
                "assets": [
                    {
                        "name": "KeyCastr.app.zip",
                        "browser_download_url": "https://github.com/keycastr/keycastr/releases/download/v0.11.1/KeyCastr.app.zip",
                        "digest": f"sha256:{NEW_SHA}",
                    }
                ],
            }
        ]

    outcomes = nix_pins.bump_pins(
        pins_path,
        now=NOW,
        dry_run=False,
        fetch_json=flaky_fetch,
        hash_asset=lambda _url: NEW_SHA,
    )
    by_name = {o.name: o for o in outcomes}
    assert by_name["hex"].status == "skipped"
    assert by_name["keycastr"].status == "updated"
    saved = json.loads(pins_path.read_text())
    assert saved["packages"]["hex"]["version"] == "3.8.1"
    assert saved["packages"]["keycastr"]["version"] == "0.11.1"


def _sample_pi_roam_entry() -> dict[str, Any]:
    return {
        "version": "1.10.0.202612010900",
        "url": "https://dl.earendil.com/pi-roam-mac/stable/files/Pi-Roam-202612010900.dmg",
        "hash": HEX_SRI,
        "publishedAt": "2026-12-01T09:10:00Z",
        "source": {
            "kind": "sparkle-appcast",
            "feedUrl": "https://dl.earendil.com/pi-roam-mac/stable/appcast.xml",
            "arch": "arm64",
        },
    }


def test_sparkle_appcast_picks_older_eligible_and_ignores_deltas_and_other_arch() -> None:
    entry = _sample_pi_roam_entry()
    seen_urls: list[str] = []
    appcast = """<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">
  <channel>
    <title>Pi Roam</title>
    <item>
      <title>1.10.0</title>
      <pubDate>Sun, 13 Dec 2026 12:00:00 +0000</pubDate>
      <sparkle:version>202612131100</sparkle:version>
      <sparkle:shortVersionString>1.10.0</sparkle:shortVersionString>
      <sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>
      <enclosure url="https://dl.earendil.com/pi-roam-mac/stable/files/Pi-Roam-202612131100.dmg" length="100" type="application/octet-stream"/>
    </item>
    <item>
      <title>1.10.0</title>
      <pubDate>Tue, 08 Dec 2026 12:00:00 +0000</pubDate>
      <sparkle:version>202612081100</sparkle:version>
      <sparkle:shortVersionString>1.10.0</sparkle:shortVersionString>
      <sparkle:hardwareRequirements>x86_64</sparkle:hardwareRequirements>
      <enclosure url="https://dl.earendil.com/pi-roam-mac/stable/files/Pi-Roam-202612081100-x64.dmg" length="100" type="application/octet-stream"/>
    </item>
    <item>
      <title>1.10.0</title>
      <pubDate>Mon, 07 Dec 2026 17:19:46 +0000</pubDate>
      <sparkle:version>202612071633</sparkle:version>
      <sparkle:shortVersionString>1.10.0</sparkle:shortVersionString>
      <sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>
      <enclosure url="https://dl.earendil.com/pi-roam-mac/stable/files/Pi-Roam-202612071633.dmg" length="100" type="application/octet-stream"/>
      <sparkle:deltas>
        <enclosure url="https://dl.earendil.com/pi-roam-mac/stable/files/Pi-Roam-delta.delta" length="10" type="application/octet-stream"/>
      </sparkle:deltas>
    </item>
  </channel>
</rss>
"""

    def fake_hash(url: str) -> str:
        seen_urls.append(url)
        return NEW_SHA

    outcome = nix_pins.evaluate_sparkle_appcast(
        "pi-roam", entry, appcast, 4, NOW, hash_asset=fake_hash
    )
    assert outcome.status == "updated"
    assert outcome.updated is not None
    assert outcome.updated["version"] == "1.10.0.202612071633"
    assert (
        outcome.updated["url"]
        == "https://dl.earendil.com/pi-roam-mac/stable/files/Pi-Roam-202612071633.dmg"
    )
    assert outcome.updated["hash"] == NEW_SRI
    assert outcome.updated["publishedAt"] == "2026-12-07T17:19:46Z"
    assert seen_urls == [
        "https://dl.earendil.com/pi-roam-mac/stable/files/Pi-Roam-202612071633.dmg"
    ]
    assert "1.10.0.202612131100 held" in outcome.detail


def test_sparkle_appcast_holds_when_only_newer_release_is_in_soak() -> None:
    entry = _sample_pi_roam_entry()
    appcast = """<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">
  <channel>
    <item>
      <pubDate>Sat, 12 Dec 2026 16:00:00 +0000</pubDate>
      <sparkle:version>202612121500</sparkle:version>
      <sparkle:shortVersionString>1.10.0</sparkle:shortVersionString>
      <enclosure url="https://dl.earendil.com/pi-roam-mac/stable/files/Pi-Roam-202612121500.dmg"/>
    </item>
  </channel>
</rss>
"""

    outcome = nix_pins.evaluate_sparkle_appcast(
        "pi-roam",
        entry,
        appcast,
        4,
        NOW,
        hash_asset=lambda _url: pytest.fail("should not download held release"),
    )
    assert outcome.status == "held"
    assert outcome.updated is None
    assert "1.10.0.202612121500" in outcome.detail
    assert "4d soak" in outcome.detail


def test_sparkle_appcast_supports_enclosure_attributes_and_bump_pins_dispatch(
    tmp_path: Path,
) -> None:
    pins_path = tmp_path / "pins.json"
    pins_doc = {"minReleaseAgeDays": 4, "packages": {"pi-roam": _sample_pi_roam_entry()}}
    pins_path.write_text(json.dumps(pins_doc, indent=2) + "\n")
    appcast = """<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">
  <channel>
    <item>
      <pubDate>Tue, 08 Dec 2026 10:00:00 +0000</pubDate>
      <enclosure url="/pi-roam-mac/stable/files/Pi-Roam-202612080900.dmg" sparkle:version="202612080900" sparkle:shortVersionString="1.11.0"/>
    </item>
  </channel>
</rss>
"""

    outcomes = nix_pins.bump_pins(
        pins_path,
        now=NOW,
        dry_run=False,
        fetch_text=lambda _url: appcast,
        hash_asset=lambda _url: NEW_SHA,
    )
    assert len(outcomes) == 1
    assert outcomes[0].status == "updated"
    saved = json.loads(pins_path.read_text())
    assert saved["packages"]["pi-roam"]["version"] == "1.11.0.202612080900"
    assert (
        saved["packages"]["pi-roam"]["url"]
        == "https://dl.earendil.com/pi-roam-mac/stable/files/Pi-Roam-202612080900.dmg"
    )
    assert saved["packages"]["pi-roam"]["hash"] == NEW_SRI
    assert saved["packages"]["pi-roam"]["publishedAt"] == "2026-12-08T10:00:00Z"


def test_parse_prerelease_version_orders_semver_prereleases() -> None:
    alpha9 = nix_pins.parse_prerelease_version("0.1.0-alpha.9")
    alpha11 = nix_pins.parse_prerelease_version("0.1.0-alpha.11")
    beta1 = nix_pins.parse_prerelease_version("0.1.0-beta.1")
    ga = nix_pins.parse_prerelease_version("0.1.0")

    assert alpha9 is not None
    assert alpha11 is not None
    assert beta1 is not None
    assert ga is not None
    assert alpha9 < alpha11 < beta1 < ga
    assert nix_pins.parse_prerelease_version("v0.1.0-alpha.11") == alpha11
    assert nix_pins.parse_prerelease_version("nightly") is None


def test_hex_manifest_allow_prerelease_updates_across_alphas_and_to_ga() -> None:
    entry: dict[str, Any] = {
        "version": "0.1.0-alpha.9",
        "url": f"https://anoma.ly/release/bleed/files/{HEX_SHA}/Bleed-0.1.0-alpha.9-macos-arm64.zip",
        "hash": HEX_SRI,
        "publishedAt": "2026-12-01T00:00:00Z",
        "source": {
            "kind": "hex-manifest",
            "manifestUrl": "https://anoma.ly/release/bleed/desktop/stable.json",
            "target": "macos-arm64",
            "allowPrerelease": True,
        },
    }
    alpha_manifest = {
        "published_at": "2026-12-09T10:00:00Z",
        "release": {
            "version": "0.1.0-alpha.11",
            "revoked_versions": [],
            "targets": {
                "macos-arm64": {
                    "url": f"/release/bleed/files/{NEW_SHA}/Bleed-0.1.0-alpha.11-macos-arm64.zip",
                    "sha256": NEW_SHA,
                }
            },
        },
    }

    outcome = nix_pins.evaluate_hex_manifest("bleed", entry, alpha_manifest, 4, NOW)
    assert outcome.status == "updated"
    assert outcome.updated is not None
    assert outcome.updated["version"] == "0.1.0-alpha.11"

    ga_manifest = {
        "published_at": "2026-12-09T10:00:00Z",
        "release": {
            "version": "0.1.0",
            "revoked_versions": [],
            "targets": {
                "macos-arm64": {
                    "url": f"/release/bleed/files/{NEW_SHA}/Bleed-0.1.0-macos-arm64.zip",
                    "sha256": NEW_SHA,
                }
            },
        },
    }
    ga_outcome = nix_pins.evaluate_hex_manifest("bleed", outcome.updated, ga_manifest, 4, NOW)
    assert ga_outcome.status == "updated"
    assert ga_outcome.updated is not None
    assert ga_outcome.updated["version"] == "0.1.0"


def test_hex_manifest_allow_prerelease_rejects_non_bool() -> None:
    entry = _sample_pins()["packages"]["hex"]
    entry["source"]["allowPrerelease"] = "yes"
    manifest = {
        "published_at": "2026-12-09T10:00:00Z",
        "release": {"version": "3.9.0", "revoked_versions": [], "targets": {}},
    }
    with pytest.raises(ValueError, match="allowPrerelease"):
        nix_pins.evaluate_hex_manifest("hex", entry, manifest, 4, NOW)
