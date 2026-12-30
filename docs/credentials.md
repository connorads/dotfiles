# Command credentials

fnox loads command credentials from local encrypted values in
`~/.config/fnox/config.toml`. Always pass `-g` (`--global`) to `fnox set` for
global credentials so it writes there instead of creating a stray `~/fnox.toml`.
Keep encrypted values and private identities outside Git.
See the private machine runbook for device enrolment and recovery details.

New command credentials use fnox rather than exports in `.zshrc.local`.
Existing credentials stay in place until their consumers pass migration tests.
Keep application-managed OAuth sessions and SSH keys in their native stores.

Use `fnox exec -- <command>` to decrypt credentials into a command's environment.
The command and its children can read their credentials. Direct injection adds
no proxy size limit and does not buffer media streams.
Select only the credentials each command needs. `fnox exec` loads all eligible
secrets from the active configuration.

## Launching consumers

Prefix commands that need credentials with `fnox exec --`:

```sh
fnox exec -- pi
fnox exec -- opencode
fnox exec -- python3 path/to/script.py
```

The selected command receives every credential in the current global config.
These prefixes are explicit; ordinary launches do not load fnox automatically.
Restart existing consumers and shells after removing plaintext exports.
Existing processes keep their inherited credentials until they exit.

Migration checks verify exact delivery with inherited credential variables removed.
A non-billable ElevenLabs voice-listing request verifies API access. Speech
generation requires a separate billable check.

## Device authentication

mise installs fnox and age. On macOS, the fnox `postinstall` hook
(`fnox-touch-id-install`) downloads the version-matched `Fnox.app` helper,
verifies its SHA-256 against `.mise-packslip.json` and its Apple Developer ID
signature (`dev.jdx.fnox`), and installs it beside the `fnox` binary.

Interactive Macs hold a device-bound X25519 `age` private key inside the macOS
Data Protection Keychain through `[providers.keychain]` (`touch_id = true`),
referenced from `[providers.age]` via
`identity = { provider = "keychain", value = "age-key" }`. `Fnox.app` displays
the invoking command, directory and Keychain entry before verifying Touch ID.
Test identity access from background jobs before enrolment.

After adding or replacing credentials, run `fnox reencrypt --provider age` for
the `default` profile. Named profiles are not included in a bare `reencrypt`;
run `fnox -P <profile> --no-defaults reencrypt --provider age` for each profile.

The fnox memory cache is enabled with `socket_scope = "user"`, a 30-minute
daemon idle timeout, a 10-minute sliding entry TTL (`cache_ttl = "10m"`), and a
30-minute absolute cap (`max_cache_ttl = "30m"`). One user-scoped daemon serves
all cached profiles while keeping entries isolated by profile and
`--no-defaults`, so `fnox daemon status` and `fnox daemon stop` cover every
profile at once. Repeated reads extend the sliding TTL up to the 30-minute cap,
after which the entry expires and requires a fresh decrypt.

High-blast-radius credentials live under `[profiles.sensitive.secrets]` with a
5-minute sliding TTL (`cache_ttl = "5m"`) and a 15-minute absolute cap
(`max_cache_ttl = "15m"`). They are excluded from ordinary `fnox exec` runs.
Run them explicitly with `fnox -P sensitive --no-defaults exec -- <command>`.

Run `fnox daemon stop` to drop the cache immediately. Use `--no-daemon` to bypass
it for one command. Children retain inherited credentials for their lifetime,
even after cache expiry. Other processes running as your user can request
cached credentials.

## GitHub API rate-limit PAT

`MISE_GITHUB_TOKEN` holds a zero-permission fine-grained GitHub PAT that lifts
the public GitHub API ceiling from 60/hr to 5,000/hr for `mise`, Homebrew bottle
attestation and `nix-pin-bump`. `up` fetches `MISE_GITHUB_TOKEN` once from
global fnox and reuses it for `HOMEBREW_GITHUB_API_TOKEN` when unset, so
`HOMEBREW_GITHUB_API_TOKEN` is not stored separately in fnox.

Store `MISE_GITHUB_TOKEN` in `~/.config/fnox/config.toml` as a bare `default`
entry with no `provider` or `value` field:

```toml
MISE_GITHUB_TOKEN = { default = "<PAT>", description = "Zero-permission GitHub PAT for up (API rate limit)" }
```

This avoids Touch ID on `fnox get MISE_GITHUB_TOKEN`, works over SSH and on
headless Linux, keeps the PAT inside `~/.config/fnox` (untracked and on `srt`'s
`denyRead` list) and hides the value in `fnox list` output (unlike
`provider = "plain"`, which prints the raw token in the `Provider Key` column).
Rotate it with `fnox set -g MISE_GITHUB_TOKEN --default <PAT>`; omitting
`--default` falls back to `default_provider = "age"` and re-enables Touch ID.

## ElevenLabs

Use direct injection for voice listing and speech generation:

```sh
fnox exec -- elevenlabs voices get_all
fnox exec -- elevenlabs say "Hello" --output /tmp/hello.mp3
```

Speech generation consumes ElevenLabs credits. Direct injection does not isolate
an agent from files or other processes running as your user.

## Cloudflare

Keep `cf` and `wrangler` logged out of their default OAuth profiles so unbound
commands fail fast. Store account-scoped API tokens (`CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`) under named global fnox profiles (`cf-<account>-read`,
`cf-<account>-write`, and `cf-<account>-ai`), never under top-level `[secrets]`.
Workers Builds (`/accounts/{id}/builds/*`) rejects account-owned tokens, so
store a narrow single-account **user-owned** token under `cf-<account>-builds`
(`Account Settings: Read`, `Workers Scripts: Read`, `Workers Builds
Configuration: Edit`) with `cache_ttl = "1m"` and `max_cache_ttl = "2m"`.

Use `cf-as` (dual-mode PATH command in `.config/zsh/functions/cf-as`) to run
Cloudflare commands and manage tokens:

```sh
cf-as list                                    # list configured cf-* profiles
cf-as main-read cf workers list               # cached read-only execution (10m/30m TTL)
cf-as main-write wrangler deploy              # short-cached write execution (1m/2m TTL)
cf-as main-builds cf builds tokens list       # Workers Builds API (user token, 1m/2m TTL)
cf-as main-ai cf ai models list               # Workers AI / AI Gateway inference (10m/30m TTL)
cf-as setup main-read                         # opens pre-filled token URL, stores token + account ID
cf-as setup main-builds --account <id>        # opens pre-filled single-account user token URL
cf-as setup main-ai                           # opens Workers AI + AI Gateway token URL
cf-as setup acme-read --account <account-id>  # skips the dashboard account picker
cf-as rotate main-write                       # re-opens the saved token URL and updates the token
cf-as token-url write --name "CI Deploy"      # prints a pre-filled Account API token URL
```

`cf-as` passes `--no-defaults` and `--only 'CLOUDFLARE_*'` so unrelated global
secrets never enter Cloudflare commands. Caching and TTLs live in
`~/.config/fnox/config.toml`: read-only and AI profiles (`*-read`, `*-ro`, `*-ai`)
inherit the default 10m/30m cache TTL, while write profiles (`*-write`) set per-secret
`cache_ttl = "1m"` and `max_cache_ttl = "2m"` so deploy bursts need one Touch ID
prompt and expire quickly. Keep production accounts read-only locally and
deploy them from GitHub Actions using an account-owned API token in GitHub
Secrets. Pin `account_id` in each repo's `wrangler.jsonc` or
`cloudflare.config.ts` as a failsafe.

Durable Object Data Studio queries and offline `cf durable-objects export` require
Worker Editor permission (`Workers Scripts: Edit`), so run them with `cf-as *-write`
rather than `*-read` even though exports are read-only on the DO. Each export logs
`DURABLE_OBJECT_DATA_STUDIO` audit events; keep `workers_scripts: edit` out of `*-read`
presets.

## Additional services and machines

Test each consumer with dummy credentials before moving its real credential.
Verify credential selection, stale inherited variables, failure behaviour and
the client's actual transport. Remove an old export after its consumers pass.

Use separate configurations for workloads that need different credentials.
An explicit config path alone does not exclude the global configuration.
Set `FNOX_CONFIG_DIR` to an isolated directory and test the resulting selection.
This does not remove unrelated credentials inherited from the parent environment.
Clear inherited credential variables before starting a restricted workload.

Give each Mac its own identity. Give unattended workloads only their required
credentials, using separate service keys where available. Keep the recovery
private identity in a password manager rather than distributing it to workers.

Nix owns shared tool and service configuration. Credential files are runtime
inputs, never Nix literals or files copied into the Nix store. Background service
changes require their own review and verification. Enrolment does not change
FileVault, login behaviour or reboot policy.

## Recovery and rotation

Back up the encrypted `config.toml` privately after changing credentials.
`~/.config/fnox/config.toml.backup` is a local encrypted snapshot.
Keep an independent private copy off the Mac; the local snapshot does not cover
loss of the machine. Refresh both copies after changing credentials.

1. Run `fnox set -g ELEVENLABS_API_KEY --provider age`. Enter the replacement at the hidden prompt.
2. Run `fnox reencrypt --provider age` to consolidate the encrypted values.
3. Verify voice listing with `fnox exec`, then revoke the old key in ElevenLabs.
4. Update a private backup of the encrypted config. Keep it outside dotfiles.

For a second Mac, select the credentials it needs in a separate configuration.
Create a device identity and add its public recipient to that configuration's
age provider. Re-encrypt the selected credentials on an authorised machine
with `fnox reencrypt --provider age`. Adding a recipient alone does not update
existing ciphertext. Keep each private identity outside Git.

Removing a recipient cannot revoke its access to old ciphertext in backups.
Rotate the service credential when removing a machine's access.

Missing credentials stop command execution through `if_missing = "error"`.
Existing shells can retain an old exported value; clear it with
`unset ELEVENLABS_API_KEY`.
