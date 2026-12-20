# ==============================================================================
# macOS (nix-darwin) Configuration — Headless server (Mac mini)
# ==============================================================================
#
# Repurposes the M4 Mac mini into an unattended remote dev box reachable only
# over Tailscale SSH and optional Screen Sharing (no native sshd). Imported
# alongside darwin-shared.nix. Screen Sharing requires approval in macOS Settings.
#
# Intended differences vs the old shared desktop config on this host:
#   - no desktop casks/masApps (homebrew cleanup removes them on first switch;
#     the MAS app RunCat Neo is NOT removed — remove manually)
#   - no sudo_local → sudo falls through to password (no Touch ID / key here)
#   - no GUI app packages, no desktop-app UI defaults, no app associations /
#     credential helper (shared personal UI defaults still apply via darwin-ui.nix)
#   - never sleeps, auto-restarts after power loss, manual OS updates only
#
# FileVault is ON (manual `sudo fdesetup enable`; nix-darwin has no option for
# it). Unplanned power loss waits at the pre-boot unlock prompt — use
# `fdesetup authrestart` for planned reboots, never bare `reboot`.
{
  config,
  lib,
  pkgs,
  packages,
  ...
}:
let
  # Uses /usr/bin/* only so the boot daemon runs before encrypted /nix mounts
  # (a /nix/store path fails at boot with EX_CONFIG). The device-id check
  # ensures `.metadata_never_index` is only written to mounted volume roots.
  disableSpotlightScript = ''
    /usr/bin/mdutil -a -i off >/dev/null 2>&1 || true
    /usr/bin/mdutil -i off / >/dev/null 2>&1 || true
    /usr/bin/mdutil -i off /System/Volumes/Data >/dev/null 2>&1 || true
    for vol in "${config.home-manager.users.connorads.home.homeDirectory}/git" "/Volumes/Predator SSD GM7 2TB"; do
      if [ -d "$vol" ] && [ "$(/usr/bin/stat -f %d "$vol" 2>/dev/null)" != "$(/usr/bin/stat -f %d "$(/usr/bin/dirname "$vol")" 2>/dev/null)" ]; then
        /usr/bin/mdutil -i off "$vol" >/dev/null 2>&1 || true
        [ -e "$vol/.metadata_never_index" ] || /usr/bin/touch "$vol/.metadata_never_index" 2>/dev/null || true
      fi
    done
  '';
in
{
  networking.hostName = "Connors-Mac-mini";

  # -- System Packages --
  # Server's own subset (no GUI apps: blender is here for its headless CLI, not
  # its bundle). The tailscaled daemon in darwin-shared.nix also needs
  # pkgs.tailscale, but that is independent of this list.
  environment.systemPackages = [
    pkgs.docker
    pkgs.colima
    pkgs.lazydocker
    pkgs.tart
    pkgs.tailscale
    pkgs.blender
  ];

  # -- Screen Sharing: block physical and peer-to-peer LAN interfaces --
  environment.etc."pf.anchors/dev-firewall".text = lib.mkAfter ''
    screen_sharing_interfaces = "{ en0, en1, en2, en3, en4, en5, en6, en7, bridge0, awdl0, llw0, ap1 }"
    block return in quick on $screen_sharing_interfaces proto tcp from any to any port 5900
    block return in quick on $screen_sharing_interfaces proto udp from any to any port 5900:5902
  '';

  # -- Power: stay awake, but blank + lock the idle display --
  # The box never sleeps (remote dev must stay reachable), but the physical
  # screen turns off after 10 min idle and the session locks, so an unattended
  # headed Mac mini isn't left showing an unlocked desktop. `disablesleep` only
  # gates *system* sleep, not display sleep, so the two coexist.
  #
  # `computer = "never"` is a first-class option; autorestart/disablesleep/etc.
  # are not nix-darwin options, hence the pmset script below.
  power.sleep.computer = "never";

  # Require the login password the moment the display sleeps / screen saver
  # starts (delay 0 = immediate). CustomUserPreferences is used over the
  # `screensaver` options to stay decoupled from nix-darwin option churn.
  system.defaults.CustomUserPreferences."com.apple.screensaver" = {
    askForPassword = 1;
    askForPasswordDelay = 0;
  };

  # pmset via lib.mkAfter (priority 1500) sorts after shared's MagicDNS resolver.
  # Server-only — does not touch the Air.
  #   autorestart 1   — power back on after a power failure
  #   disablesleep 1  — never system-sleep (belt-and-braces with power.sleep.computer)
  #   displaysleep 10 — blank the screen after 10 min idle (pairs with the lock above)
  #   powernap 0      — no Power Nap wake cycles
  system.activationScripts.postActivation.text = lib.mkAfter ''
    /usr/bin/pmset -a autorestart 1 disablesleep 1 displaysleep 10 powernap 0

    /sbin/pfctl -n -f /etc/pf.anchors/dev-firewall
    /sbin/pfctl -a com.apple/dev-firewall -f /etc/pf.anchors/dev-firewall

    # -- mosh-server: allow inbound UDP through the Application Firewall --
    # ALF silently drops inbound UDP to *unsigned* binaries unless they are
    # allow-listed by path (no signature to key on, so it falls back to the
    # path). mosh-server is an adhoc-signed Nix binary, so SSH (TCP, system
    # path) connects but mosh's UDP data channel is dropped — the classic
    # "mosh: Nothing received from server on UDP port" with a working ssh.
    # Its /nix/store path changes on every upgrade, so we re-assert the allow
    # for the current mosh-server each rebuild and prune entries left by prior
    # store paths, keeping the ALF list clean. Server-only: the Air deliberately
    # stays un-mosh-able (no inbound mosh allowed there).
    #
    # The `{ ...; } || true` wrapper is load-bearing: activation runs under
    # `set -e` + `set -o pipefail`, and the prune grep exits non-zero when there
    # is nothing to prune (the common case) — without the guard that aborts the
    # entire activation mid-switch. The wrapper disables `set -e` for the block.
    {
      fw=/usr/libexec/ApplicationFirewall/socketfilterfw
      mosh_server=${pkgs.mosh}/bin/mosh-server
      stale=$("$fw" --listapps 2>/dev/null | grep -oE '/nix/store/[^ ]*mosh[^ ]*/bin/mosh-server' || true)
      for old in $stale; do
        [ "$old" = "$mosh_server" ] || "$fw" --remove "$old" >/dev/null 2>&1 || true
      done
      "$fw" --add "$mosh_server" >/dev/null 2>&1 || true
      "$fw" --unblockapp "$mosh_server" >/dev/null 2>&1 || true
      echo "Allowed mosh-server through Application Firewall: $mosh_server"
    } || true

    {
      ${disableSpotlightScript}
    } || true
  '';

  # -- Spotlight: disable indexing on the headless server --
  # macOS 15+ can reset `mdutil -i off` across reboots and OS updates; RunAtLoad
  # re-asserts at boot and StartOnMount catches external APFS volumes mounting
  # later.
  launchd.daemons.disable-spotlight = {
    serviceConfig = {
      Label = "dev.connorads.disable-spotlight";
      ProgramArguments = [
        "/bin/sh"
        "-c"
        disableSpotlightScript
      ];
      RunAtLoad = true;
      StartOnMount = true;
    };
  };

  # -- OS updates: manual only --
  # Keep automatic *checks* on for visibility, but never auto-download/install
  # or reboot — an unattended FileVault box must not reboot itself into the
  # pre-boot unlock wall.
  system.defaults.SoftwareUpdate.AutomaticallyInstallMacOSUpdates = false;
  system.defaults.CustomUserPreferences."com.apple.SoftwareUpdate" = {
    AutomaticCheckEnabled = true;
    AutomaticDownload = false;
    CriticalUpdateInstall = false;
    ConfigDataInstall = false;
  };

  # `command` waits for the encrypted /nix volume; a bare store path fails at boot with EX_CONFIG.
  launchd.daemons.bb-server.command = "${
    import ./bb-service-launcher.nix {
      inherit pkgs;
      deployedServer = true;
    }
  } server";
  launchd.daemons.bb-server.serviceConfig = {
    UserName = "connorads";
    GroupName = "staff";
    EnvironmentVariables = {
      HOME = config.home-manager.users.connorads.home.homeDirectory;
      USER = "connorads";
      LOGNAME = "connorads";
      PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
    };
    WorkingDirectory = config.home-manager.users.connorads.home.homeDirectory;
    RunAtLoad = true;
    KeepAlive.SuccessfulExit = false;
    ThrottleInterval = 10;
    # launchd's default of 256 open files reaches Node itself: libuv cannot
    # create a thread's kqueue at the limit, and Node does not raise it.
    SoftResourceLimits.NumberOfFiles = 32768;
    HardResourceLimits.NumberOfFiles = 32768;
    StandardOutPath = "${config.home-manager.users.connorads.home.homeDirectory}/Library/Logs/bb-server.log";
    StandardErrorPath = "${config.home-manager.users.connorads.home.homeDirectory}/Library/Logs/bb-server-error.log";
  };

  launchd.daemons.bb-watchdog.serviceConfig = {
    ProgramArguments = [
      "/bin/zsh"
      "-f"
      "${config.home-manager.users.connorads.home.homeDirectory}/.config/zsh/functions/agents/bb-watchdog"
    ];
    UserName = "connorads";
    GroupName = "staff";
    EnvironmentVariables = {
      HOME = config.home-manager.users.connorads.home.homeDirectory;
      PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
    };
    StartInterval = 60;
    StandardOutPath = "${config.home-manager.users.connorads.home.homeDirectory}/Library/Logs/bb-watchdog.log";
    StandardErrorPath = "${config.home-manager.users.connorads.home.homeDirectory}/Library/Logs/bb-watchdog.log";
  };

  # -- Services (later) --
  # Persistent container services aren't wanted yet. When they are, a boot
  # daemon to bring Colima up headlessly goes here, e.g.:
  #
  # launchd.daemons.colima = {
  #   serviceConfig = {
  #     Label = "dev.colima.boot";
  #     ProgramArguments = [ "${pkgs.colima}/bin/colima" "start" ];
  #     RunAtLoad = true;
  #     KeepAlive = false;
  #     StandardOutPath = "/var/log/colima.log";
  #     StandardErrorPath = "/var/log/colima.err.log";
  #   };
  # };

  # -- Home Manager (server additions) --
  # Full toolkit (matches connor@dev). No duti/pngpaste, no defaultAppAssociations,
  # no osxkeychain credential helper (HTTPS remotes + gh's PAT instead).
  home-manager.users.connorads = {
    home.packages = packages.sharedPackages;
    launchd.agents.bb-server.enable = lib.mkForce false;
    programs.gh.settings.git_protocol = lib.mkForce "https";
  };

  # NB: no security.pam.services.sudo_local here (password sudo).
  # services.openssh stays enable = false (inherited from shared); remote access
  # uses Tailscale SSH and optional Screen Sharing. The tailnet policy owns peer access.
}
