# Sequelize extension pack

*Verified: 2026-12-12 (Sequelize 6.37 and `sequelize-typescript` 2; Postgres, MySQL, and SQLite)*

Transaction, raw SQL, relation loading, migration, and decoding checks for Sequelize.

## Transactions and retries (#21, #25)

Check whether `Sequelize.useCLS(namespace)` is configured before auditing transaction calls:

- **Transaction propagation:** Without CLS, every query inside `sequelize.transaction(async (t) => ...)` must pass `{ transaction: t }` or it runs outside the transaction. With CLS, managed callbacks propagate `t` automatically, whereas unmanaged `const t = await sequelize.transaction()` calls and async flows that drop CLS context do not.
- **Statement-level retries:** Sequelize's global `retry` option retries a single statement even inside an aborted Postgres transaction, causing every retry to fail with `25P02`. Retry whole transactions on `40P01` and `40001`, and keep statement retries for autocommit queries.
- **Find:** `sequelize.transaction(` callbacks missing `transaction:`, unmanaged transactions under CLS, and global `retry:` options.

## Raw SQL, `findOrCreate`, and includes (#18, #24, #33)

Avoid string interpolation, unconstrained upserts, and joined sibling collections:

```ts
// Set separate: true on hasMany includes to avoid Cartesian joins
const orders = await Order.findAll({
  include: [
    { model: OrderItem, separate: true },
    { model: Shipment, separate: true },
  ],
});
```

- **Raw SQL:** Calls to `sequelize.query("... " + input)` and `Sequelize.literal(input)` splice input straight into SQL. Bind values with `replacements` or `bind`, and allowlist dynamic identifiers.
- **`findOrCreate`:** Safe under concurrency only when a `UNIQUE` constraint covers its `where:` columns (it catches `UniqueConstraintError` and re-reads). Without `{ transaction }` or CLS, it opens its own transaction and takes a second connection if called inside an outer one.

## Migrations and rolling deploys (#12, #13, #14)

Keep `sequelize.sync({ alter: true })` and `sequelize.sync({ force: true })` strictly in test helpers; production deploys should run versioned migrations via `umzug` or `sequelize-cli`.

- **Transactions and locks:** Neither `umzug` nor `sequelize-cli` wraps `up()` in a transaction or takes a migration lock. Wrap atomic DDL in `queryInterface.sequelize.transaction(...)`, run `CREATE INDEX CONCURRENTLY` outside it, and serialize concurrent deploys.
- **Column drops:** Sequelize selects every mapped model attribute by name, so dropping a column in the same release that removes its attribute breaks rolling deploys. Remove the attribute one release first.

## Decoding and JSON indexes (#7, #30)

Sequelize overrides `pg`'s parsers only for types it maps explicitly:

- **Type parsers:** Sequelize returns `DATE` and `NUMERIC` as strings, while unmapped types fall through to `pg-types` globals (`int8` as strings, `timestamptz` as `Date`). A global `pg.types.setTypeParser` still affects unmapped types.
- **Nested JSON indexes:** A nested JSON `where` compiles to `(col #>> '{a,b}')`, so index that expression rather than `col -> 'a'`.
