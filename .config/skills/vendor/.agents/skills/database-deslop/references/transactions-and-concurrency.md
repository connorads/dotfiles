# Transactions, concurrency, and side effects

Most concurrency bugs come from two individually valid requests interleaving. Examples use Postgres; see [dialect/mysql.md](dialect/mysql.md) for MySQL gap locks and [dialect/sqlite.md](dialect/sqlite.md) for `BEGIN IMMEDIATE`.

## Contents

1. [Transaction scope (#21)](#transaction-scope-21)
2. [Guarded writes (#22)](#guarded-writes-22)
3. [Checks inside the transaction (#22)](#checks-inside-the-transaction-22)
4. [Set invariants and quotas (#23)](#set-invariants-and-quotas-23)
5. [Find-or-create and upserts (#24)](#find-or-create-and-upserts-24)
6. [Retries and idempotency (#25)](#retries-and-idempotency-25)
7. [Queue claims and leases (#26)](#queue-claims-and-leases-26)
8. [Side effects (#27)](#side-effects-27)
9. [Pools, errors, and timeouts (#28)](#pools-errors-and-timeouts-28)

## Transaction scope (#21)

A transaction covers only queries issued on its own handle. Writes on the outer `db` commit independently even when the transaction rolls back:

```ts
await db.transaction(async (tx) => {
  await tx.insert(orders).values(order);
  // Bug: runs on outer db and commits even if tx rolls back
  await db.insert(orderItems).values(items);
});
```

Recurring mistakes in transaction code:

1. **Outer handles:** Queries on `db`, `pool`, `prisma`, or `sql` instead of `tx`, including Prisma's parameterless `$transaction(async () => ...)` (where every write commits immediately on `prisma`).
2. **Nested transactions:** A helper opening its own transaction while its caller already holds one commits independently and checks out a second connection, which can deadlock a small pool. Pass `tx` down, and note that the helper's locks now stay held until the caller commits.
3. **Unawaited writes:** Calls like `items.forEach(async ...)` and unawaited promises run after `COMMIT` or `ROLLBACK`.
4. **Swallowed Postgres errors:** Catching an error inside a transaction without a `SAVEPOINT` leaves the transaction aborted (`25P02`) while the handler may still return 200.
5. **Async `better-sqlite3` callbacks:** Throws, rolls back before the first `await`, and leaves later writes committing outside any transaction.
6. **HTTP drivers:** HTTP-only drivers such as Cloudflare D1, Neon HTTP, and `supabase-js` lack interactive transactions, so sequential `await`ed writes commit one at a time. Group atomic writes with `batch()` or `sql.transaction([...])` when no JS logic sits between statements, or use a persistent connection or WebSocket `Pool` for read-then-write transactions ([platform/cloudflare.md](platform/cloudflare.md), [driver/pg.md](driver/pg.md)).
7. **Parallel queries on one handle:** Running `Promise.all([tx.query(a), tx.query(b)])` either errors or serializes on the single connection; `await` in sequence.

- **Find:** `transaction(async (tx` bodies referencing `db.`, `prisma.`, `pool.`, or `.run(pool`; `$transaction(async () =>`; helpers calling `transaction(` inside a caller's transaction; and `forEach(async`.
- **Clear:** A verified tripwire rejecting outer handles inside transactions. Reads on the outer handle don't break atomicity, though they take a second connection.

## Guarded writes (#22)

Under Postgres `READ COMMITTED`, values read by an earlier `SELECT` can change before `UPDATE` runs; only predicates in the `UPDATE`'s own `WHERE` re-evaluate against the latest row ([PostgreSQL manual, §13.2.1](https://www.postgresql.org/docs/current/transaction-iso.html#XACT-READ-COMMITTED)).

For balances and counters, put both the precondition and a positive-amount guard in the `UPDATE`:

```sql
update accounts
set balance_cents = balance_cents - $1
where id = $2
  and $1 > 0
  and balance_cents >= $1
returning id, balance_cents;
```

For status transitions (cancel, confirm, reschedule), filter on the allowed starting states and check the affected row count:

```ts
const { count } = await prisma.booking.updateMany({
  where: { id, status: { in: ["PENDING", "ACCEPTED"] } },
  data: { status: "CANCELLED" },
});
if (count === 0) throw new ConflictError("booking already changed");
```

For full-row ORM saves, guard with an optimistic version check in the update (TypeORM's `@VersionColumn` doesn't check the old version on `.save()`). When computing the next state can't be expressed in SQL, lock the row first with `SELECT ... FOR UPDATE`.

Consume one-time credentials (reset links, invites, backup codes, TOTP steps) conditionally in one statement and require a returned row:

```sql
update password_reset_tokens
set used_at = now()
where token_hash = $1
  and used_at is null
  and expires_at > now()
returning user_id;
```

- **Deferred deletes:** Never delete a spent code in `waitUntil`, `after()`, or a background task — consume it with a conditional delete and row-count check before minting tokens.
- **External state syncs:** Two rapid webhooks (such as Stripe checkout events) can fetch out of order and let an older snapshot overwrite a newer one. Serialize syncs per customer or guard with `WHERE synced_at < $fetch_started_at`.
- **Find:** Reading `status`, `balance`, `count`, or `version` then writing unguarded; `waitUntil(`/`after(` deleting tokens; `findFirst` followed by `delete`/`update` by id; TOTP checks storing no last-used step; and password checks outside the transaction updating by id inside.
- **Clear:** Writes whose `WHERE` carries the precondition, and single-writer locked crons.

## Checks inside the transaction (#22)

A permission, lock, or existence check run before `BEGIN` (or on the outer handle) goes stale before the write lands. Take the writers' lock and run the check on `tx`:

```ts
await db.transaction(async (tx) => {
  const key = "folder:" + folderId;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
  await assertFolderMutable(tx, folderId); // takes tx, not db
  await tx.update(workflows).set({ folderId }).where(eq(workflows.id, id));
});
```

- **Symmetric locking:** Every writer to the guarded state must take the same lock — if checkout increments `used` under `FOR UPDATE` while a decline-revert reads `used` unlocked and writes `used - 1`, a race overwrites the checkout's increment.
- **Read replicas:** A replica read right after a primary write can miss the write. Route reads that must observe the user's own write — post-submit pages and pre-write checks — to the primary, and document acceptable staleness for every replica read.
- **Tripwire pitfalls:** Don't hoist checks above `transaction()` just to satisfy an outer-handle lint; pass `tx` into check helpers instead.
- **Find:** `assert*`, `check*`, `can*`, `ensure*`, `*Allowed`, `*Blocked`, or `*Reason` called before `transaction(` or on the outer client; auth hooks (Better Auth `databaseHooks.session.create.before`, Auth.js `signIn`) reading flags changed by admin transactions; and session revocation missing on reactivation.
- **Clear:** Checks backed by a schema constraint the write itself triggers (like a foreign key), and monotone flags that only move from refused to allowed (verify and name every writer).

## Set invariants and quotas (#23)

Invariants like "no overlapping bookings" or "at most N per hour" span a set of rows, so an unlocked `COUNT(*)` followed by `INSERT` races. Use an exclusion constraint for overlapping ranges ([modeling-and-primitives.md](modeling-and-primitives.md#database-primitives-9)), or take a transaction-scoped advisory lock before counting:

```sql
begin;
select pg_advisory_xact_lock(hashtext('inbox:' || $1));
select count(*) from inbox_tasks
where workspace_id = $1 and created_at > now() - interval '1 hour';
-- insert only if under the cap
commit;
```

- **Counter rows and isolation:** You can also guard a counter row with `UPDATE quotas SET used = used + 1 WHERE scope = $1 AND used < $2 RETURNING used`. Use a counter row under `REPEATABLE READ`, where an advisory lock's snapshot precedes lock acquisition (`pg_advisory_xact_lock` relies on `READ COMMITTED` and works behind transaction poolers: [platform/pgbouncer.md](platform/pgbouncer.md)).
- **MySQL caps:** Under InnoDB `REPEATABLE READ`, inserting then counting misses concurrent uncommitted inserts; lock the parent row `FOR UPDATE` first ([dialect/mysql.md](dialect/mysql.md)).
- **Cache locks aren't enough:** A Redis lock (`SET NX PX` / Redlock) can expire while a slow worker still writes ([Kleppmann, "How to do distributed locking"](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)). Back it with a SQL constraint, unique idempotency key, or fencing token.
- **Find:** `count(` or `.length` checked against a cap before an unlocked insert, and insert-then-count in one MySQL transaction.
- **Clear:** Exclusion constraints, unique indexes, and counter-row `UPDATE ... WHERE used < cap`.

## Find-or-create and upserts (#24)

Every `findOrCreate`, `connectOrCreate`, `upsert`, and check-then-insert dedupe requires a `UNIQUE` constraint — a plain index lets concurrent first deliveries both pass the check and double-insert. Insert atomically in one round trip:

```sql
-- Postgres: returns a row only for the winning insert
insert into webhook_events (workspace_id, message_id, payload)
values ($1, $2, $3)
on conflict (workspace_id, message_id) do nothing
returning id;
```

- **Conflict targets and empty returns:** An `ON CONFLICT` target must match the exact unique index (including partial predicates and expressions) or Postgres raises `42P10`. On conflict, `DO NOTHING RETURNING` returns zero rows; re-select or use `DO UPDATE` when you need the row.
- **Catching `23505`:** Catch unique violations outside the transaction or inside a `SAVEPOINT` — catching inside a Postgres transaction leaves it aborted.
- **Avoid `REPLACE`:** SQLite `INSERT OR REPLACE` and MySQL `REPLACE INTO` delete the conflicting row first, firing `ON DELETE CASCADE` on children and suppressing unique-violation errors.
- **Deduplicating `RETURNING` joins:** Make source rows `DISTINCT ON` the conflict key before joining `INSERT ... RETURNING` back to them, or one inserted row matches multiple inputs.
- **Find:** `findFirst`/`select ... limit 1` followed by `create`/`insert` without a `UNIQUE` index in schema or migrations; dedupe loops using `INSERT OR REPLACE`, `REPLACE INTO`, or ORM `save` upserts.
- **Clear:** Unique indexes declared in raw SQL migrations (plain indexes don't count).

## Retries and idempotency (#25)

Retry whole transactions with bounded backoff and jitter — never a single statement inside an aborted transaction:

| Failure | Retry? |
| --- | --- |
| `40001` serialization failure, `40P01` deadlock (Postgres), `1213` (MySQL) | Yes: rolled back |
| Connection lost before `COMMIT` (such as a stale socket at `BEGIN`) | Yes: nothing committed |
| Connection lost during `COMMIT` | Only behind an idempotency key: it may have committed |
| `23505`, `23503`, `23514` integrity violations | No |

Avoid catch-all retry wrappers such as `p-retry` around unguarded transactions. Generate the idempotency key before the retry loop, and commit it in the **same transaction** as the effect ([Brandur Leach, "Implementing Stripe-like Idempotency Keys in Postgres"](https://brandur.org/idempotency-keys)):

```ts
await db.transaction(async (tx) => {
  const [claimed] = await tx
    .insert(idempotencyKeys)
    .values({ key: `credit:${invoice.id}` })
    .onConflictDoNothing()
    .returning();
  if (!claimed) return; // already applied
  await addCredits(tx, accountId, amount);
});
```

- **Multi-row lock order:** Lock multiple rows in a fixed order (`ORDER BY id FOR UPDATE`) so opposing transfers don't deadlock with `40P01` ([PostgreSQL manual, §13.3.4](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-DEADLOCKS)).
- **Application lock managers:** Acquire multiple Redis or advisory keys in sorted order or atomically (never in parallel), and release every key on every failure path.
- **Find:** Catch-all retry wrappers around transactions, and idempotency records stored after the effect commits.
- **Clear:** Retrying read-only queries, or single statements idempotent by construction (such as upserts to fixed values).

## Queue claims and leases (#26)

Claim a job atomically in one statement with a lease so a crashed worker's job can be reclaimed:

```sql
-- Postgres: claim one queued or lease-expired job
with next_job as (
  select id
  from jobs
  where (status = 'queued' and run_at <= now())
     or (status = 'running' and locked_until <= now())
  order by run_at, id
  for update skip locked
  limit 1
)
update jobs j
set
  status = 'running',
  started_at = now(),
  locked_until = now() + interval '5 minutes',
  attempts = attempts + 1
from next_job
where j.id = next_job.id
returning j.id, j.kind, j.payload, j.idempotency_key, j.attempts;
```

Fence completions, reschedules, and releases on the claim token so a slow worker whose lease expired stops writing:

```sql
update jobs
set status = 'done', finished_at = now()
where id = $1
  and status = 'running'
  and attempts = $2; -- attempts returned by the claim
```

Queue and cron pitfalls beyond the SQL claim:

- **Lost leases and durability:** Zero updated rows on completion means another worker reclaimed the job — stop writing (and keep handlers idempotent either way). Never delete or mark a job done before its work succeeds. Completions that only delete a job or mark it done can skip the fence when any worker finishing means the work succeeded.
- **FK side effects on lease columns:** Never put `ON DELETE SET NULL` or `CASCADE` on a column a claim, lease, or stale-reset inspects (deleting a referenced row can silently requeue or resurrect work).
- **Offline/CRDT clients:** Define what happens to unsynced edits when the server rejects a stale generation or lease so clients don't silently drop user data.
- **Non-SQL queues:** Use Redis Streams consumer groups with `XACK` (not `XRANGE` + `XDEL`), and set deduplication ids and parallelism on hosted queues like QStash.
- **Overlapping crons:** Guard crons that can outrun their schedule interval with a lock released in `finally`, or make every item idempotent.
- **Find:**
  - claim/dedupe rows inserted before work with no lease or reclaim (at-most-once loss on crash)
  - `select ... where status = 'pending'` followed by a separate update, or unfenced `update jobs set status = ... where id = $1`
  - leases shorter than worst-case handler duration, unguarded crons, `ON DELETE SET NULL`/`CASCADE` on lease columns, lock tables never comparing expiry with `now()`, and background jobs bumping client epochs
- **Clear:** Single-statement leased claims with fenced completions, and queue libraries audited at their lockfile-pinned version.

## Side effects (#27)

Keep external HTTP calls (Stripe, email, LLMs) out of database transactions — they hold connections and row locks across network latency, and can't roll back if the transaction aborts. Never send webhooks or emails before the write they announce commits:

```ts
// Bad: webhook fires even if the update fails or loses a race
await sendCancelWebhooks(booking);
await prisma.booking.update({ where: { id }, data: { status: "CANCELLED" } });
```

Handle post-commit work safely:

- **After-commit calls and outbox:** Commit first, then run external calls with an idempotency key (defer Next.js `after()` and queue enqueues until after commit). Use a [transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html) when crash safety matters.
- **Non-overlapping calls:** For bounded external calls that must not overlap (like OAuth refresh-token rotation), hold a row or advisory lock across that single timed call and recheck state after acquiring it.
- **Compensating rollbacks:** If a failed external call restores a prior row snapshot, guard the restore with a version check so it doesn't clobber concurrent writes.
- **Async rebuilds and webhook completion:** Enqueue permission, entitlement, or search-index rebuilds through an outbox or scheduled reconciliation (reading source rows for access checks). Mark a webhook `completed` only *after* its side effects finish, not before.
- **Find:**
  - `fetch(`, `stripe.`, `resend.`, `openai.`, `sendEmail`, or webhooks inside `transaction(` or before the state write
  - `after(` or queue enqueues inside transactions, or unbacked permission/index rebuilds after visibility changes
  - ORM `edit`/`save` on a shared parent row (tier, plan, workspace) inside a per-user transaction beside external calls
- **Clear:** Locks held across one bounded non-overlapping external call (token refresh, external state sync).

## Pools, errors, and timeouts (#28)

Check connection lifecycle, timeouts, and TLS on every database entry point:

- **One pool per process:** Never construct `Pool`, `PrismaClient`, `DataSource`, or `Knex` per request (keep dev hot-reload singletons on `globalThis`). Cloudflare Workers are the exception: create one client per request inside `fetch` ([platform/cloudflare.md](platform/cloudflare.md)).
- **Serverless and multi-process sizing:** On single-concurrency serverless platforms like AWS Lambda, each warm instance serves one request at a time, so `Pool({ max: 20 })` across 50 instances opens 1,000 connections. Keep the module-scope pool small (`max` on `pg`, `connectionLimit` on `mysql2`, `connection_limit` in the URL on Prisma 6) and limit each request to one checkout, or connect through a pooler ([platform/pgbouncer.md](platform/pgbouncer.md), [platform/vercel.md](platform/vercel.md)). Bun containers follow the same one-pool-per-process rule as Node; when web, worker, and cron processes run separate pools, check their sum against database and pooler limits.
- **Listeners and checkouts:** Attach `pool.on("error", ...)` on `pg` pools so dropped idle sockets don't crash Node, and always release `pool.connect()` clients in `finally`. Don't hold an advisory lock on one pooled connection while running locked work on a second (waiters exhaust the pool and deadlock the holder).
- **Poolers:** Behind PgBouncer in transaction mode, use PgBouncer 1.21+ with `max_prepared_statements > 0` (200 by default in 1.24+) or set `prepare: false` ([platform/pgbouncer.md](platform/pgbouncer.md)); Hyperdrive supports named prepared statements natively ([platform/cloudflare.md](platform/cloudflare.md)).
- **Timeouts, TLS, and streaming:** Set `connectionTimeoutMillis`, `statement_timeout`, `lock_timeout`, and `idle_in_transaction_session_timeout` on Postgres (or per-transaction `SET LOCAL`/`set_config(..., true)` behind poolers) and `max_execution_time` on MySQL. Never set `ssl: { rejectUnauthorized: false }`. Stream large exports via cursors (`pg-cursor`, `pg-query-stream`, `mysql2` `.stream()`).
- **Find:** Every `Pool`, `PrismaClient`, or `postgres(` constructor, `pool.connect()` without `finally`, and `rejectUnauthorized: false`.
- **Clear:** Per-request clients inside Cloudflare Worker `fetch`, and intentional separate pools for read replicas or distinct roles.
