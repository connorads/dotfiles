Verify from the command line if the currently running app uses the New Architecture: `npx --yes @expo/agent-cli@latest runtime:eval "globalThis.nativeFabricUIManager != null"` -> `true`
