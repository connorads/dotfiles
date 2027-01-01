# `mysql2` extension pack

*Verified: 2026-12-14 (`mysql2` 3.26 and `mysql2/promise`)*

Decoding, transaction, and prepared-statement checks for mysql2.

## Decoding (#7, #10)

Configure 64-bit integer handling and UTC parsing when creating a pool:

```ts
const pool = mysql.createPool({
  uri: process.env.DATABASE_URL,
  supportBigNumbers: true,
  bigNumberStrings: true,
  timezone: "Z",
});
```

Default `mysql2` parsing loses precision or shifts dates across hosts:

| MySQL type | Default behavior | Safe fix |
| --- | --- | --- |
| `BIGINT` | Returned as JS `number`, rounding past `2^53 - 1` (`9007199254740993` becomes `9007199254740992`) | Enable `supportBigNumbers: true` and `bigNumberStrings: true` for 64-bit ids, snowflakes, or large counters |
| `DECIMAL`, `SUM()`, `AVG()` | Returned as strings (concatenating on `+ 1`); `decimalNumbers: true` converts to lossy floats | Keep `decimalNumbers` off for money, and cast integer aggregates in SQL (`CAST(SUM(x) AS SIGNED)`) |
| `DATETIME` | Read and written in the process's local time zone | Set `timezone: "Z"` and store UTC |

- **Find:** `createPool(` and `createConnection(` options on schemas with `BIGINT` columns, and `decimalNumbers: true`.

## Transactions (#21)

Calling `pool.query("START TRANSACTION")` followed by `pool.query("INSERT ...")` hits different pooled connections, breaking atomicity. Check out one connection and run the entire transaction on it:

```ts
const conn = await pool.getConnection();
try {
  await conn.beginTransaction();
  await conn.execute("UPDATE ...", [...]);
  await conn.execute("INSERT ...", [...]);
  await conn.commit();
} catch (err) {
  await conn.rollback();
  throw err;
} finally {
  conn.release();
}
```

## Raw SQL and connection options (#18, #28, #33)

Check parameter binding, prepared-statement caching, and TLS settings:

- **Binding and multi-statements:** Both `execute(sql, params)` (binary protocol) and `query(sql, params)` (text protocol) bind `?` safely, while concatenation and unvalidated `??` identifiers are unsafe. Never enable `multipleStatements: true` on an application pool, or one injection can run `; DROP TABLE ...`.
- **Prepared-statement cache:** Every distinct SQL string passed to `execute()` caches a prepared statement per connection, so variable-length `IN (?, ?, ...)` lists fill the cache. Bound list lengths, set `maxPreparedStatements`, or pass one JSON parameter to `JSON_TABLE` ([orm-and-round-trips.md](../orm-and-round-trips.md#membership-in-a-list-and-bulk-inserts)). Knex and most ORMs call `query()` instead.
- **TLS:** Never set `ssl: { rejectUnauthorized: false }` for a remote server.
- **Find:** `multipleStatements: true`, `pool.query("START TRANSACTION")`, and `execute(` with dynamically built `IN` lists.
