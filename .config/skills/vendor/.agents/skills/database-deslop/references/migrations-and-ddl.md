# Migrations, DDL safety, and dev/CI parity

Valid SQL can still cause downtime if it holds a blocking lock or drops a column running code reads. Examples use Postgres; see [dialect/mysql.md](dialect/mysql.md), [dialect/sqlite.md](dialect/sqlite.md), [`strong_migrations`](https://github.com/ankane/strong_migrations), and GitLab's ["Avoiding downtime in migrations"](https://docs.gitlab.com/development/database/avoiding_downtime_in_migrations/) for more.

## Contents

1. [Custom SQL migrations (#11)](#custom-sql-migrations-11)
2. [How each tool runs migrations](#how-each-tool-runs-migrations)
3. [Reviewing pending DDL (#12)](#reviewing-pending-ddl-12)
4. [DDL on live Postgres tables (#13)](#ddl-on-live-postgres-tables-13)
5. [Expand and contract (#13)](#expand-and-contract-13)
6. [Backfills (#13)](#backfills-13)
7. [Versioned migrations (#14)](#versioned-migrations-14)
8. [Testing against production's engine (#15)](#testing-against-productions-engine-15)

## Custom SQL migrations (#11)

When an ORM schema language can't express a `CHECK`, partial or expression index, exclusion constraint, generated column, view, trigger, RLS policy, or SQLite `STRICT` table, add it in a custom SQL migration instead of dropping the invariant:

| Tool | `CHECK` / partial unique index | Generated column | Views, triggers, RLS |
| --- | --- | --- | --- |
| **Prisma** | Custom SQL via `prisma migrate dev --create-only` | Custom SQL; omit from writes (`@default(dbgenerated(...))` can break `db pull`) | Custom SQL (`views` preview is read-only) |
| **Drizzle Kit** | `check()` and `.where(...)` on Postgres/SQLite; otherwise `drizzle-kit generate --custom` | `.generatedAlwaysAs(...)` | `pgView`, `pgPolicy`, and `.enableRLS()` on Postgres; triggers via `--custom` |
| **Knex / Kysely** | `knex.schema.raw(...)` or `` sql`...`.execute(db) `` | Raw SQL (`GeneratedAlways<T>` in Kysely) | Raw SQL in a migration |
| **TypeORM** | `@Check(...)`, `@Index({ where: ... })`, or `queryRunner.query(...)` | `@Column({ generatedType: 'STORED', asExpression: ... })` | `queryRunner.query(...)` |
| **Sequelize** | `queryInterface.sequelize.query(...)` | Raw SQL; mark attribute read-only | Raw SQL in a migration |
| **MikroORM** | `@Check(...)` or `this.addSql(...)` | `@Property({ generated: ... })` | `this.addSql(...)` |
| **SQL-first** (Reylo Migrate, Atlas, dbmate, Goose, `.sql`) | SQL | SQL | SQL |

Running `db pull` leaves live objects alone, but later pushes, generated migrations, or schema-built test databases silently omit SQL-only objects. Review every generated migration diff before applying it.

- **Find:** Diffs adding status, amount, or range columns with no `CHECK`, soft-delete columns beside plain `UNIQUE` constraints, and comments like `// must be one of` where the schema lacks a constraint.

## How each tool runs migrations

Atomicity and `CREATE INDEX CONCURRENTLY` support depend on the tool executing the SQL:

| Tool | Postgres transaction scope | `CONCURRENTLY` |
| --- | --- | --- |
| **Prisma `migrate deploy`** | Non-atomic: statements run individually (see below) | Works as the sole statement in its file |
| **Drizzle `migrate()`** | One transaction for all pending migrations | Fails inside `migrate()` (see below) |
| **Kysely `Migrator`** | One transaction on Postgres/MSSQL; none on SQLite/MySQL | Set `disableTransactions` or run separately |
| **Knex** | One transaction for all pending files; opting out switches batch to per-file | `export const config = { transaction: false }` |
| **Sequelize** (`sequelize-cli`, `umzug`) | Autocommit unless `up()` opens a transaction | Works outside `sequelize.transaction(...)` |
| **TypeORM** | `migrationsTransactionMode: 'all'` by default | `transaction = false` with mode `'each'` or `'none'` |
| **MikroORM** | One batch transaction (`allOrNothing: true`) or per-file (`false`) | `isTransactional(): false` (ship alone in its release) |
| **Reylo Migrate** | One transaction per file and its history row (500 ms lock timeout, then retry) | Generated automatically; runs outside a transaction, with no lock timeout and a separate history update |
| **dbmate / Goose** | One transaction per file | `-- migrate:up transaction:false` / `-- +goose NO TRANSACTION` |
| **Custom runner** | Inspect the script | Depends on the script |

Account for these runner quirks before judging a migration:

- **Prisma statement splitting:** Current Prisma versions execute statements in `migration.sql` one by one (recover partial failures with `prisma migrate resolve`); older versions and unparseable files run as one implicit simple-protocol transaction.
- **Drizzle batching:** On SQLite, `migrate()` opens a deferred `BEGIN`, so `PRAGMA foreign_keys` inside a file does nothing and `PRAGMA journal_mode = wal` fails. On Postgres, files that exit the batch early with `COMMIT;` + `--> statement-breakpoint` run subsequent statements non-transactionally and must be re-runnable.
- **Custom apply scripts:** Many repos generate with `drizzle-kit` or `prisma` and apply via a custom script. Inspect whether it wraps per-file or whole-batch transactions, sets `lock_timeout`, swallows `42P07`/`42710` "already exists" errors (skipping the rest of the file), or acquires `pg_advisory_lock` against concurrent deploys.

## Reviewing pending DDL (#12)

First decide which migrations are pending and state how you decided:

- **With DB access:** Compare files against the history table (`_prisma_migrations`, `__drizzle_migrations`, `kysely_migration`, or `supabase_migrations.schema_migrations`), watching for hand-applied migrations and future-dated filenames that reorder later files.
- **Without DB access:** Treat files in the diff as pending and files already on a deploy-on-merge branch as applied. For merged PRs, judge as of the PR (fixes go in new migrations); for self-hosted apps and release trains, judge older migrations as pending; for custom runners or startup `init()` DDL, verify idempotency and concurrency guards; for PlanetScale deploy requests, review the deploy request DDL and record its id.

Check every pending migration's SQL for these hazards:

- **Batch-end schema vs. point-in-time locks:** Check persistent schema defects (missing primary keys, narrow auto-numbered keys, unindexed foreign keys, and duplicate indexes) against the schema the whole pending batch leaves. Follow renames, let a later file fix an earlier one, and attribute what survives to the introducing file. Renaming an existing duplicate index isn't a new defect, though reusing its name on a different key can be. Check lock exposure at every point inside each transaction instead: a later file can add a missing index, not undo a minute of blocked writes.
- **Follow the physical table:** Track each table through schema qualification, quoted names, renames, replacement, and runtime partitions. A newly created table taking over a live table's name is not an unused table.
- **Inline checks vs. nullable foreign keys:** Adding a nullable column with `REFERENCES` and no non-null default skips scanning existing rows because every value starts `NULL`, though it still takes a brief metadata lock on both tables. An inline column `CHECK` (`ADD COLUMN ... CHECK (...)`) scans every existing row under `ACCESS EXCLUSIVE`. Adding a validated foreign key to existing data blocks writes on both child and parent while scanning the child.
- **Renames turned into `DROP` + `ADD`:** Diff generators often emit destructive drop-and-add pairs when a rename coincides with a type or nullability change; rewrite as `ALTER TABLE ... RENAME COLUMN`.
- **Silent narrowing:** Casts like `timestamptz` to `date` or `numeric(10,2)` to `numeric(10,0)` drop precision silently; `bigint` to `integer` fails mid-deploy on out-of-range rows.
- **Full-table rewrites:** Incompatible type changes (`integer` to `bigint`), volatile defaults on populated tables, `timestamp(3)` to `timestamptz(3)`, and adding a `STORED` generated column all rewrite the table under `ACCESS EXCLUSIVE`. Use `VIRTUAL` generated columns on Postgres 18 (if unindexed) or expand and contract.
- **View and partition limits:** Changing a column type referenced by a view fails unless the view is dropped and recreated; Postgres cannot partition an existing table in place (plan a copy and cutover instead of `DROP`/`CREATE`).
- **Enum usage in one transaction:** Using a value added by `ALTER TYPE ... ADD VALUE` in the same transaction fails with `55P04`; add enum values in a separate migration.

Converting a zoneless `timestamp` to `timestamptz` (not precision-3) skips the table rewrite when the session time zone and stored values are UTC. Indexes still rebuild under `ACCESS EXCLUSIVE`, so set `lock_timeout` and the time zone:

```sql
begin;
set local lock_timeout = '2s';
set local time zone 'UTC';
alter table users alter column created_at type timestamptz;
alter table users alter column updated_at type timestamptz;
commit;
```

Postgres rejects `IF NOT EXISTS` on adding constraints, policies, or types (`42601`); guard them in a `DO` block checking the system catalog:

```sql
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'orders_total_nonnegative'
      and conrelid = 'orders'::regclass
  ) then
    alter table orders
      add constraint orders_total_nonnegative
      check (total_cents >= 0) not valid;
  end if;
end $$;
```

- **Find:** In pending SQL: `drop column` beside a similar `add column`, narrowing `alter column ... type`, `add column ... generated always as (...) stored`, `if not exists` on constraints/policies/types, `alter type ... add value` used in the same file, and unsafe backfills.
- **Applied migrations:** Don't re-audit applied DDL, but report broken state left behind as a lead — `INVALID` indexes (`select indexrelid::regclass from pg_index where not indisvalid`) and unvalidated constraints (`select conname from pg_constraint where not convalidated`).

## DDL on live Postgres tables (#13)

Apply these locks and phasing rules to existing tables with live traffic; small constant config tables and brand-new unused tables don't need them.

### Indexes

Plain `CREATE INDEX` holds a `SHARE` lock blocking all writes. Build indexes `CONCURRENTLY` outside any transaction block (see [How each tool runs migrations](#how-each-tool-runs-migrations)):

```sql
-- Run outside BEGIN ... COMMIT
create index concurrently orders_customer_created_idx
  on orders (customer_id, created_at desc);
```

A failed concurrent build leaves an `INVALID` index that `IF NOT EXISTS` silently skips forever, so drop and rebuild it:

```sql
drop index concurrently if exists orders_customer_created_idx;
create index concurrently orders_customer_created_idx
  on orders (customer_id, created_at desc);
```

SQLite has no concurrent index build and holds the write lock for the build (fine before app startup; schedule large online builds).

- **Find:** `create index` without `concurrently`.
- **Clear:** Using `IF NOT EXISTS` is safe when dropping `pg_index.indisvalid = false` indexes first, and setting `SET lock_timeout = 0` around concurrent index builds is deliberate (they wait on older transactions and would otherwise abort).

### Constraints

Adding a constraint as `NOT VALID` avoids scanning existing rows under a heavy lock:

- **`CHECK ... NOT VALID`:** Takes a brief `ACCESS EXCLUSIVE` lock without scanning existing rows.
- **`FOREIGN KEY ... NOT VALID`:** Takes a brief `SHARE ROW EXCLUSIVE` lock on both tables (blocking writes, allowing reads).
- **`VALIDATE CONSTRAINT`:** Scans existing rows afterward under `SHARE UPDATE EXCLUSIVE`, allowing both reads and writes.

Find violating rows before tightening a constraint:

```sql
-- Rows violating a planned CHECK
select id from orders where not (total_cents >= 0) limit 20;

-- Orphaned child rows before adding a FOREIGN KEY
select c.id from comments c
where c.post_id is not null
  and not exists (select 1 from posts p where p.id = c.post_id)
limit 20;
```

Roll out a new constraint in five steps:

1. Deploy writers that never produce violating rows.
2. Repair violating rows in committed batches outside DDL using authoritative data (never invent zeros or placeholders).
3. Add the constraint `NOT VALID` with a short `lock_timeout`.
4. Repair any stragglers written before step 3 (note: an unvalidated `CHECK` blocks all updates to bad rows, whereas a `NOT VALID` FK does not block unrelated column updates).
5. Run `VALIDATE CONSTRAINT` in a **separate committed transaction**. Running `NOT VALID` and `VALIDATE` in one Postgres transaction keeps the strong lock across the whole scan. Watch for runners that wrap multiple files in one batch transaction, including Drizzle `migrate()`, Knex, and TypeORM `'all'`.

Migration 1 registers the constraint without scanning:

```sql
begin;
set local lock_timeout = '2s';
alter table orders
  add constraint orders_total_nonnegative check (total_cents >= 0) not valid;
commit;
```

Migration 2 validates existing rows while reads and writes continue:

```sql
alter table orders
  validate constraint orders_total_nonnegative;
```

To add `NOT NULL` without a full-table `ACCESS EXCLUSIVE` scan:

- **Postgres 18+:** Run `ADD CONSTRAINT ... NOT NULL col NOT VALID`, then `VALIDATE CONSTRAINT`.
- **Postgres 14–17:** Add and validate `CHECK (col IS NOT NULL) NOT VALID`, run `SET NOT NULL` (which reuses the validated check without rescanning), then drop the check.

- **Find:** `add constraint` without `not valid`, bare `set not null`, and backfill `update`s bundled in a DDL migration.
- **Clear:** A pre-constraint repair `UPDATE` that must precede a `CHECK` in the same file.

### Lock queues

An `ALTER TABLE` waiting behind a long query stalls every conflicting query behind it. Any work left in the same transaction keeps that lock held until `COMMIT`:

- **Bound wait time, not hold duration:** Set `SET LOCAL lock_timeout = '2s'` inside `BEGIN ... COMMIT`, never in autocommit where `SET LOCAL` expires immediately, and retry on timeout. That bounds how long DDL waits for a lock, not how long it holds the lock afterward. Don't flag missing timeout SQL when the runner sets `lock_timeout`.
- **Keep long work outside the locking transaction:** Any slow statement after a locking `ALTER TABLE` in the same transaction keeps the altered table blocked until `COMMIT`, including a full-table `UPDATE`, `INSERT ... SELECT`, `CREATE TABLE ... AS`, repeated batches, or a scan of an unrelated table. Reading in index order isn't a bounded batch. Move lengthy work before acquiring the lock or after `COMMIT`, and keep anything left under the lock to a single-key lookup or one tiny bounded step.
- **Check hidden lock sites:** Inspect `DO` blocks, called functions, and `ALTER DOMAIN` statements too. Alter at most one large active table per transaction so locks on multiple busy tables can't deadlock concurrent queries.
- **Find:** `alter column ... type`, `not valid` and `validate` in one transaction, lengthy writes or scans after `alter table` in the same transaction, `alter domain`, multiple large tables locked in one transaction, and blocking DDL without a runner or SQL `lock_timeout`.

## Expand and contract (#13)

Previous release containers keep serving traffic during a rolling deploy. Never drop a column, narrow a type, or tighten a constraint while running code still reads or writes it (especially under ORMs like Sequelize, TypeORM, and Prisma that select every mapped attribute by name).

Replace or retype a live column in seven steps:

1. Add the new column as nullable.
2. Deploy writers that populate both columns (or add a temporary trigger).
3. Drain every container running the previous release.
4. Backfill history in small committed batches outside DDL (`WHERE new_col IS NULL`).
5. Verify no rows disagree between the old and new columns.
6. Switch reads to the new column and stop writing the old one.
7. Drop the old column in a later deploy.

Handle enums and JSON checks with the same multi-release discipline:

- **Enums:** Add new enum values one release before code writes them or queries `= ANY($1::status[])` (otherwise earlier schemas throw `22P02` and old containers read unknown values). Compare as `::text` when passing app enums, and add safe `switch` defaults.
- **JSON Schema / `CHECK`:** Widen the constraint to accept old and new shapes, deploy readers for both, switch writers and backfill, then tighten the constraint last.
- **Find:** Pending `DROP COLUMN`, `RENAME COLUMN`, or narrowing `ALTER ... TYPE` on columns the previous release still queries.

## Backfills (#13)

Run every backfill in small committed batches outside DDL transactions, guarded against overwriting newer live writes (`WHERE new_col IS NULL`):

- **Never backfill only at container start (`migrate && start`):** Old containers keep mutating rows during rollout, so rows transitioning mid-deploy miss the snapshot. Re-run after cutover or handle missed rows in application code.
- **Match application predicates exactly:** A backfill's `WHERE` clause writes permanent state once; compare every condition against the application rule it mirrors (for example, checking "any version ever executed" vs. "current version executed").
- **Backfill derived records for existing states:** When a deploy adds a handler that creates a record on state transition, rows already in that state won't re-enter the handler — backfill them or generate the record on demand.
- **Find:** Unbatched or unguarded backfills, startup-command backfills, and new per-state records with no backfill for pre-existing rows.

## Versioned migrations (#14)

Change shared and production schemas exclusively through versioned, immutable migrations:

- **Ban runtime auto-sync and pushes:** Flag TypeORM `synchronize: true`, Sequelize `sync({ alter: true })`/`force: true`, MikroORM `updateSchema()`, and `prisma db push`, `drizzle-kit push`, or `reylo db push` in deploy scripts or CI targeting shared databases.
- **Never edit applied migrations:** Write a new migration instead so existing databases don't drift from fresh installs.
- **Keep cluster setup out of migrations:** Statements like `ALTER SYSTEM`, `CREATE DATABASE`, and cross-database writes break ephemeral CI databases; create RLS roles in a bootstrap script.
- **Direct connections and deploy locks:** Point migrators at a direct URL (not a transaction pooler). Drizzle, TypeORM, MikroORM, and `umzug` take no migration lock, so run them as a single release step or wrap them in `pg_advisory_lock`.
- **Target-based safety gates:** Guard `reset`, `wipe`, and `--accept-data-loss` by database target and privileges rather than a `CI` environment variable.
- **Find:** `synchronize:`, `.sync(`, `updateSchema(`, `db push`, and `drizzle-kit push` across code, Dockerfiles, CI workflows, and `package.json`.
- **Clear:** Push commands targeting only local or throwaway CI databases.

## Testing against production's engine (#15)

Match dev and CI databases to production's engine, major version, and environment:

- **Engine and version parity:** SQLite in tests against Postgres or MySQL in production hides type, null, locking, transactional-DDL, and syntax bugs. Match production's target version and settings, not only the same major. Even patch releases can change online-DDL behavior: a `text` `utf8mb4` change with `LOCK=NONE` passed on MySQL 8.4.11 and failed on 8.4.13, while the unhinted statement passed.
- **Environment parity:** Match extensions (`pg_jsonschema`, `pg_trgm`, `btree_gist`, `pgcrypto`), collation, `TimeZone`, MySQL `sql_mode`, and non-superuser RLS roles. Don't judge query plans or locks on 10-row seeds.
- **Fresh and upgrade replay:** Replay migrations from an empty database and over the previous schema with realistic legacy rows (never unmasked production PII in untrusted PRs). Pair each invariant with accept and reject tests.
- **Find:** `sqlite` or `:memory:` in test config for Postgres/MySQL apps, older CI database images, missing extensions, and mocked clients in tests covering `23505`, `P2002`, or `ER_DUP_ENTRY`.
- **Clear:** Unit tests using mocks alongside integration tests on the real engine; only constraint-dependent logic tested solely against mocks is a defect.
