# System platforms

## Nix Targets

```text
darwinConfigurations."Connors-Mac-mini"     # macOS Mac mini via nix-darwin + home-manager
darwinConfigurations."Connors-MacBook-Air"  # macOS MacBook Air via nix-darwin + home-manager
homeConfigurations."connor@penguin"         # Chromebook Linux
homeConfigurations."connor@dev"          # Remote x86_64 Linux (bare name = live box's arch)
homeConfigurations."connor@dev-aarch64-linux"  # Remote dev box, aarch64 variant
homeConfigurations."connor@dev-x86_64-linux"   # Remote dev box, x86_64 variant
homeConfigurations."connor@rpi5"         # Raspberry Pi 5 (aarch64, server packages, user env only)
homeConfigurations."connor@alien"        # Alienware 13 R3 (x86_64, dev packages, user env only)
homeConfigurations."codespace"           # GitHub Codespaces (minimal)
# RPi5 NixOS system config: github.com/connorads/rpi5
# Alien NixOS system config: ~/git/alien
```

### Hybrid NixOS (rpi5)

The rpi5 uses a hybrid setup - two repos, two rebuilds:

- **System** (`nrs`): NixOS config from `~/git/rpi5` (set via `NIXOS_FLAKE` in `.zshrc.local`)
- **User env** (`hms`): shell, tools, git, tmux etc. from dotfiles (`~/.config/nix`)

The `up` function runs both on NixOS. An agent on rpi5 can modify the system config (rpi5 repo) without touching dotfiles.

## Darwin rebuilds over SSH

Outside the GUI session, `drs` submits `darwin-rebuild switch` to a system launchd job after sudo authentication.
The job runs independently of the calling terminal. Restarting Tailscale can disconnect SSH without stopping activation.
macOS denies the job App Management, so nix-darwin aborts activation while `/Applications/Nix Apps` holds apps.
In the GUI session (`launchctl managername` reports `Aqua`), `drs` runs `sudo darwin-rebuild switch` directly.
Activation then uses the calling app's App Management permission, such as the terminal's or BB's.

```mermaid
flowchart LR
  Shell[drs] --> Job[System launchd job]
  Job --> Rebuild[Darwin rebuild]
  Rebuild --> Tailscale[Tailscale reload]
  Job --> Log[Persistent output and exit status]
```

`drs` streams output and returns the rebuild's exit status while the terminal stays connected.
Each run prints its log path under `~/.local/state/drs/run.*/output.log`.
After reconnecting, read that log and the adjacent `result` file. A result of `0` means success.
A missing result means completion is unconfirmed. Inspect `launcher.log` if the rebuild log is empty.
Logs remain available after completion. Do not start another rebuild until the running job finishes.
`drsr` runs its rollback directly in the calling terminal; use a local terminal or tmux for remote rollbacks.

## Xcode

Nix does not install Xcode. MAS serves latest only, so a `masApps` entry is a
standing upgrade across majors with no pinning and no way to hold one back.
When a project needs Xcode, add `xcodes` to mise (`aqua:XcodesOrg/xcodes`,
macOS-only via `os = ["macos"]` - its release assets are all Homebrew bottles)
and let it manage versions side by side; that route authenticates against the
developer portal rather than the App Store.

`brew bundle cleanup` calls `mas uninstall` on unlisted App Store apps whenever `masApps` is non-empty, and skips App Store apps completely when `masApps` is unset. `masApps` is commented out in [darwin-desktop.nix](../.config/nix/modules/darwin-desktop.nix) while Spotlight indexing stays off ([mas-cli/mas#1379](https://github.com/mas-cli/mas/pull/1379)) and macOS 27.4 `storedownloadd` rejects `mas` ([mas-cli/mas#1375](https://github.com/mas-cli/mas/issues/1375)), so App Store apps update through the App Store UI.

The Command Line Tools stay installed as the baseline: `xcode-select -p` points
at `/Library/Developer/CommandLineTools` until something moves it. Two
derivations compile against whatever `xcrun --show-sdk-path` returns -
[imagepaste.nix](../.config/nix/modules/imagepaste.nix),
[voxtap.nix](../.config/nix/modules/voxtap.nix) - so
selecting an Xcode changes their SDK on the next `drs`. Each falls back to the
CLT SDK path when `xcrun` fails, which is why the CLT must not be removed.

First run of a fresh Xcode needs `sudo xcodebuild -license accept` and
`xcodebuild -runFirstLaunch`. Simulator runtimes are a separate ~7-10 GB each
(`xcodebuild -downloadPlatform iOS`); install them only when a project needs one.

## Dependency ownership: Nix, mise, Homebrew

[Telemetry controls](./telemetry.md) describes shell, agent and desktop opt-outs.

- **Nix** owns the machine layer: base shell tools, services, fonts, native libraries, patched builds, tools mise needs, and GUI apps that are healthy in nixpkgs.
- **mise** owns the developer-tool layer: runtimes, package managers, project tools, npm/pipx/aqua/github/cargo CLIs, fast-moving vendor CLIs like Claude and Codex.
- **Homebrew** is the macOS app lane: casks, MAS apps, vendor bundles, self-updating apps, drivers, and anything whose signing or app-bundle integration works better through brew.

Rule of thumb: host-global and well-packaged -> Nix; project/version-selected ->
mise; macOS vendor bundle -> Homebrew.

Prefer cached Nix packages or verified upstream binaries on the MacBook Air.
Ask before starting a substantial local source compile during updates.
Check planned Nix builds before a rebuild; a cache miss can trigger compilation.
Small configuration and file-copy derivations can build locally.
On the MacBook Air, `up` displays the Nix build plan before authentication and
rebuilding. Planned local builds require terminal approval, including small
configuration builds. Failed planning, rejection or unavailable terminal input
blocks rebuilding and leaves the flake lock uncommitted.
The review uses the updated inputs, including during frozen recovery.
It does not prevent compilation after a later cache miss.
Atuin, Bleed, Fresh, Hex, KeyCastr, Pi Roam, Screendrop, Skyfall and Switchblade use upstream Apple Silicon release archives through Nix, `bloodshot` uses upstream binaries on Apple Silicon and `x86_64-linux`, and `gh-pr-artifact` uses upstream binaries across macOS and Linux.
Their versions, URLs and checksums live in [pins.json](../.config/nix/packages/pins.json); `nix-pin-bump` refreshes eligible releases after a 4-day soak during `up`, and commits the file only after rebuild succeeds.
Home Manager still owns Atuin's shell integration and settings; Linux uses the nixpkgs packages for Atuin and Fresh.

Claude Code is mise-owned. Do not install it natively or re-enable its self-updater. Why: [docs/adr/0011](../docs/adr/0011-claude-binary-is-not-patched-and-mise-owns-the-install.md).

## Mouse buttons

The desktop declares LinearMouse as a Homebrew cask and starts it at login through
launchd. Its menu bar icon stays hidden. Home Manager writes its mutable JSON
configuration on activation.
UI edits last until the next rebuild. macOS requires Accessibility approval.
The Evoluent VerticalMouse 4 Left maps Button 5 to Forward. The ELECOM Relacon maps middle click short press to `hex dictation toggle` and long press to `hex dictation cancel`. Other devices use their existing button behaviour.

## Cleanup

Homebrew manages automatic cleanup during upgrades. On non-NixOS Linux with APT, `up` runs autoremove after a successful upgrade; frozen mode skips this phase. `up` does not prune mise versions or caches, and its summary does not report what cleanup removed.

Nix garbage collection runs each day at 03:15 with `--delete-older-than 14d`. macOS also schedules store optimisation at 03:30, `vox prune` at 04:00, `disk-janitor` at 04:15 (running `cleanup --yes` - including archived BB `thread-storage` >7d and Antigravity 0-step probes plus aged spill - and `transcript-backup` for 14+ day idle sessions or 7+ day BB-archived Antigravity sessions while protecting live and pinned BB threads), and `uaf-prune` at 04:30 (pruning Apple Intelligence `UnifiedAssetFramework` foundation models via [apple-intelligence.nix](../.config/nix/modules/apple-intelligence.nix)). Linux home-manager schedules collection for user profiles; the rpi5 repo owns its system collection policy. See [macOS policy](../.config/nix/modules/darwin-shared.nix), [macOS desktop agents](../.config/nix/modules/darwin-desktop.nix) and [Linux policy](../.config/nix/modules/linux-base.nix).

## sudo with Touch ID and YubiKey

[darwin-desktop.nix](../.config/nix/modules/darwin-desktop.nix) configures macOS `sudo`:

- Touch ID is enabled on both Macs.
- `pam_reattach` makes Touch ID work inside tmux.
- `pam_u2f` stays in the stack for YubiKey auth.

The MacBook Air tries Touch ID first, with YubiKey as fallback. The Mac mini falls through to YubiKey unless it has a Touch ID keyboard.

The YubiKey mapping file is per machine and untracked:

```sh
mkdir ~/.config/Yubico
pamu2fcfg > ~/.config/Yubico/u2f_keys
pamu2fcfg -n >> ~/.config/Yubico/u2f_keys   # optional second key
```
