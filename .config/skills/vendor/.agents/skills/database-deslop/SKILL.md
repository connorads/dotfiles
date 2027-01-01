---
name: database-deslop
description: Use before writing, reviewing, or refactoring SQL schemas, migrations, queries, or the TypeScript ORM and driver code around them, on Postgres, MySQL, or SQLite, even for a single-table change. Audits a codebase or PR diff for weak data models, unsafe migrations, missing transactions and races, unauthorized or cross-tenant access, unsafe retries and queues, round trips that grow with data size, lossy driver decoding, and dev databases that don't match production. Not for MongoDB, DynamoDB, or other document stores, warehouse tuning, or hosting setup.
license: MIT
argument-hint: "[audit|design] [path-or-diff]"
metadata:
  version: "0.2.0"
---

# Database Deslop

Database Deslop audits and designs SQL schemas, migrations, queries, and TypeScript ORM and driver code on Postgres, MySQL, and SQLite.

| Reference | Covers | Rules |
| --- | --- | --- |
| [modeling-and-primitives.md](references/modeling-and-primitives.md) | Invariants, single source of truth, `NULL` traps, polymorphism, `ON DELETE`, soft deletes, keys, and database primitives | 1–6, 8–10 |
| [migrations-and-ddl.md](references/migrations-and-ddl.md) | Custom SQL migrations, transaction wrapping by tool, pending DDL review, non-blocking Postgres DDL, expand-and-contract, and dev databases matching production | 11–15 |
| [access-and-tenancy.md](references/access-and-tenancy.md) | Authorizing by-id access, tenant identity, filters that widen queries, raw SQL, composite tenant foreign keys, and RLS | 16–20 |
| [transactions-and-concurrency.md](references/transactions-and-concurrency.md) | Transaction scope, guarded writes, check-then-act, quotas, upserts, retries and idempotency, queues, side effects, and pools | 21–28 |
| [dialects-and-indexing.md](references/dialects-and-indexing.md) | Decoding at the driver boundary, SQL null and range traps, index-usable predicates, keyset pagination, foreign-key indexes, and read-only diagnostics | 7, 29–32 |
| [orm-and-round-trips.md](references/orm-and-round-trips.md) | N+1 queries, write loops, sibling-collection joins, and single-statement SQL replacements | 33 |

Load only the guides and extension packs the repository uses. Core guides use Postgres examples, so load the MySQL or SQLite pack on those engines too. Most guide sections end with **Find** (what to search for) and **Clear** (decoys that aren't defects).

- **ORMs & query layers:** [Prisma](references/orm/prisma.md), [Drizzle](references/orm/drizzle.md), [Kysely](references/orm/kysely.md), [Knex](references/orm/knex.md), [TypeORM](references/orm/typeorm.md), [Sequelize](references/orm/sequelize.md), [MikroORM](references/orm/mikro-orm.md), and [Reylo](references/orm/reylo.md)
- **Drivers:** [`pg`](references/driver/pg.md), [`postgres.js`](references/driver/postgres-js.md), [`mysql2`](references/driver/mysql2.md), [`better-sqlite3`](references/driver/better-sqlite3.md), [`node:sqlite`](references/driver/node-sqlite.md), [`@libsql/client`](references/driver/libsql.md), [`supabase-js`](references/driver/supabase-js.md), and [PlanetScale](references/driver/planetscale.md)
- **Dialects:** [MySQL](references/dialect/mysql.md) and [SQLite](references/dialect/sqlite.md)
- **Platforms:** [Cloudflare](references/platform/cloudflare.md), [Vercel](references/platform/vercel.md), [Next.js](references/platform/nextjs.md), and [PgBouncer](references/platform/pgbouncer.md)

## Audit mode

An audit is read-only: report findings before editing files, leave `.env` files unread, never run destructive DDL or reset commands without sign-off, and run live catalog or `EXPLAIN` checks only when given a database (never `EXPLAIN ANALYZE` on writes, and never drop indexes from dev or staging stats).

1. **Set the scope.** Audit a PR, a branch (`git diff <base>...HEAD`), a migration, or a handler, plus the schema and config it touches.
   - Apply every rule, including `[design]` rules, to tables, columns, constraints, indexes, and migrations the diff adds.
   - Apply `[audit]` rules to existing schema, except when new code starts relying on an existing column or changes what a column means (such as adding an enum value or making one column imply another), which gets all rules.
   - Hand-run SQL scripts, `cron.schedule` jobs, and helpers called by a new migration count as migrations.
2. **Take inventory.** Record the engine and major version, dev and CI databases, runtime, pooler, and timeouts, plus each migration tool's transaction behavior, whether it connects directly or through a pooler, and `lock_timeout`. Tell the two apart by the variable's name and the config around it, and never print or copy a connection string.
   - List every place the code creates an ORM client, query builder, or pool, with its extensions, settings, and call paths; an extension applies only to the client it's installed on. For libraries, list every connection mode (local file, in-memory, replica, or remote).
   - Check `.deslop.md`, `DATABASE.md`, `AGENTS.md`, `CLAUDE.md`, migration lints, runtime checks, and baselines; start with files a baseline exempts.
3. **Identify pending migrations.** Audit DDL safety and lock exposure at every point inside each pending transaction. Judge persistent modeling defects on the schema the whole pending batch leaves, not on the DDL text: follow renames, and let a later file repair an earlier one. State how you decided pending status using [migrations-and-ddl.md](references/migrations-and-ddl.md#reviewing-pending-ddl-12).
4. **Prioritize where bugs cluster.** In a diff, start with new schema and migrations. In a full audit, start with identity, billing, webhooks, tokens, crons, and queues, then transactions, list endpoints, and schema; compare each path against a sibling that does the same job right, and compare adapters that share a definition side by side.
5. **Grade and filter findings.**
   - Mark `(confirmed)` when a concrete input or interleaving proves the defect, when a cost grows with data size (state how it scales), or when nothing in code or schema prevents a race (name the trigger).
   - Mark `(lead)` when confirmation needs `EXPLAIN`, production traffic, or table sizes, or when a schema safeguard is missing while every current writer still enforces the rule. Never estimate round-trip counts from source alone.
   - Add `· rare` when triggering also requires a fault (such as a lost `COMMIT` ack or expired lease), `· minor` for small impact, and `· pre-existing` in diff audits for defects outside the diff.
   - Report stack-wide settings (like `relationMode = "prisma"`) and schema-wide gaps once rather than per relation. Skip vendored code, generated code, intentional documented choices (unless a known failure), and applied DDL (except broken state left behind, like an `INVALID` index or unvalidated `NOT VALID` constraint).
   - Skip library-owned tables (`_prisma_migrations`, Drizzle's journal, Supabase's `auth`/`storage`/`cron`/`supabase_migrations`, and auth or queue internals); if a diff creates one, audit only repository-controlled parts, and read a queue or lock library's claim code once at the pinned lockfile version.
   - Credit existing safeguards (check a lint, tripwire, or CI job once and mark the rule cleared). Flag round trips only when they grow with data size, create a race, or sit on a measured hot path; if no demonstrable defect exists, say so without padding.
6. **Write the report** in the [report format](#report-format) below, with file and line links, the smallest fix in the project's stack, and a Coverage ledger. Multiple PR audits in the same repo share one Stack Inventory.

## Design mode

Start with the data model: when the schema enforces invariants, the application code around it can only be so wrong.

1. State the data invariant, the null policy, and the main access pattern before choosing tables or types.
2. Pick the simplest representation the target database version and TypeScript stack support.
3. Write constraints, indexes, and primitives through the project's migration tool, using custom SQL migrations where the ORM's schema language falls short.
4. Pair each claimed invariant with one **accept** test and one **reject** test on a scratch database running production's engine and major version; add an upgrade test over realistic legacy rows when changing an existing table.
5. Add a rolling-deploy note whenever a migration alters or drops a column or constraint that running code uses.

Return the migration, its accept and reject tests, and the rolling-deploy note, written for the project's existing stack.

## Rules

Rules tagged `[audit]` apply to all code in scope. Rules tagged `[design]` apply in design mode and to schema a diff adds, not as defects in existing tables. The reference guides and extension packs hold the exact SQL, dialect equivalents, and per-stack fixes.

### Schema & modeling

1. **Enforce invariants in SQL, not in TypeScript or ORM hooks** `[audit]`: Put uniqueness, enums, ranges, and foreign keys in the database schema. TypeScript casts, hand-written interfaces, and ORM middleware leave tables unconstrained, so bulk updates, raw SQL, and other clients bypass them.
2. **Keep each fact in one place** `[audit]`: Don't maintain derived totals, contradicting flag pairs (`is_verified` beside `verified_at`), duplicate normalizers, or mutable copies of parent columns in application code. Compute derived values in queries, views, or generated columns (same-row values only), or bind paired columns with a `CHECK`. Named point-in-time snapshots are exempt.
3. **Guard `CHECK` and `UNIQUE` against `NULL` and collation** `[audit]`: Pair `CHECK` with `NOT NULL`, since `NULL` evaluates to `UNKNOWN` and passes silently. Use `UNIQUE NULLS NOT DISTINCT` `[PG15+]` or a partial unique index when `NULL` shouldn't repeat. Match collation to the column: Postgres compares case-sensitively, while MySQL's default collation ignores case and accents.
4. **Constrain polymorphic rows** `[audit]`: When a row has multiple nullable owner columns or per-variant fields, add a `CHECK` so exactly one owner or variant is set. Replace FK-less `target_type` and `target_id` pairs with exclusive-arc foreign keys or a shared parent table, except in audit logs and library tables.
5. **Choose every `ON DELETE` deliberately** `[audit]`: Declare an explicit `ON DELETE` action on every foreign key. Never cascade deletes from users, catalog, or config tables into payments, invoices, ledgers, or audit records; use `RESTRICT` or `SET NULL` so deleting a parent can't erase history.
6. **Judge soft deletes by what they break** `[audit]`: Soft-deleted rows still occupy plain `UNIQUE` constraints, leak into queries that omit the filter, and retain personal data indefinitely. Report those concrete defects rather than flagging `deleted_at` alone, or hard-delete into an archive table.
7. **Decode values losslessly at the driver boundary** `[audit]`: JavaScript's `Number` silently rounds 64-bit integers past `2^53 - 1`, and `Date` drops the microseconds keyset cursors need. Driver defaults can also return `numeric` as strings or floats and `DATE` as local midnight. Check whichever layer decodes the result; bounded counts are fine as numbers.
8. **Normalize repeating data and give every table a sound key** `[design]`: Replace comma-separated lists and numbered columns (`tag1`, `tag2`) with a child or junction table, and partition large tables instead of creating a table per month or tenant. Give every new table a primary key so replication and tools have a row identity — use a natural composite primary key (or `UNIQUE (a_id, b_id)`) on join tables rather than inventing an extra surrogate. On engines that cluster rows by primary key, prefer increasing keys like `AUTO_INCREMENT` or UUIDv7 over random UUIDv4.
9. **Prefer database primitives over ORM hooks** `[design]`: Use generated columns, `security_invoker` views, partial and expression indexes, exclusion constraints `[PG]`, and `LANGUAGE sql STABLE` functions `[PG]` instead of ORM hooks. Keep triggers small and single-purpose, and never swallow errors in a trigger that maintains another table.
10. **Use sound dialect types and `snake_case` names** `[design]`: Store instants as `TIMESTAMPTZ` on Postgres (zoneless `timestamp` is only for local wall times), UTC `DATETIME(6)` on MySQL, and ISO-8601 UTC text on SQLite. Prefer `BIGINT` auto-numbered keys over `SERIAL` or narrow integers (keep SQLite's 64-bit `INTEGER PRIMARY KEY`), `jsonb` over `json` unless exact formatting matters, exact decimals over `MONEY`, and `STRICT` on SQLite. Keep Postgres identifiers lowercase `snake_case` unless the repo uses another convention.

### Migrations & DDL

11. **Write in SQL what the ORM can't declare** `[audit]`: When an ORM schema language lacks `CHECK` constraints, partial indexes, generated columns, exclusion constraints, triggers, views, or RLS policies, write them in a custom SQL migration instead of dropping the invariant. Protect those SQL-only objects from later introspection or push cycles.
12. **Read every pending migration's SQL** `[audit]`: Check generated migrations for lossy casts, renames turned into `DROP` and `ADD`, inline column `CHECK` scans, and full-table rewrites like `STORED` generated columns. Track physical tables across renames, replacement, and partitions, and verify how the runner wraps transactions. Catch unsupported Postgres `IF NOT EXISTS` clauses and enum values used in the same transaction that adds them.
13. **Build indexes and constraints without blocking writes** `[audit]`: On large live tables, build Postgres indexes `CONCURRENTLY` outside a transaction, and commit `CHECK` and foreign-key constraints `NOT VALID` before running `VALIDATE CONSTRAINT` in a later transaction. Never follow a locking `ALTER TABLE` with lengthy work in the same transaction, including full-table `UPDATE`, `INSERT ... SELECT`, `CREATE TABLE ... AS`, repeated batches, or scans of other tables. Set `lock_timeout` to bound wait time (not hold duration), inspect `DO` blocks and functions, batch backfills, and expand and contract live column changes so old writers drain first.
14. **Change schema only through versioned, immutable migrations** `[audit]`: Never run schema auto-sync or `db push` against a shared or production database; they can drop columns, take blocking locks, and race across replicas. Write a new migration instead of editing an applied one, run DDL over a direct connection, and guard destructive commands by target database rather than a `CI` flag.
15. **Test against production's engine** `[audit]`: Run dev and CI on production's database engine, target version, extensions, and non-superuser roles. Testing a Postgres app on SQLite, or mocking constraint-dependent logic, misses real bugs; replay migrations both from empty and over realistic legacy rows.

### Access & tenancy

16. **Authorize every id and resolve tenants immutably** `[audit]`: Scope reads, updates, and deletes by id to the session's user, team, or tenant, authorize any tenant id the client supplies, and include the tenant in shared cache keys. Resolve tenants by immutable, unique provider ids at every step of the path — never by renameable logins, slugs, or names, and avoid `LIMIT 1` over a non-unique key.
17. **Never let a missing value widen a query** `[audit]`: Validate required scoping values before building a query. Prisma drops `undefined` filters unless `strictUndefinedChecks` is on, Drizzle ignores `.where(undefined)`, and Kysely ignores a discarded `.where()` return value. Never pass a request object straight into a filter or update payload.
18. **Parameterize every raw-SQL entry point** `[audit]`: Bind query values as parameters, and check dynamic identifiers like an `ORDER BY` column against a fixed allowlist. Before flagging an escape hatch like `$queryRawUnsafe` or `sql.raw()`, trace what reaches it; constants, allowlisted names, and validated values are safe.
19. **Put the tenant in child foreign keys** `[audit]`: Enforce tenant boundaries in the schema with a composite foreign key on `(tenant_id, parent_id)`. When the parent column is nullable, use `ON DELETE SET NULL (parent_id)` `[PG15+]` so `tenant_id` stays populated. Intentional snapshots that must survive a transfer are exempt.
20. **Harden Postgres RLS, views, and `SECURITY DEFINER`** `[audit]`: Where RLS is used, enable it on protected tables, add `FORCE ROW LEVEL SECURITY` when the app connects as owner, and connect without superuser or `BYPASSRLS` privileges. Pin the tenant in every policy that allows writes (`WITH CHECK`, or `USING` where that is left out), cover all client writes, and read `SET LOCAL` settings through `NULLIF` so empty strings fail closed. Use `security_invoker` views `[PG15+]` and lock down every `SECURITY DEFINER` function.

### Transactions & concurrency

21. **Run each unit of work in one transaction on one connection** `[audit]`: Wrap related writes in one transaction and route every query through its `tx` handle; outer-handle calls commit even on rollback. Avoid nested transactions that open a second connection, never use `forEach(async ...)` inside a transaction, and don't swallow Postgres errors without a `SAVEPOINT`.
22. **Run guards and preconditions inside the write's transaction** `[audit]`: Put state-change preconditions in the write (`UPDATE ... WHERE`, an optimistic version check, or `SELECT ... FOR UPDATE`) and check the affected row count, since an unlocked read before an unconditional write still races inside one transaction. Consume one-time tokens, reset links, backup codes, and TOTP steps with `WHERE used_at IS NULL`. Pass the same `tx` handle into permission, lock, and existence helpers under the same lock instead of lifting checks before the transaction.
23. **Serialize set invariants and quotas** `[audit]`: Rules like "no overlapping bookings" or "at most N per day" have no single row to lock. Enforce them with an exclusion constraint `[PG]`, take `pg_advisory_xact_lock()` before counting, or increment a counter row with `WHERE used < cap`.
24. **Back find-or-create with unique constraints** `[audit]`: Back every find-or-create, upsert, and check-then-insert with a `UNIQUE` constraint. Match `ON CONFLICT` targets to the exact partial or expression index, handle empty `DO NOTHING RETURNING` results, and avoid `INSERT OR REPLACE` or `REPLACE INTO` on parents with cascading children.
25. **Retry only what is safe to retry** `[audit]`: Retry the whole transaction on serialization failures (`40001`), deadlocks (`40P01`, `1213`), or connection drops before `COMMIT`. A drop during `COMMIT` may have succeeded, so retry it only behind an idempotency key committed in the same transaction. Lock multiple rows in a fixed key order to prevent deadlocks.
26. **Claim queue work atomically and fence leases** `[audit]`: Claim jobs in one statement (`FOR UPDATE SKIP LOCKED` or `DELETE ... RETURNING`) with a lease so crashed workers' jobs can be reclaimed. Fence completions and retries on the claim so a worker that lost its lease stops writing. Apply the same claim, lease, and overlap guards to Redis streams, hosted queues, and crons.
27. **Keep side effects after the durable write** `[audit]`: Keep external HTTP calls (Stripe, email, LLMs) out of database transactions, and never send a webhook or email before the write it announces commits. Run side effects after commit with an idempotency key or a transactional outbox; only a single bounded call that can't overlap, like a refresh-token rotation, may hold a lock.
28. **Share pools, handle errors, and set timeouts** `[audit]`: Reuse one pool per process, except on Cloudflare Workers where each request creates its own client inside `fetch`. Attach an `'error'` listener, release checked-out clients in `finally`, and never disable TLS verification with `rejectUnauthorized: false`. Set connection, statement, and idle-in-transaction timeouts on every connection.

### Queries & scale

29. **Avoid `NULL` and range traps in predicates** `[audit]`: Replace `NOT IN` subqueries that can yield `NULL` with `NOT EXISTS`, and use null-safe comparisons on nullable columns. Write timestamp ranges as half-open `[start, end)` intervals instead of `BETWEEN`, and treat `LEFT JOIN` columns, scalar subqueries, and empty-set aggregates other than `COUNT` as nullable.
30. **Keep indexed columns bare, and escape `LIKE` wildcards** `[audit]`: Keep indexed columns bare in `WHERE` clauses, or back wrapped predicates with an expression index or range rewrite. Escape backslash, `%`, and `_` in user input passed to `LIKE` (SQLite also needs an `ESCAPE` clause). Literal substring checks like `position()` avoid wildcard bugs but can't use an index on large tables.
31. **Bound every list and page by keyset** `[audit]`: Put an upper `LIMIT` on every list endpoint. Replace deep `OFFSET` pagination with a keyset seek on a unique tiebreaker and an explicit `NULL` policy. Don't tail an active table with `seq > $cursor`, because out-of-order commits skip rows.
32. **Index the joins and filters you run** `[audit]`: Index foreign-key columns hit by joins, parent deletes, or key updates, since Postgres and SQLite don't create them automatically, and verify the index matches the lookup's type, collation, and predicate. Put equality columns first and range or sort columns last in composite B-trees, and compare full definitions before dropping duplicate indexes.
33. **Avoid N+1 loops and Cartesian multi-joins** `[audit]`: Replace queries inside loops, per-item resolvers, and `Promise.all(ids.map(...))` with a bounded eager load or set-based query, batch per-row writes (noting skipped ORM hooks), and push filtering, sorting, and aggregation into SQL. Split flat `LEFT JOIN`s across sibling to-many relations (TypeORM default multi-relation joins, Sequelize `hasMany` without `separate: true`, MikroORM `JOINED`) into separate queries, `LATERAL`, or per-child subqueries.

## Report format

Use this structure for audit reports:

```text
### Stack Inventory
Engine & version · ORM/driver & version per client · Migration tool & how it wraps transactions · CI DB · Pooler/timeouts · Tripwires observed

### Findings (ordered by demonstrated impact)
Verdict: <one line on the data model's overall soundness>
- `path/to/file:line` (#N, confirmed | lead [· rare] [· minor] [· pre-existing]) — **<Rule title>**: Triggering input or interleaving → consequence → smallest in-stack fix → verification.
- `query.sql:line ← caller.ts:line` (#N+#M, confirmed) — **<Rule title>**: …
- `path:line` (#—, lead · pre-existing) — **<Defect no rule names>**: …

### Coverage
- Scanned: <files or diff range>
- Full standard applied to: <tables and columns the diff adds>; audit rules only: <existing tables touched>
- Library code read: <package@version → files>, or none
- Pending migrations: <which, and how you decided>
- Inspected & cleared: <specific decoys and sites checked>
- Cleared by tripwire: <rule → the lint, runtime check, or CI job that enforces it>
- Pattern sweep only: <rules covered by search rather than reading>
- Unknowns that could change verdicts: <none, or the exact missing fact>
```

Findings that span several files can use a sub-list. Put multi-statement fixes in a SQL block under the finding, and name the shared helper when a fix belongs in one.
