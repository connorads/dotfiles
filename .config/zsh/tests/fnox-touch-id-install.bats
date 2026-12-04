#!/usr/bin/env bats

source "$BATS_TEST_DIRNAME/test_helper.bash"

SCRIPT="$FUNCTIONS_DIR/fnox-touch-id-install"

make_install_dir() {
  local dir="$BATS_TEST_TMPDIR/fnox/1.51.0"
  mkdir -p "$dir"
  printf '%s' "$dir"
}

write_packslip() {
  local dir="$1" sha="$2"
  cat >"$dir/.mise-packslip.json" <<EOF
{
  "_type": "https://in-toto.io/Statement/v1",
  "subject": [
    {
      "name": "fnox-touch-id-aarch64-apple-darwin.zip",
      "digest": { "sha256": "$sha" }
    }
  ]
}
EOF
}

setup() {
  setup_test_home
  write_stub uname <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  -s) printf '%s\n' "${STUB_OS:-Darwin}" ;;
  -m) printf '%s\n' "${STUB_ARCH:-arm64}" ;;
  *) printf '%s\n' "${STUB_OS:-Darwin}" ;;
esac
EOF
  write_stub curl <<'EOF'
#!/usr/bin/env bash
printf 'CURL: %s\n' "$*" >>"$TEST_LOG"
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s' "${STUB_ZIP_BODY:-fake-zip-payload}" >"$out"
EOF
  write_stub ditto <<'EOF'
#!/usr/bin/env bash
printf 'DITTO: %s\n' "$*" >>"$TEST_LOG"
dest="${@: -1}"
mkdir -p "$dest/Fnox.app/Contents/MacOS"
printf '#!/bin/sh\n' >"$dest/Fnox.app/Contents/MacOS/fnox"
EOF
  write_stub codesign <<'EOF'
#!/usr/bin/env bash
printf 'CODESIGN: %s\n' "$*" >>"$TEST_LOG"
if [ "${STUB_CODESIGN_FAIL:-0}" = "1" ]; then
  exit 1
fi
if [ "${1:-}" = "-dvv" ]; then
  printf 'Identifier=%s\nTeamIdentifier=%s\n' "${STUB_CS_ID:-dev.jdx.fnox}" "${STUB_CS_TEAM:-4993Y37DX6}" >&2
fi
exit 0
EOF
}

@test "fnox-touch-id-install --help prints usage and exits 0" {
  run "$SCRIPT" --help
  [ "$status" -eq 0 ]
  [[ "$output" == *"fnox-touch-id-install"* ]]
}

@test "fnox-touch-id-install is a no-op on Linux" {
  export STUB_OS=Linux
  local dir
  dir="$(make_install_dir)"
  run "$SCRIPT" "$dir"
  [ "$status" -eq 0 ]
  [ ! -s "$TEST_LOG" ]
  [ ! -e "$dir/Fnox.app" ]
}

@test "fnox-touch-id-install fails closed when packslip lacks the Touch ID asset" {
  local dir
  dir="$(make_install_dir)"
  cat >"$dir/.mise-packslip.json" <<'EOF'
{"subject": [{"name": "fnox-aarch64-apple-darwin.tar.gz", "digest": {"sha256": "abc"}}]}
EOF
  run "$SCRIPT" "$dir"
  [ "$status" -eq 1 ]
  [ ! -s "$TEST_LOG" ]
  [ ! -e "$dir/Fnox.app" ]
}

@test "fnox-touch-id-install fails closed on sha256 mismatch" {
  local dir
  dir="$(make_install_dir)"
  write_packslip "$dir" "0000000000000000000000000000000000000000000000000000000000000000"
  run "$SCRIPT" "$dir"
  [ "$status" -eq 1 ]
  [[ "$output" == *"checksum mismatch"* ]]
  [ ! -e "$dir/Fnox.app" ]
}

@test "fnox-touch-id-install fails closed on wrong TeamIdentifier" {
  local dir sha
  dir="$(make_install_dir)"
  sha="$(printf '%s' 'fake-zip-payload' | shasum -a 256 | awk '{print $1}')"
  write_packslip "$dir" "$sha"
  export STUB_CS_TEAM=EVILTEAM99
  run "$SCRIPT" "$dir"
  [ "$status" -eq 1 ]
  [[ "$output" == *"signature"* ]]
  [ ! -e "$dir/Fnox.app" ]
}

@test "fnox-touch-id-install verifies packslip digest, codesign, and installs Fnox.app" {
  local dir sha
  dir="$(make_install_dir)"
  sha="$(printf '%s' 'fake-zip-payload' | shasum -a 256 | awk '{print $1}')"
  write_packslip "$dir" "$sha"
  run "$SCRIPT" "$dir"
  [ "$status" -eq 0 ]
  [ -f "$dir/Fnox.app/Contents/MacOS/fnox" ]
  grep -q 'fnox-touch-id-aarch64-apple-darwin.zip' "$TEST_LOG"
  grep -q 'CODESIGN: --verify --deep --strict' "$TEST_LOG"
}

@test "fnox-touch-id-install skips download when valid Fnox.app already exists" {
  local dir sha
  dir="$(make_install_dir)"
  sha="$(printf '%s' 'fake-zip-payload' | shasum -a 256 | awk '{print $1}')"
  write_packslip "$dir" "$sha"
  mkdir -p "$dir/Fnox.app/Contents/MacOS"
  printf '#!/bin/sh\n' >"$dir/Fnox.app/Contents/MacOS/fnox"

  run "$SCRIPT" "$dir"
  [ "$status" -eq 0 ]
  ! grep -q '^CURL:' "$TEST_LOG"
}
