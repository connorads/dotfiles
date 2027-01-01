# TypeORM extension pack

*Verified: 2026-12-14 (TypeORM 0.3.31 and 1.1; Postgres, MySQL, and SQLite)*

Schema sync, optimistic locking, query builder, migration, and pooling checks for TypeORM.

## Schema sync (#14)

With `synchronize: true`, TypeORM alters the live schema on every boot, dropping columns and taking blocking locks. Keep it disabled everywhere except local dev and tests, and watch for inverted checks:

```ts
// Bad: enables synchronize in staging or whenever NODE_ENV is unset
export const db = new DataSource({
  type: "postgres",
  synchronize: process.env.NODE_ENV !== "production",
});
```

## Optimistic locking with `@VersionColumn` (#22)

Although `@VersionColumn()` increments the column on `.save()`, TypeORM's `UPDATE` filters by primary key alone and omits `AND version = :previousVersion`. Put the version check in the update and treat any affected count other than 1 as a conflict:

```ts
const res = await manager
  .createQueryBuilder()
  .update(Account)
  .set({ balanceCents: nextBalance, version: () => "version + 1" })
  .where("id = :id AND tenant_id = :tenantId AND version = :version", {
    id,
    tenantId,
    version: current.version,
  })
  .execute();
if (res.affected !== 1) throw new ConflictError("stale version");
```

## Missing values and raw SQL (#17, #18)

Plain-object find options and query-builder strings fail in different ways:

- **Dropped `undefined` keys:** Calling `findOneBy({ id: undefined })` returns the first row in the table, and `findBy({ tenantId: undefined })` returns every tenant's rows. Validate inputs first, or set `invalidWhereValuesBehavior: { undefined: "throw", null: "throw" }` on the `DataSource` (TypeORM 0.3.31+). Query builders are unaffected.
- **SQL fragment interpolation:** Passing strings to `.where("email = '" + email + "'")`, `.orderBy(req.query.sort)`, or `.addSelect(userExpr)` splices input straight into SQL.
- **Shared parameter names:** Reusing `:s` across `.where("status = :s", { s: "open" }).andWhere("priority = :s", { s: "high" })` binds `"high"` in both places.
- **Find:** `findOneBy(` or `findBy(` with optional inputs, and concatenated or request-derived strings in `.where(`, `.orderBy(`, or `.addSelect(`.
- **Clear:** Every `DataSource` sets `invalidWhereValuesBehavior` to throw; check once and mark #17 enforced for find options.

## Transactions and migrations (#12, #21, #24)

Check transaction managers, migration transaction modes, and upsert targets:

- **Transaction manager:** Inside `dataSource.transaction(async (manager) => ...)`, call `manager.getRepository(...)`. Repositories from `dataSource.getRepository(...)` or outer dependency injection run outside the transaction.
- **Migration modes:** The `migrationsTransactionMode` option defaults to `"all"`, wrapping all pending migrations in one transaction and throwing `ForbiddenTransactionModeOverrideError` if a class sets `public transaction = false`. Use `"each"` or `"none"` for `CREATE INDEX CONCURRENTLY`, and inspect any custom upgrade command before judging transaction scope ([migrations-and-ddl.md](../migrations-and-ddl.md#how-each-tool-runs-migrations)).
- **Upsert targets:** Calling `repository.upsert(..., { conflictPaths })` requires a non-partial unique index on those exact columns.

## Pools and query shape (#28, #33)

TypeORM forwards pool settings to `pg` across two places — inspect `extra` before flagging missing timeouts:

| TypeORM `DataSource` option | Maps to `pg` |
| --- | --- |
| `poolSize` | `max` |
| `connectTimeoutMS` | `connectionTimeoutMillis` |
| `extra` | `statement_timeout`, `query_timeout`, `idle_in_transaction_session_timeout` |

By default, `find({ relations: ["items", "payments"] })` uses `relationLoadStrategy: "join"`, producing a Cartesian product across sibling to-many collections. Switch to `relationLoadStrategy: "query"` or split the queries.
