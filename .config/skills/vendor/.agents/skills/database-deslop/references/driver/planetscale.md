# PlanetScale extension pack

*Verified: 2026-12-11 (`@planetscale/database` 1.19 / 2.0; PlanetScale MySQL on Vitess)*

Deploy-request, foreign-key, and HTTP driver checks for PlanetScale MySQL on Vitess.

## Deploy-request migrations (#12, #14)

Load [dialect/mysql.md](../dialect/mysql.md) alongside this pack. On PlanetScale's branch workflow, schema changes go to a development branch (often via `prisma db push`) and reach production through online deploy requests:

- **Versioned deploys:** Applying `db push` to a dev branch and merging via deploy request is versioned and does not violate #14.
- **Reviewing DDL:** Repositories on this flow may have no migration files; review the deploy request's DDL and record its id, or note that the repo doesn't expose it.
- **SQL-only objects:** Custom `CHECK` constraints and generated columns added in deploy requests are not recreated by `db push` on dev or CI branches, so assert them in CI.

## Foreign keys and `relationMode` (#1, #5)

Prisma setups on PlanetScale often set `relationMode = "prisma"`, which emits no database foreign keys — referential actions run only through Prisma Client deletes, so raw SQL or other clients can orphan rows. Report `relationMode = "prisma"` once at the datasource, require an index on every relation scalar, and check whether the database has PlanetScale's foreign-key support enabled before recommending SQL foreign keys.

## HTTP driver (#7, #21)

Each `execute()` call is its own HTTP request and transaction. Group related writes in `conn.transaction()`, and parse `DATETIME` strings as UTC explicitly:

```ts
await conn.transaction(async (tx) => {
  await tx.execute(
    "UPDATE accounts SET balance = balance - ? WHERE id = ?",
    [amt, id],
  );
  await tx.execute(
    "INSERT INTO ledger (account_id, delta) VALUES (?, ?)",
    [id, -amt],
  );
});

// DATETIME strings carry no zone; parse as UTC explicitly
const createdAt = new Date(row.created_at.replace(" ", "T") + "Z");
```

- **Default casts:** By default, `@planetscale/database` returns strings for `INT64`, `UINT64`, `DECIMAL`, `DATETIME`, `DATE`, `TIMESTAMP`, and `TIME`. Money and 64-bit ids stay exact until code coerces them with `Number()`.
- **No session state:** Temporary tables and `GET_LOCK()` do not persist across HTTP requests or Vitess. Use row locks inside a transaction or unique idempotency keys instead.
- **Find:** `connect(` and `new Client(` sites, custom `cast` overrides, `new Date(row.` on `DATETIME` columns, and sequential `execute()` calls assuming atomicity.
