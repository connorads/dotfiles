Most Expo apps work in Expo Go without any custom native code. Before you make a custom build with `npx --yes @expo/agent-cli@latest dev --ios --dev-client` (or `--android`):

1. **Check Expo Go support**: Run `npx --yes @expo/agent-cli@latest status`. It says whether the project runs in Expo Go and whether a change needs a rebuild
2. **Start with Expo Go**: Run `npx --yes @expo/agent-cli@latest start` and scan the QR code with Expo Go
3. **Check if features work**: Test your app thoroughly in Expo Go
4. **Only create custom builds when required** - see below. Stop the Expo Go dev server first with `npx --yes @expo/agent-cli@latest dev:stop`: `dev` does not run while this project's dev server runs
