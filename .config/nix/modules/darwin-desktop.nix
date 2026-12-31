# ==============================================================================
# macOS (nix-darwin) Configuration — Desktop (MacBook Air)
# ==============================================================================
#
# Normal workstation: GUI apps, casks, UI defaults, Touch ID sudo, app
# associations. Imported alongside darwin-shared.nix.
#
# The full environment.systemPackages list is repeated here verbatim (original
# order) rather than shared: module merge is `shared ++ host`, which would
# reorder a shared list and change the Air's .system derivation. Listing the
# whole list in one module keeps the Air byte-for-byte. The server lists its
# own subset (5 pkgs duplicated across host modules — accepted).
{
  lib,
  config,
  pkgs,
  packages,
  ...
}:
{
  imports = [
    ./imagepaste.nix
    ./voxtap.nix
  ];

  # Converge LocalHostName so bare `drs`/`up` resolve to this config after the
  # first explicit-`#attr` bootstrap (mirrors darwin-server.nix). networking.hostName
  # sets LocalHostName because networking.localHostName defaults to it.
  networking.hostName = "Connors-MacBook-Air";

  # -- System Packages --
  environment.systemPackages = [
    # Tools
    pkgs.pam_u2f
    pkgs.docker
    pkgs.colima
    pkgs.lazydocker
    pkgs.tart
    pkgs.tailscale
    # GUI Apps
    (pkgs.callPackage ../packages/switchblade.nix { })
    pkgs.iina
    # KeyCastr holds Accessibility, so freezing the signed, notarised binary
    # read-only from /nix/store stops Sparkle self-updates; version and hash
    # live in ../packages/pins.json (bumped by nix-pin-bump with a 4-day soak).
    (
      let
        keycastrPin = (builtins.fromJSON (builtins.readFile ../packages/pins.json)).packages.keycastr;
      in
      pkgs.keycastr.overrideAttrs (_old: {
        inherit (keycastrPin) version;
        src = pkgs.fetchurl {
          inherit (keycastrPin) url hash;
        };
      })
    )
    (pkgs.callPackage ../packages/hex.nix { })
    (pkgs.callPackage ../packages/pi-roam.nix { })
    (
      let
        screendropPin = (builtins.fromJSON (builtins.readFile ../packages/pins.json)).packages.screendrop;
      in
      pkgs.screendrop.overrideAttrs (_old: {
        inherit (screendropPin) version;
        src = pkgs.fetchurl {
          inherit (screendropPin) url hash;
        };
        dontFixup = true;
      })
    )
    (pkgs.callPackage ../packages/skyfall.nix { })
    (pkgs.callPackage ../packages/bleed.nix { })
  ];

  # -- Homebrew (desktop casks / MAS apps) --
  homebrew = {
    taps = [
      "infinitary-labs/tap"
      "mikker/tap"
    ];
    casks = [
      # Apps
      "linearmouse"
      "kitty"
      "sublime-text"
      "sublime-merge"
      "bitwarden"
      "chatgpt"
      "claude"
      "amp-app"
      "blender"
      "comfy"
      "gimp"
      "obsidian"
      "whatsapp"
      "telegram-desktop"
      "steam"
      "stremio"
      "utm"
      "retroarch"
      "t3-code@nightly"
      "bb"
      "zed"
      "calibre"
      "onedrive"
      "native-access"
      "google-chrome"
      "grok-bot"
      "brave-browser"
      "firefox"
      "tor-browser"
      "ardia"
      "discord"
      "zoom"
      "cyberduck"
      "handbrake-app"
      "libreoffice"
      "etcher"
      "raspberry-pi-imager"
      "notion"
      "virtual-desktop-streamer"
      "keka"
      "figma"
      "opencode-desktop"
      "knockknock"
      "lulu"
      "slack"
      # Teams delegates updates to Microsoft AutoUpdate (MAU), which is not
      # installed here - so its auto_updates flag means brew normally skips it
      # and the build rots until Microsoft ages it out ("old version" banner).
      # greedy makes brew bundle force-upgrade it on activation; Homebrew is
      # the sole owner.
      {
        name = "microsoft-teams";
        greedy = true;
      }
      "linear"
      "miro"
      "rex-app"
      "mikker/tap/superego"
      "infinitary-labs/tap/infinitary"
    ];
    # Keep masApps commented out until both upstream blockers resolve:
    # - mas 7.0 needs Spotlight indexing, which darwin-shared.nix disables
    #   (fallback PR: https://github.com/mas-cli/mas/pull/1379).
    # - macOS 27.4 storedownloadd rejects non-Apple binaries with -67050,
    #   hanging mas install/update (https://github.com/mas-cli/mas/issues/1375).
    # Non-empty masApps also triggers `mas uninstall` on unlisted App Store
    # apps during `brew bundle --force-cleanup`. Xcode stays out even when
    # re-enabled: MAS serves latest only; install via xcodes (mise).
    # masApps = {
    #   OktaVerify = 490179405;
    #   RunCatNeo = 6757801838;
    # };
  };

  # -- System Defaults (macOS preferences) --
  # Host-neutral personal defaults (dark mode, scroll, key-repeat, Finder, etc.)
  # live in darwin-ui.nix, shared by both Macs. Only app/hardware-coupled defaults
  # stay here: the Dock's persistent-apps (Air-only apps), the ⌘-Space disable
  # (coupled to Switchblade, the replacement launcher), and KeyCastr's Sparkle kill.
  system.defaults = {
    dock = {
      persistent-apps = [
        "/Applications/kitty.app"
        "/Applications/Google Chrome.app"
        # Steam self-updates into ~/Library/Application Support/Steam/Steam.AppBundle,
        # which can appear as a separate running app in the Dock.
        "/Applications/Sublime Text.app"
      ];
    };
    CustomUserPreferences = {
      "org.mozilla.firefox" = {
        EnterprisePoliciesEnabled = true;
        DisableTelemetry = true;
      };

      "com.apple.symbolichotkeys" = {
        AppleSymbolicHotKeys = {
          # Disable 'Cmd + Space' for Spotlight Search
          "64" = {
            enabled = false;
          };
          # Disable 'Cmd + Alt + Space' for Finder search window
          "65" = {
            enabled = false;
          };
          # Built-in screenshot hotkeys: 28 = Shift+Cmd+3, 30 = Shift+Cmd+4, 184 = Shift+Cmd+5
          "28" = {
            enabled = false;
          };
          "30" = {
            enabled = false;
          };
          "184" = {
            enabled = false;
          };
        };
      };

      "com.lujjjh.LinearMouse" = {
        menuBarVisibilityMode = builtins.toJSON "never";
      };

      # KeyCastr: kill Sparkle auto-update. The binary is pinned+read-only via nix
      # (see environment.systemPackages), so Sparkle can't replace it anyway - this
      # also stops the update-check network call. Re-asserted every rebuild.
      "io.github.keycastr" = {
        SUEnableAutomaticChecks = false;
        SUAutomaticallyUpdate = false;
        SUSendProfileInfo = false;
      };

      "com.colliderli.iina" = {
        SUEnableAutomaticChecks = false;
        SUAutomaticallyUpdate = false;
        SUSendProfileInfo = false;
      };

      "com.earendil.pi-roam" = {
        SUEnableAutomaticChecks = false;
        SUAutomaticallyUpdate = false;
        SUSendProfileInfo = false;
      };

      "com.fayazahmed.Screendrop" = {
        SUEnableAutomaticChecks = false;
        SUAutomaticallyUpdate = false;
        SUSendProfileInfo = false;
      };

      "io.github.pyckamil.skyfall" = {
        "skyfall.checksForUpdates" = false;
      };

      "anomaly.hex" = {
        DisableUpdates = true;
      };

      "anomaly.switchblade" = {
        DisableUpdates = true;
      };
    };
  };

  # Hide the Spotlight menu bar icon (⌘+Space is rebound to Switchblade above).
  # MenuItemHidden lives in ByHost and needs `defaults -currentHost`, which has no
  # declarative nix-darwin option (nix-darwin#1721). Activation runs as root, so drop
  # to the primary user for -currentHost to hit the right per-user ByHost plist.
  #
  # lib.mkBefore (priority 500) sorts this ahead of shared's MagicDNS resolver,
  # reproducing today's Spotlight-then-MagicDNS postActivation order.
  system.activationScripts.postActivation.text =
    let
      claudeManagedPrefs = pkgs.writeText "com.anthropic.claudefordesktop.plist" (
        lib.generators.toPlist { escape = true; } {
          disableEssentialTelemetry = true;
          disableNonessentialTelemetry = true;
        }
      );
      chromeManagedPrefs = pkgs.writeText "com.google.Chrome.plist" (
        lib.generators.toPlist { escape = true; } {
          MetricsReportingEnabled = false;
          UrlKeyedAnonymizedDataCollectionEnabled = false;
        }
      );
      infinitaryManagedPrefs = pkgs.writeText "com.getinfinitary.infinitary.plist" (
        lib.generators.toPlist { escape = true; } {
          disableDiagnostics = true;
          disableCardSharing = true;
          disableUsageConnection = true;
        }
      );
    in
    lib.mkBefore ''
      sudo -u ${config.system.primaryUser} -H /usr/bin/defaults write 'com.raspberrypi.Raspberry Pi Imager' telemetry -bool false
      sudo -u ${config.system.primaryUser} -H /usr/bin/defaults -currentHost write com.apple.Spotlight MenuItemHidden -int 1
      /usr/bin/install -d -m 755 -o root -g wheel '/Library/Managed Preferences'
      /usr/bin/install -m 644 -o root -g wheel ${claudeManagedPrefs} '/Library/Managed Preferences/com.anthropic.claudefordesktop.plist'
      /usr/bin/install -m 644 -o root -g wheel ${chromeManagedPrefs} '/Library/Managed Preferences/com.google.Chrome.plist'
      /usr/bin/install -m 644 -o root -g wheel ${infinitaryManagedPrefs} '/Library/Managed Preferences/com.getinfinitary.infinitary.plist'
    '';

  # -- PAM / sudo authentication --
  # Touch ID + YubiKey (pam_u2f) sudo. Desktop-only: the headless server has no
  # Touch ID / security-key hardware, so it omits sudo_local entirely and falls
  # through to password (pam_unix).
  security.pam.services.sudo_local = {
    enable = true;
    touchIdAuth = true;
    reattach = true;
    text = ''
      auth       sufficient     ${pkgs.pam_u2f}/lib/security/pam_u2f.so cue
    '';
  };

  # -- memwatch (memory-pressure notifier) --
  # A resident watcher that notices pressure even with no terminal in view.
  # This 16 GB Air panicked from chronic memory exhaustion; memwatch reads the
  # compressor ceilings every 5 s, posts a notification on a transition into
  # BUSY/CRITICAL and logs to ~/.cache/memwatch.log.
  #
  # A user *agent* (not a launchd.daemons system daemon): agents run inside the
  # GUI session, which is what lets osascript notifications actually appear.
  # This is the repo's first launchd.user.agents entry — the existing launchd
  # blocks are all system daemons (dev-firewall, tailscaled). The loop lives in
  # ~/.config/zsh/functions/macos/memwatch and reuses mem-lib.sh for metrics.
  launchd.user.agents.memwatch = {
    serviceConfig = {
      Label = "dev.connorads.memwatch";
      ProgramArguments = [
        "/bin/zsh"
        "/Users/connorads/.config/zsh/functions/macos/memwatch"
      ];
      RunAtLoad = true;
      KeepAlive = true;
      ProcessType = "Background";
      EnvironmentVariables = {
        # The banner and log lines carry non-ASCII glyphs (·, ≈).
        LANG = "en_GB.UTF-8";
      };
      StandardErrorPath = "/Users/connorads/.cache/memwatch.err.log";
    };
  };

  # -- vox audio retention --
  # Transcripts are the record; audio is kept 14 days for re-transcription.
  launchd.user.agents.vox-prune = {
    serviceConfig = {
      Label = "dev.connorads.vox-prune";
      ProgramArguments = [
        "/bin/zsh"
        "/Users/connorads/.local/bin/vox"
        "prune"
        "--older"
        "14d"
        "--force"
      ];
      StartCalendarInterval = [
        {
          Hour = 4;
          Minute = 0;
        }
      ];
      ProcessType = "Background";
      StandardOutPath = "/Users/connorads/.cache/vox-prune.log";
      StandardErrorPath = "/Users/connorads/.cache/vox-prune.log";
    };
  };

  # -- daily disk janitor --
  # Runs safe cleanup (including archived BB thread-storage >7d) and seals
  # idle Claude/Codex transcripts (14+ days, live BB threads protected) to the
  # configured rclone remote.
  launchd.user.agents.disk-janitor = {
    serviceConfig = {
      Label = "dev.connorads.disk-janitor";
      ProgramArguments = [
        "/bin/zsh"
        "-c"
        # zsh startup files rebuild PATH without mise shims, so prepend them here.
        "PATH=$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH disk-janitor"
      ];
      StartCalendarInterval = [
        {
          Hour = 4;
          Minute = 15;
        }
      ];
      ProcessType = "Background";
      StandardOutPath = "/Users/connorads/.cache/disk-janitor.log";
      StandardErrorPath = "/Users/connorads/.cache/disk-janitor.log";
    };
  };

  launchd.user.agents.linearmouse.serviceConfig = {
    ProgramArguments = [
      "/usr/bin/open"
      "-g"
      "/Applications/LinearMouse.app"
    ];
    RunAtLoad = true;
  };

  launchd.user.agents.switchblade.serviceConfig = {
    ProgramArguments = [
      "/usr/bin/open"
      "-g"
      "/Applications/Nix Apps/Switchblade.app"
      "--args"
      "--background"
    ];
    RunAtLoad = true;
  };

  # -- GPU wired-memory cap --
  # GPU allocations are wired memory: jetsam cannot reclaim them and memwatch's
  # compressor gauge never sees them. The sysctl resets to 0 (default) at boot.
  launchd.daemons.iogpu-wired-limit = {
    serviceConfig = {
      Label = "dev.connorads.iogpu-wired-limit";
      ProgramArguments = [
        "/usr/sbin/sysctl"
        "iogpu.wired_limit_mb=8192"
      ];
      RunAtLoad = true;
    };
  };

  # -- Home Manager (desktop additions) --
  # Merges into the shared home-manager.users.connorads submodule, closing over
  # this module's `pkgs`/`packages` args.
  home-manager.users.connorads =
    { lib, ... }:
    {
      home.packages = packages.sharedPackages ++ [
        pkgs.duti
        pkgs.footswitch # PCsensor foot pedal flasher, driven by `pedal-flash`
        pkgs.pngpaste
      ];

      home.activation.linearmouseConfig =
        let
          settings = pkgs.writeText "linearmouse.json" (
            builtins.toJSON {
              schemes = [
                {
                  "if".device = {
                    vendorID = "0x1a7c";
                    productID = "0x0192";
                  };
                  buttons = {
                    universalBackForward = "forwardOnly";
                    mappings = [
                      {
                        trigger.input.button = 5;
                        outcomes.shortPress = "mouse.button.forward";
                      }
                    ];
                  };
                }
                {
                  "if".device = {
                    vendorID = "0x056e";
                    productID = "0x0156";
                  };
                  buttons.mappings = [
                    {
                      trigger.input.button = 2;
                      outcomes = {
                        shortPress.run = "/run/current-system/sw/bin/hex dictation toggle";
                        longPress.run = "/run/current-system/sw/bin/hex dictation cancel";
                      };
                    }
                  ];
                }
              ];
            }
          );
        in
        lib.hm.dag.entryAfter [ "writeBoundary" ] ''
          run /usr/bin/install -d -m 700 "$HOME/.config/linearmouse"
          run /usr/bin/install -m 600 ${settings} "$HOME/.config/linearmouse/linearmouse.json"
        '';

      # Screendrop reads captureHotkey.* via UserDefaults.data(forKey:) (JSON bytes),
      # which nix-darwin's CustomUserPreferences cannot encode as plist <data>.
      home.activation.screendropHotkeys =
        let
          # Modifiers OptionSet: command (1) | shift (8) = 9. Carbon ANSI keyCodes: 5 = 23, 6 = 22.
          hotkeys = {
            area = {
              modifiers = 9;
              keyCode = 18;
            };
            window = {
              modifiers = 9;
              keyCode = 19;
            };
            fullscreen = {
              modifiers = 9;
              keyCode = 20;
            };
            screenRecording = {
              modifiers = 9;
              keyCode = 21;
            };
            textCapture = {
              modifiers = 9;
              keyCode = 23;
            };
            previousArea = {
              modifiers = 9;
              keyCode = 22;
            };
          };
          writeCmds = lib.concatStringsSep "\n" (
            lib.mapAttrsToList (
              action: spec:
              let
                json = builtins.toJSON spec;
              in
              ''
                hex=$(printf '%s' ${lib.escapeShellArg json} | /usr/bin/xxd -p -c 0)
                run /usr/bin/defaults write com.fayazahmed.Screendrop ${lib.escapeShellArg "captureHotkey.${action}"} -data "$hex"
              ''
            ) hotkeys
          );
        in
        lib.hm.dag.entryAfter [ "writeBoundary" ] writeCmds;

      xdg.configFile."telemetry/optional-collection.mobileconfig".source =
        ./optional-collection.mobileconfig;

      home.activation.braveTelemetry = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        run ${pkgs.python3}/bin/python3 ${./brave-telemetry.py}
      '';

      home.activation.firefoxTelemetry = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        for profile in "$HOME/Library/Application Support/Firefox/Profiles/"*; do
          [ -d "$profile" ] || continue
          if [ ! -e "$profile/user.js" ] && [ ! -L "$profile/user.js" ]; then
            run ln -s "$HOME/.config/firefox/user.js" "$profile/user.js"
          elif [ "$(readlink "$profile/user.js")" != "$HOME/.config/firefox/user.js" ]; then
            echo "Firefox telemetry settings conflict: $profile/user.js" >&2
            exit 1
          fi
        done
      '';

      # Set default macOS app associations declaratively.
      # Uses duti because nix-darwin has no built-in file association support
      # and home-manager's xdg.mimeApps is Linux-only.
      #
      # Only extensions with declared system UTIs work — dynamic UTIs (dyn.*)
      # cause duti to fail, which under set -eu aborts the entire home-manager
      # activation (blocking ALL symlink creation including git config).
      # Some formats are therefore covered by broad UTI mappings instead.
      home.activation.defaultAppAssociations = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        set_default_app() {
          local app_id="$1"
          local selector="$2"
          ${pkgs.duti}/bin/duti -s "$app_id" "$selector" all || true
        }

        text_app_id="com.sublimetext.4"
        for ext in md txt json yaml yml csv tsv js ts css; do
          set_default_app "$text_app_id" "$ext"
        done

        # .ts is also MPEG transport stream on macOS; prefer TypeScript in Finder.
        for uti in net.daringfireball.markdown public.plain-text public.json public.yaml public.comma-separated-values-text public.tab-separated-values-text public.css public.mpeg-2-transport-stream; do
          set_default_app "$text_app_id" "$uti"
        done

        media_app_id="com.colliderli.iina"
        for ext in mp4 m4v mkv mov avi webm mpg mpeg m2ts flv wmv mp3 m4a aac flac wav ogg opus; do
          set_default_app "$media_app_id" "$ext"
        done

        for uti in public.movie public.video public.audio public.audiovisual-content; do
          set_default_app "$media_app_id" "$uti"
        done
      '';

      # macOS-specific: use Keychain for git credentials
      programs.git.settings.credential.helper = "osxkeychain";
    };
}
