# `postgres.js` extension pack

*Verified: 2026-12-14 (`postgres` 3.x and 4.2)*

Raw SQL, decoding, and pooler checks for postgres.js.

## Raw SQL and transactions (#18, #21)

Tagged templates bind values as parameters, while `sql.unsafe(...)` splices text directly into SQL. Inside `sql.begin()`, route every query through `tx`, and release reserved connections in `finally`:

```ts
await sql.begin(async (tx) => {
  await tx`insert into orders (total_cents) values (${total})`;
  // Bad: sql`...` here runs outside the transaction
});

const reserved = await sql.reserve();
try {
  await reserved`set statement_timeout = '5s'`;
  await reserved`select * from tasks where id = ${id}`;
} finally {
  await reserved`reset statement_timeout`.catch(() => {});
  reserved.release();
}
```

- **Find:** `sql.unsafe(` with an interpolated string, and the outer `sql` handle inside a `sql.begin` callback.

## Decoding (#7)

Decoding behaviors to verify when reading raw `postgres.js` results:

- **64-bit integers and decimals:** Like `pg`, `postgres.js` returns `int8` and `numeric` as strings unless custom `types` are registered.
- **Zoneless timestamps:** Raw `postgres.js` parses `timestamp` (OID 1114) in the process's local time zone, while Drizzle parses it as UTC, so raw and ORM reads can disagree.
- **Disabled type fetches:** Setting `fetch_types: false` skips the startup type lookup (sometimes needed behind poolers), which strips array element types. An array parameter like `where id = any(${ids})` can then fail with `22P02` unless cast explicitly (`${ids}::bigint[]`).

## Connections and poolers (#28)

Match prepared statements and startup parameters to the pooler in front of Postgres:

- **Prepared statements:** Enabled by default (`prepare: true`). Set `prepare: false` behind PgBouncer in transaction mode without prepared-statement support ([platform/pgbouncer.md](../platform/pgbouncer.md)). Cloudflare Hyperdrive supports named prepared statements natively ([platform/cloudflare.md](../platform/cloudflare.md)).
- **Startup settings:** Passing `connection: { TimeZone: "UTC", statement_timeout: 10000, idle_in_transaction_session_timeout: 30000 }` sends startup parameters that PgBouncer rejects unless listed in `ignore_startup_parameters`. Use `SET LOCAL` per transaction there instead.
- **Failover recycling:** Configure `idle_timeout` and `max_lifetime` so connections cycle after failovers.
- **Clear:** Omitting `prepare: false` on Hyperdrive.
