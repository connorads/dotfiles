# Next.js extension pack

*Verified: 2026-12-29 (App Router, `'use cache'`, `unstable_cache`, and `after()`)*

Tenant-safe server caching, HTTP cache headers, and post-response checks for Next.js apps.

## Tenant scoping in `'use cache'` and `unstable_cache` (#16)

A properly scoped SQL query still leaks across tenants when a shared Next.js server cache omits the tenant from its cache key:

```ts
// Bad: cache key omits tenantId, serving tenant A's rows to tenant B
const getRecentInvoices = (tenantId: string) =>
  unstable_cache(
    () =>
      db
        .select()
        .from(invoices)
        .where(eq(invoices.tenantId, tenantId)),
    ["recent-invoices"],
    { tags: ["invoices"] },
  )();
```

With `cacheComponents: true`, read session context outside `'use cache'`. Pass the tenant as a serializable argument so it joins both the cache key and tag:

```ts
import { cacheTag } from "next/cache";

export async function getRecentInvoices(tenantId: string) {
  "use cache";
  cacheTag(`invoices:${tenantId}`);
  return db
    .select()
    .from(invoices)
    .where(eq(invoices.tenantId, tenantId));
}
```

- **Shared `'use cache'`:** Next.js forbids calling `cookies()` or `headers()` directly inside a shared `'use cache'` function. Read session identity outside, then pass `tenantId` as an explicit argument. Pass `userId` or role too for private rows, and include the tenant in every `cacheTag(...)`.
- **Private caches:** The `'use cache: private'` directive allows `cookies()` and `headers()` when refactoring isn't practical, and skips cross-request server caching in production. Never assume plain `'use cache'` isolates per-user rows.
- **Legacy `unstable_cache`:** Include the tenant in both the key-parts array and `tags`. Add the user id or role for private rows.
- **Find:** `unstable_cache(` and `"use cache"` wrapping tenant-scoped queries without the tenant id in keys, arguments, and `cacheTag`/`tags`.
- **Clear:** Cached global public data such as an install count or public catalog.

## HTTP `Cache-Control` on Route Handlers (#16)

Next.js server caches are separate from browser, CDN, and reverse-proxy HTTP caches:

- **Private responses:** Never return tenant- or user-scoped Route Handler responses with `Cache-Control: public` or `s-maxage`. Send `Cache-Control: private, no-store` for authenticated data.
- **Global header rules:** Check `next.config` `headers()` and middleware for wildcard patterns like `/api/:path*` that attach shared `s-maxage` headers to authenticated routes.
- **Find:** `Cache-Control` containing `public` or `s-maxage` on authenticated Route Handlers, server routes, or `next.config` rules.

## Post-response `after()` and dev pools (#27, #28)

Check post-response callbacks and development hot-reload pool handling:

- **Post-response `after()`:** Calling `after()` from `next/server` runs work after the response finishes without blocking the client. Invoke `after()` only after the database transaction commits, and never rely on it for required writes or one-time token consumption.
- **Hot-reload singletons:** Next.js development HMR re-evaluates module scope on edits. Store the singleton `Pool`, `PrismaClient`, or Drizzle client on `globalThis` so reloads don't exhaust connections.
- **Find:** `after(` called inside a transaction callback or deleting spent tokens, and module-scope database clients without a `globalThis` cache in dev.
