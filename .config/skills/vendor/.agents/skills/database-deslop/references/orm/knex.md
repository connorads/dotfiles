# Knex extension pack

*Verified: 2026-12-12 (Knex 3.1 to 3.3; Postgres, MySQL, and SQLite)*

Raw SQL, transaction, filter, migration, and pooling checks for Knex.

## Raw SQL and identifiers (#18)

Concatenated strings and template literals passed to `knex.raw` splice straight into SQL. Bind values with `?`, and bind dynamic identifiers with `??` from a fixed allowlist:

```ts
const SORTS = { created: "created_at", title: "title" } as const;
const col = SORTS[sort] ?? "created_at";

const rows = await knex("docs")
  .whereRaw("email = ?", [email])
  .orderByRaw("?? desc", [col]);
```

Even though `??` quotes identifiers safely, passing an unvalidated request column lets callers sort or probe any column.

- **Find:** `knex.raw(` and `.whereRaw(` with a template literal or `+`.

## Transactions (#21)

Route every query inside `knex.transaction(async (trx) => ...)` through `trx("table")` or `.transacting(trx)`:

- **Outer-handle leaks:** Calling the outer `knex("table")` inside `trx` runs on another pooled connection outside the transaction and can deadlock against locks `trx` holds.
- **Promise vs. manual commit:** When the callback returns a promise, let Knex commit or roll back automatically; mixing that with a manual `trx.commit()` causes double-completion bugs.
- **Bookshelf transactions:** Pass `{ transacting: trx }` on every model call. Avoid `edit` or `save` on a shared parent row (like a membership tier) inside a per-user transaction — `edit` locks the parent `FOR UPDATE` even when unchanged, serializing every user behind it (especially beside external API calls).
- **Find:** `knex(` or `db(` inside a `trx` callback, and Bookshelf calls missing `transacting`.

## Missing values (#17)

Knex 2 and 3 throw on an `undefined` binding, but these patterns still slip past that check:

- **Stripped filter objects:** Helpers that drop `undefined` keys before `.where(filters)` leave `.where({})` with no `WHERE` clause on updates or deletes.
- **Explicit `null`:** Calling `.where(col, null)` compiles to `IS NULL`, so a `null` tenant scope matches unowned rows.
- **Partial updates:** Calling `update({ col: undefined })` drops that column instead of throwing.
- **Outer ORMs:** MikroORM (`ignoreUndefinedInQuery`), Objection, and Bookshelf helpers can rewrite filters before Knex sees them; audit that outer layer's settings too.

## Migrations (#12, #13)

Verify both Knex's transaction mode and whether a custom runner sits on top:

- **Transaction batching:** Running `knex.migrate.latest()` wraps all pending migrations in one transaction by default. If any file sets `export const config = { transaction: false }` (or `exports.config`), the whole batch switches to one transaction per file.
- **Concurrent indexes:** Opt a `CREATE INDEX CONCURRENTLY` file out with `config.transaction = false`. Keep it to one statement and drop any `INVALID` index before rebuilding so re-runs stay safe.
- **Locks and alternate runners:** Knex's lock table blocks concurrent deploys. Runners built on Knex can differ — for example, Ghost's `knex-migrator` runs without a transaction by default and reverts failures via `down()`, so read the runner before judging #12.

## Pools (#28)

Knex pools connections with `tarn` and handles driver errors internally. Apply the `pg.Pool` guidance in [driver/pg.md](../driver/pg.md) to Knex's `pool` and `acquireConnectionTimeout` options.
