2. **Expo SDK 55 or later.** Run `npx --yes @expo/agent-cli@latest doctor` to check, and `npx --yes @expo/agent-cli@latest install --fix` to update dependencies. SDK 56+ unlocks the newer `ObserveRoot` / `useObserve` API.
3. **An EAS project.** The app must have `extra.eas.projectId` set in its app config. If not, run `npx --yes eas-cli@latest init` to create one.
