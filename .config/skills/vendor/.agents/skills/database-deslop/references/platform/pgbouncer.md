# PgBouncer extension pack

*Verified: 2026-12-29 (PgBouncer 1.26, Supavisor, and Neon `-pooler`)*

Session-state isolation, prepared statement, and migration checks behind Postgres transaction poolers.

## Transaction-mode session state (#20, #28)

Behind a transaction-mode pooler, backend connections move between clients on every commit or rollback. That covers PgBouncer `pool_mode = transaction`, Supabase Supavisor on port 6543, and Neon `-pooler` hosts. Session-scoped state leaks across requests and tenants:

```sql
-- Bad: persists on the backend connection for the next tenant
set app.tenant_id = '42';

-- Good: scoped to this transaction only
begin;
select set_config('app.tenant_id', $1::text, true);
select id, title from documents order by id desc limit 20;
commit;
```

- **Leaked features:** Bare `SET` (including `SET lock_timeout`), `CREATE TEMP TABLE` without `ON COMMIT DROP`, `LISTEN`, and session `pg_advisory_lock()` outlive the request on the shared backend connection. Use `SET LOCAL`, `set_config(..., true)`, and `pg_advisory_xact_lock()` inside `BEGIN ... COMMIT` instead. `NOTIFY` is safe.
- **Tracked parameters:** PgBouncer restores only the parameters Postgres reports to clients, such as `TimeZone` and `application_name`. That includes `search_path` from PgBouncer 1.26 on Postgres 18.
- **Find:** `SET ` without `LOCAL` in request code, `pg_advisory_lock(`, `LISTEN`, and `CREATE TEMP TABLE` on pooled URLs.

## Prepared statements and startup parameters (#28)

Match client prepared-statement and startup settings to the pooler version in front of Postgres:

- **PgBouncer 1.21+ and 1.24+:** PgBouncer tracks protocol-level named prepared statements when `max_prepared_statements > 0`. The default is `200` starting in 1.24, up from `0` in 1.21–1.23. Manual SQL `PREPARE` statements still fail in transaction mode.
- **Supabase port `6543` and older poolers:** Disable protocol-level prepared statements when the pooler doesn't track them. Set `prepare: false` in `postgres.js`, or append `?pgbouncer=true` to the URL for Prisma 6. Drizzle's own Postgres driver turns them off on port `6543` by itself.
- **Neon `-pooler`:** Runs PgBouncer in transaction mode with protocol-level prepared statements enabled; avoid manual SQL `PREPARE` commands.
- **Startup parameters:** PgBouncer refuses a connection that sends an untracked startup parameter, such as the `statement_timeout` or `lock_timeout` option of a `pg` pool. Listing it in `ignore_startup_parameters` lets the connection through but drops the setting. Use `SET LOCAL` inside each transaction, or `ALTER ROLE ... SET` for a default.
- **Find:** `postgres(` without `prepare: false` or Prisma 6 URLs without `?pgbouncer=true` on port `6543` or PgBouncer before 1.21, and `statement_timeout` or `lock_timeout` in the config of a pool on a pooled URL.

## Direct connections for migrations (#14, #28)

Migration tools rely on session-level advisory locks and `SET lock_timeout`, which don't hold from one transaction to the next behind a transaction pooler:

- **Separate migration URL:** Point `prisma migrate deploy`, Drizzle `migrate()`, `reylo migrate deploy`, Knex, and TypeORM migrations at a direct or session-mode connection. On Supabase use port `5432`; on Neon use the unpooled host.
- **Session-bound workloads:** Keep `LISTEN` connections, held cursors, and temporary-table ETL jobs on a direct connection rather than the transaction pooler.
- **Find:** Migration scripts, `DIRECT_URL`, or `direct_url` pointing at port `6543` or a `-pooler` hostname.
