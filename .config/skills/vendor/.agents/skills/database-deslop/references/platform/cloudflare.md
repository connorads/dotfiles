# Cloudflare extension pack

*Verified: 2026-12-29 (Cloudflare Workers, Hyperdrive, and D1)*

Connection lifecycle, Hyperdrive caching, and D1 batch checks for Cloudflare Workers.

## Workers and Hyperdrive connections (#28)

Workers cannot share TCP sockets across requests, so the one-pool-per-process rule does not apply. Create a client inside `fetch()` and close it via `ctx.waitUntil()` in `finally`:

```ts
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const client = new Client({
      connectionString: env.HYPERDRIVE.connectionString,
    });
    await client.connect();
    try {
      const { rows } = await client.query(
        "select id from users limit 20",
      );
      return Response.json(rows);
    } finally {
      ctx.waitUntil(client.end());
    }
  },
};
```

- **Prepared statements:** Hyperdrive supports Postgres protocol-level named prepared statements natively on `pg` and `postgres.js`. Keep `prepare: true` in `postgres.js`, which is the default. Setting `prepare: false` adds type-discovery round trips that can stall or fail under Hyperdrive's transaction pooling.
- **Short transactions:** Keep open transactions brief, because long-held transactions pin connections in Hyperdrive's upstream pool.
- **Find:** Module-scope `Client` or `Pool` instances shared across Worker requests, missing `ctx.waitUntil(client.end())`, and `prepare: false` on Hyperdrive URLs.
- **Clear:** A client created per request inside `fetch()`, and omitting `prepare: false` on Hyperdrive.

## Hyperdrive query caching (#22)

Hyperdrive caches non-mutating `SELECT` queries at the edge by default, which can serve stale rows right after a write:

- **Read-after-write paths:** Disable Hyperdrive query caching on the binding for transactional reads, post-submit screens, and pre-write checks. You can also bind a second uncached Hyperdrive connection for those paths.
- **Time-sensitive filters:** Hyperdrive treats `STABLE` functions like `now()` and `current_timestamp` as uncacheable; pass explicit timestamp parameters when caching is intentional.
- **Find:** Post-write reads and pre-write guards sharing a cached Hyperdrive binding.

## Cloudflare D1 batches (#21, #24)

D1 runs over HTTP with no interactive transactions, so sequential `await`ed writes commit one at a time. Group atomic writes in `env.DB.batch([...])`. D1 runs the batch as one implicit transaction in a single round trip and rolls back every statement on failure:

```ts
const insertOrder = env.DB.prepare(
  "insert into orders (id, tenant_id) values (?, ?)",
).bind(orderId, tenantId);
const insertItem = env.DB.prepare(
  "insert into order_items (order_id, sku) values (?, ?)",
).bind(orderId, sku);

await env.DB.batch([insertOrder, insertItem]);
```

- **SQLite rules:** Load [dialect/sqlite.md](../dialect/sqlite.md) alongside this pack for `STRICT` tables, foreign-key checks, and `INSERT OR REPLACE` caveats.
- **Find:** Sequential `await env.DB.prepare(...).run()` calls that belong in one transaction, and raw `BEGIN`/`COMMIT` strings sent to D1.
