# ==============================================================================
# Shared Home-Manager Configuration
# ==============================================================================
# Common settings for all users across macOS and Linux
{
  pkgs,
  lib,
  config,
  ...
}:
{
  imports = [
    ./telemetry.nix
    ./bb-services.nix
  ];

  xdg.enable = true;

  manual = {
    html.enable = false;
    manpages.enable = false;
    json.enable = false;
  };

  programs.git = {
    enable = true;
    lfs.enable = true;
    signing.format = null;
    settings = {
      user.name = "Connor Adams";
      user.email = "connorads@users.noreply.github.com";
      init.defaultBranch = "main";
      pull.rebase = true;
      push.autoSetupRemote = true;
      # Guards --force-with-lease only (what lazygit sends); plain --force bypasses it.
      push.useForceIfIncludes = true;
      rebase.autosquash = true;
      rebase.updateRefs = true;
      fetch.prune = true;
      fetch.writeCommitGraph = true;
      # Reject malformed / malicious objects on transfer (supply-chain hardening).
      transfer.fsckObjects = true;
      fetch.fsckObjects = true;
      receive.fsckObjects = true;
      diff.algorithm = "histogram";
      diff.colorMoved = "default";
      merge.conflictStyle = "zdiff3";
      rerere.enabled = true;
      branch.sort = "-committerdate";
      tag.sort = "-version:refname";
      column.ui = "auto";
      core.pager = "delta";
      interactive.diffFilter = "delta --color-only";
      delta.navigate = true;
      delta.dark = true;
      delta.line-numbers = true;
      commit.verbose = true;
      # Config-based hook (git >= 2.54): runs in addition to any directory hook,
      # so the guard also covers repos that set core.hooksPath. See the guard
      # script below.
      hook.identity-guard.command = "${config.xdg.configHome}/git/hooks/identity-guard";
      hook.identity-guard.event = "pre-commit";
      filter.claude-settings.clean = "claude-settings-clean";
      filter.claude-settings.smudge = "cat";
      filter.claude-settings.required = true;
      filter.pi-agent-settings.clean = "pi-agent-settings-clean";
      filter.pi-agent-settings.smudge = "cat";
      filter.pi-agent-settings.required = true;
    };
  };

  # Central identity guard: the single source of truth for the commit hook logic.
  # Every repo runs it, via the global hook.identity-guard config hook above -
  # nothing is copied into a repo, so there is one copy to improve and no repo
  # can hold a stale one. home-manager re-points this path on every switch,
  # which is what keeps a nix GC from breaking it.
  xdg.configFile."git/hooks/identity-guard" = {
    executable = true;
    text = ''
      #!/bin/sh
      # Block commits whose author email is not a GitHub noreply address.
      # Runs in every repo as a global pre-commit config hook (see programs.git
      # above), including repos whose core.hooksPath replaces .git/hooks.
      # Why: agents/tools sometimes run `git config user.email <personal>` in a
      # fresh repo, baking a private address into commit metadata.

      # Escape hatch for repos that legitimately need a non-GitHub identity:
      #   git config guard.allowNonGithubEmail true
      if [ "$(git config --bool guard.allowNonGithubEmail 2>/dev/null)" = "true" ]; then
        exit 0
      fi

      # Effective author identity (honours local/global config AND GIT_AUTHOR_EMAIL).
      ident=$(git var GIT_AUTHOR_IDENT 2>/dev/null)
      email=$(printf '%s\n' "$ident" | sed -n 's/.*<\(.*\)>.*/\1/p')

      case "$email" in
        *@users.noreply.github.com) exit 0 ;;
      esac

      cat >&2 <<MSG
      commit blocked: author email "$email" is not a GitHub noreply address.

      This guard stops a personal email leaking into commit metadata. Your global
      git identity already uses the privacy-preserving noreply address, so do NOT
      override user.email per-repo. Fix one of:
        - drop the local override (use the global identity):
            git config --unset user.email
        - or set the noreply explicitly:
            git config user.email "connorads@users.noreply.github.com"

      If this repo really needs a non-GitHub identity, opt out:
        git config guard.allowNonGithubEmail true
      MSG
      exit 1
    '';
  };

  home.packages = [
    pkgs.neovim
    (
      if pkgs.stdenv.hostPlatform.system == "aarch64-darwin" then
        pkgs.callPackage ../packages/fresh-editor.nix { }
      else
        pkgs.fresh-editor
    )
  ];

  programs.atuin = {
    enable = true;
    package =
      if pkgs.stdenv.hostPlatform.system == "aarch64-darwin" then
        pkgs.callPackage ../packages/atuin.nix { }
      else
        pkgs.atuin;
    enableZshIntegration = true;
    flags = [ "--disable-up-arrow" ];
    settings = {
      dialect = "uk";
      update_check = false;
      filter_mode_shell_up_arrow = "session";
      style = "compact";
      inline_height = 20;
      show_help = false;
      enter_accept = true;
    };
  };

  programs.gh = {
    enable = true;
    extensions = [
      pkgs.gh-pr-artifact
      pkgs.gh-stack
    ];
    settings = {
      git_protocol = "ssh";
      aliases = {
        attach = ''!exec gh-attach "$@"'';
        co = "pr checkout";
      };
    };
  };

  programs.gh-dash.enable = true;

  # Per-project env / nix devshells, opt-in via a repo's .envrc. nix-direnv caches
  # `use flake` shells so GC won't evict them. Nothing runs until `direnv allow`
  # approves a given .envrc, so entering an untrusted repo is inert by default.
  programs.direnv = {
    enable = true;
    enableZshIntegration = true;
    nix-direnv.enable = true;
  };

  home.sessionVariables = {
    EDITOR = "micro";
    VISUAL = "micro";

    # Supply-chain guards sit here rather than in .zshrc so that `zsh -c` and
    # agent shells inherit them.
    #
    # uv: abort sync if a locked dependency matches an OSV MAL-* malware
    # advisory. Runs before download, incl. `uv sync --frozen` - the one path
    # exclude-newer (resolution-only) leaves unguarded. Preview feature;
    # UV_MALWARE_CHECK=0 bypasses a one-off.
    UV_MALWARE_CHECK = "1";
    # Stop `hyperframes init` silently refreshing installed skills at scaffold
    # time (--skip-skills is neutered upstream; only this variable opts out).
    # The skill set is vendored and reviewed in ~/.config/skills/vendor.
    HYPERFRAMES_SKIP_SKILLS = "1";
  };

  home.activation.codexConfig = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    if [ -f "$HOME/src/codex-config/codex_config.py" ] && [ -f "$HOME/.config/codex/base.toml" ]; then
      run ${pkgs.python3}/bin/python3 "$HOME/src/codex-config/codex_config.py"
    fi
  '';
}
