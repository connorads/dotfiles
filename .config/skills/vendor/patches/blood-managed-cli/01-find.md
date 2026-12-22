## Install

**Recommended (installer):**
- **macOS 15+ arm64 / Linux x86-64-v3 (glibc 2.27+):** check [Releases](https://github.com/anomalyco/blood/releases) for a matching latest-release archive, then download, inspect, and run `https://raw.githubusercontent.com/anomalyco/blood/HEAD/tools/install/install.sh` (`sh install.sh`). It installs `blood` and its precompiled `std-store` into `~/.blood` (SHA-256 verified, atomic staging). Then run `export PATH="$HOME/.blood/bin:$PATH"` and `blood --version`. Update later with `blood update` (`blood update --check` only checks; manages installs under `~/.blood/toolchains`).
- **Linux arm64 (glibc 2.27+):** `install.sh`, `blood update`, and downloads of missing pinned versions use the `linux-arm64` archive when a release has one.
- **Windows 10/11 x86-64-v3 (experimental in `0.x`):** requires PowerShell 7 (native projects also require Clang 16+, `lld-link`, MSVC C++ Build Tools, and the Windows SDK). If [Releases](https://github.com/anomalyco/blood/releases) has a Windows ZIP, download, inspect, and run `https://raw.githubusercontent.com/anomalyco/blood/HEAD/tools/install/install.ps1` (`pwsh -File install.ps1 -Version latest`), add `$env:LOCALAPPDATA\Programs\Blood\bin` to `PATH`, and run `blood --version`. Otherwise build from source (`docs/windows-bootstrap.md` in the Blood compiler repo).

**Manual verified archive install (into `~/.local/blood`):** one archive per host plus `SHA256SUMS.txt`; each archive holds `blood` and its precompiled `std-store`, which must stay together in `~/.local/blood`.
*(Note: `v0.0.18` archives are pending publication on public `anomalyco/blood` Releases; until
published, the download URLs below return 404 — check
https://github.com/anomalyco/blood/releases first.)* No GitHub account or `gh` is needed:

```sh
(
  set -eu
  ver=0.0.18
  platform=$(uname -sm) || exit 1
  case "$platform" in
    "Darwin arm64") host=macos-arm64 ;;
    "Linux x86_64") host=linux-x86_64 ;;
    "Linux aarch64") host=linux-arm64 ;;
    *) echo "no prebuilt blood $ver for $platform" >&2; exit 1 ;;
  esac
  [ -n "$HOME" ] || exit 1
  dir="$HOME/.local/blood"
  if [ -e "$dir" ] || [ -L "$dir" ]; then echo "$dir already exists" >&2; exit 1; fi
  mkdir -p "$HOME/.local" || exit 1
  tmp=$(mktemp -d "$HOME/.local/blood.XXXXXX") || exit 1
  [ -n "$tmp" ] || exit 1
  cleanup() {
    rc=$?
    if [ ! -L "$tmp" ] && [ ! -L "$tmp/install" ] &&
       [ ! -L "$tmp/install/std-store" ] && [ -d "$tmp/install/std-store" ]; then
      find -P "$tmp/install/std-store" -type d -exec chmod u+w {} + || :
    fi
    rm -rf "$tmp" || :
    return "$rc"
  }
  trap cleanup EXIT
  archive="blood-$ver-$host.tar.gz"
  base="https://github.com/anomalyco/blood/releases/download/v$ver"
  curl -fsSL "$base/$archive" -o "$tmp/$archive" || exit 1
  curl -fsSL "$base/SHA256SUMS.txt" -o "$tmp/SHA256SUMS.txt" || exit 1
  (
    cd -- "$tmp" || exit 1
    grep "  $archive\$" SHA256SUMS.txt > archive.sha256 || exit 1
    if command -v sha256sum >/dev/null; then sha256sum -c archive.sha256 || exit 1
    else shasum -a 256 -c archive.sha256 || exit 1; fi
  ) || exit 1
  mkdir "$tmp/install" || exit 1
  tar -xzf "$tmp/$archive" -C "$tmp/install" || exit 1
  if [ ! -x "$tmp/install/blood" ] ||
     [ ! -s "$tmp/install/std-store/sysroot.k2" ]; then
    echo "expected blood and its standard library at the archive root" >&2
    exit 1
  fi
  mv "$tmp/install" "$dir" || exit 1
); [ $? -eq 0 ] && export PATH="$HOME/.local/blood:$PATH" && "$HOME/.local/blood/blood" --version
```

Intel macOS is a cross-compilation target only. `blood guide` prints a
canonical package, the workflow and the core laws on one screen.
