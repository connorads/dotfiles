# Local emulation and stand-ins

Keep the application's real SDK, serialisation, and IaC declarations intact;
swap only the endpoint so the whole vertical path runs locally without touching
production or paid accounts.

## Contents

- [Pick by dependency](#pick-by-dependency)
- [SaaS and AI APIs (`vercel-labs/emulate`)](#saas-and-ai-apis-vercel-labsemulate)
- [AWS and Terraform (Floci)](#aws-and-terraform-floci)
- [Cloudflare Workers and Alchemy](#cloudflare-workers-and-alchemy)
- [Databases, crash durability, and HTTP boundaries](#databases-crash-durability-and-http-boundaries)
- [Recorded-fixture fakes and emulator architecture](#recorded-fixture-fakes-and-emulator-architecture)
- [Real-model eval hygiene for AI features](#real-model-eval-hygiene-for-ai-features)
- [Capability and blind-spot ledger](#capability-and-blind-spot-ledger)

## Pick by dependency

| Dependency | Default local stand-in | Escape hatch | Always blind to |
| --- | --- | --- | --- |
| SaaS APIs (Stripe, Resend, GitHub, Slack, Google, Clerk, Linear, Twilio) | `vercel-labs/emulate` (`port: 0`, real SDK aimed at localhost) | Custom `emulate` service (`CustomEmulator<State>`) for proprietary HTTP APIs; Mailpit for SMTP | Live inbox delivery/SPF/DKIM, provider-side anti-abuse, deployed OAuth consent |
| LLM APIs - transport, retries, tool loops, streaming | `vercel-labs/emulate` (`service: "ai"`, **`strict: true`**) | Local HTTP stub with strict route matching + call recorder | Prompt quality, reasoning accuracy, real refusal/model behaviour (needs real-model evals) |
| AWS + Terraform / OpenTofu | Floci (`AWS_ENDPOINT_URL=http://127.0.0.1:4566`) + real IaC | Authorised ephemeral live AWS stage for IAM/VPC claims | Real AWS IAM parity (Floci defaults permissive; optional enforcement still differs from live AWS), VPC/NAT routing, real SES delivery, undocumented service quirks |
| Cloudflare Workers / bindings | Local `workerd` / Miniflare (`wrangler dev`, `@cloudflare/vitest-pool-workers`) | Authorised `"remote": true` single binding or ephemeral preview stage | Edge cache propagation, real Access OTP, live WAF/DNS |
| Relational database constraints, locks, migrations | Testcontainers (real Postgres/MySQL image) or real SQLite WAL file | In-memory fake only when storage semantics are outside the claim | Production query plans at scale, managed failover |
| Existing SSR/web app needing per-test HTTP scenarios | MSW / Scenarist (`x-scenarist-test-id`, strict unhandled-request mode) | WireMock for non-JS stacks | Server-side vs browser interception mismatch if only `page.route()` is used |

## SaaS and AI APIs (`vercel-labs/emulate`)

Verified 2027-01-01 against `emulate` `0.15.0` and `emulate.dev/docs`; run
`pnpm exec emulate list` (or `pnpm dlx emulate list`) and `--help` for newly
added services. Avoid bare `emulate` in zsh - zsh has a built-in `emulate`
command that silently shadows the binary and exits 0.

- **Unified sandbox:** boot built-in services (`resend`, `stripe`, `ai`, etc.)
  and app-specific `CustomEmulator<State>` services together on ephemeral
  loopback ports (`port: 0`) so parallel runs never collide.
- **Two-tier LLM testing rule:**
  1. Use `emulate ai` strictly for **plumbing**: SDK request shape, tool-call
     round trips, HTTP 429 retry delays, mid-stream disconnects, and refusal
     handling. Always enable **`strict: true`** (unmatched calls return HTTP
     400 instead of a synthetic default 200), reset between cases (`POST
     /_ai/reset`), and assert against recorded calls (`GET /_ai/calls`).
  2. Never judge **prompt quality or model decisions** against a scripted AI
     emulator. Run opt-in evals against a real model pointed at a stateful
     local fixture world (captured email/webhooks/DB, zero real side effects).
- **Idempotency and webhooks:**
  - **Resend:** send the same payload twice with the same `Idempotency-Key`,
    inspect captured emails via `GET /emails`, and verify that reusing the key
    with a changed payload returns `409`.
  - **Stripe:** configure the webhook signing secret so `Stripe-Signature`
    verification runs for real; deliver the same signed event twice and read
    the order/refund ledger directly to prove exactly-once handling.
- **Partial API surface:** `emulate` implements supported subsets (for
  example, its `aws` service covers only a small core set). Verify the exact
  operation you depend on with a failing control; use Floci for broad AWS/IaC.

## AWS and Terraform (Floci)

Verified 2026-11-28 against Floci docs (`floci.io`) and local AWS emulation
practice.

- **Wire real Terraform unchanged:** point the AWS provider's `endpoints {}`
  to `http://127.0.0.1:4566` with `s3_use_path_style = true` and
  `skip_credentials_validation`, `skip_metadata_api_check`, and
  `skip_requesting_account_id`. Keep state files strictly local and isolated.
- **Clean `apply` proves almost nothing.** Emulators commonly accept malformed
  Lambda handlers, missing imports, invalid IAM policies, or broken packaging
  during `terraform apply`. Structure local IaC harnesses around four explicit
  verbs:
  1. `local-up` - start emulator, apply Terraform, seed synthetic fixtures.
  2. `local-boot` - invoke **every** provisioned Lambda/handler once and fail
     on any import, init, or runtime error.
  3. `local-smoke` - drive one end-to-end journey and read back the resulting
     queue message, bucket object, DB row, or log line independently.
  4. `local-down` - tear down containers, processes, and temp state.
- **Blank live sinks before applying.** Inspect `local.tfvars` and environment
  templates for error-reporting DSNs (Sentry), analytics keys, webhook URLs,
  or notification endpoints. Blank or redirect every external sink to localhost
  before running.
- **Container socket and architecture limits:** heavy services (Lambda, RDS,
  ElastiCache) often proxy to real Docker containers via `/var/run/docker.sock`
  (unavailable in locked-down CI sandboxes) and require architecture-matched
  wheels/binaries (e.g. `arm64` vs `x86_64`).

## Cloudflare Workers and Alchemy

- **Test built output on `workerd`, not just framework dev.** Framework dev
  servers (`astro dev`, `vite dev`) routinely mask asset routing,
  `not_found_handling`, headers, and bundle-size issues. Build first, then
  serve built output via `wrangler dev` / `preview` on `127.0.0.1`.
- **Inspect deploy and dev scripts before invoking them:**
  - `pnpm deploy` is a built-in pnpm workspace command, and a `package.json`
    `"deploy"` script often wraps `build && wrangler deploy` and ignores
    `--dry-run` (publishing live). For a non-mutating Workers rehearsal, run
    `pnpm exec wrangler deploy --dry-run` (or check `wrangler --help`).
  - Scripts named `dev:cloud` or IaC dev modes (such as `alchemy dev`) can
    listen on loopback while provisioning or mutating real cloud resources for
    unsupported or remote bindings. Verify every provider endpoint and state
    backend before launching; ask for explicit user approval before any live
    stage or `"remote": true` binding.
- **Config vs runtime env:** in deploy-time IaC tools like Alchemy, values
  read at deploy/init time do not vary per request; verify runtime overrides
  against the running Worker env, not init config.
- **Local Worker state is not local egress:** local `workerd` with local IaC
  state (`localState()`) still sends outbound `fetch()` requests to real
  third-party APIs when `.env.local` holds live keys. Inspect outbound base
  URLs and aim them at a loopback stand-in before claiming a run is local-only.
- **Workers built without Wrangler:** when a Worker uses an IaC builder rather
  than `wrangler.jsonc`, verify the built entry export and runtime bindings
  directly if the test pool does not boot `workerd` from that entry file.

## Databases, crash durability, and HTTP boundaries

- **Real database semantics:** when a claim involves unique constraints,
  migrations, row locking, or transaction isolation, start the real engine
  (Testcontainers or a local database file), run real migrations, write through
  the app, and read committed rows from a **second connection**.
- **Crash-resume durability:** for queues, durable workflows, or local SQLite
  WAL state, target the exact window between remote receipt and local commit:
  have a local proxy or sink accept the write and **withhold its reply**, then
  send `SIGKILL` to the worker subprocess, restart it against the same database
  file, and count **raw attempts, distinct idempotency keys, and committed
  effects separately** against your local sink emulator (confirming that a
  deliberately unstable key produces a duplicate).
- **HTTP interception scope:** browser `page.route()` intercepts only
  browser-initiated requests. Server-rendered or backend fetches bypass it;
  intercept those inside the server (MSW / Scenarist with a per-test header
  such as `x-scenarist-test-id` and strict unhandled-request mode) or route
  them to a localhost wire emulator.

## Recorded-fixture fakes and emulator architecture

Choose the narrowest transport layer that proves the claim:

| Need | Default choice | Why |
| --- | --- | --- |
| Force UI states inside one frontend | In-process MSW (inside Vite/SSR) | Zero extra processes; strict unhandled-request hooks immediately flag missing route fakes. |
| Test stateful writes, retries, multi-origin redirects, or reuse across languages | Standalone loopback HTTP server (`127.0.0.1`, ephemeral port) | Exercises real SDK serialisation, retry backoff, and cross-origin header stripping (e.g. dropping `Authorization` on redirect to object storage) from any language. |
| Compose several external services with shared snapshots/reset | Unified harness (`emulate` / `defineEmulator`) | Pays for the framework only once multiple services need coordinated lifecycle and snapshots. |

When maintaining recorded-fixture HTTP fakes:

- **Match exact path and query parameters by default.** Keep any relaxed
  matcher (such as pagination fallbacks) in an explicit, minimal allowlist.
  Wildcard query matching hides wrong offsets, missing filter parameters, and
  silent fixture drift.
- **Fail unmatched requests loudly without triggering retry storms.** Return a
  distinct failure status (`599`, or `400` when the real client SDK retries
  `5xx` responses across long backoff windows) rather than a catch-all `404` or
  synthetic `200` that tests can mistake for a normal "not found" response.
- **Reset recorded state and call logs between cases.** Expose an explicit
  reset endpoint (for example `POST /_reset`) and call it in test setup so one
  case's mutations or captured calls cannot leak into the next.

## Real-model eval hygiene for AI features

When the claim is about prompt quality, tool choice, or agent judgement (which
`emulate ai` cannot test), keep real-model evals grounded and actionable:

- **Binary pass/fail per failure mode, never 1-5 stars.** Split quality into
  concrete binary checks (e.g. "asked for clarification on ambiguous edition:
  pass/fail", "did not invent price: pass/fail"). Likert ratings hide
  disagreement in a sea of 3s.
- **Deterministic-first, two-tier scoring.** Handle objective checks with code
  first (schema validity, tool arguments, persisted fixture state, forbidden
  strings). Reserve an LLM judge only for the genuinely ambiguous remainder,
  prefer a different model family from the model under test, and calibrate the
  judge on labelled pass/fail examples before trusting its pass rate.
- **Treat "hard to verify" as a product smell.** If neither an agent nor a
  human can check an AI output without redoing the work from scratch, add a
  narrower seam, structured trace, citation/provenance, or smaller reviewable
  unit rather than building a brittle mega-judge.

## Capability and blind-spot ledger

Maintain a short ledger when building a local harness so future agents know
what is proven versus assumed:

| Surface / dependency | Status (`Proven` / `Spiked` / `Not covered`) | How verified locally | Remaining real-world gap |
| --- | --- | --- | --- |
| `<e.g. Stripe checkout + webhook>` | `Proven` | `emulate stripe`, signed duplicate webhook, DB order count = 1 | Live settlement, Radar fraud rules |
| `<e.g. AWS IAM role>` | `Not covered` | Local emulator credentials are permissive | Real AWS policy evaluation in staging |
