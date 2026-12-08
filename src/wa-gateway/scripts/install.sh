#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$HOME/Library/Application Support/wa-gateway"
BIN_PATH="$APP_DIR/wa-gateway"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$PLIST_DIR/dev.connorads.wa-gateway.plist"
LOG_PATH="$HOME/.cache/wa-gateway.log"
LABEL="dev.connorads.wa-gateway"
UID_NUM="$(id -u)"

mkdir -p "$APP_DIR" "$PLIST_DIR" "$HOME/.cache"
chmod 700 "$APP_DIR"

echo "==> Building wa-gateway binary to $BIN_PATH"
(
	cd "$ROOT"
	mise exec -- go build -o "$BIN_PATH" ./cmd/wa-gateway
)
chmod 755 "$BIN_PATH"

echo "==> Writing LaunchAgent plist to $PLIST_PATH"
cat >"$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_PATH}</string>
    <string>--addr</string>
    <string>127.0.0.1:47829</string>
    <string>--admin-token-file</string>
    <string>${APP_DIR}/admin.token</string>
    <string>--grants-file</string>
    <string>${APP_DIR}/grants.json</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${LOG_PATH}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_PATH}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${HOME}/.local/share/mise/shims:/etc/profiles/per-user/${USER}/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
</dict>
</plist>
EOF

echo "==> Bootstrapping LaunchAgent (${LABEL})"
launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
for _ in $(seq 1 25); do
	if ! launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
		break
	fi
	sleep 0.2
done
launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"

echo
echo "wa-gateway installed and started on http://127.0.0.1:47829"
echo "Logs: ${LOG_PATH}"
echo
echo "Full Disk Access (required once):"
echo "  1. Open System Settings -> Privacy & Security -> Full Disk Access."
echo "  2. Add and enable: ${BIN_PATH}"
echo "  3. Do not grant Full Disk Access to terminals, editors, or BB."
echo "  4. Restart the agent if needed: launchctl kickstart -k gui/${UID_NUM}/${LABEL}"
