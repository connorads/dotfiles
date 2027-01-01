# Drizzle extension pack

*Verified: 2026-12-14 (drizzle-orm 0.45 and drizzle-kit; Postgres, MySQL, and SQLite)*

Query, type-cast, transaction, and migration checks for Drizzle ORM and drizzle-kit.

## Dropped `undefined` filters (#17)

Drizzle drops `.where(undefined)` completely, and `and(undefined, undefined)` returns `undefined`. A missing tenant value turns a scoped write into a table-wide mutation:

```ts
// Deletes every row in invoices when tenantId is undefined
await db
  .delete(invoices)
  .where(tenantId ? eq(invoices.tenantId, tenantId) : undefined);
```

Validate required scoping values before building the query, and keep at least one required tenant or owner predicate outside any optional filter array.

- **Find:** `.where(` fed by a ternary or helper that can return `undefined`, and `and(...conditions)` where every condition is optional on `.update()` or `.delete()`.

## Type-only casts and raw SQL (#1, #7, #18)

Both `$type<T>()` and `` sql<T>`...` `` exist only in TypeScript: they emit no SQL constraint and perform no runtime conversion:

```ts
// Bad: pg returns "42", so row.count + 1 evaluates to "421"
const [row] = await db
  .select({ count: sql<number>`count(*)` })
  .from(orders);

// Good: cast in SQL or parse explicitly
const [safe] = await db
  .select({ count: sql<number>`count(*)::int` })
  .from(orders);
```

Unlike tagged templates, `sql.raw(input)` splices text straight into SQL; pick dynamic identifiers from a fixed allowlist and pass them to `sql.identifier(name)`. A `$type<>()` on a JSON column that already has a `CHECK`, or whose shape no code branches on, is a lead at most.

- **Find:** `$type<`, `` sql<number> `` over `count(` or `sum(`, and `sql.raw(` with any non-literal argument.
- **Clear:** Results wrapped in `Number(...)` or `.mapWith(Number)` where read.

## Transactions (#21)

Run every query inside `db.transaction(async (tx) => ...)` through `tx`, and never swallow database errors without rethrowing or calling `tx.rollback()` (otherwise Drizzle commits prior statements):

- **`better-sqlite3`:** Drizzle transactions are synchronous. An `async` callback throws, rolls back statements before the first `await`, and runs everything after the `await` outside any transaction.
- **HTTP drivers (`neon-http`, Cloudflare D1):** No interactive transactions exist; group atomic writes with `db.batch([...])`.
- **SQLite write locks:** Pass `db.transaction(fn, { behavior: "immediate" })` whenever the callback reads before writing.

## Row locks and upserts (#22, #24)

Use `.for("update")` on `tx` to lock rows, or `.for("update", { skipLocked: true })` for queues. Handle conflict returns explicitly:

```ts
// onConflictDoNothing().returning() returns [] on conflict
const [row] = await tx
  .insert(customers)
  .values(data)
  .onConflictDoNothing()
  .returning();
if (!row) {
  // re-select the existing row, or use onConflictDoUpdate
}
```

- **Conditional conflict updates:** Pass `setWhere` to `onConflictDoUpdate({ target, set, setWhere })` to claim stale rows without overwriting active ones.
- **Partial unique indexes:** An untargeted `onConflictDoNothing()` matches any unique index or primary key. When targeting a partial unique index explicitly, pass the matching `targetWhere` (`where` in older versions) or Postgres throws `42P10`.

## Migrations (#11, #12, #14)

Check which runner actually executes the generated SQL files before judging transaction scope ([migrations-and-ddl.md](../migrations-and-ddl.md#how-each-tool-runs-migrations)), since many projects run `drizzle-kit generate` with a custom apply script.

- **Batch transactions:** Drizzle's `migrate()` wraps all pending migrations in one transaction (and a deferred `BEGIN` on synchronous SQLite). It takes no migration lock, so concurrent deploys can run the same pending files twice.
- **`CREATE INDEX CONCURRENTLY`:** Postgres refuses concurrent index builds inside `migrate()`'s batch transaction. If a file exits the transaction early with `COMMIT;` and `--> statement-breakpoint`, everything after it runs non-transactionally and must be safe to re-run (even after an `INVALID` index); otherwise run it as a separate step.
- **Renames and pushes:** Review `drizzle-kit generate` output for `DROP COLUMN` / `ADD COLUMN` pairs that lose data on renames. Never run `drizzle-kit push` against production or shared databases.
- **SQL-only objects:** Postgres schemas support `pgPolicy`, `.enableRLS()`, and `pgView`; write exclusion constraints, triggers, `NOT VALID` constraints, and backfills in `drizzle-kit generate --custom`.
- **SQLite table rebuilds:** Migrations from `drizzle-kit` wrap rebuilds in `PRAGMA foreign_keys=OFF` and `ON`, which do nothing inside `migrate()`'s open transaction and let `DROP TABLE` cascade into children. Disable `foreign_keys` on the runner connection before calling `migrate()` and run `PRAGMA foreign_key_check` afterward.
- **Find:** `drizzle-kit push` in deploy scripts or CI, pending SQLite table rebuilds on referenced parents, and `COMMIT;` inside migration files.

## Decoding and query shape (#7, #10, #33)

Check timestamp parsing whenever Drizzle shares a database with raw driver queries:

- **Zoneless `timestamp`:** Drizzle parses it as UTC, while `postgres.js` parses it in the process's local time zone, so `db.execute` and Drizzle queries can disagree on the same column.
- **SQLite timestamps:** Columns using `integer({ mode: "timestamp" })` store whole seconds; add an `id` tiebreaker for keyset cursors or use `mode: "timestamp_ms"`.
- **Find:** Queries inside `for` loops or `Promise.all(rows.map(...))`, per-row inserts where `.values(batch)` works, and list queries without `.limit(`.
- **Clear:** Two or three fixed queries in sequence, and relational `db.query.*.findMany({ with: ... })` calls (which compile to one statement with lateral subqueries).
