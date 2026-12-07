# ==============================================================================
# macOS (nix-darwin) Configuration — Shared base (both Macs)
# ==============================================================================
#
# Host-neutral foundation imported by every darwinConfiguration. Shared personal
# UI defaults live alongside in darwin-ui.nix (also both Macs); per-host concerns
# live in darwin-desktop.nix (Air) and darwin-server.nix (mini).
#
# The home-manager.users.connorads submodule references `pkgs`/`packages` by
# closing over this function's args (home-manager sets no extraSpecialArgs on
# darwin). The per-host modules add their own home.packages etc. by merging
# further definitions of the same submodule. Non-merging scalars
# (home.username/homeDirectory/stateVersion) are defined HERE, exactly once.
{
  self,
  config,
  pkgs,
  ...
}:
{
  # `command` waits for the encrypted /nix volume; a bare store path fails at boot with EX_CONFIG.
  launchd.daemons.memory-trace.command = "${pkgs.python3}/bin/python3 ${config.home-manager.users.connorads.home.homeDirectory}/.config/tmux/memory_trace.py";
  launchd.daemons.memory-trace.serviceConfig = {
    UserName = "connorads";
    GroupName = "staff";
    EnvironmentVariables.HOME = config.home-manager.users.connorads.home.homeDirectory;
    RunAtLoad = true;
    KeepAlive.SuccessfulExit = false;
    ThrottleInterval = 15;
    StandardErrorPath = "${config.home-manager.users.connorads.home.homeDirectory}/Library/Logs/memory-trace-error.log";
  };

  # -- Fonts --
  fonts.packages = with pkgs; [
    fira-code
    nerd-fonts.fira-code
  ];

  # -- Homebrew (base) --
  # Host-specific casks/masApps/taps live in darwin-desktop.nix. Uninstall
  # cleanup means the server's first switch removes the mini's old desktop casks.
  homebrew = {
    enable = true;
    onActivation = {
      cleanup = "uninstall";
      # Upgrade outdated formulae/casks on activation (drops brew bundle's
      # --no-upgrade). Non-greedy bundle still skips auto_updates casks, so
      # self-updating apps are untouched; only formulae, pinned casks, and
      # casks explicitly marked greedy (see microsoft-teams) are upgraded.
      upgrade = true;
    };
    brews = [
      "granted"
      "mole"
      "podman"
    ];
    casks = [
      "cuadriver"
    ];
  };

  system.primaryUser = "connorads";

  # -- Networking & Firewall --
  networking.applicationFirewall = {
    enable = true;
    enableStealthMode = true;
    allowSigned = true;
    allowSignedApp = false;
  };

  # -- pf Firewall: Block External Access to Dev Server Ports --
  #
  # Dev servers bind 0.0.0.0 by default, so source maps, env vars and debug
  # endpoints reach anyone on the LAN. These rules cover en0/en1 only:
  # loopback still works, and Tailscale peers arrive on utun+ and DO reach
  # these ports - use `ts serve <port>` for deliberate sharing.
  #
  # Disable for LAN testing:
  #   sudo pfctl -a 'com.apple/dev-firewall' -F rules
  # Re-enable:
  #   sudo pfctl -a 'com.apple/dev-firewall' -f /etc/pf.anchors/dev-firewall
  environment.etc."pf.anchors/dev-firewall".text = ''
    # Block external access to common dev server ports on LAN interfaces
    # Localhost (lo0) and Tailscale (utun+) are unaffected
    # Ports: Next.js/React (3000-3003), Astro (4321), Vite (5173), Wrangler (8787)
    #
    # Blocked interfaces: en0 (Ethernet), en1 (WiFi/secondary)
    # macOS machines may have multiple en* interfaces - add more if needed
    dev_ports = "{ 3000, 3001, 3002, 3003, 4321, 5173, 8787 }"
    block return in on en0 proto tcp from any to any port $dev_ports
    block return in on en1 proto tcp from any to any port $dev_ports
  '';

  launchd.daemons.dev-firewall = {
    serviceConfig = {
      Label = "dev.pfctl.dev-firewall";
      ProgramArguments = [
        "/sbin/pfctl"
        "-a"
        "com.apple/dev-firewall"
        "-f"
        "/etc/pf.anchors/dev-firewall"
        "-E"
      ];
      RunAtLoad = true;
    };
  };

  # -- Nix Settings --
  nix.settings.experimental-features = "nix-command flakes";

  # Linux builder VM for building aarch64-linux (e.g., Pi images).
  # Kept as a reference template — enable when cross-building. Enabling it also
  # needs nix.settings.trusted-users to include this user, so remote builds can
  # use the builder.
  # Start manually when needed: sudo launchctl bootstrap system /Library/LaunchDaemons/org.nixos.linux-builder.plist
  nix.linux-builder = {
    enable = false;
    ephemeral = true;
    maxJobs = 4;
    config = {
      virtualisation = {
        darwin-builder = {
          diskSize = 40 * 1024;
          memorySize = 8 * 1024;
        };
        cores = 6;
      };
    };
  };

  nix.gc = {
    automatic = true;
    options = "--delete-older-than 14d";
    interval = {
      Hour = 3;
      Minute = 15;
    };
  };

  nix.optimise = {
    automatic = true;
    interval = {
      Hour = 3;
      Minute = 30;
    };
  };

  # -- Programs --
  programs.zsh = {
    enable = true;
    # Interactive completion and Powerlevel10k are initialised in ~/.zshrc.
    # Avoid repeating compinit/bashcompinit and the system prompt on every shell.
    enableGlobalCompInit = false;
    enableBashCompletion = false;
    promptInit = "";
  };

  # -- Services --
  # enable = false actively disables Remote Login on every activation. Keeping
  # this block (not dropping to null/unmanaged) is what gives BOTH Macs the
  # "no native sshd" posture: the desktop never wants it, and the server reaches
  # in over Tailscale SSH (independent of this). The extraConfig is the intended
  # sshd_config should Remote Login ever be turned on manually.
  services.openssh = {
    enable = false;
    extraConfig = ''
      AuthorizedKeysCommand none
      AuthorizedKeysFile .ssh/authorized_keys
      AuthenticationMethods publickey
      PubkeyAuthentication yes
      PasswordAuthentication no
      KbdInteractiveAuthentication no
      PermitRootLogin no
      AllowUsers connorads
      AllowTcpForwarding no
      AllowAgentForwarding no
      X11Forwarding no
      MaxAuthTries 3
      LoginGraceTime 20s
    '';
  };

  # Must sort before 100-macos.conf, which includes /etc/ssh/crypto/apple.conf
  # (^ecdh-sha2-nistp256). services.openssh.extraConfig writes 100-nix-darwin.conf
  # after it, where OpenSSH's first-match-wins ignores KexAlgorithms.
  environment.etc."ssh/ssh_config.d/050-pqc.conf".text = ''
    Host *
      KexAlgorithms mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com,mlkem768nistp256-sha256,ecdh-sha2-nistp384,ecdh-sha2-nistp521
  '';
  environment.etc."ssh/sshd_config.d/050-pqc.conf".text = ''
    KexAlgorithms mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com,mlkem768nistp256-sha256
  '';

  # -- Tailscale (CLI, no GUI) --
  # Runs open-source `tailscaled` at boot (launchd daemon).
  #
  # NOTE: nix-darwin only runs its *recognised* activation hooks (preActivation,
  # extraActivation, postActivation). An arbitrarily-named
  # `system.activationScripts.tailscale` block is accepted by the module system
  # but never executed — so the firewall-stability copy below lives in the
  # daemon's own launch command, not an activation script.

  launchd.daemons.tailscaled = {
    serviceConfig = {
      Label = "com.tailscale.tailscaled";
      # Firewall-stable launch path:
      # The macOS Application Firewall remembers its "allow incoming connections"
      # verdict for *unsigned* binaries by FILE PATH (there's no code signature
      # to key on, so it falls back to the path). ${pkgs.tailscale} is a
      # content-addressed /nix/store path that changes on every Tailscale bump,
      # so each upgrade looked like a brand-new app and re-fired the firewall
      # prompt — leaving one stale "allow" entry per version. So at launch we
      # refresh a copy at a FIXED path and exec THAT: ALF then has a single
      # stable identity and stops re-prompting across upgrades. The launch
      # (store) path still changes in this plist each upgrade, which is what
      # makes launchd reload the daemon and re-copy the new binary — but ALF only
      # sees the exec'd stable path, so it stays quiet.
      #
      # We copy the inner `.tailscaled-wrapped` (the binary that opens the
      # socket; the `tailscaled` wrapper is just a bash shim adding lsof to PATH,
      # supplied via PATH below). A copy — not a sym/hardlink — is required: ALF
      # resolves links back to the real store path, and /nix is a separate APFS
      # volume so a hardlink can't cross to /usr/local anyway.
      ProgramArguments = [
        "/bin/sh"
        "-c"
        ''
          set -e
          mkdir -p /var/run/tailscale /var/lib/tailscale /usr/local/lib/tailscale
          cp -f ${pkgs.tailscale}/bin/.tailscaled-wrapped /usr/local/lib/tailscale/.tailscaled.new
          chmod 0755 /usr/local/lib/tailscale/.tailscaled.new
          mv -f /usr/local/lib/tailscale/.tailscaled.new /usr/local/lib/tailscale/tailscaled
          exec /usr/local/lib/tailscale/tailscaled --no-logs-no-support --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock
        ''
      ];
      RunAtLoad = true;
      KeepAlive = true;
      StandardOutPath = "/var/log/tailscaled.log";
      StandardErrorPath = "/var/log/tailscaled.err.log";
      # tailscaled shells out to `lsof`; supply the system one (/usr/sbin/lsof)
      # since launching the unwrapped binary bypasses the nix wrapper's PATH.
      EnvironmentVariables = {
        PATH = "/usr/sbin:/usr/bin:/bin:/sbin";
      };
    };
  };

  # -- tmux caffeine lid mode: the root capability --
  # `caffeinate -i` cannot keep this Mac awake with the lid shut. Clamshell sleep
  # is a separate kernel path that never consults power assertions, so the whole
  # assertion family (-i/-s/-d) is structurally unable to stop it: verified here
  # as `Entering Sleep state due to 'Clamshell Sleep'` in `pmset -g log` while a
  # live PreventUserIdleSystemSleep assertion was held. The only lever that works
  # is the SleepDisabled kernel flag, checked before the clamshell path.
  #
  # Exactly two argument vectors, no wildcard: this grants the ability to set and
  # clear that one flag, nothing else. `sudo -n` with no prompt is required, not
  # convenience — the supervisor's trap must clear the flag unattended at 04:00,
  # and the reconciler runs from launchd with no tty, so a Touch ID or password
  # prompt would break the auto-clear and leave the Mac unable to sleep. This
  # adds a rule; it does not relax normal sudo, so the desktop's
  # security.pam.services.sudo_local (Touch ID) is unaffected.
  #
  # Consumed by scripts/caffeine-lib.sh (caffeine_start_lid's supervisor trap)
  # and scripts/caffeine-reconcile.sh. See .config/tmux/docs/caffeine.md.
  environment.etc."sudoers.d/20-caffeine-pmset".text = ''
    ${config.system.primaryUser} ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1
  '';

  # -- tmux-resurrect keepalive (independent save driver) --
  # continuum's autosave is injected into tmux's status-right and advances its
  # save-timestamp unconditionally, so a save path that stops producing files
  # ticks on silently — it did for 3.5 weeks until a kernel panic found no
  # session to restore. This agent makes saving depend on launchd instead: it
  # runs the keepalive every 5 min, which drives save.sh with its errors logged
  # (not swallowed) and reddens the status pill / nags clients when saves go
  # stale. Reaches both Macs because darwin-shared is imported by every darwin
  # config; the mini is the headless dev box the incident happened on.
  #
  # ProgramArguments points at the TRACKED script path, not a nix-store wrapper,
  # so edits to the keepalive take effect next tick without a rebuild. PATH
  # carries the per-user profile (where tmux and GNU stat resolve) plus system
  # bins, /usr/sbin among them because the session-ids hook shells out to `lsof`
  # to find the transcript Codex holds open — same reason tailscaled needs it
  # above, and without it every Codex pane's session id goes silently unrecorded
  # (the hook fails open on a missing tool). LANG supplies the UTF-8 locale
  # launchd otherwise omits entirely, without
  # which tmux sanitises the tabs its format output delimits fields with and every
  # tab-delimited consumer (save.sh, the session-ids hook) parses garbage. A user
  # agent (not a system daemon): it drives the user's tmux server.
  launchd.user.agents.tmux-resurrect-save = {
    serviceConfig = {
      Label = "dev.connorads.tmux-resurrect-save";
      # A store path, not "/bin/bash": launchd needs an absolute
      # ProgramArguments[0] anyway, and /bin/bash does not exist on NixOS. The
      # script re-execs itself under bash >= 5 regardless (docs/adr/0001), so
      # this is about not spreading a macOS-only path, not a live bug.
      ProgramArguments = [
        "${pkgs.bash}/bin/bash"
        "/Users/connorads/.config/tmux/scripts/resurrect-keepalive.sh"
      ];
      StartInterval = 300; # every 5 min, independent of tmux status refresh
      RunAtLoad = true; # save promptly after a crash-reboot / drs
      ProcessType = "Background";
      EnvironmentVariables = {
        PATH = "/usr/sbin:/etc/profiles/per-user/connorads/bin:/run/current-system/sw/bin:/usr/bin:/bin";
        # Keeps tabs intact in tmux format output (see block comment above).
        LANG = "en_GB.UTF-8";
      };
      StandardErrorPath = "/Users/connorads/.cache/tmux-resurrect-save.err.log";
    };
  };

  # -- tmux caffeine reconciler (lid mode's backstop) --
  # Lid mode raises the SleepDisabled kernel flag, which has no process to hang
  # its lifetime on. The supervisor's trap clears it on every ordinary exit; this
  # covers the cases where no trap can run — SIGKILL, crash, kernel panic and
  # reboot — by clearing the flag whenever it is raised with no live lid session
  # behind it. Without it, a panicked Mac comes back up unable to sleep with
  # nothing on screen saying why: exactly the silent never-sleeps failure lid
  # mode exists to avoid creating.
  #
  # RunAtLoad is the load-bearing half, not belt-and-braces: SleepDisabled
  # survives a reboot, so login is the moment that has to be checked. The 5-min
  # StartInterval catches a supervisor killed mid-session. Both are needed —
  # neither the interval alone (a reboot could sit wrong for 5 min) nor load
  # alone (a mid-session kill would never be seen) is sufficient.
  #
  # Same shape as tmux-resurrect-save above: the TRACKED script path so edits
  # take effect next tick without a rebuild, and a PATH carrying the per-user
  # profile plus system bins — /usr/bin for pmset and sudo, which are the whole
  # point of this job. No LANG needed: nothing here parses tab-delimited tmux
  # format output.
  launchd.user.agents.tmux-caffeine-reconcile = {
    serviceConfig = {
      Label = "dev.connorads.tmux-caffeine-reconcile";
      ProgramArguments = [
        "${pkgs.bash}/bin/bash"
        "/Users/connorads/.config/tmux/scripts/caffeine-reconcile.sh"
      ];
      StartInterval = 300; # every 5 min: catches a killed supervisor
      RunAtLoad = true; # covers the panic and reboot cases
      ProcessType = "Background";
      EnvironmentVariables = {
        PATH = "/usr/bin:/etc/profiles/per-user/connorads/bin:/run/current-system/sw/bin:/bin:/usr/sbin";
      };
      StandardErrorPath = "/Users/connorads/.cache/tmux-caffeine-reconcile.err.log";
    };
  };

  # MagicDNS resolver (OSS tailscaled doesn't create this automatically).
  # See: https://github.com/tailscale/tailscale/issues/13461
  #
  # Default priority (1000). The host modules contribute further postActivation
  # text around this one via lib.mkBefore (desktop Spotlight, sorts first) and
  # lib.mkAfter (server pmset, sorts last). Custom-named activation keys are
  # accepted but NEVER executed, so everything must hang off postActivation.text.
  system.activationScripts.postActivation.text = ''
    if ${pkgs.tailscale}/bin/tailscale --socket /var/run/tailscale/tailscaled.sock status --json 2>/dev/null | ${pkgs.jq}/bin/jq -e '.CurrentTailnet.MagicDNSSuffix' >/dev/null 2>&1; then
      DOMAIN=$(${pkgs.tailscale}/bin/tailscale --socket /var/run/tailscale/tailscaled.sock status --json | ${pkgs.jq}/bin/jq -r '.CurrentTailnet.MagicDNSSuffix')
      mkdir -p /etc/resolver
      echo "nameserver 100.100.100.100" > "/etc/resolver/$DOMAIN"
      echo "Created /etc/resolver/$DOMAIN for Tailscale MagicDNS"
    else
      echo "Tailscale not running, skipping MagicDNS resolver setup"
    fi
  '';

  # -- Users & Home Manager (base) --
  # Scalars (username/homeDirectory/stateVersion) and the shared profile import
  # live here exactly once. Host modules merge in home.packages and host-only
  # home settings (defaultAppAssociations, credential helper, ...).
  users.users.connorads.home = "/Users/connorads";
  home-manager = {
    useGlobalPkgs = true;
    useUserPackages = true;
    backupFileExtension = "bak";
    users.connorads =
      { config, ... }:
      {
        imports = [ ./home-shared.nix ];
        home.username = "connorads";
        home.homeDirectory = "/Users/connorads";
        home.stateVersion = "24.11";

        # Point ~/.terminfo at the per-user nix terminfo dir so the login shell
        # finds kitty/ghostty (and any nix-shipped terminal) at startup.
        #
        # The login shell is Apple's /bin/zsh, linked against Apple libncurses,
        # which caches its terminfo search path at startup — before nix's
        # set-environment exports TERMINFO_DIRS. Entries living only in the
        # per-user profile (xterm-kitty) are therefore unreachable when
        # set-environment re-runs `export TERM=$TERM`, so a fresh ssh login emits
        # "can't find terminal definition for xterm-kitty" twice before the
        # prompt. Apple ncurses always probes ~/.terminfo first, and the nix
        # profile's terminfo is already in the hashed layout Apple reads, so this
        # symlink fixes it transparently for plain `ssh`, with no per-terminal
        # upkeep — a future Ghostty is covered once its terminfo is in the profile.
        # Applies to every darwin host: the same Apple-ncurses bug bites any
        # inbound SSH login (mini is just where it surfaced first).
        home.file.".terminfo".source =
          config.lib.file.mkOutOfStoreSymlink "${config.home.profileDirectory}/share/terminfo";

        # pnpm 11 reads its global config only from the macOS-native dir
        # (~/Library/Preferences/pnpm), not ~/.config. Symlink it to the tracked
        # dotfile so the quarantine + trust-policy settings apply on macOS.
        home.file."Library/Preferences/pnpm/config.yaml".source =
          config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/.config/pnpm/config.yaml";

        # Vale always appends its global styles dir to the search path, so a
        # style dropped here is reachable from any repo without copying: one
        # line (`BasedOnStyles = Connorads`) opts a repo in, and refreshes land
        # everywhere because this is a symlink to the one real copy. Inert
        # until named - a style is not a config. macOS path; Linux differs.
        home.file."Library/Application Support/vale/styles/Connorads".source =
          config.lib.file.mkOutOfStoreSymlink "${config.home.homeDirectory}/.config/vale/styles/Connorads";

        xdg.dataFile."lumina-sfx".source = "${pkgs.lumina-sfx}/share/lumina-sfx";
      };
  };

  # Set Git commit hash for darwin-version.
  system.configurationRevision = self.rev or self.dirtyRev or null;

  # Used for backwards compatibility, please read the changelog before changing.
  # $ darwin-rebuild changelog
  system.stateVersion = 5;
}
