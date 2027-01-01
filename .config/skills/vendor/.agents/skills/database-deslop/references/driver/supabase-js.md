# `supabase-js` extension pack

*Verified: 2026-12-11 (`@supabase/supabase-js` 2.x over PostgREST; Postgres)*

Transaction, RLS, decoding, and client-role checks for supabase-js and PostgREST.

## No interactive transactions (#21)

Every `.from(...)` call is its own HTTP request and transaction, so sequential `await`s commit independently:

```ts
// The second insert can fail after the first has already committed
await supabase.from("orders").insert(order);
await supabase.from("order_items").insert(items);
```

Move multi-step writes into a Postgres function and call it with `supabase.rpc(...)`, which runs inside one transaction.

## Silent write failures under RLS (#20, #22)

See [Supabase and PostgREST](../access-and-tenancy.md#supabase-and-postgrest) for full RLS policy rules; on the client side, check these PostgREST behaviors:

- **Upsert grants:** Calling `.upsert()` executes `INSERT ... ON CONFLICT DO UPDATE`, so its conflict branch fails with an RLS error without an `UPDATE` policy and grant.
- **Filtered writes:** An `update` or `delete` whose target rows are hidden by RLS returns no error and changes zero rows. Pass `{ count: "exact" }` or chain `.select()` and verify the result.

## Values and limits (#7, #31)

PostgREST returns JSON payloads with silent precision and row limits:

- **64-bit integers and decimals:** Postgres `int8` and `numeric` arrive as JSON numbers, losing precision past `2^53` and on high-precision decimals; cast them to text (`id::text`) in a view or RPC. (A `timestamptz` value arrives as a string.)
- **Row cap:** The project's max-rows setting (1,000 by default) truncates any select without `.range()` or `.limit()` with no error.

## Anon vs. service-role clients (#16)

The anon and user clients run under RLS as `authenticated`, whereas the service-role client bypasses RLS completely. Every server path using the service-role key must add explicit tenant filters, and the key must never reach the browser.

- **Find:** `createClient(` calls using `SUPABASE_SERVICE_ROLE_KEY`, and every route that imports them.
