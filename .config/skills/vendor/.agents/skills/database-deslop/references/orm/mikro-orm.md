# MikroORM extension pack

*Verified: 2026-12-12 (MikroORM 6.6, with 5.x differences noted; Postgres, MySQL, and SQLite)*

Configuration, entity manager, optimistic lock, and migration checks for MikroORM.

## Query and flush settings (#17, #21, #33)

Read the ORM configuration first, because these settings change what queries and flushes do:

- **`ignoreUndefinedInQuery: true`:** Drops `undefined` filter keys at every depth across `find`, `count`, `nativeUpdate`, `nativeDelete`, and `qb.where`. If an update or delete helper attaches `WHERE` only when filters remain, a missing scope mutates the whole table.
- **`implicitTransactions: false`:** Makes multi-statement `flush()` calls outside an explicit transaction non-atomic.
- **`loadStrategy`:** Defaults to `JOINED` in 6.x (and `SELECT_IN` in 5.x), which multiplies rows on sibling to-many `populate` calls (#33). Use `BALANCED` to join to-one relations while loading to-many relations separately.

## Entity managers (#21)

Fork one `EntityManager` per request with `RequestContext.create()`, and route every transactional call through `txEm`:

```ts
// Fork per request and pass txEm through transactional writes
await RequestContext.create(orm.em, async () => {
  await orm.em.transactional(async (txEm) => {
    const order = await txEm.findOneOrFail(Order, id);
    order.status = "paid";
  });
});
```

MikroORM 5 and later refuse direct calls on the root `orm.em` unless `allowGlobalContext: true` is set. Enabling `allowGlobalContext: true` in production shares one identity map across concurrent requests, leaking tracked entities and flushes between them.

- **Find:** `allowGlobalContext: true`, the outer `em` inside an `em.transactional` callback, and `await em.flush()` inside a `for` loop (one round trip and partial commit per iteration).
- **Clear:** Calls on `orm.em` inside a request path wrapped by `RequestContext` middleware.

## Optimistic locks (#22)

Neither `@Property({ version: true })` nor `concurrencyCheck: true` catches a stale client payload unless the update checks the version the client actually read. Verify it with `em.findOne(Entity, id, { lockMode: LockMode.OPTIMISTIC, lockVersion })`, or with a conditional `UPDATE ... WHERE version = ?`.

## Migrations (#11, #12, #14)

Check boot-time schema sync, migrator transactions, and entity constraints:

- **Boot-time sync:** Never run `orm.schema.updateSchema()` on a production startup path; it alters the live schema from entity definitions on every boot.
- **Migrator transactions:** Defaults to one transaction around all pending migrations (`allOrNothing: true`), or one per file with `allOrNothing: false`. A migration returning `isTransactional(): false` runs on a separate connection outside the batch; ship `CONCURRENTLY` migrations alone or set `allOrNothing: false`. The migrator takes no lock, so concurrent deploys can collide.
- **Entity constraints:** Use `@Check(...)` and `@Property({ generated: ... })` in entities when a repository forbids hand-written migrations (#11).
