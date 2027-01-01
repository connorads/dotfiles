# `better-sqlite3` extension pack

*Verified: 2026-12-14 (`better-sqlite3` 13)*

Synchronous transaction, integer precision, and pragma checks for better-sqlite3.

## Synchronous transactions (#21)

Because `better-sqlite3` is synchronous, `db.transaction(fn)` requires a synchronous callback. An `async` callback throws, rolls back writes before the first `await`, and leaves later writes committing outside any transaction:

```ts
// Throws "Transaction function cannot return a promise", rolls back
// row 1, then inserts row 2 after the await outside any transaction
const writeBoth = db.transaction(async () => {
  insertOne.run(1);
  await Promise.resolve();
  insertTwo.run(2);
});
```

Keep transaction callbacks synchronous, and run async work before or after the transaction.

- **Find:** `async` callbacks passed to `db.transaction(`, directly or through Drizzle's `better-sqlite3` adapter.

## 64-bit integers (#7)

By default, `better-sqlite3` returns integers as JS numbers, silently rounding past `2^53 - 1` (9007199254740993 becomes 9007199254740992). Enable `bigint` reads globally or per statement for 64-bit ids and large counters:

```ts
db.defaultSafeIntegers(true);
// Or per statement:
const stmt = db
  .prepare("select id from events where id = ?")
  .safeIntegers(true);
```

## Defaults (#22, #28)

In `better-sqlite3` 13, new connections already set `foreign_keys = 1` and `busy_timeout = 5000`. Multi-reader web apps still need `PRAGMA journal_mode = WAL`, and transactions that read before writing still need `.immediate(...)` ([dialect/sqlite.md](../dialect/sqlite.md#transactions-and-connections-21-22-24-28)).

- **Clear:** Missing `PRAGMA foreign_keys = ON` or `busy_timeout`, unless code disables them or runs an older version than 13.
