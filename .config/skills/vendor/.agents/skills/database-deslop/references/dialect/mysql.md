# MySQL extension pack

*Verified: 2026-12-14 (MySQL 8.0.16 and later, and 8.4)*

MySQL 8 and 8.4 equivalents for the core schema, migration, concurrency, and query rules.

## Modeling (#3, #4, #6, #9, #10)

MySQL 8 needs explicit collations, generated columns for partial uniqueness, and JSON Schema checks to match Postgres invariants.

### Case-sensitive collation

MySQL's default collation (`utf8mb4_0900_ai_ci`) ignores case and accents, so a unique index treats `'AbC123'` and `'abc123'` as equal. Declare a case-sensitive or binary collation on tokens and slugs:

```sql
create table api_tokens (
  id bigint auto_increment primary key,
  token varchar(64) collate utf8mb4_0900_as_cs not null unique
);
```

### Partial uniqueness

MySQL has no partial indexes. Project the key into a stored generated column that evaluates to `NULL` for inactive rows, since `UNIQUE` indexes allow multiple `NULL`s:

```sql
-- MySQL 8+
create table payment_methods (
  id bigint auto_increment primary key,
  user_id bigint not null,
  is_default boolean not null default false,
  default_user_id bigint
    generated always as (case when is_default then user_id end) stored,
  unique key payment_methods_one_default_uidx (default_user_id)
);
```

For soft-deleted tables, apply the same pattern to active emails (`active_email VARCHAR(255) GENERATED ALWAYS AS (CASE WHEN archived_at IS NULL THEN email END) STORED, UNIQUE (active_email)`).

### JSON Schema variants

MySQL's `JSON_SCHEMA_VALID` `[MySQL 8.0.17+]` implements JSON Schema Draft 4, so use `"enum": ["email"]` instead of `"const"`:

```sql
create table notifications (
  id bigint auto_increment primary key,
  user_id bigint not null,
  config json not null,
  foreign key (user_id) references users (id),
  check (json_schema_valid('{
    "type": "object",
    "oneOf": [
      {
        "properties": {
          "channel": { "enum": ["email"] },
          "address": { "type": "string", "minLength": 3 }
        },
        "required": ["channel", "address"],
        "additionalProperties": false
      },
      {
        "properties": {
          "channel": { "enum": ["webhook"] },
          "url": { "type": "string", "minLength": 1 },
          "secret_id": { "type": "string", "minLength": 1 }
        },
        "required": ["channel", "url", "secret_id"],
        "additionalProperties": false
      }
    ]
  }', config))
);
```

### Exclusive-arc foreign keys

MySQL rejects any foreign-key action that modifies a column referenced in a `CHECK` constraint (error `3823`):

- **Rejected:** `ON DELETE SET NULL` or `SET DEFAULT`, and `ON UPDATE CASCADE`, `SET NULL`, or `SET DEFAULT`.
- **Allowed:** `ON DELETE CASCADE` or `RESTRICT`, and `ON UPDATE RESTRICT` or `NO ACTION`.

Where `SET NULL` is required, use a shared parent table such as `comment_threads`, or declare `ON DELETE RESTRICT` and update or delete rows in a transaction:

```sql
-- MySQL 8.0.16+: exclusive-arc FKs without SET NULL on CHECK columns
create table comments (
  id bigint auto_increment primary key,
  post_id bigint null,
  issue_id bigint null,
  body text not null,
  foreign key (post_id) references posts (id) on delete restrict,
  foreign key (issue_id) references issues (id) on delete restrict,
  check (((post_id is not null) + (issue_id is not null)) = 1)
);
```

### Types and triggers

Verify storage types, triggers, and server mode overrides:

- **Auto-numbered keys:** Prefer `BIGINT AUTO_INCREMENT` over `TINYINT`, `SMALLINT`, `MEDIUMINT`, or `INT`, which can exhaust their range and require a blocking `COPY` rebuild to widen.
- **Instants and `updated_at`:** Store instants as UTC `DATETIME(6)` with `DEFAULT (UTC_TIMESTAMP(6))` (`TIMESTAMP` ends in 2038). Using `ON UPDATE CURRENT_TIMESTAMP(6)` keeps any value an ORM writes back, so stale saves move it backwards ([modeling-and-primitives.md](../modeling-and-primitives.md#database-primitives-9)).
- **Cascade triggers:** MySQL triggers don't fire on rows deleted by `ON DELETE CASCADE`; archive cascaded children explicitly inside the transaction.
- **Unsafe overrides:** Check driver options and `information_schema` for `sql_mode=''` (turns invalid dates into `'0000-00-00'`), `utf8mb3` columns (reject 4-byte emoji), and `MyISAM` tables (ignore foreign keys and transactions).

## Migrations (#12, #13)

MySQL executes `ALTER TABLE` under one of three algorithms:

| Algorithm | Behavior | Examples |
| --- | --- | --- |
| `INSTANT` | Metadata-only change | Appending a column (8.0.12+); `ADD COLUMN` anywhere and `DROP COLUMN` (8.0.29+) |
| `INPLACE` | Storage-engine change; writes usually continue | Secondary indexes, many table metadata changes |
| `COPY` | Rebuilds table and blocks writes | Adding a foreign key, incompatible type or collation changes, removing an `ENUM` member |

Pin the algorithm in production DDL so MySQL errors instead of falling back silently to `COPY`:

```sql
alter table orders
  add index orders_customer_idx (customer_id),
  algorithm=inplace;
```

- **Locks and FK checks:** Omit `LOCK=NONE` on Galera-based servers such as Percona XtraDB Cluster and MariaDB Galera, which refuse it. Don't prescribe `LOCK=NONE` everywhere, and don't assume omitting it guarantees online DDL: a `text` `utf8mb4` change with `LOCK=NONE` passed on MySQL 8.4.11 and failed on 8.4.13, while the unhinted statement passed. Check actual table-copy behavior, replicas, and server settings on the target version, and never disable `foreign_key_checks` just to get `INPLACE`.
- **Implicit DDL commits:** MySQL commits before and after every DDL statement. Isolate risky DDL in its own file, and combine column + index/FK additions into one `ALTER` (Knex emits separate `ALTER`s, so a rerun guard checking only for the column skips an index after a partial failure).
- **MariaDB syntax:** Extensions like `INSERT ... RETURNING`, `CREATE INDEX IF NOT EXISTS`, and `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` fail with error `1064` on MySQL 8.0 and 8.4.

## Concurrency (#22, #23)

InnoDB defaults to `REPEATABLE READ`, where gap locks and snapshot visibility behave differently from Postgres:

- **Gap locks and deadlocks:** Unindexed `UPDATE`/`DELETE` predicates, `SELECT ... FOR UPDATE` on missing rows, and `INSERT ... ON DUPLICATE KEY UPDATE` take gap locks that deadlock often. Index write predicates and retry whole transactions on `1213`.
- **Error rollback scope:** Deadlock (`1213`) rolls back the entire transaction, while lock-wait timeout (`1205`) rolls back only the statement unless `innodb_rollback_on_timeout` is enabled. Catching `1213` and continuing runs later statements in autocommit — always rethrow inside transactions.
- **Count caps:** Under `REPEATABLE READ`, `SELECT COUNT(*)` after your own insert misses another transaction's uncommitted insert. Lock the parent row first (`SELECT ... FROM workspaces WHERE id = ? FOR UPDATE`).
- **JSON arrays:** Append atomically in SQL with `JSON_ARRAY_APPEND(COALESCE(col, JSON_ARRAY()), '$', CAST(? AS JSON))` instead of reading and rewriting in JS.
- **Advisory locks:** MySQL's `GET_LOCK()` is session-scoped; release it in `finally` and don't use it behind a transaction pooler.

## Queries (#29, #31)

Key MySQL query differences:

- Write null-safe inequality as `NOT (status <=> 'archived')`.
- Replace Postgres `FILTER` clauses with `COALESCE(SUM(cond), 0)`.
- Don't depend on `JSON_ARRAYAGG(...)` element order; MySQL doesn't guarantee it.
- Cap `SELECT` runtime with `max_execution_time`.

For keyset pagination, row-value comparisons like `(created_at, id) < (?, ?)` scan the entire ordered index (`type: index`). Expand them into an `OR` so InnoDB uses a range scan (`type: range`):

```sql
-- MySQL 8+: range scan over (created_at desc, id desc)
select id, title, created_at
from posts
where created_at < ?
   or (created_at = ? and id < ?)
order by created_at desc, id desc
limit 20;
```

## Indexes (#32)

InnoDB handles foreign-key indexing automatically, so focus MySQL index reviews on query access types and duplicates:

- **Foreign-key indexes:** InnoDB creates an index for every foreign key automatically unless a matching leading index already exists, so unindexed foreign keys aren't an InnoDB issue.
- **Duplicate indexes:** Compare visible named-column `BTREE` indexes in `information_schema.statistics` by exact column order, prefix length (`sub_part`), collation, and uniqueness before flagging a redundant non-unique index. A shared prefix alone isn't proof of redundancy.

## Diagnostics

Run these read-only queries to inspect a plan, session settings, and any non-`InnoDB` or non-`utf8mb4` tables and columns:

```sql
explain <select_query>;
select @@session.sql_mode, @@session.character_set_client;
select table_name, engine, table_collation
from information_schema.tables
where table_schema = database()
  and (engine <> 'InnoDB' or table_collation not like 'utf8mb4%');
select table_name, column_name, character_set_name
from information_schema.columns
where table_schema = database()
  and character_set_name is not null
  and character_set_name <> 'utf8mb4';
```
