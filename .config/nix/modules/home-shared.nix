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
      hook.base-conflict-guard.command = "${config.xdg.configHome}/git/hooks/base-conflict-guard";
      hook.base-conflict-guard.event = "pre-push";
      hook.protected-main-guard.command = "${config.xdg.configHome}/git/hooks/protected-main-guard";
      hook.protected-main-guard.event = "pre-push";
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

  xdg.configFile."git/hooks/base-conflict-guard" = {
    executable = true;
    text = ''
      #!/bin/sh
      # Block pushing a brand-new remote branch that conflicts with the remote default branch.
      # Runs in every repo as a global pre-push config hook (see programs.git above).

      if [ "$ALLOW_BASE_CONFLICT" = "1" ]; then
        exit 0
      fi

      if [ "$(git config --bool guard.allowBaseConflict 2>/dev/null)" = "true" ]; then
        exit 0
      fi

      remote=$1
      default_branch=""
      base_oid=""
      blocked=0

      # A private ref, because a concurrent fetch can replace FETCH_HEAD.
      base_ref="refs/base-conflict-guard/$$"
      trap 'git update-ref -d "$base_ref" 2>/dev/null' EXIT
      trap 'exit 1' HUP INT TERM

      ssh_command=''${GIT_SSH_COMMAND:-$(git config --get core.sshCommand || echo ssh)}

      # The push connection stays open while this hook runs, so anything that may
      # use the network (merge-tree does in a partial clone) gets a deadline and
      # cannot prompt.
      bounded_git() {
        GIT_SSH_COMMAND="$ssh_command -o BatchMode=yes" \
          ${pkgs.coreutils}/bin/timeout -k 1 15 \
          git -c credential.interactive=false "$@" </dev/null 2>/dev/null
      }

      resolve_default_branch() {
        git config --get "remote.$remote.url" >/dev/null 2>&1 || return 1

        base_remote=$remote
        case "$remote" in
          origin|fork|connorads)
            if git config --get remote.upstream.url >/dev/null 2>&1; then
              base_remote=upstream
            fi
            ;;
        esac

        head_ref=$(git symbolic-ref --quiet "refs/remotes/$base_remote/HEAD" 2>/dev/null)
        case "$head_ref" in
          "refs/remotes/$base_remote/"*)
            default_branch=''${head_ref#"refs/remotes/$base_remote/"}
            return 0
            ;;
        esac

        default_branch=$(git config --get worktrunk.default-branch 2>/dev/null)
        default_branch=''${default_branch#refs/heads/}
        [ -z "$default_branch" ] || return 0

        for default_branch in main master dev; do
          git show-ref --verify --quiet "refs/remotes/$base_remote/$default_branch" && return 0
        done
        return 1
      }

      fetch_base() {
        if ! bounded_git fetch --no-tags --no-prune --no-recurse-submodules --no-write-fetch-head \
          --quiet "$base_remote" "+refs/heads/$default_branch:$base_ref"; then
          printf 'base-conflict-guard: could not fetch %s/%s; conflict check skipped.\n' \
            "$base_remote" "$default_branch" >&2
          return 1
        fi
        base_oid=$(git rev-parse --verify --quiet "$base_ref")
      }

      while IFS= read -r line; do
        # Split from the right: the source is whatever was typed, so it can
        # contain spaces, as in "HEAD@{1 hour ago}".
        remote_oid=''${line##* }
        line=''${line% *}
        remote_ref=''${line##* }
        line=''${line% *}
        local_oid=''${line##* }
        local_ref=''${line% *}

        # Only creations: the remote side is all zeros and the local side is not.
        case "$remote_oid" in *[!0]*) continue ;; esac
        case "$local_oid" in *[!0]*) ;; *) continue ;; esac
        case "$remote_ref" in refs/heads/*) ;; *) continue ;; esac

        [ -n "$default_branch" ] || resolve_default_branch || exit 0
        [ "$remote_ref" != "refs/heads/$default_branch" ] || continue
        [ -n "$base_oid" ] || fetch_base || exit 0

        # Exit 1 means conflicts. Anything higher is an error, such as unrelated histories.
        merge_out=$(bounded_git -c core.quotePath=false merge-tree --write-tree --name-only --no-messages "$base_oid" "$local_oid")
        [ "$?" -eq 1 ] || continue
        blocked=1
        conflict_files=$(printf '%s\n' "$merge_out" | sed '1d')

        {
          printf 'push blocked: new branch "%s" conflicts with %s/%s.\n\n' \
            "''${remote_ref#refs/heads/}" "$base_remote" "$default_branch"
          printf 'Conflicting files:\n'
          if [ -n "$conflict_files" ]; then
            printf '%s\n' "$conflict_files" | sed 's/^/  /'
          else
            printf '  (tree/rename conflict; run rebase for details)\n'
          fi
          # Commands name the checked commit: names can hold shell syntax, and a
          # narrow refspec leaves the remote-tracking ref stale.
          if [ "$local_ref" = HEAD ] || [ "$local_ref" = "$(git symbolic-ref --quiet HEAD)" ]; then
            printf '\nRebase the current checkout onto the latest base before pushing:\n'
            printf '  git rebase %s\n\n' "$base_oid"
          else
            printf '\nThe pushed source "%s" is not the current checkout.\n' "$local_ref"
            printf 'Check it out, then rebase it onto %s before pushing.\n\n' "$base_oid"
          fi
        } >&2
      done

      if [ "$blocked" -eq 1 ]; then
        {
          printf 'Escape hatches:\n'
          printf '  - one-off push:  ALLOW_BASE_CONFLICT=1 git push ...\n'
          printf '  - per-repo opt-out: git config guard.allowBaseConflict true\n'
        } >&2
      fi
      exit "$blocked"
    '';
  };

  xdg.configFile."git/hooks/protected-main-guard" = {
    executable = true;
    text = ''
            #!/bin/sh
            if [ "$MAIN_PUSH_OK" = "1" ]; then
              exit 0
            fi

            remote=$1
            url=$2
            if [ -z "$url" ] && [ -n "$remote" ]; then
              url=$(git config --get "remote.$remote.url" 2>/dev/null)
            fi

            block_explicit=0
            if [ "$(git config --bool guard.blockDirectMainPush 2>/dev/null)" = "true" ]; then
              block_explicit=1
            fi

            allow_direct=0
            if [ "$(git config --bool guard.allowDirectMainPush 2>/dev/null)" = "true" ]; then
              allow_direct=1
            fi

            is_local_remote() {
              case "$1" in
                /*|./*|../*|file://*) return 0 ;;
              esac
              return 1
            }

            extract_owner() {
              u=$1
              case "$u" in
                *://*)
                  rest=''${u#*://}
                  case "$rest" in
                    */*) path=''${rest#*/} ;;
                    *) return 1 ;;
                  esac
                  ;;
                *:*)
                  path=''${u#*:}
                  ;;
                *)
                  return 1
                  ;;
              esac
              path=''${path#/}
              case "$path" in
                */*) owner=''${path%%/*} ;;
                *) return 1 ;;
              esac
              [ -n "$owner" ] || return 1
              printf '%s\n' "$owner" | tr '[:upper:]' '[:lower:]'
            }

            block_reason=""
            if [ "$block_explicit" -eq 1 ]; then
              block_reason="guard.blockDirectMainPush is enabled in this repository"
            elif [ "$allow_direct" -eq 1 ]; then
              exit 0
            elif [ -z "$url" ] || is_local_remote "$url"; then
              exit 0
            else
              owner=$(extract_owner "$url" || true)
              if [ "$owner" = "connorads" ]; then
                exit 0
              fi
              if [ -n "$owner" ]; then
                block_reason="remote owner \"$owner\" is not connorads ($url)"
              else
                block_reason="remote \"$url\" is not a personal connorads remote"
              fi
            fi

            resolve_default_branch() {
              head_ref=$(git symbolic-ref --quiet "refs/remotes/$remote/HEAD" 2>/dev/null)
              case "$head_ref" in
                "refs/remotes/$remote/"*)
                  printf '%s\n' "''${head_ref#"refs/remotes/$remote/"}"
                  return 0
                  ;;
              esac
              wt_default=$(git config --get worktrunk.default-branch 2>/dev/null)
              wt_default=''${wt_default#refs/heads/}
              if [ -n "$wt_default" ]; then
                printf '%s\n' "$wt_default"
                return 0
              fi
              return 1
            }

            default_branch=$(resolve_default_branch || true)

            is_protected_ref() {
              case "$1" in
                refs/heads/main|refs/heads/master) return 0 ;;
              esac
              if [ -n "$default_branch" ] && [ "$1" = "refs/heads/$default_branch" ]; then
                return 0
              fi
              return 1
            }

            blocked=0
            while IFS= read -r line; do
              [ -n "$line" ] || continue
              line=''${line% *}
              remote_ref=''${line##* }
              is_protected_ref "$remote_ref" || continue

              blocked=1
              branch=''${remote_ref#refs/heads/}
              printf 'push blocked: direct push to "%s" refused (%s).\n' "$branch" "$block_reason" >&2
            done

            if [ "$blocked" -eq 1 ]; then
              if [ "$block_explicit" -eq 1 ]; then
                cat >&2 <<MSG

      Push a feature branch instead, or override intentionally:
        - one-off push:  MAIN_PUSH_OK=1 git push ...
        - remove repo lock: git config --local --unset guard.blockDirectMainPush
      MSG
              else
                cat >&2 <<MSG

      Push a feature branch and open a draft PR instead, or override intentionally:
        - one-off push:  MAIN_PUSH_OK=1 git push ...
        - per-repo opt-in (untracked in .git/config): git config --local guard.allowDirectMainPush true
      MSG
              fi
            fi
            exit "$blocked"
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
