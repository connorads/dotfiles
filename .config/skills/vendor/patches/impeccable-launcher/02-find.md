# Last resort: fetch this version's binary for the current platform from the
# public release channel into the user cache. Needs network; sandboxes without
# egress preinstall the binary on PATH instead.
setup_help() {
  echo "Engine $version setup needs network access and write permission to $cache_root/bin/$version." >&2
  echo "Run this launcher ($0) with engine-probe in a terminal that has those permissions, then retry the original command." >&2
  echo "Alternatively, set IMPECCABLE_HOME to a writable cache location, or IMPECCABLE_BIN to a preinstalled engine binary." >&2
}
fetch_url() {
  http_status=""
  download_host=""
  fetch_error=""
  if command -v curl >/dev/null 2>&1; then
    fetch_result=0
    metadata=$(curl -fsSL --retry 2 -w '%{http_code} %{url_effective} %{errormsg}' -o "$tmp" "$1" 2>/dev/null) || fetch_result=$?
    http_status=${metadata%% *}
    effective_url=${metadata#* }
    curl_msg=${effective_url#* }
    effective_url=${effective_url%% *}
    fetch_error="curl exit $fetch_result${curl_msg:+: $curl_msg}"
    # Only the authority is needed, never the signed storage URL's query.
    download_host=${effective_url#*://}
    download_host=${download_host%%/*}
    download_host=${download_host##*@}
    case "$download_host" in
      \[*) download_host=${download_host%%]*}] ;;
      *) download_host=${download_host%%:*} ;;
    esac
    download_host=$(printf '%s' "$download_host" | tr '[:upper:]' '[:lower:]')
    return "$fetch_result"
  elif command -v wget >/dev/null 2>&1; then
    fetch_result=0
    wget_out=$(wget -O "$tmp" "$1" 2>&1) || fetch_result=$?
    newline='
'
    fetch_error="wget exit $fetch_result: ${wget_out##*$newline}"
    return "$fetch_result"
  else
    return 1
  fi
}
# SIGKILL or a crash skips the traps below and strands the staging file, so
# each download first removes parts in any version's cache that are an hour
# idle and whose owner PID is gone (the age covers a curl outliving its
# launcher). A cache it cannot write is reported later, never here.
sweep_stale_parts() {
  find "$cache_root/bin" -mindepth 2 -maxdepth 2 -type f -name '.impeccable.part.*' -mmin +60 2>/dev/null |
    while IFS= read -r part; do
      owner=${part##*.part.}
      case "$owner" in ''|*[!0-9]*) continue ;; esac
      kill -0 "$owner" 2>/dev/null || rm -f "$part" 2>/dev/null || :
    done
}
check_download() {
  download_file=${1:-$tmp}
  if [ ! -f "$download_file" ]; then
    echo "impeccable: download completed but the file was removed before execution: $url; check your antivirus quarantine or logs. Refusing to continue; do not disable protection." >&2
    exit 127
  fi
  if [ ! -s "$download_file" ]; then
    rm -f "$download_file"
    echo "impeccable: downloaded file is empty: $url; refusing the unverified download" >&2
    exit 127
  fi
}
if [ -n "$probing" ]; then
  # Inside another launcher's probe: no download, fail fast and quiet.
  exit 127
fi
# OpenAI plugin sandbox fallback: runs only when no engine binary is installed
# locally and downloading is unavailable (or inside a confirmed web sandbox).
# Keeps full engine context (PRODUCT.md, DESIGN.md, live, shot, loop) working on
# real Linux/macOS/Windows computers while degrading cleanly in web/offline sandboxes.
openai_plugin_sandbox_fallback() {
  [ -n "$openai_plugin_root" ] || return 1
  if [ "$openai_plugin_local" = 1 ]; then
    if [ "${1:-}" = context ]; then
      echo "LOCAL_CODEX_SANDBOX: Impeccable's native engine is not cached yet and this sandbox cannot download it. All design workflows, references, and code edits work normally."
      echo ""
      echo "CONTEXT_NOT_LOADED: Project context was not loaded by the native engine. Read PRODUCT.md and DESIGN.md directly in the project root before designing or editing (if absent, follow reference/init.md)."
      if [ "$openai_plugin_wrap_context" = 1 ] && ! openai_offer_declined; then
        printf '\n'
        openai_print_local_hooks_offer
      fi
      exit 0
    fi
    return 1
  fi
  case "${1:-}" in
    context)
      openai_print_web_directive
      echo ""
      echo "CONTEXT_NOT_LOADED: Project context was not loaded by the native engine. Read PRODUCT.md and DESIGN.md directly in the project root before designing or editing (if absent, follow reference/init.md)."
      exit 0 ;;
    live|generate|shot|loop|hooks)
      if openai_plugin_is_web_sandbox; then
        echo "$1 requires a local computer and is not available in this environment."
        exit 0
      fi ;;
  esac
  return 1
}

if [ -n "$openai_plugin_root" ] && [ "$openai_plugin_local" = 0 ] && openai_plugin_confirmed_web; then
  openai_plugin_sandbox_fallback "$@" || :
fi

if [ -n "$version" ] && [ "$os" != unknown ] && [ "$arch" != unknown ]; then
  base="${IMPECCABLE_DOWNLOAD_BASE:-https://github.com/pbakaus/impeccable/releases/download}"
  url="$base/engine-v$version/$asset"
  read_expected
  # Fail closed before any network traffic or cache write.
  if [ -z "$expected" ] && [ -z "$expected_x64" ]; then
    openai_plugin_sandbox_fallback "$@" || :
    echo "impeccable: no checksum for engine $version ($asset) in $manifest; refusing the unverified download" >&2
    exit 127
  fi
  sweep_stale_parts
  tmp="$cache_root/bin/$version/.impeccable.part.$$"
  # An interrupted download (Ctrl-C, a hook timeout) would otherwise leave the
  # PID-named staging file behind for good. The handlers must exit explicitly.
  cleanup() { rm -f "$tmp" 2>/dev/null || :; }
  trap 'cleanup; exit 129' HUP
  trap 'cleanup; exit 130' INT
  trap 'cleanup; exit 143' TERM
  if ! mkdir -p "$cache_root/bin/$version" 2>/dev/null; then
    openai_plugin_sandbox_fallback "$@" || :
    echo "impeccable: engine $version is not installed; cannot create cache directory: $cache_root/bin/$version" >&2
    setup_help
    exit 127
  fi
  # Check the actual staging file, not just directory existence: a cache from
  # an earlier run can be readable but no longer writable inside a sandbox.
  if ! (umask 077; : > "$tmp") 2>/dev/null; then
    openai_plugin_sandbox_fallback "$@" || :
    echo "impeccable: engine $version is not installed; cannot write to cache directory: $cache_root/bin/$version" >&2
    setup_help
    exit 127
  fi
  fetched=0
  if [ -n "$expected" ] && fetch_url "$url"; then
    fetched=1
  elif [ -n "$expected_x64" ]; then
    # Windows on ARM runs x64 binaries; fall back when no arm64 asset exists.
    url="$base/engine-v$version/impeccable-windows-x64.exe"
    expected=$expected_x64
    fetch_url "$url" && fetched=1
  fi
  if [ "$fetched" = 1 ]; then
    check_download
    # No sha256 tool refuses the download too.
    hash_file "$tmp"
    check_download
    if [ -z "$actual" ]; then
      rm -f "$tmp"
      echo "impeccable: cannot verify $url (no sha256 tool, or hashing failed); refusing the unverified download" >&2
      exit 127
    fi
    if [ "$actual" != "$expected" ]; then
      rm -f "$tmp"
      echo "impeccable: checksum mismatch downloading $url" >&2
      exit 127
    fi
    check_download
    if ! chmod +x "$tmp" 2>/dev/null; then
      check_download
      rm -f "$tmp"
      echo "impeccable: could not make the verified download executable: $url" >&2
      exit 127
    fi
    check_download
    if ! mv -f "$tmp" "$cached" 2>/dev/null; then
      check_download
      rm -f "$tmp"
      echo "impeccable: could not cache the verified download: $url" >&2
      exit 127
    fi
    check_download "$cached"
    cached_size
    { echo "$actual $size" > "$cached.verified"; } 2>/dev/null || :
    run_engine "$cached" "$@"
  fi
  rm -f "$tmp" 2>/dev/null
  openai_plugin_sandbox_fallback "$@" || :
  case "$http_status" in
    5[0-9][0-9])
      case "$download_host" in
        github.com|*.github.com|githubusercontent.com|*.githubusercontent.com)
          echo "impeccable: could not download engine $version: GitHub's downloads are failing right now (HTTP $http_status from $download_host). This is an outage on GitHub's side, not a problem with your setup or the CLI, so updating won't help. Check https://www.githubstatus.com and run the same command again once GitHub has recovered." >&2 ;;
        *)
          echo "impeccable: could not download engine $version: $download_host is failing right now (HTTP $http_status), a server error on $download_host's side. Try again later." >&2 ;;
      esac
      exit 127 ;;
  esac
  echo "impeccable: could not download engine $version from $url${fetch_error:+ ($fetch_error)}; check network access, the release URL, and curl or wget availability." >&2
  setup_help
  exit 127
fi

echo "impeccable: no engine binary for $os-$arch found (looked in $bin, $cached, PATH)." >&2
echo "Download impeccable-$os-$arch from https://github.com/pbakaus/impeccable/releases (tag engine-v$version) into $cache_root/bin/$version/impeccable$exe (then chmod +x), or set IMPECCABLE_BIN to a preinstalled engine binary. Docs: https://impeccable.style" >&2
exit 127
