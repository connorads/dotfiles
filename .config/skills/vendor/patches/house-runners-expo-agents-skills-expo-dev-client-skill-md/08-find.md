```bash
# Simulator or emulator: start the dev server and open the dev client (or --android; add --device <serial> for an Android phone)
npx --yes @expo/agent-cli@latest dev --ios --dev-client --detach --wait-ready

# Physical iPhone: start the dev server, then scan the QR code with the dev client
npx --yes @expo/agent-cli@latest start --dev-client
```

If no dev client is installed, `dev` builds one on this machine. If this machine cannot build, `dev` only describes an EAS build. It runs one only with `--eas`, which uses EAS credits. Run `dev --ios --dev-client --plan` first, with no dev server running, to see what it will do.

To open a route in the running dev client, run `npx --yes @expo/agent-cli@latest navigate /<route>`.
