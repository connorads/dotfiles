2. Open the route: `npx --yes @expo/agent-cli@latest navigate "/<route>?<params>" --ios`, or argent `launch-app` + `gesture-tap`.
3. Capture: `xcrun simctl io <udid> screenshot native.png`, or `argent run describe --udid <udid>` for structure.

> **Android:** `simctl` is iOS-only. Use an Android emulator: `npx --yes @expo/agent-cli@latest dev --android --go --detach --wait-ready` (or `--dev-client` for a dev build), then `npx --yes @expo/agent-cli@latest navigate "/<route>" --android`. The `Device` line of `dev` names the emulator serial. Capture with `adb -s <serial> exec-out screencap -p > native.png`, and `adb -s <serial> shell screenrecord` for motion.
