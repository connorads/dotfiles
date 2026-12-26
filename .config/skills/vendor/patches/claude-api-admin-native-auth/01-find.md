**Interactive OAuth token** - log in with the `ant` CLI under a dedicated profile (keeps routine commands from running with elevated access), then export the token. Tokens are short-lived; on 401, re-run the export. Profile and scope mechanics (`--admin` versus `--scope`, switching profiles): `shared/anthropic-cli.md`.

```bash
ant profile list   # note the active profile, marked *
ant auth login --profile admin --scope "org:admin" --base-url https://api.anthropic.com
ant profile set base_url https://api.anthropic.com --profile admin   # an existing profile keeps the base URL of its first login
unset ANTHROPIC_BASE_URL   # otherwise a proxy or gateway named there gets the admin token
export ANTHROPIC_AUTH_TOKEN=$(ant auth print-credentials --profile admin --access-token)
# When done: unset ANTHROPIC_AUTH_TOKEN, then ant profile activate <the profile marked before the login, or another if none or admin was marked>; with no other profile, env -u ANTHROPIC_BASE_URL ant auth logout --all (removes every profile and credential)
# Then set ANTHROPIC_BASE_URL again if it was set, or close this shell: until then its calls skip that proxy or gateway
```
