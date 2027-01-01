# Access, tenancy, and raw SQL

Application authorization holds only when queries carry the session's user or tenant scope.

## Contents

1. [By-id authorization (#16)](#by-id-authorization-16)
2. [Tenant identity (#16)](#tenant-identity-16)
3. [Missing filter values (#17)](#missing-filter-values-17)
4. [Raw SQL (#18)](#raw-sql-18)
5. [Composite tenant foreign keys (#19)](#composite-tenant-foreign-keys-19)
6. [Postgres RLS (#20)](#postgres-rls-20)
7. [Supabase and PostgREST](#supabase-and-postgrest)
8. [Schema per tenant](#schema-per-tenant)

## By-id authorization (#16)

Any id arriving in a request path, body, or RPC input is caller-controlled. Scope lookups, updates, and deletes to the active session, and authorize any tenant id the caller supplies first:

```ts
// Bad: any signed-in user can pass another team's credential id and team id
const credential = await prisma.credential.findFirst({
  where: {
    id: input.id,
    ...(input.teamId ? { teamId: input.teamId } : { userId: ctx.user.id }),
  },
});

// Good: authorize the team id against the session first
if (input.teamId) await assertTeamAdmin(ctx.user.id, input.teamId);
const credential = await prisma.credential.findFirst({
  where: {
    id: input.id,
    ...(input.teamId ? { teamId: input.teamId } : { userId: ctx.user.id }),
  },
});
```

In raw SQL, pull the tenant id from the session rather than the request payload:

```sql
update documents
set title = $1
where id = $2
  and tenant_id = $3  -- from session, never from request body
returning id;
```

Two adjacent surfaces can still leak scoped queries:

- **Shared caches:** A cache in front of a scoped query leaks across tenants if its key omits the tenant id. Include the tenant (and user or role for private rows) in both cache keys and invalidation tags across Redis, server caches, and CDN routes, and never return tenant-scoped responses with `Cache-Control: public`. For Next.js `'use cache'` and `unstable_cache`, see [platform/nextjs.md](platform/nextjs.md).
- **Device credentials:** Rows keyed by a device token (such as push notification endpoints) belong to whoever is signed in on that device now. Reassign the row when another user registers the same credential, delete it on sign-out, and don't rely on app-local state for whether notifications are enabled.
- **Find:**
  - `where: { id`, `where id = $`, and `.where(eq(x.id, …))` in updates and deletes
  - tenant fields (`teamId`, `orgId`, `workspaceId`, `accountId`) in input schemas
  - shared cache keys or `Cache-Control: public` on tenant-scoped responses
  - `unique (endpoint)` or `unique (token)` beside an owner column never cleared on sign-out
- **Clear:** An earlier ownership check on the same id in the handler, authorizing middleware (tRPC `.use`, Nest guards, route loaders — read the middleware first), server-derived ids from an already authorized parent, and cached global public data such as an install count or public catalog.

## Tenant identity (#16)

Logins, slugs, and names can be renamed or transferred, so looking up a tenant by name can land on a stale row belonging to a previous owner. Match the identity provider's immutable ids at every step of the path:

```sql
-- Bad: neither name is unique, and an uninstalled account keeps its row
select r.id, r.account_id
from repos r
join accounts a on a.id = r.account_id
where r.name = $1 and a.name = $2
limit 1;

-- Good: match immutable provider ids for both repo and owner
select r.id, r.account_id
from repos r
join accounts a on a.id = r.account_id
where r.provider_id = $1 and a.provider_id = $2;
```

Matching the repository id alone isn't enough: a transferred repository keeps its id, so until its row moves to the new owner it still resolves to the old account.

- **Find:** `limit 1` or `findFirst` over `name`, `login`, `slug`, `email`, or `domain`, and OIDC claims like `repository` or `owner` used where `repository_id` and `repository_owner_id` exist.
- **Clear:** Lookups on a uniquely constrained column whose values the provider guarantees never to reuse.

## Missing filter values (#17)

If a scoping value is missing, the query must fail rather than widen. Each TypeScript query layer handles missing values differently:

- **Prisma:** Drops `undefined` filters at any depth unless `strictUndefinedChecks` is on. In relation filters, `{ OR: [{ userId }, { parent: { is: { teamId } } }] }` matches every row with a parent when `teamId` is `undefined`, while shorthand `{ parent: { teamId } }` vanishes from the `OR`. Verify with `log: ["query"]` when unsure.
- **Drizzle:** Drops `.where(undefined)`, and `and(undefined, undefined)` returns `undefined`.
- **MikroORM:** Strips `undefined` keys at every depth when `ignoreUndefinedInQuery: true` is set, widening updates and deletes.
- **Kysely:** Keeps `undefined`, but its immutable builders drop any `.where()` whose return value is discarded.
- **Knex:** Throws on `undefined`, but accepts `null` — `.where(col, null)` compiles to `IS NULL`.

Custom query extensions cover only the operations and nesting they check on clients that register them. Parse required scoping values before building the query:

```ts
const teamId = z.number().parse(input.teamId);
await prisma.eventType.updateMany({
  where: { teamId },
  data: { hidden: true },
});
```

Never pass a request object straight into a filter or update payload: callers control keys as well as values, letting them inject operator objects into filters (`{ apiKey: { not: "" } }`) or overwrite fields like `role` and `tenantId`.

- **Find:**
  - optional chaining or `?:` feeding `where:` clauses
  - `undefined` ternaries inside `and(...)` or `OR` arrays built from optional fields
  - `let q = db…; q.where(…)` without reassigning `q`
  - `where: req.body` and `data: req.body`
- **Clear:** Values validated as required at both compile time and runtime.

## Raw SQL (#18)

Bind data values as parameters, and validate dynamic table or column names against a fixed allowlist:

| Layer | Escape hatch | Safe form |
| --- | --- | --- |
| Prisma | `$queryRawUnsafe`, `$executeRawUnsafe`, `Prisma.raw(input)` | Tagged `` $queryRaw`...` `` and `Prisma.sql` |
| Drizzle, Kysely | `sql.raw(...)`; in Kysely also `sql.lit(...)` | Tagged `` sql`...` ``; allowlisted `sql.identifier` (Drizzle) or `sql.ref`/`sql.table` (Kysely) |
| Knex | `` knex.raw(`... ${x}`) `` | `knex.raw('... ?', [x])` |
| TypeORM | `` manager.query(`... ${x}`) ``, `` .where(`email = '${x}'`) `` | Parameter arrays or named parameters |
| Sequelize | `` sequelize.query(`... ${x}`) `` | `replacements` or `bind` |
| `postgres.js` | `` sql.unsafe(`... ${x}`) `` | Tagged `` sql`...` `` |
| `pg`, `mysql2`, `better-sqlite3` | Interpolated string in `.query(...)` or `.prepare(...)` | `$1` or `?` with a parameter array |

Map a dynamic `ORDER BY` column or direction through an explicit lookup:

```ts
const sort = z.enum(["created", "title"]).catch("created").parse(input.sort);
const order = { created: sql`created_at`, title: sql`title` }[sort];
```

- **Find:** Every escape hatch in the table above, tracing each interpolated value back to its source.
- **Clear:** Interpolated constants, allowlisted identifiers, enums, or validated values (list as cleared rather than flagging every `sql.raw`).

## Composite tenant foreign keys (#19)

Row-level security and query filters restrict reads, but a single-column foreign key still allows a child row in tenant 1 to point at a parent row in tenant 2. Include `tenant_id` in both the parent's unique key and the child's foreign key:

```sql
create table projects (
  id bigint generated by default as identity primary key,
  tenant_id bigint not null references tenants (id),
  name text not null,
  unique (tenant_id, id)
);

create table tasks (
  id bigint generated by default as identity primary key,
  tenant_id bigint not null references tenants (id),
  project_id bigint not null,
  title text not null,
  foreign key (tenant_id, project_id)
    references projects (tenant_id, id) on delete cascade
);
```

- **Nullable parent columns:** Plain `ON DELETE SET NULL` on `(tenant_id, project_id)` tries to null `tenant_id` too and fails `NOT NULL`. Use `ON DELETE SET NULL (project_id)` `[PG15+]`, or choose `RESTRICT` or `CASCADE`.
- **Per-user ownership:** The same composite pattern enforces user ownership, as in `foreign key (session_id, user_id) references chat_sessions (id, user_id)`.
- **Find:** Child tables carrying `tenant_id` (`account_id`, `org_id`) whose parent foreign key omits it, join tables between tenant-scoped parents missing `tenant_id`, and queries adding tenant filters to joins "as defense in depth".
- **Clear:** Deliberate snapshots meant to survive a transfer, such as a billing record preserving who paid (Rule 2).

## Postgres RLS (#20)

Audit this section only where the schema enables RLS; see the PostgreSQL manual's ["Row Security Policies"](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) for policy evaluation rules. Transaction-scoped `SET LOCAL` isolates the tenant across pooled connections, provided trusted server code sets it in every transaction and connects without superuser or `BYPASSRLS` privileges:

1. **Enable and force RLS:** Table owners bypass RLS without `FORCE ROW LEVEL SECURITY`, and most ORM apps connect as the owner.
2. **Pin `WITH CHECK`:** A `FOR ALL` or `FOR UPDATE` policy reuses `USING` when `WITH CHECK` is omitted, which is safe. A looser `WITH CHECK`, or an `INSERT`/`UPDATE` policy omitting the tenant, lets a writer move a row across tenants (permissive policies combine with `OR`).
3. **Read with `NULLIF`:** Wrap `current_setting('app.tenant_id', true)` in `NULLIF(..., '')`, because a committed `SET LOCAL` leaves `''` rather than `NULL` on the connection and `''::bigint` throws on later queries.
4. **Use `security_invoker` views `[PG15+]`:** Plain views execute as their owner and bypass RLS.
5. **Lock down `SECURITY DEFINER`:** Set `search_path = ''`, put helpers in a private schema, and revoke `EXECUTE` from `PUBLIC`.

A complete table, policy, index, and view setup:

```sql
alter table documents enable row level security;
alter table documents force row level security;

create policy documents_tenant_isolation on documents
  for all
  to app_user
  using (
    tenant_id = (
      select nullif(current_setting('app.tenant_id', true), '')::bigint
    )
  )
  with check (
    tenant_id = (
      select nullif(current_setting('app.tenant_id', true), '')::bigint
    )
  );

create index documents_tenant_id_idx on documents (tenant_id);

-- Postgres 15+: views over RLS tables must run as the invoking role
create view active_documents with (security_invoker = true) as
  select id, tenant_id, title
  from documents
  where archived_at is null;
```

Set the tenant inside each request's transaction as the non-superuser role:

```sql
begin;
select set_config('app.tenant_id', $1::text, true); -- local to tx
select id, title from active_documents order by id desc limit 50;
commit;
```

- **Find:** `enable row level security`, `create policy`, `security definer`, and `set_config(` or `SET app.` in migrations and middleware.

## Supabase and PostgREST

Under Supabase's Data API, check these PostgREST behaviors:

- **Role identity:** Policies read `(select auth.uid())` and target explicit roles like `to authenticated`. Adding `FORCE ROW LEVEL SECURITY` isn't needed because `anon` and `authenticated` don't own tables, while `service_role` bypasses RLS by design — audit which server paths use `service_role`.
- **Operation coverage:** Policies must cover every client write; `.upsert()` runs `ON CONFLICT DO UPDATE` and fails without an `UPDATE` policy, while filtered `update` and `delete` calls succeed silently with zero rows affected.
- **Default privileges and RPCs:** Check `pg_default_acl` so new tables and functions in `public` aren't auto-granted to `anon` and `authenticated`, and revoke `EXECUTE` from `public`, `anon`, and `authenticated` on any `SECURITY DEFINER` function in an exposed schema (otherwise reachable at `/rest/v1/rpc/<name>`).

Audit each write path against its table's policies:

- **Find:** Every `.from(t)` write checked against the policies on `t`.

## Schema per tenant

Isolating tenants into separate schemas shifts tenancy from `WHERE` clauses onto `search_path`:

- **Schema naming:** Derive schema names from immutable tenant ids, never renameable slugs (#16), and never build schema names or `search_path` from request data (#18).
- **Shared schemas:** A shared schema holding users, billing, or metadata still needs every row-level rule above. Writes spanning the shared schema and a tenant schema are still one unit of work (#21), even across separate pools.
- **DDL and catalog scale:** Migrations acquire locks once per tenant schema, and catalog queries over all schemas grow with tenant count.
- **Find:** `search_path` or `SET SCHEMA` built from request values, slug-based schema names, and cross-schema writes split across two clients.
