# Vercel extension pack

*Verified: 2026-12-29 (Fluid compute, `@vercel/functions`, and Cron Jobs)*

Connection pooling under Fluid compute, `waitUntil` durability, and cron checks for Vercel deployments.

## Fluid compute and connection pools (#28)

Fluid compute is the default for new Vercel projects. One function instance handles concurrent requests on a shared module-scope pool and pauses when idle. Attach the pool to the instance lifecycle with `attachDatabasePool`:

```ts
import { Pool } from "pg";
import { attachDatabasePool } from "@vercel/functions";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  idleTimeoutMillis: 5_000,
  connectionTimeoutMillis: 5_000,
});

attachDatabasePool(pool);
```

- **Supported pools:** Calling `attachDatabasePool(pool)` closes idle connections before suspension for `pg`, `mysql2`, `mariadb`, `mongodb`, `ioredis`, and `cassandra-driver`.
- **Classic single-concurrency functions:** With Fluid compute off, each warm instance serves one request at a time. A `Pool({ max: 20 })` across 50 instances opens 1,000 connections. Keep the module-scope pool small, or connect through a pooler ([platform/pgbouncer.md](../platform/pgbouncer.md)).
- **Pool settings:** Keep each request to one checkout, and set `idleTimeoutMillis` and `connectionTimeoutMillis` on `pg`. The size is `max` on `pg`, `connectionLimit` on `mysql2`, and `connection_limit` in the URL on Prisma 6. Prisma 7 takes its driver adapter's own options.
- **Find:** Module-scope `pg` or `mysql2` pools on Fluid compute missing `attachDatabasePool`, large pools on classic functions without a pooler, and per-request `new Pool()` calls.

## Background work and `waitUntil` (#22, #27)

Calling `waitUntil()` from `@vercel/functions` keeps a function alive after sending the response, up to `maxDuration`. Next.js `after()` uses the same lifecycle:

- **Best-effort execution:** Never put required state writes or one-time token consumption inside `waitUntil`. Commit spent OAuth codes and reset tokens before returning the response.
- **After-commit side effects:** Schedule webhooks, emails, and analytics in `waitUntil` only after the database transaction commits.
- **Find:** `waitUntil(` deleting tokens, updating balances, or called inside an uncommitted transaction callback.
- **Clear:** Non-critical logging, analytics, or cache revalidation queued in `waitUntil` after commit.

## Cron jobs and hosted queues (#26)

Vercel Cron Jobs invoke standard Vercel Functions in UTC on production deployments only, with no automatic retry on timeout or unhandled error:

- **Cron overlaps:** A cron whose `maxDuration` exceeds its schedule interval can overlap itself. Guard it with a lock released in `finally`, or make every item idempotent.
- **Durable retries:** Do not treat Vercel Cron Jobs as an at-least-once queue. For durable retries or fan-out, use Vercel Queues, QStash, or another queue with explicit deduplication ids and concurrency limits.
- **Find:** `vercel.json` `crons` entries running non-idempotent work without an overlap lock, and QStash or queue handlers without deduplication ids.
