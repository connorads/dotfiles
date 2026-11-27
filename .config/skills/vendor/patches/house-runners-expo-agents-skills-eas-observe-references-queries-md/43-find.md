npx --yes eas-cli@latest observe:traces --days 7

# Failed requests
npx --yes eas-cli@latest observe:traces --status error --days 7

# Slow requests to one host
npx --yes eas-cli@latest observe:traces --host api.example.com --min-duration 1000

# Server errors, only root spans
npx --yes eas-cli@latest observe:traces --http-status 500 --http-status 503 --root-only

# The requests of one session
npx --yes eas-cli@latest observe:traces --session-id <session-id>
