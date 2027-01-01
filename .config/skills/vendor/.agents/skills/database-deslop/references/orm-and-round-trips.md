# Round trips and single-statement SQL

Slow endpoints usually issue a query count that grows with data size. Two or three constant queries are fine — don't merge them at the cost of a worse query plan.

## Contents

1. [Round trips that grow with data (#33)](#round-trips-that-grow-with-data-33)
2. [Sibling-collection joins (#33)](#sibling-collection-joins-33)
3. [Single-statement replacements](#single-statement-replacements)

## Round trips that grow with data (#33)

Keep query counts constant as result sets grow:

- **N+1 reads:** Replace `for` loops, `Promise.all(ids.map(findOne))`, and per-item GraphQL/tRPC resolvers with a bounded eager load or set query (`where id = any($1)`).
- **Per-row write loops:** Collapse loops into `createMany`, `bulkCreate`, multi-row `.values()`, `UNNEST`, or `jsonb_to_recordset` — and note any per-row ORM hooks the batch skips.
- **In-memory filtering:** Push `WHERE`, `ORDER BY`, `LIMIT`, and aggregates into SQL instead of pulling whole tables into JS, and stream multi-megabyte exports.
- **Find:** `await`ed queries inside `for`, `forEach`, `map`, or resolvers, and `.filter(`, `.sort(`, or `.length` over queries missing `where` or `limit`.
- **Clear:** Prisma `include` (`WHERE fk IN (...)` per relation), Drizzle relational `with` (one query with lateral subqueries), loops over small constant lists (such as configured providers), and per-row writes coupled to per-row external API calls.

## Sibling-collection joins (#33)

A flat `LEFT JOIN` across two to-many relations of the same parent multiplies rows (50 posts × 40 logins = 2,000 rows per user). TypeORM's default multi-relation joins, Sequelize `hasMany` includes without `separate: true`, and MikroORM's joined load strategy all hit this — split into separate queries, use `LATERAL`, or aggregate each relation in its own subquery.

- **Find:** Two or more to-many relations loaded in one joined ORM call, or hand-written SQL joining two child tables of the same parent.

## Single-statement replacements

When a loop or read-modify-write fits cleanly into SQL without hurting the plan, use these patterns.

### A parent and its children in one query

On Postgres, `LATERAL` subqueries with `jsonb_agg` return each child list as a JSON array without N+1 queries or Cartesian multiplication (cast 64-bit ids to `::text`):

```sql
select
  u.id::text as id,
  u.name,
  coalesce(p.posts, '[]'::jsonb) as posts,
  latest.last_login_at
from users u
left join lateral (
  select jsonb_agg(
    jsonb_build_object(
      'id', p.id::text, 'title', p.title, 'created_at', p.created_at
    )
    order by p.created_at desc
  ) as posts
  from posts p
  where p.author_id = u.id
) p on true
left join lateral (
  select l.occurred_at as last_login_at
  from logins l
  where l.user_id = u.id
  order by l.occurred_at desc
  limit 1
) latest on true
where u.id = $1;
```

- **MySQL:** Calling `JSON_ARRAYAGG(...)` does not guarantee element order; sort in an outer query or in application code when order matters.
- **SQLite:** Aggregating a `LEFT JOIN` with `json_group_array(json_object(...))` yields `[{"id":null}]` for parents with no children; add `FILTER (WHERE p.id IS NOT NULL)` or use a correlated subquery.

### Several counts in one pass

Combine counts only when they scan the same table (two selective index lookups beat one scan). On Postgres, use `FILTER`:

```sql
select
  count(*) filter (where published and created_at >= $1) as new_published,
  count(*) filter (where not published) as drafts
from posts;
```

On MySQL (which lacks `FILTER`), write `CAST(COALESCE(SUM(cond), 0) AS SIGNED)` so empty tables return 0 instead of null and `mysql2` returns an integer rather than a decimal string.

### Filling empty columns and partial JSON updates

Fill blank columns without overwriting a concurrent writer by guarding the `UPDATE` with `COALESCE` and a null check:

```sql
update orders
set
  ships_on = coalesce(ships_on, $1),
  receipt = coalesce(receipt, $2)
where id = $3
  and (ships_on is null or receipt is null)
returning id, ships_on, receipt;
```

For `PATCH` payloads where omitted keys keep their values while JSON `null` clears them, Postgres `jsonb_populate_record` handles both in one statement. Validate the payload first (it ignores unknown/mis-cased keys and coerces JSON numbers into text) and name every column in `SET`:

```sql
update users u
set (name, bio) = (
  select p.name, p.bio
  from jsonb_populate_record(u, $1::jsonb) as p
)
where u.id = $2
returning u.id, u.name, u.bio;
```

### Membership in a list and bulk inserts

Avoid generating variable-length `IN ($1, $2, ..., $5000)` lists (which bust prepared-statement caches and hit parameter limits) and avoid joining directly against unpacked arrays (where `[7, 7]` duplicates rows). On Postgres, pass one array parameter or unpack JSON with `jsonb_to_recordset`:

```sql
-- Postgres: one array parameter; duplicate inputs don't duplicate rows
select id, email from users where id = any($1::bigint[]);

-- Postgres: one-round-trip bulk insert; RETURNING emits inserted rows
insert into posts (author_id, title)
select p.author_id, p.title
from jsonb_to_recordset($1::jsonb) as p(author_id bigint, title text)
on conflict (author_id, title) do nothing
returning id;
```

On MySQL and SQLite, unpack one JSON array parameter inside `IN (SELECT ...)` so duplicates don't multiply rows:

```sql
-- MySQL 8+: one JSON array parameter
select u.id, u.email
from users u
where u.id in (
  select ids.id
  from json_table(?, '$[*]' columns (id bigint path '$')) as ids
);

-- SQLite: one JSON array parameter
select u.id, u.email
from users u
where u.id in (
  select cast(ids.value as integer)
  from json_each(?1) as ids
);
```

### Time-series buckets with no gaps

On Postgres, `generate_series` fills empty buckets in a named time zone over a half-open `[start_date, end_date)` range:

```sql
with bounds as (
  select
    ($1::date)::timestamp as start_local,
    ($2::date)::timestamp as end_local,
    $3::text as tz
),
days as (
  select
    d::date as bucket_date,
    (d at time zone b.tz) as bucket_start,
    ((d + interval '1 day') at time zone b.tz) as bucket_end
  from bounds b,
       generate_series(
         b.start_local, b.end_local - interval '1 day', interval '1 day'
       ) as d
)
select days.bucket_date, count(o.id) as orders
from days
left join orders o
  on o.placed_at >= days.bucket_start
 and o.placed_at <  days.bucket_end
group by days.bucket_date
order by days.bucket_date;
```
