# Portable Multi-Account `cf` Config (Zero-ID Auto-Provisioning)

Use this reference when designing a `cloudflare.config.ts` project that deploys
into multiple Cloudflare accounts from the same Git repository with zero local
CLI setup and zero resource IDs committed to Git.

## Contents

- [Default: `cf` vs Alchemy](#default-cf-vs-alchemy)
- [How Zero-ID Deployment Works](#how-zero-id-deployment-works)
- [Config Pattern](#config-pattern)
- [Zero-CLI D1 Schema Bootstrap](#zero-cli-d1-schema-bootstrap)
- [Observed Traps](#observed-traps)

## Default: `cf` vs Alchemy

Default to **`cf` + `cloudflare.config.ts` + Workers Builds** for single-Worker
or Cloudflare-native apps (MCP servers, APIs, scheduled jobs, Workflows with D1,
R2, KV, Queues, rate limits, and custom domains). Cloudflare's live Worker
settings act as the state store via binding inheritance, so there is no external
state backend and no local CLI setup.

Reach for **Alchemy** (or Terraform) when the project crosses what `cf deploy`
owns cleanly:

- multi-Worker topologies with cross-service orchestration
- cross-cloud infrastructure (AWS, GitHub, and Cloudflare managed together)
- Cloudflare Access policies, WAF rulesets, or DNS records outside `domains`
- ephemeral per-PR databases or buckets that must be torn down when a PR closes

## How Zero-ID Deployment Works

Verified 2026-12-03 against `cf@1.0.0-rc.2`. Two mechanisms let a Worker deploy
into a fresh account without pre-creating resources or committing UUIDs:

1. **Worker-declared resources (created or updated atomically on upload by name):**
   - **Workflows:** declare with `exports: { MyWorkflow: workerExports.workflow({ name, concurrency }) }` and bind with `bindings.workflow({ name, worker, exportName })`. No pre-created UUID exists.
   - **Cron triggers:** `triggers: [triggers.scheduled({ schedule })]`.
   - **Custom domains:** `domains: [host]` attaches the hostname and manages DNS + TLS on the account's matching zone.
   - **Rate limiters:** `bindings.rateLimit({ namespace, simple })` uses a deterministic 32-bit integer hash string, not an account-issued ID.

2. **Auto-provisioned stateful bindings (`provisionBindings` in `cf deploy`):**
   `cf deploy` enables `resourcesProvision: true`, `experimentalAutoCreate: true`,
   and `skipProvisioningConfigWriteback: true` by default (non-interactive):
   - **D1:** `bindings.d1({ name: 'my-db', ...(jurisdiction ? { jurisdiction } : {}) })`
   - **R2:** `bindings.r2({ name: 'my-bucket', ...(jurisdiction ? { jurisdiction } : {}) })`
   - **KV:** `bindings.kv()`
   - **First deploy:** `cf` checks the Worker's settings (absent), checks for an
     existing resource by name, and calls the Cloudflare API to create it.
   - **Later deploys:** `cf` reads `GET /workers/scripts/<name>/settings` and
     inherits the bound resource ID (`bindings_inherit=strict`).

Worker, Workflow, D1, R2, and KV names are all **account-scoped** in Cloudflare,
so two different Cloudflare accounts deploy the exact same commit with identical
binding names and zero collisions.

## Config Pattern

Keep account IDs, D1/KV UUIDs, hostnames, and OAuth/auth issuers out of Git.
Read deployment-specific settings from environment variables (shell, Workers
Builds build variables, or git-ignored `.env.deploy`) and fail fast on missing
or invalid values so `cf deploy --dry-run` catches errors before upload:

```ts
import { existsSync } from 'node:fs'
import { bindings, defineConfig, exports as workerExports, triggers } from 'cf/config'

const JURISDICTIONS = new Set(['eu', 'fedramp'])

const required = (name: string): string => {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`Set ${name} in .env.deploy, the shell or a Workers Builds variable`)
  }
  return value
}

const optionalJurisdiction = (): string | undefined => {
  const value = process.env['CF_JURISDICTION']
  if (value === undefined || value === '') return undefined
  if (!JURISDICTIONS.has(value)) {
    throw new Error(`CF_JURISDICTION must be "eu" or "fedramp", not ${JSON.stringify(value)}`)
  }
  return value
}
```

- `cf` does not auto-load `.env.deploy`; call `if (existsSync('.env.deploy')) process.loadEnvFile('.env.deploy')` inside the deployment branch when supporting local deploys too.
- Guard `--mode development` by checking `process.argv.slice(2).find((a) => !a.startsWith('-')) === 'dev'` so `cf deploy --mode development` throws instead of shipping local auth bypasses.

## Zero-CLI D1 Schema Bootstrap

`cf deploy` provisions an **empty** D1 database and does not apply SQL migration
files. In `cf@1.0.0-rc.2`, `cf d1 migrations apply` also accepts only a D1 UUID,
not a database name or binding name.

To keep deploys 100% CLI-free on fresh accounts:

1. Keep `migrations/0001_initial.sql` as the canonical DDL.
2. Export the same statements with `IF NOT EXISTS` (`CREATE TABLE IF NOT EXISTS`,
   `CREATE INDEX IF NOT EXISTS`, `CREATE VIRTUAL TABLE IF NOT EXISTS`,
   `CREATE TRIGGER IF NOT EXISTS`) from a pure module (for example `src/schema.ts`),
   and add a unit test asserting that stripping `IF NOT EXISTS` matches
   `migrations/0001_initial.sql` verbatim so the two cannot drift.
3. Run `await db.batch(INITIAL_SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)))`
   idempotently at the start of the sync Workflow or bootstrap path.
4. On read paths, catch SQLite `no such table` before the first sync finishes
   and return a clean "not synced yet" response instead of HTTP 500.

## Observed Traps

- **Build token permissions for auto-provisioning:** The Workers Builds **Build
  token** needs Edit permission for every auto-provisioned resource
  (`Workers Scripts: Edit`, `D1: Edit`, `Workers R2 Storage: Edit`,
  `Workers KV Storage: Edit`). If a permission is missing, `cf deploy` logs a
  403 warning and skips provisioning, causing the upload to fail on the missing
  binding.
- **R2 account activation:** R2 must be activated once in the Cloudflare
  dashboard on a new account before first deploy; otherwise R2 bucket
  auto-provisioning fails.
- **Jurisdiction vs location hint:** Auto-provisioning supports
  `jurisdiction: 'eu'` (strict residency) on D1 and R2, not `locationHint: 'weur'`.
  Jurisdiction is creation-time only - Cloudflare refuses to add `jurisdiction: 'eu'`
  to an existing default-jurisdiction database or bucket. Without `jurisdiction`,
  resources land near the Workers Builds runner.
- **Single source of truth for Node and pnpm versions:** Workers Builds reads
  `.node-version` or `.nvmrc` for Node and `package.json#packageManager` for
  pnpm, and ignores `mise.toml`. Commit `.node-version` (for example `24`) and
  `"packageManager": "pnpm@<exact>"`, then add
  `idiomatic_version_file_enable_tools = ["node", "pnpm"]` under `[settings]` in
  `mise.toml` (omitting `node` and `pnpm` from `[tools]`). Setting it in
  `mise.toml` rather than user config makes local `mise`, `jdx/mise-action` in
  CI, and Workers Builds read the same files without duplicating versions.
- **Worker Previews and PR CI are separate choices:**
  - **Cloudflare Worker Previews (`previews_enabled`):** Good default for
    stateless websites and frontends where a per-branch URL works out of the
    box. Soft default **off** (`previews_enabled: false`) for fixed-host or
    infrastructure-heavy Workers (such as OAuth/EMA MCP servers with
    `previewUrls: false`, or services needing external connectors and fixture
    data). `cloudflare.config.ts` cannot turn `previews_enabled` off. When
    Previews stay on, `previews_base_config.environment_variables` is separate
    from `production_settings.environment_variables`, so missing required deploy
    vars fail every PR build.
  - **PR checks:** Decide by repo context. For solo/personal repos, local
    pre-commit and mechanical enforcement hooks often suffice without spending
    CI minutes. For shared team repos, add a GitHub Actions PR workflow running
    checks and `cf deploy --dry-run` with placeholder env vars (portable in Git,
    zero Cloudflare secrets).
- **Running read-only `cf` commands from a repo with required env vars:** `cf`
  evaluates `cloudflare.config.ts` in `cwd` even for account-level read commands
  (`cf workers get`, `cf builds get`, `cf d1 get`). Run inspection commands from
  `/tmp` (or with required env vars set) when `.env.deploy` is absent.
