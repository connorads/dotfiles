# ==============================================================================
# Apple Intelligence opt-outs and UAF model pruning (both Macs)
# ==============================================================================
{ pkgs, ... }:
let
  uaf-prune = pkgs.stdenv.mkDerivation {
    pname = "uaf-prune";
    version = "0.1.0";
    src = ../uaf-prune;
    buildPhase = ''
      runHook preBuild
      $CC -O2 -Wall -Wextra -fobjc-arc -framework Foundation main.m -o uaf-prune
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      install -Dm755 uaf-prune "$out/bin/uaf-prune"
      runHook postInstall
    '';
  };
in
{
  environment.systemPackages = [ uaf-prune ];

  system.defaults.CustomUserPreferences = {
    "com.apple.assistant.support" = {
      "Assistant Enabled" = false;
    };
    "com.apple.Siri" = {
      StatusMenuVisible = false;
      VoiceTriggerUserEnabled = false;
    };
    "com.apple.assistant.backedup" = {
      "Enable Offline Mode For Apple Intelligence" = true;
    };
    "group.com.apple.mail" = {
      DisableAutomaticMessageSummarization = true;
      PersonalizedSmartReplies = false;
    };
    "com.apple.MobileSMS" = {
      messageSummarizationEnabled = false;
    };
    "group.com.apple.usernoted" = {
      summarize_previews = false;
    };
  };

  # User agent rather than a system daemon: macOS 27.3 restricts the root
  # subscription XPC endpoint to Apple-signed binaries, leaving siriknowledged's
  # per-user com.apple.siri.uaf.service endpoint.
  launchd.user.agents.uaf-prune = {
    serviceConfig = {
      Label = "dev.connorads.uaf-prune";
      ProgramArguments = [
        "${uaf-prune}/bin/uaf-prune"
        "prune"
      ];
      StartCalendarInterval = [
        {
          Hour = 4;
          Minute = 30;
        }
      ];
      ProcessType = "Background";
      StandardOutPath = "/Users/connorads/.cache/uaf-prune.log";
      StandardErrorPath = "/Users/connorads/.cache/uaf-prune.log";
    };
  };
}
