# Driver boundaries, SQL correctness, indexing, and diagnostics

Queries lose precision at the driver boundary (Rule 7) or return wrong rows and miss indexes in SQL (Rules 29–32). Examples use Postgres; see [dialect/mysql.md](dialect/mysql.md) and [dialect/sqlite.md](dialect/sqlite.md) for MySQL and SQLite.

## Contents

1. [Decoding at the driver boundary (#7)](#decoding-at-the-driver-boundary-7)
2. [Null and range traps (#29)](#null-and-range-traps-29)
3. [Index-usable predicates and `LIKE` (#30)](#index-usable-predicates-and-like-30)
4. [Bounded lists and keyset pagination (#31)](#bounded-lists-and-keyset-pagination-31)
5. [Indexes (#32)](#indexes-32)
6. [Live diagnostics](#live-diagnostics)

## Decoding at the driver boundary (#7)

These driver defaults lose or misread data without raising an error:

| Trap | Where it happens | What goes wrong | Fix |
| --- | --- | --- | --- |
| 64-bit integers as `number` | `mysql2` and `better-sqlite3` by default, `pg` after `setTypeParser(20, Number)`, Drizzle `bigint({ mode: "number" })`; `node:sqlite` throws `RangeError` unless `readBigInts: true` | Values past `2^53 - 1` round (`9007199254740993` becomes `9007199254740992`) | Keep unbounded 64-bit values as `bigint` or strings (`id::text` in JSON); enable `supportBigNumbers`/`bigNumberStrings` on `mysql2` and `.safeIntegers(true)` on `better-sqlite3` |
| `int8`, `numeric`, and `count(*)` as strings | `pg` and `postgres.js` by default | Hand-typed `number` gives `"42" + 1 === "421"` | Cast bounded counts in SQL (`count(*)::int`) or parse explicitly |
| `DATE` as local midnight | `pg` default parser (OID 1082) | `'2026-03-01'` becomes `2026-02-28T15:00:00.000Z` in UTC+9 | Return `'YYYY-MM-DD'` strings via `setTypeParser(1082, v => v)` or `col::text` |
| `NUMERIC` as float | `mysql2` with `decimalNumbers: true`, `Number(row.amount)`, or `jsonb_build_object` read via `JSON.parse` | Money loses cents | Store integer minor units or exact strings; cast decimals to `::text` inside SQL-built JSON |
| Microseconds dropped by `Date` | Postgres `timestamptz` (6 digits) read into JS `Date` (3 digits) | Keyset cursors skip rows sharing a millisecond | Return timestamp cursors as text and pass them back as strings |
| Zoneless `timestamp` read two ways | `postgres.js` parses OID 1114 in local time while Drizzle parses it as UTC; `now()` under non-UTC `TimeZone` | One column holds mixed zones or reads differently across clients | Use `timestamptz` for instants, or pin `TimeZone = 'UTC'` everywhere |
| `timestamptz` inside `jsonb_build_object()` | Postgres JSON builders | Formatted with session offset (`-08:00`) while plain columns use `Z` | Sort in SQL or parse with an RFC 3339 parser |

Always check which layer decodes the column: an ORM passing per-query parsers overrides the driver only for the types it maps (listed in each ORM pack).

- **Find:** `setTypeParser`, `mode: "number"`, `sql<number>` over `count(`, `Number(row.` on id or money columns, `new Date(` on cursor values, and `res.rows as {`.
- **Clear:** Values parsed with `Number(...)` or cast with `::int`, `number` columns bounded below `2^53` (byte sizes, versions, row counts), and traps overridden by the decoding layer.

## Null and range traps (#29)

SQL's three-valued logic and inclusive bounds break common predicates and checks:

- **`NOT IN` with `NULL`:** A single `NULL` from a subquery makes `NOT IN` return zero rows ([PostgreSQL wiki, "Don't Do This"](https://wiki.postgresql.org/wiki/Don%27t_Do_This)). Use `NOT EXISTS` and decide whether `NULL` outer values should be kept (`NOT EXISTS` keeps them; `NOT IN` drops them).
- **Nullable inequalities:** A plain `WHERE status != 'archived'` drops rows where `status IS NULL`. Use `status IS DISTINCT FROM 'archived'` on Postgres (see dialect packs for MySQL and SQLite).
- **Timestamp `BETWEEN`:** Inclusive upper bounds double-count boundary rows across consecutive ranges, while `23:59:59` drops the last second. Write half-open `ts >= $start AND ts < $end`.
- **Nullable query results:** Columns from the nullable side of a `LEFT JOIN`, empty scalar subqueries, and `SUM`, `MIN`, `MAX`, and `AVG` over an empty set all yield `NULL`.
- **Empty JS arrays:** An empty row array is truthy, so `if (!rows)` never triggers.
- **Find:** `not in (select`, `!=` or `<>` on nullable columns, `between` on timestamps, and `if (!rows)`.
- **Clear:** `NOT IN` over literals or `NOT NULL` columns, and `BETWEEN` on integers or whole dates.

## Index-usable predicates and `LIKE` (#30)

A B-tree index only seeks when the indexed column stands bare on one side of the comparison ([Markus Winand, Use The Index, Luke](https://use-the-index-luke.com/)). Rewrite wrapped predicates as ranges, or move arithmetic onto the bound:

```sql
-- Bad: wrapping the indexed column rules out a B-tree seek
select id from orders where extract(year from created_at) = 2026;
select id from products where price_cents * 1.1 > 10000;

-- Good: half-open range in the intended time zone
select id from orders
where created_at >= '2026-01-01T00:00:00Z'
  and created_at <  '2027-01-01T00:00:00Z';

-- Cast the bound to the column's type so Postgres doesn't cast the column
select id from products
where price_cents > floor(10000 / 1.1)::bigint;
```

- **Expression indexes:** When a query must wrap a column, match it with an expression index (`CREATE INDEX users_email_lower_idx ON users (lower(email))` for `WHERE lower(email) = lower($1)`).
- **`AND` vs. `OR`:** An `AND` predicate can seek when any term is indexed, whereas an `OR` needs an index for every branch. Without one, `WHERE author_id = $1 OR reviewer_id = $1` falls back to a scan. Index the missing branch first. If the plan still scans, try `UNION ALL`, deduplicating rows that match both branches.

User input passed to `LIKE` treats `%` and `_` as wildcards unless escaped:

```sql
-- Postgres: escaped prefix search can use a B-tree (C collation or
-- text_pattern_ops); escaped substring search can use pg_trgm
where code like replace(
  replace(replace($1, '\', '\\'), '%', '\%'),
  '_', '\_'
) || '%' escape '\'
```

- **Literal matching:** Functions like `strpos(col, $1) > 0` and `position` avoid wildcard bugs on strings containing `_` (such as ids), though they scan large tables. On Postgres 15+, `starts_with(code, $1)` is a literal prefix check using the same index class as `LIKE`.
- **Full-text vs. substring:** Full-text search matches words and stems; use `pg_trgm` for arbitrary substrings.
- **Find:** Functions or arithmetic around columns in `WHERE`, concatenated user input in `like`/`ilike`, and user-fed `contains:` or `startsWith:` filters.
- **Clear:** Wrapped columns backed by a matching expression index, and literal substring tests on small tables.

## Bounded lists and keyset pagination (#31)

Put an upper `LIMIT` on every list endpoint — even one with a `?since=` filter, which callers can set to 1970. Deep `OFFSET` queries scan and discard earlier rows and drift under concurrent writes ([Markus Winand, "No Offset"](https://use-the-index-luke.com/no-offset)); small bounded offsets on quiet admin lists are fine.

For deeper paging, pair a matching index with a unique tiebreaker, full-precision timestamps, and a clear policy for `NULL` sort keys:

```sql
-- Postgres: tuple seek on (created_at desc, id desc), created_at NOT NULL
select id, title, created_at
from posts
where (created_at, id) < ($1::timestamptz, $2::bigint)
order by created_at desc, id desc
limit 20;
```

MySQL requires expanding the tuple comparison into an `OR` for a range scan ([dialect/mysql.md](dialect/mysql.md)).

Tailing an active table with `WHERE seq > $cursor` skips rows because sequences allocate numbers before transactions commit:

1. Transaction A inserts a row with `seq = 41`.
2. Transaction B inserts a row with `seq = 42` and commits first.
3. The reader consumes through 42 and saves `42` as its cursor.
4. Transaction A commits; `seq = 41` sits below the cursor and is missed permanently.

Serialize stream writers with `pg_advisory_xact_lock`, or read only below the oldest in-flight writer's position.

- **Find:** `findMany` or `select` without `take`/`limit` on growing tables, page-computed `skip:`/`offset`, and `seq >` or `id >` cursors on active write tables.
- **Clear:** Lists bounded by the data model (such as a user's API keys, one tenant's users, or an enum-sized lookup table); state the bound.

## Indexes (#32)

Match index structure to the queries, joins, and parent writes the table actually serves.

### Foreign-key indexes

A parent `DELETE` or referenced-key `UPDATE` can scan every row of a referencing table even when the parent primary-key lookup is indexed. MySQL InnoDB creates foreign-key indexes automatically, while Postgres and SQLite do not:

- **Covering key columns:** All child foreign-key columns must lead the index as named key columns in any order (so `(b, a)` covers `(a, b)`). Columns in `INCLUDE` and arbitrary expressions do not cover the lookup; don't add a second index when a valid leading index already exists.
- **Partial indexes:** A partial index filtered by a single key column's `IS NOT NULL` check (`WHERE user_id IS NOT NULL`) covers foreign-key checks because `NULL` never matches a parent key. Narrower predicates such as `WHERE user_id IS NOT NULL AND active = 1` do not.
- **Postgres operators, collations, and casts:** Verify the lookup's equality operator, index operator family and input type, and effective collation. A cross-type foreign key that casts the indexed side — such as a `bigint` child column referencing a `numeric` parent — still scans even with a `bigint` index, unlike compatible integer pairs.
- **Partitions and constraint state:** On partitioned referencing tables, check every leaf partition; an index on each leaf suffices even without a parent index. Check `NOT VALID` foreign keys (they still enforce new writes), skip `NOT ENFORCED` `[PG18+]` keys, and account for disabled parent action triggers when replaying handwritten DDL.
- **SQLite and libSQL:** SQLite checks parent comparison collation and affinity rather than column names alone ([dialect/sqlite.md](dialect/sqlite.md)).

### Composite and specialized indexes

Order composite keys and choose index methods for the access pattern:

- **Composite B-tree order:** Put equality columns first and the range or sort column last; a range ends the seek, leaving trailing columns to filter. Use `INCLUDE (...)` `[PG11+]` for index-only scan columns that aren't part of the key.
- **Specialized indexes:** Use `GIN (payload jsonb_path_ops)` for `@>` containment queries, `BRIN` for huge append-only time series, and partial indexes for small skewed subsets (`WHERE status = 'pending'`).

### Duplicate indexes

A redundant non-unique index adds write and storage overhead without helping queries another index already serves. Never rely on a shared leading prefix alone — verify the full definition matches before recommending removal:

- **What must match:** Access method, key columns and ordering, expressions, collations, operator classes, `INCLUDE` columns, and partial `WHERE` predicates. Never drop a unique or constraint-backing index in favor of a wider or plain index.
- **Dialect checks and stats:** Compare visible named-column `BTREE` indexes on MySQL ([dialect/mysql.md](dialect/mysql.md)) and stored `sqlite_schema` definitions for expression or partial indexes on SQLite ([dialect/sqlite.md](dialect/sqlite.md)). On live databases, check production stats on the primary and every replica before dropping any index.
- **Find:** Foreign-key columns no usable index leads with, duplicate non-unique indexes, newly added indexes no query uses (including copied library `index: true` flags), and indexes on encrypted secrets.
- **Clear:** Foreign-key indexes created in raw `CREATE INDEX` migrations outside the ORM schema file, leaf-partition indexes covering a partitioned FK, and distinct indexes sharing only a prefix or differing in uniqueness, `INCLUDE` columns, collation, or predicates.

## Live diagnostics

These queries are read-only; see the MySQL and SQLite packs for their equivalents.

### Query plans

Default to plain `EXPLAIN`, which plans without executing. Never run `EXPLAIN ANALYZE` on a write (insert, update, delete, merge, or data-modifying CTE); run `EXPLAIN (ANALYZE, BUFFERS)` only on an inspected, side-effect-free `SELECT` inside a read-only transaction:

```sql
-- Postgres: inspected SELECT only
begin read only;
set local statement_timeout = '5s';
explain (analyze, buffers, format text)
select ...;
rollback;
```

Read plans carefully before blaming a missing index:

- **Scan vs. seek:** Watch for `Seq Scan` on large tables, `Sort Method: external merge Disk`, and whole-index scans filtering rows (`Filter` with high `Rows Removed by Filter`, or MySQL `type: index`) rather than seeking via an `Index Cond` (`type: range` or `ref`). Large row-estimate gaps are a lead to inspect, not proof of stale stats.
- **Not every scan is a bug:** Don't flag deliberately unfiltered reads, `ORDER BY` sorts, the preserved side of an outer join, or tiny tables (where planners prefer a scan) as missing indexes.
- **Hidden foreign-key scans:** On Postgres, plain `EXPLAIN` on a parent write plans only the parent lookup and hides the trigger reads on referencing tables. Check the referencing index for `DELETE`, `MERGE`, `INSERT ... ON CONFLICT DO UPDATE`, and key-column `UPDATE`. Include partitions, rule writes, and `CASCADE`, `SET NULL`, or `SET DEFAULT` actions whose triggers are enabled. If permissions or RLS hide the lookup, mark it unchecked. SQLite shows these reads when `PRAGMA foreign_keys` is on.

When auditing statements against `users (id primary key, name)` and `children (user_id references users (id))`, judge each write by whether it actually triggers the foreign-key check:

```sql
-- Triggers a lookup in children; scans without an index on user_id
delete from users where id = :id;
update users set id = :next where id = :id;

-- Non-key update: does not touch id, so no scan on children
update users set name = :name where id = :id;

-- Fix: index the referencing column and verify the lookup seeks
create index concurrently children_user_id_idx on children (user_id);
```

### Production statistics

Never recommend dropping an index from dev or staging stats. On production, inspect both the primary and every replica, account for infrequent batch jobs, and check when `pg_stat_statements` was last reset:

```sql
-- Check when statistics were last reset
select datname, stats_reset from pg_stat_database where datname = current_database();
select stats_reset from pg_stat_statements_info;

-- Highest total time first; verify request traces before calling N+1
select
  calls,
  round(total_exec_time::numeric, 1) as total_ms,
  round(mean_exec_time::numeric, 2) as mean_ms,
  rows,
  left(query, 120) as query
from pg_stat_statements
order by total_exec_time desc
limit 20;
```

List unused non-constraint indexes on production (on Postgres 16+, `pg_stat_user_indexes.last_idx_scan` also shows last use):

```sql
select
  s.relname as table_name,
  s.indexrelname as index_name,
  pg_size_pretty(pg_relation_size(s.indexrelid)) as index_size,
  s.idx_scan
from pg_stat_user_indexes s
join pg_index i on i.indexrelid = s.indexrelid
where s.idx_scan = 0
  and not i.indisunique
  and not i.indisprimary
  and not exists (select 1 from pg_constraint c where c.conindid = i.indexrelid)
order by pg_relation_size(s.indexrelid) desc
limit 20;
```

### Postgres: unindexed foreign-key candidates

This query lists every foreign key that no valid non-partial index leads with. Columns in `INCLUDE` do not count, leading key order does not matter (so `(b, a)` covers `(a, b)`), and keys covered only by a partial index set `has_partial_index_to_review`:

```sql
select
  c.conrelid::regclass as table_name,
  c.conname as fk_name,
  array_agg(a.attname order by u.ord) as fk_columns,
  exists (
    select 1
    from pg_index i
    where i.indrelid = c.conrelid
      and i.indisvalid
      and i.indpred is not null
      and (string_to_array(i.indkey::text, ' ')::int2[])[1:least(i.indnkeyatts, array_length(c.conkey, 1))] @> c.conkey
  ) as has_partial_index_to_review
from pg_constraint c
join lateral unnest(c.conkey) with ordinality as u(attnum, ord) on true
join pg_attribute a on a.attrelid = c.conrelid and a.attnum = u.attnum
where c.contype = 'f'
  and not exists (
    select 1
    from pg_index i
    where i.indrelid = c.conrelid
      and i.indisvalid
      and i.indpred is null
      and i.indnkeyatts >= array_length(c.conkey, 1)
      and (string_to_array(i.indkey::text, ' ')::int2[])[1:array_length(c.conkey, 1)] @> c.conkey
  )
group by c.conrelid, c.conname, c.conkey
order by table_name, fk_name;
```

Review any row with `has_partial_index_to_review` set — a single key-column `IS NOT NULL` filter covers parent actions, while narrower predicates do not. Because this quick query checks leading column coverage only, inspect cross-type casts (such as bigint to numeric), collation mismatches, leaf partitions, and non-enforced Postgres 18 keys separately when present.
