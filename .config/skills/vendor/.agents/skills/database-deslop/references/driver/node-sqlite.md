# `node:sqlite` extension pack

*Verified: 2026-12-12 (`node:sqlite` and `DatabaseSync`, Node 24–26)*

Timeout, integer precision, and transaction checks for Node's built-in SQLite module.

## Busy timeouts (#28)

Connections enable foreign keys by default, but `timeout` defaults to 0, so a second writer fails immediately with `SQLITE_BUSY`. Set a busy timeout when opening `DatabaseSync` (or run `PRAGMA busy_timeout`):

```ts
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("app.db", { timeout: 5000 });
```

## 64-bit integers (#7)

Unlike better-sqlite3 (which rounds silently), node:sqlite throws `RangeError` on integers outside ±(2^53 - 1). Enable `readBigInts` on the database or per statement — including for `lastInsertRowid`, which otherwise rounds or throws after the write lands:

```ts
const db = new DatabaseSync("app.db", {
  timeout: 5000,
  readBigInts: true,
});
// Or per statement:
const stmt = db.prepare("select id from events where id = ?");
stmt.setReadBigInts(true);
```

## Transactions and raw SQL (#18, #21, #22)

Because `DatabaseSync` has no transaction helper, wrap writes in `BEGIN IMMEDIATE`, `COMMIT`, and `ROLLBACK`, and bind values with `?` or named parameters:

```ts
db.exec("begin immediate");
try {
  db.prepare("update accounts set balance = balance - ? where id = ?")
    .run(amount, id);
  db.exec("commit");
} catch (err) {
  db.exec("rollback");
  throw err;
}
```

- **No `await` inside transactions:** In a server sharing one connection, `await`ing between `BEGIN` and `COMMIT` lets another request's queries run inside the open transaction. Kysely on `node:sqlite` opens deferred transactions ([orm/kysely.md](../orm/kysely.md)).
- **Raw SQL:** Passing interpolated or concatenated SQL to `db.prepare()` opens SQL injection.
- **Find:** `prepare(` with template literals, and `await` between `exec("BEGIN` and `exec("COMMIT`.
