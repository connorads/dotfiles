**An unset `ANTHROPIC_API_KEY` does NOT mean there are no credentials.** Current SDKs and the `ant` CLI resolve credentials in this order (first match wins): `ANTHROPIC_API_KEY` -> `ANTHROPIC_AUTH_TOKEN` -> the profile named by `ANTHROPIC_PROFILE` -> Workload Identity Federation env vars -> (`ant` only) cloud platform settings -> the active profile from `ant auth login`, else `default`.

**When you need to call the API and `ANTHROPIC_API_KEY` is unset, don't ask the user for a key.** First run `ant auth status` and read its `Credentials` block, not the `Active profile:` line. If the block has an `(active)` row:

- **SDK code or `ant` CLI:** just run it. The zero-arg client constructor and every `ant ...` subcommand pick up that credential automatically (a platform row needs that platform's SDK client).
- **Raw `curl` / HTTP (`Profile` row):** get a short-lived token with `ant auth print-credentials --access-token` and send it as `Authorization: Bearer <token>` (not `x-api-key:` - converting a curl from an API key is a header change, not a key swap). If the call answers 401, try adding `anthropic-beta: oauth-2025-04-20`, as the Python and TypeScript SDKs do. Always pass `--access-token`; the no-flag form prints JSON, not a bare token.

Only ask the user for a key if `ant auth status` reports no `(active)` credential (or `ant` itself isn't installed). Suggest `ant auth login` as the first option - it stores a profile under `~/.config/anthropic/` that the SDKs read automatically - and an exported `ANTHROPIC_API_KEY` as the alternative.
