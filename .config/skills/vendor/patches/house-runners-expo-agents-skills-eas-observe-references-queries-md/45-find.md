npx --yes eas-cli@latest observe:traces --status error --days 7
npx --yes eas-cli@latest observe:traces --min-duration 2000 --days 7   # read a trace ID from a span
npx --yes eas-cli@latest observe:trace <trace-id>
