eas observe:traces --days 7

# Failed requests
eas observe:traces --status error --days 7

# Slow requests to one host
eas observe:traces --host api.example.com --min-duration 1000

# Server errors, only root spans
eas observe:traces --http-status 500 --http-status 503 --root-only

# The requests of one session
eas observe:traces --session-id <session-id>
