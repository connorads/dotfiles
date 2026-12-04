#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

# shellcheck disable=SC1091
source "$BATS_TEST_DIRNAME/test_helper.bash"

GH_ATTACH="$FUNCTIONS_DIR/git/gh-attach"

setup() {
  setup_test_home
  export GH_LOG="$BATS_TEST_TMPDIR/gh.log"
  export GH_REPO_ID="123456"
  export GH_HTML_URL="https://github.com/acme/widgets"
  export GH_UPLOAD_URL="https://github.com/user-attachments/assets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
  : >"$GH_LOG"

  write_stub gh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
{
  printf 'gh'
  for arg in "$@"; do
    printf ' <%s>' "$arg"
  done
  printf '\n'
} >>"$GH_LOG"

for arg in "$@"; do
  case "$arg" in
    https://uploads.*/user-attachments/assets*)
      printf '%s\n' "$GH_UPLOAD_URL"
      exit 0
      ;;
    repos/\{owner\}/\{repo\})
      printf '%s\037%s\n' "$GH_REPO_ID" "$GH_HTML_URL"
      exit 0
      ;;
    repos/*)
      printf '%s\n' "$GH_REPO_ID"
      exit 0
      ;;
  esac
done

echo "gh stub: unexpected args: $*" >&2
exit 99
EOF
}

@test "--help prints usage without calling gh" {
  run "$GH_ATTACH" --help

  [ "$status" -eq 0 ]
  [[ "$output" == *"usage: gh-attach"* ]]
  [ ! -s "$GH_LOG" ]
}

@test "no file arguments errors without calling gh" {
  run "$GH_ATTACH"

  [ "$status" -eq 1 ]
  [[ "$output" == *"at least one file"* ]]
  [ ! -s "$GH_LOG" ]
}

@test "uploads a png using cwd repo and prints asset URL" {
  local img="$BATS_TEST_TMPDIR/shot.png"
  printf 'png-bytes' >"$img"

  run "$GH_ATTACH" "$img"

  [ "$status" -eq 0 ]
  [ "$output" = "$GH_UPLOAD_URL" ]
  grep -Fq 'gh <api> <repos/{owner}/{repo}>' "$GH_LOG"
  grep -Fq 'https://uploads.github.com/user-attachments/assets?name=shot.png&content_type=image%2Fpng&repository_id=123456' "$GH_LOG"
  grep -Fq '<Content-Length: 9>' "$GH_LOG"
  grep -Fq '<Content-Type: application/octet-stream>' "$GH_LOG"
  grep -Fq '<Accept: application/vnd.github+json>' "$GH_LOG"
  grep -Fq "<--input> <$img>" "$GH_LOG"
}

@test "-R owner/repo skips cwd lookup and URL-encodes spaces and svg+xml" {
  local svg="$BATS_TEST_TMPDIR/my chart.svg"
  printf '<svg/>' >"$svg"

  run "$GH_ATTACH" -R acme/widgets "$svg"

  [ "$status" -eq 0 ]
  [ "$output" = "$GH_UPLOAD_URL" ]
  grep -Fq 'gh <api> <--hostname> <github.com> <repos/acme/widgets>' "$GH_LOG"
  grep -Fq 'name=my%20chart.svg&content_type=image%2Fsvg%2Bxml&repository_id=123456' "$GH_LOG"
}

@test "-R tenant.ghe.com/owner/repo uploads to tenant upload host" {
  local img="$BATS_TEST_TMPDIR/demo.webp"
  printf 'webp' >"$img"

  run "$GH_ATTACH" --repo tenant.ghe.com/acme/widgets "$img"

  [ "$status" -eq 0 ]
  grep -Fq 'gh <api> <--hostname> <tenant.ghe.com> <repos/acme/widgets>' "$GH_LOG"
  grep -Fq 'https://uploads.tenant.ghe.com/user-attachments/assets?name=demo.webp&content_type=image%2Fwebp&repository_id=123456' "$GH_LOG"
}

@test "rejects GitHub Enterprise Server hosts before uploading" {
  local img="$BATS_TEST_TMPDIR/demo.png"
  printf 'png' >"$img"

  run "$GH_ATTACH" -R ghe.internal.example/acme/widgets "$img"

  [ "$status" -eq 1 ]
  [[ "$output" == *"not supported on GitHub Enterprise Server"* ]]
  [ ! -s "$GH_LOG" ]
}

@test "--md formats images with default or custom alt text and videos as bare URL" {
  local img1="$BATS_TEST_TMPDIR/login.error.png"
  local img2="$BATS_TEST_TMPDIR/after.jpg"
  local vid="$BATS_TEST_TMPDIR/flow.mp4"
  printf 'a' >"$img1"
  printf 'b' >"$img2"
  printf 'c' >"$vid"

  run "$GH_ATTACH" -R acme/widgets --md "$img1" "${img2}#After fix" "$vid"

  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "![login error]($GH_UPLOAD_URL)" ]
  [ "${lines[1]}" = "![After fix]($GH_UPLOAD_URL)" ]
  [ "${lines[2]}" = "$GH_UPLOAD_URL" ]
}

@test "preserves literal # in an existing filename" {
  local img="$BATS_TEST_TMPDIR/issue#42.png"
  printf 'png' >"$img"

  run "$GH_ATTACH" -R acme/widgets --md "$img"

  [ "$status" -eq 0 ]
  [ "$output" = "![issue#42]($GH_UPLOAD_URL)" ]
  grep -Fq 'name=issue%2342.png' "$GH_LOG"
}

@test "rejects alt text on videos before uploading anything" {
  local img="$BATS_TEST_TMPDIR/ok.png"
  local vid="$BATS_TEST_TMPDIR/clip.mp4"
  printf 'a' >"$img"
  printf 'b' >"$vid"

  run "$GH_ATTACH" -R acme/widgets "$img" "${vid}#demo"

  [ "$status" -eq 1 ]
  [[ "$output" == *"cannot set alt text on video"* ]]
  [ ! -s "$GH_LOG" ]
}

@test "rejects unsupported extension before uploading earlier valid files" {
  local img="$BATS_TEST_TMPDIR/ok.png"
  local txt="$BATS_TEST_TMPDIR/notes.txt"
  printf 'a' >"$img"
  printf 'b' >"$txt"

  run "$GH_ATTACH" -R acme/widgets "$img" "$txt"

  [ "$status" -eq 1 ]
  [[ "$output" == *"unsupported file type"* ]]
  [ ! -s "$GH_LOG" ]
}

@test "rejects empty files before calling gh" {
  local empty="$BATS_TEST_TMPDIR/empty.png"
  : >"$empty"

  run "$GH_ATTACH" -R acme/widgets "$empty"

  [ "$status" -eq 1 ]
  [[ "$output" == *"empty file"* ]]
  [ ! -s "$GH_LOG" ]
}

@test "rejects images over 10 MiB before calling gh" {
  local big="$BATS_TEST_TMPDIR/big.png"
  truncate -s 10485761 "$big"

  run "$GH_ATTACH" -R acme/widgets "$big"

  [ "$status" -eq 1 ]
  [[ "$output" == *"exceeds 10 MiB"* ]]
  [ ! -s "$GH_LOG" ]
}

@test "works when autoloaded as a zsh function" {
  local img="$BATS_TEST_TMPDIR/shot.png"
  printf 'png' >"$img"

  run_zsh_function "$GH_ATTACH" -R acme/widgets "$img"

  [ "$status" -eq 0 ]
  [ "$output" = "$GH_UPLOAD_URL" ]
}
