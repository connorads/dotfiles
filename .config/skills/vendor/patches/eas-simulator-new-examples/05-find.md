API=$(npx --yes eas-cli@latest simulator:get --json --id "$SESSION_ID" | node -e '
