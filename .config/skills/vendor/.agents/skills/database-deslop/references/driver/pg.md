# `pg` extension pack

*Verified: 2026-12-29 (`pg` 8.23 and `@neondatabase/serverless`)*

Decoding, pooling, transaction, and timeout checks for node-postgres and the Neon serverless driver.

## Decoding (#7)

Raw `pg` results use global type parsers by default (ORMs that pass per-query parsers override only the types they map):

| Postgres type | Default `pg` behavior | Safe fix |
| --- | --- | --- |
| `int8` (OID 20), `numeric` (OID 1700), `count(*)` | Returned as strings (`res.rows as { count: number }[]` gives `"42" + 1 === "421"`) | Use `Number()` for bounded counts, `BigInt()` or strings for 64-bit ids, and integer cents or decimal strings for money |
| `numeric[]` (OID 1231) | Parsed with `parseFloat`, losing decimal precision | Cast elements to `text[]` in SQL or register a custom array parser |
| `DATE` (OID 1082) | Parsed into local midnight (`'2026-03-01'` shifts to `'2026-02-28T15:00:00.000Z'` in `Asia/Tokyo`) | Return `'YYYY-MM-DD'` strings via `setTypeParser(1082, (v) => v)` or `col::text` |
| `timestamptz` (OID 1184) | Truncated to milliseconds by `Date`, causing keyset cursors to skip rows sharing a millisecond | Return cursor timestamps as `created_at::text` and pass that string back |

Override `DATE` globally and return keyset cursor timestamps as text:

```ts
import pg from "pg";

// Keep Postgres DATE as 'YYYY-MM-DD' instead of local midnight
pg.types.setTypeParser(1082, (val) => val);

// Keep microsecond precision for descending keyset cursors
const { rows } = await pool.query(
  `select id, created_at::text as cursor_ts from posts
   where (created_at, id) < ($1::timestamptz, $2::bigint)
   order by created_at desc, id desc limit 20`,
  [cursorTs, cursorId],
);
```

- **Find:** `res.rows as {`, `setTypeParser(`, and `new Date(` on a value used as a cursor.

## Transactions and checkouts (#21)

Calling `pool.query("BEGIN")`, `pool.query("INSERT ...")`, and `pool.query("COMMIT")` checks out a different connection per statement, so nothing runs inside the transaction and `BEGIN` leaks an idle transaction. Check out one client and release it in `finally`:

```ts
const client = await pool.connect();
let failed = false;
try {
  await client.query("begin");
  await client.query(
    "insert into orders (total_cents) values ($1)",
    [total],
  );
  await client.query("commit");
} catch (err) {
  failed = true;
  await client.query("rollback").catch(() => {});
  throw err;
} finally {
  // Pass true on failure so the pool discards a broken client
  client.release(failed);
}
```

Never call `pool.connect()` inside a helper whose caller already holds a client: needing two connections per request deadlocks a small pool without `connectionTimeoutMillis`. Pass the caller's client down.

- **Neon HTTP driver:** Calling `neon(...)` from `@neondatabase/serverless` runs over HTTP with no interactive transactions, so sequential `await`ed writes commit independently. Group non-interactive batches in `sql.transaction([...])` (or Drizzle `db.batch([...])`), or use Neon's WebSocket `Pool` for interactive read-then-write transactions.
- **Find:** `pool.query("BEGIN")`, `pool.connect()` without `finally`, nested `pool.connect()` calls inside helpers, and sequential `neon(...)` writes that belong in one transaction.

## Timeouts and lock waits (#28)

Set pool and server-side timeouts explicitly so stalled queries don't hold locks or pin connections indefinitely:

- **Connection wait:** Set `connectionTimeoutMillis` — the default waits forever when the pool is exhausted.
- **Server-side timeouts:** Set `statement_timeout` and `idle_in_transaction_session_timeout`. Don't rely on `query_timeout` alone — it only rejects the JS promise while the query keeps running and holding locks on Postgres; set `query_timeout` slightly longer than `statement_timeout`.
- **Lock waits:** Wrapping a query in `Promise.race([timeout, client.query(...)])` leaves it waiting and pins the connection (queuing any `ROLLBACK` behind it). Bound lock waits in SQL with `SET LOCAL lock_timeout`.

## Pool errors and TLS (#28)

Apply these checks wherever code constructs a `pg.Pool` directly (Knex and ORMs above it manage their own pools, and Sequelize attaches its own `'error'` listener — map timeouts and TLS to their pool config):

- **Idle socket errors:** Attach `pool.on("error", ...)`, or a server-dropped idle socket crashes Node with an unhandled `'error'` event.
- **TLS verification:** Never ship `ssl: { rejectUnauthorized: false }`, which disables certificate verification.
- **Find:** Pools without `on("error"`, and `rejectUnauthorized: false` outside local config.
- **Clear:** `rejectUnauthorized: false` behind an opt-in setting for self-signed certificates that defaults to off.
