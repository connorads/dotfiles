# `@libsql/client` extension pack

*Verified: 2026-12-12 (`@libsql/client` 0.18, Turso and libSQL)*

Batch, local pooling, and integer precision checks for libSQL and Turso.

## Transactions and batches (#21, #22, #24)

Pass `"write"` explicitly to `batch()` for writes so the transaction takes its write lock up front rather than running in the default `"deferred"` mode:

```ts
await client.batch(
  [
    {
      sql: "update accounts set balance = balance - ? where id = ?",
      args: [amt, id],
    },
    {
      sql: "insert into ledger (account_id, delta) values (?, ?)",
      args: [id, -amt],
    },
  ],
  "write",
);
```

- **HTTP transactions:** Calling `client.transaction("write")` works over `libsql://` and `https://`, but holds a server stream open across round trips and fails if idle or interrupted in serverless runtimes. Prefer one `batch([...], "write")` when no JS decision sits between statements, and keep external calls out of transactions.
- **Conflict writes:** Avoid `INSERT OR REPLACE`, which deletes the conflicting row first, firing `ON DELETE CASCADE` and suppressing unique-violation errors ([dialect/sqlite.md](../dialect/sqlite.md)).

## Local connection pooling (#28)

In 0.18, local file URLs and in-memory or replica URLs manage connections differently:

- **Pool vs. single connection:** A local file client opens a pool of up to `concurrency` connections (20 by default), whereas `:memory:` databases and embedded replicas use one connection and fail with `TRANSACTION_ACTIVE` on concurrent calls during an open transaction.
- **Per-connection pragmas:** Calling `execute("PRAGMA ...")` hits only one pooled connection. Pass `timeout` and connection options in client config instead, and verify `PRAGMA foreign_keys` against the actual target (local file and remote server configs differ).

## 64-bit integers (#7)

Under the default `intMode: "number"`, reading an integer outside `±(2^53 - 1)` throws `RangeError` on both local and remote databases. Set `intMode: "bigint"` or `"string"` wherever 64-bit integers are stored.

- **Find:** `batch(` with no mode on writes, `execute("PRAGMA`, and `intMode` in client options.
