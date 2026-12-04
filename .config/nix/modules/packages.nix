# ==============================================================================
# Shared Package Sets — additive tiers
#
# corePackages   = core                              (ephemeral/codespaces)
# serverPackages = core + serverExtras               (headless/SSH)
# sharedPackages = core + serverExtras + workstation  (macOS/Linux desktop)
# ==============================================================================
{ pkgs }:
let
  # xclip shim: delegates to osc for headless/SSH environments
  xclip-osc = pkgs.writeShellApplication {
    name = "xclip";
    runtimeInputs = [ pkgs.osc ];
    text = ''
      for arg in "$@"; do
        case "$arg" in -o|-out) exit 1 ;; esac
      done
      exec osc copy
    '';
  };

  # Runs ~/src/agent-guard from the dotfiles work-tree, not the store: hosts
  # without that checkout get a launcher that fails.
  agent-guard = pkgs.writeShellScriptBin "agent-guard" ''
    exec ${pkgs.bun}/bin/bun "$HOME/src/agent-guard/src/cli.ts" "$@"
  '';

  linuxCorePackages = pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.trash-cli ];

  # ---------------------------------------------------------------------------
  # Tier 1: Minimal — ephemeral environments (codespaces, containers)
  # ---------------------------------------------------------------------------
  baseCorePackages = with pkgs; [
    # Shell & terminal
    zsh
    # The tmux shell glue re-execs itself under bash >= 5 (macOS ships 3.2 at
    # /bin/bash and hands it to run-shell), so declare that guarantee here
    # rather than inheriting it incidentally from the nix-darwin system profile.
    bash
    tmux
    kitty.terminfo

    # Editors
    vim
    micro

    # Navigation & search
    fd
    ripgrep
    sd # intuitive find & replace (sed replacement); pairs with fd/rg
    fzf
    zoxide
    tree
    eza

    # Git
    delta

    # Data
    jq

    # System
    coreutils
    bat

    # Networking
    curl
    openssh
    openssl
    wget
    tailscale

    # Dev tools
    mise
  ];

  corePackages = baseCorePackages ++ [ agent-guard ] ++ linuxCorePackages;

  # ---------------------------------------------------------------------------
  # Tier 2 extras: Server/headless — "feels like home" over SSH
  # ---------------------------------------------------------------------------
  serverExtras = with pkgs; [
    # Git & VCS
    difftastic
    lazygit
    lazyworktree
    jujutsu
    jjui
    # CLI utilities
    bc
    gnupg
    glow
    bottom
    dust
    ncdu
    tealdeer
    yq-go
    gum
    zstd

    # Dev tools
    nixfmt
    # Gates for the nix tree, neither in the mise registry: deadnix finds dead
    # code, statix finds anti-patterns. Both nix-installed for that reason.
    deadnix
    statix
    tree-sitter

    # Clipboard (OSC 52)
    osc
    xclip-osc

    # Data
    sqlite

    # Networking
    aria2
    nmap
    bandwhich
    cloudflared
    mosh
    ttyd

    # Reverse engineering
    goresym
    redress
    radare2
    binutils
    upx
    yara
  ];

  # ---------------------------------------------------------------------------
  # Tier 3 extras: Workstation — desktop, media, heavy-dev
  # ---------------------------------------------------------------------------
  workstationExtras = with pkgs; [
    # Dev tools
    miller
    usql
    duckdb
    ollama
    postgresql
    lazysql
    witr

    # PHP & WordPress
    php84
    php84Packages.composer

    # System utilities
    parallel-disk-usage

    # Web browsing
    w3m
    monolith

    # Networking & security
    rustscan
    wgcf
    wireproxy
    tor

    # Media & presentation
    android-tools # adb — needed by scrcpy
    android-file-transfer # aft-mtp-cli
    scrcpy
    qrencode
    yt-dlp
    ffmpeg
    imagemagick
    libwebp
    poppler-utils
    presenterm
    charm-freeze
    vhs

    # Sync & backup
    rclone
    unison

  ];
in
{
  inherit corePackages;
  serverPackages = corePackages ++ serverExtras;
  sharedPackages = corePackages ++ serverExtras ++ workstationExtras;
}
