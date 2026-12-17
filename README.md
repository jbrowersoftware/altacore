# Altacore

A lightweight, easy-to-use ORM framework for Node.js applications working with **Microsoft SQL Server**, **MySQL**, and **PostgreSQL**.

> **Status:** pre-1.0, in active development. Typed CRUD, joins, aggregates, keyset pagination, multi-column search, and transactions with locking reads work today across all three drivers — see the [`createDbCore` reference](#createdbcore-reference) and [Transactions](#transactions) for the full surface.

## Why Altacore

Altacore aims for the middle ground between hand-rolled query builders and heavyweight, opinionated ORMs — a small functional API that gives you typed queries and connection management without the abstraction cost.

- **Lightweight** — minimal runtime, no decorators, no metadata reflection
- **Functional** — factory functions and plain data, not classes or inheritance
- **Multi-database** — one API across SQL Server, MySQL, and PostgreSQL
- **TypeScript-first** — full type definitions, ESM and CJS shipped side by side

## Supported databases

| Database             | Driver (peer dependency)                         | Status |
| -------------------- | ------------------------------------------------ | ------ |
| Microsoft SQL Server | [`mssql`](https://www.npmjs.com/package/mssql)   | Wired  |
| MySQL                | [`mysql2`](https://www.npmjs.com/package/mysql2) | Wired  |
| PostgreSQL           | [`pg`](https://www.npmjs.com/package/pg)         | Wired  |

Drivers are optional peer dependencies — install only the one you use.

## Requirements

- Node.js 20 or later

## Installation

```bash
npm install altacore

# Install the driver(s) you actually use:
npm install mssql      # for Microsoft SQL Server
npm install mysql2     # for MySQL
npm install pg         # for PostgreSQL
```

## Quick start

The heart of Altacore is **`createDbCore`** — a typed CRUD core bound to one table. Define a row type once, then `select` / `count` / `insert` / `update` / `delete` with full type inference.

```ts
import { createDatabase, createDbCore } from 'altacore';

type User = {
  id: number; // DB-supplied; insert accepts Partial<User> so you can omit it
  email: string;
  active: boolean;
  age: number;
  bio?: string;
};

const db = createDatabase({
  driver: 'pg',
  connectionString: process.env.DATABASE_URL!,
});

const users = createDbCore<User>(db, 'users');

// SELECT with typed where + ordering + limit
const found = await users.select({
  where: {
    active: true, // bare value = equality
    age: { gt: 18, lte: 65 }, // operators AND-ed per field
    email: { like: '%@example.com' },
  },
  orderBy: { col: 'age', direction: 'desc' },
  limit: 10,
});

// COUNT — returns a number; same where syntax as select
const activeAdults = await users.count({
  where: { active: true, age: { gte: 18 } },
});

// JOIN — typed multi-table query with nested-by-alias result rows
type Order = { id: number; userId: number; total: number; status: string };
const orders = createDbCore<Order>(db, 'orders');

const usersWithLatestPaidOrder = await users.select({
  columns: ['id', 'email'],
  join: {
    table: orders,
    type: 'left',
    alias: 'o',
    on: ['id', 'userId'],
    select: {
      columns: ['id', 'total'],
      where: { status: 'paid' }, // AND-ed into ON, not outer WHERE
    },
  },
});
// Each row: { id, email, o: { id, total } | undefined }

// PAGINATED select + total in one call — runs the page query and the count
// query in parallel (count drops limit/offset). Useful for paginated UIs.
const { rows, total } = await users.selectWithCount({
  where: { active: true },
  orderBy: { col: 'id' },
  limit: 25,
  offset: 0,
});
// rows: User[] (first 25 active users), total: total active-user count

// INSERT — returns the inserted row (pg/mssql) or echoes input (mysql)
const created = await users.insert({
  email: 'a@b.com',
  active: true,
  age: 30,
});

// UPDATE — returns post-update rows on pg/mssql, [] on mysql
await users.update({
  where: { id: 1 },
  set: { active: false },
});

// DELETE — returns affected row count
const removed = await users.delete({ where: { id: 1 } });
```

## `createDbCore` reference

### Selecting rows

`select(options?)` returns `T[]`. With `columns` supplied, the return type narrows to `Pick<T, K>[]`:

```ts
// Full row — typed as User[]
const all = await users.select({ where: { active: true } });

// Projected row — typed as Pick<User, 'id' | 'email'>[]
const slim = await users.select({
  where: { active: true },
  columns: ['id', 'email'],
});

slim[0]?.email; // ok
slim[0]?.age; // type error — 'age' was not selected
```

`columns` accepts any `keyof T & string`, so you get autocomplete and refactoring safety. Empty arrays are rejected — omit the property to `SELECT *`.

### Counting rows

`count(options?)` issues `SELECT COUNT(*)` and returns a plain `number`. It accepts the same `where` syntax as `select`; omit `where` (or omit `options` entirely) to count every row.

```ts
const total = await users.count();
const active = await users.count({ where: { active: true } });
```

PostgreSQL returns `COUNT(*)` as a bigint string at the driver layer; Altacore coerces it so you always get a `number`.

### Paginated select with total count

`selectWithCount(options?)` runs the same arguments through `select` and `count` in parallel and returns `{ rows, total }`. The count query drops `limit` and `offset` so `total` is the unpaginated count; `where`, `join`, and the rest are honored on both sides.

```ts
const { rows, total } = await users.selectWithCount({
  where: { active: true },
  orderBy: { col: 'id' },
  limit: 25,
  offset: page * 25,
});
// rows: User[] (≤25 entries), total: total active users for pagination UI
```

Overloads mirror `select` end-to-end: column projection narrows `rows`, joins nest by alias under `rows`, the return is still `{ rows, total }`.

```ts
const { rows, total } = await users.selectWithCount({
  columns: ['id', 'email'],
  join: {
    table: orders,
    type: 'left',
    alias: 'o',
    on: ['id', 'userId'],
    select: { columns: ['id', 'total'] },
  },
  limit: 10,
});
// rows: Array<{ id; email; o: { id; total } | undefined }>, total: number
```

When `limit` / `offset` are combined with `join`, Altacore subquery-wraps the outer table so pagination applies to **outer rows**, not join-expanded result rows — see the "Joining tables" section for the LEFT/INNER detail and the 1:N caveat that affects `total`.

### Joining tables

`select` (and `count`) accept a `join` option — a single `JoinSpec` or an array. Each join contributes `{ [alias]: <projected joined row> }` onto the result. For LEFT/FULL joins with no match, the joined slot is `undefined`.

#### Anatomy of a join

```ts
type User = { id: number; email: string; tenantId: number };
type Order = { id: number; userId: number; total: number; status: string };

const users = createDbCore<User>(db, 'users');
const orders = createDbCore<Order>(db, 'orders');

const out = await users.select({
  columns: ['id', 'email'],
  join: {
    table: orders, // DbCore<R> reference — the target of the join
    type: 'left', // 'inner' (default) | 'left' | 'right' | 'full'
    alias: 'o', // names the nested key in each row
    on: ['id', 'userId'], // [outerCol, joinedCol]
    select: {
      columns: ['id', 'total'], // required — projects the joined row
      where: { status: 'paid' }, // AND-ed into the ON clause (see below)
    },
  },
});
// out: Array<{ id: number; email: string; o: { id: number; total: number } | undefined }>
```

The return type is computed end-to-end — column projection narrows the joined row to `Pick<R, K>`, the alias becomes a literal key on the result, and LEFT/FULL widens the joined slot to `| undefined`.

#### Multi-column ON

Pass an array of pairs; they AND together inside the ON clause.

```ts
join: {
  table: orders,
  alias: 'o',
  on: [
    ['id', 'userId'],
    ['tenantId', 'tenantId'],
  ],
  select: { columns: ['id'] },
}
// ON "users"."id" = "o"."userId" AND "users"."tenantId" = "o"."tenantId"
```

#### `where` inside `join.select` lands in the ON clause — not the outer WHERE

This is the single most important thing to internalize. `select.where` on a join is AND-ed into the SQL `ON` clause, **not** appended to the outer `WHERE`. The choice exists to preserve LEFT/FULL join semantics.

Setup:

```ts
// users:  [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }, { id: 3, name: 'Carol' }]
// orders: [
//   { id: 10, userId: 1, total: 100, status: 'paid' },
//   { id: 11, userId: 1, total: 50,  status: 'pending' },
//   { id: 12, userId: 2, total: 200, status: 'paid' },
//   // Carol has no orders
// ]

await users.select({
  join: {
    table: orders,
    type: 'left',
    alias: 'o',
    on: ['id', 'userId'],
    select: { columns: ['id', 'total'], where: { status: 'paid' } },
  },
});
```

Emitted SQL:

```sql
SELECT ...
FROM "users"
LEFT JOIN "orders" AS "o"
  ON "users"."id" = "o"."userId"
  AND "o"."status" = $1
```

Result — **Carol is preserved**:

```ts
[
  { id: 1, name: 'Alice', o: { id: 10, total: 100 } },
  { id: 2, name: 'Bob', o: { id: 12, total: 200 } },
  { id: 3, name: 'Carol', o: undefined },
];
```

The footgun this prevents: if the predicate landed in outer WHERE instead (`WHERE o.status = 'paid'`), `o.status` would be `NULL` for Carol, `NULL = 'paid'` evaluates to `UNKNOWN`, and the WHERE drops her — silently converting the LEFT JOIN into an INNER JOIN. Altacore picks the ON placement so the type of join you wrote is the type of join you get.

When you actually want "only users who have ≥1 paid order" (i.e., drop Carol), switch the join to `type: 'inner'` — that makes the intent legible at the call site.

#### Nested joins

Recurse via `select.join`. The nested join's ON references the immediate parent's alias; result keys follow the full alias path.

```ts
await users.select({
  columns: ['id', 'email'],
  join: {
    table: orders,
    alias: 'o',
    on: ['id', 'userId'],
    select: {
      columns: ['id', 'total'],
      join: {
        table: items,
        alias: 'it',
        on: ['id', 'orderId'],
        select: { columns: ['sku'] },
      },
    },
  },
});
// Each row: { id, email, o: { id, total, it: { sku } } }
```

#### Multiple parallel joins

`join` accepts an array. Each element is an independent join off the outer table.

```ts
await users.select({
  columns: ['id'],
  join: [
    {
      table: orders,
      alias: 'o',
      on: ['id', 'userId'],
      select: { columns: ['total'] },
    },
    {
      table: profile,
      alias: 'p',
      type: 'left',
      on: ['id', 'userId'],
      select: { columns: ['bio'] },
    },
  ],
});
// Each row: { id, o: { total }, p: { bio } | undefined }
```

#### Pagination over joins

When `limit` / `offset` are combined with `join`, Altacore wraps the outer table in a derived subquery so the page applies to **outer rows**, not join-expanded result rows. This is the difference between "first 10 users (with all their joined data)" and "first 10 user-order pairs."

```ts
await users.select({
  columns: ['id'],
  where: { active: true },
  orderBy: { col: 'id' },
  join: {
    table: orders,
    type: 'left',
    alias: 'o',
    on: ['id', 'userId'],
    select: { columns: ['id', 'total'] },
  },
  limit: 10,
});
```

Emitted SQL (pg):

```sql
SELECT "page"."id", "o"."id" AS "o.id", "o"."total" AS "o.total"
FROM (
  SELECT * FROM "users" WHERE "active" = $1 ORDER BY "id" ASC LIMIT 10
) AS "page"
LEFT JOIN "orders" AS "o" ON "page"."id" = "o"."userId"
ORDER BY "page"."id" ASC
```

The inner subquery drives the pagination; the outer `ORDER BY` keeps result rows in the same outer order after the join's row expansion. For LEFT/FULL joins, each of the 10 outer rows appears once (with or without joined data). For INNER joins, outer rows whose join doesn't match are filtered, so a page may contain fewer than 10 outer rows.

`orderBy` may reference a joined alias here, but only on the **outer** ordering — the alias doesn't exist inside the pagination subquery, so an alias-qualified entry is dropped from the inner `ORDER BY` (it can't influence which outer rows land on the page). If you need the page **selection** itself ordered by a joined column (a cross-table cursor), use [keyset pagination](#keyset-cursor-pagination), which emits one flat join and seeks across both tables at once. A [`case`](#case-a-number-from-conditions) entry reads the outer table alone, so it does take part in choosing the page.

#### `count` with joins

`count()` accepts the same `join` shape. Projections are ignored — only the JOIN/ON/WHERE structure affects the count.

```ts
const paidUsers = await users.count({
  join: {
    table: orders,
    alias: 'o',
    on: ['id', 'userId'],
    select: { where: { status: 'paid' } }, // columns can be omitted here
  },
});
// SELECT COUNT(*) FROM users INNER JOIN orders o ON ... AND o.status = $1
```

Note: `COUNT(*)` over a join counts joined rows. A user with three paid orders contributes three to the count — same as raw SQL.

#### Constraints and gotchas

- **`select.columns` is required on every join used with `select()`** — except a join that exists purely to feed an aggregate or group (see [Grouping and aggregates](#grouping-and-aggregates)), which may omit it to project nothing. Otherwise the SQL builder needs the column list to emit alias-qualified projections (`"o"."id" AS "o.id"`) so the result mapper can nest rows by dotted key; omitting it throws a clear runtime error. `count()` skips this requirement since it doesn't project.
- **`orderBy`, `groupBy`, keyset keys, and aggregate args can reference joined columns** via `{ alias, col }` (typed against the call's joins). But **plain outer `where` conditions are still outer-column-only** — for cross-table filtering use an [`EXISTS` subquery](#exists--not-exists-subqueries), or switch the join to `inner` when the goal is simply to drop unmatched outer rows.
- **Don't use column names containing `.`** when joining — the result mapper splits keys on dots to nest. Source columns with literal dots in their names will be misinterpreted.
- **1:N joins still duplicate outer rows in the result.** Altacore's nested-by-alias result shape carries a single joined row per alias slot, so a 1:N join produces multiple result rows that share an outer row (each pairing it with a different joined match). Pagination correctly limits **outer rows** in the subquery, but `result.length` can exceed your page size when 1:N expands. For the same reason, `count()` (and `selectWithCount`'s `total`) counts join-result rows, not distinct outer rows. If your domain is genuinely 1:N and you need array-shaped joined data, that's not modeled in v1. (Aggregating the 1:N side — e.g. `COUNT DISTINCT` or `STRING_AGG` with `groupBy` — collapses it back to one row per group; see [Grouping and aggregates](#grouping-and-aggregates).)

### Hydrating related records

Hydration fetches **single related records reached through an FK on the outer table** (many-to-one / one-to-one) without writing a join. Declare the relations once on the core — a second type parameter maps each hydration key to the row type it resolves to, and a matching runtime spec says which table and columns to follow:

```ts
type Org = { id: number; name: string };
type User = { id: number; email: string; orgId: number; managerId?: number };

// Keys → related row types. Declare a key optional when its FK is nullable.
type UserHydration = { org: Org; manager?: User };

const orgs = createDbCore<Org>(db, 'orgs');
const users: DbCore<User, UserHydration> = createDbCore<User, UserHydration>(
  db,
  'users',
  {
    hydration: {
      org: { table: orgs, on: ['orgId', 'id'] }, // [fkCol, targetCol]
      manager: { table: () => users, on: ['managerId', 'id'] }, // thunk: self-reference
    },
  },
);
```

Then opt in per call with `hydrate`:

```ts
const out = await users.select({
  where: { email: { like: '%@example.com' } },
  hydrate: ['org'],
});
// out: Array<User & { org: Org }>
out[0]?.org.name; // ok
out[0]?.manager; // type error — 'manager' was not hydrated on this call
```

How it works:

- After the main query, Altacore issues **one batched lookup per requested key** — `SELECT * FROM orgs WHERE id IN (<distinct FK values>)` — and grafts each match onto its row. No join, so hydration never duplicates or drops outer rows, and it composes with `limit`/`offset`, keyset pagination, joins, and column projections unchanged.
- Hydrated slots hold the **full related row** and each requested key adds its declared type to the result (`Pick<H, K>`, preserving the optionality you declared in `H`).
- Rows whose FK is `NULL`, or whose FK has no matching target row, leave the key absent — declare the key optional (`manager?: User`) when that can happen.
- `table` accepts a `DbCore` or a thunk returning one, so self-referential and mutually-referential tables can be wired regardless of declaration order.
- `selectWithCount` hydrates `rows` the same way; `total` is unaffected.
- With a `columns` projection, the FK column must be included — a projected-away FK throws before any SQL runs, as does a `hydrate` key with no configured relation.

**Lists are deliberately not hydrated.** A one-to-many ("the user's orders") is its own call on the child table — `orders.select({ where: { userId: { in: userIds } } })` — or a `groupBy` + aggregate join when you want it collapsed into the parent row.

### Column references and expressions

Several options (`orderBy`, `groupBy`, keyset keys, aggregate args) accept a **column reference** rather than a bare column name, or an expression built on one (`coalesce`, `case`). A reference is one of:

- `{ col: 'age' }` — a column on the outer table.
- `{ alias: 'o', col: 'total' }` — a column on a joined alias. The alias and column are type-checked against the joins on the same call, and may target **any** column of the joined table — even one that isn't projected.

Anywhere a reference is accepted you can also use a **`COALESCE` expression** for portable nullable handling (renders `COALESCE(col, fallback)` on all three dialects):

```ts
{
  coalesce: [{ col: 'bio' }, ''];
} // COALESCE("bio", $n)
{
  coalesce: [{ alias: 'o', col: 'total' }, 0];
} // COALESCE("o"."total", $n)
```

#### `case`: a number from conditions

A `case` expression gives each row a number according to the first condition the row meets. It is how to order by something other than a column (see [Ordering](#ordering)), and how to count or sum only the rows that meet a condition (see [Grouping and aggregates](#grouping-and-aggregates)).

```ts
{
  case: [
    { when: { status: 'overdue' }, then: 0 }, // the first branch a row meets wins
    { when: { balance: { gt: 0 } }, then: 1 },
  ],
  else: 2,
}
// CASE WHEN "status" = $1 THEN 0 WHEN "balance" > $2 THEN 1 ELSE 2 END
```

- **`when` is a `where`** over the outer table, and takes everything `where` does: operators, `and` / `or`, `exists`, `search`. Like `where`, it cannot test a joined column.
- **`then` and `else` are numbers.** They are written into the SQL as literals, so every engine types the result as a number.
- **Pass `else` when ordering.** Without it, a row that meets no branch gets `NULL`, and engines place `NULL` at different ends of a sort: last in ascending order on PostgreSQL, first on MySQL and SQL Server.
- **A `when` with nothing to test is true for every row**, as an empty `where` is. That is what a blank search term or an `undefined` value leaves. When no `when` in the expression tests a column any more, it has one value for every row, and `orderBy` and `groupBy` leave it out (SQL Server rejects such an expression in both).
- **SQL Server is stricter about what goes inside.** A `when` holding `exists` works in `orderBy` but not in `groupBy` or an aggregate arg, where it does not allow a subquery. Its documentation allows the full-text predicate behind `match: 'words'` only in `WHERE` and `HAVING`, so give a `when` one of the other match modes there.

### Grouping and aggregates

`groupBy` takes one reference or an array; `aggregates` adds computed output columns. Each aggregate names a result key with `as`, and the return type gains that key — typed `number` for `count` / `sum` / `avg`, `string` for `stringAgg`, and the source column's type for `min` / `max` (`number` over a `case`).

```ts
// Count active users per status
const byStatus = await users.select({
  columns: ['status'],
  groupBy: { col: 'status' },
  aggregates: [{ fn: 'count', arg: '*', as: 'n' }],
});
// rows: Array<{ status: string; n: number }>
// SELECT "status", COUNT(*) AS "n" FROM "users" GROUP BY "status"
```

Supported aggregates: `count` (with `arg: '*'` or a column reference, plus optional `distinct: true`), `sum` / `avg` / `min` / `max` (column reference), and `stringAgg` (joins values with a `separator` — `STRING_AGG` on pg/mssql, `GROUP_CONCAT(... SEPARATOR ...)` on mysql).

```ts
// COUNT DISTINCT of a joined column, grouped by the outer table
const deficienciesPerLocation = await locations.select({
  columns: ['id'],
  join: { table: deficiencies, alias: 'd', on: ['id', 'locationId'] },
  groupBy: { col: 'id' },
  aggregates: [
    {
      fn: 'count',
      arg: { alias: 'd', col: 'id' },
      distinct: true,
      as: 'count',
    },
  ],
});
// COUNT(DISTINCT "d"."id") AS "count" ... GROUP BY "locations"."id"
```

An aggregate over a [`case`](#case-a-number-from-conditions) counts or sums only the rows that meet a condition, so one query can return several such totals side by side:

```ts
// Per customer: how many invoices, and how many of them are overdue
const totals = await invoices.select({
  columns: ['customerId'],
  groupBy: { col: 'customerId' },
  aggregates: [
    { fn: 'count', arg: '*', as: 'invoices' },
    {
      fn: 'sum',
      arg: { case: [{ when: { status: 'overdue' }, then: 1 }], else: 0 },
      as: 'overdue',
    },
  ],
});
// rows: Array<{ customerId: number; invoices: number; overdue: number }>
// SUM(CASE WHEN "status" = $1 THEN 1 ELSE 0 END) AS "overdue"
```

A join can exist **purely to feed an aggregate**: omit its `select.columns` and it projects nothing (so it needn't appear in `GROUP BY`), contributing no nested key to the result row.

```ts
// One row per user with a comma-joined list of their role names
const usersWithRoles = await users.select({
  columns: ['id', 'email'],
  join: { table: roles, type: 'left', alias: 'r', on: ['id', 'userId'] }, // no columns → not projected
  aggregates: [
    {
      fn: 'stringAgg',
      arg: { alias: 'r', col: 'name' },
      separator: ', ',
      as: 'roles',
    },
  ],
  groupBy: [{ col: 'id' }, { col: 'email' }],
});
// rows: Array<{ id: number; email: string; roles: string }>
```

PostgreSQL returns `COUNT` / `SUM` / `AVG` as bigint/numeric strings at the driver layer; Altacore coerces those aggregate outputs to `number`, mirroring `count()`.

> `count()` returns a scalar `COUNT(*)` and does not count grouped rows — wrap the grouped query if you need the number of groups. Ordered and `DISTINCT` string aggregation aren't modeled yet.

### Keyset (cursor) pagination

`keyset` paginates by a stable sort key instead of `offset` — the right tool for deep, consistent pagination and "load more" cursors. It is **mutually exclusive with `limit` / `offset`** (it carries its own `limit`).

```ts
// First page
const page1 = await users.select({
  columns: ['id', 'email', 'age'],
  keyset: {
    keys: [
      { expr: { col: 'age' }, direction: 'asc' },
      { expr: { col: 'id' }, direction: 'asc' }, // tiebreaker
    ],
    after: [0, 0], // start of the sequence
    limit: 25,
  },
});

// Next page: pass the last row's key values as `after`
const last = page1[page1.length - 1]!;
const page2 = await users.select({
  columns: ['id', 'email', 'age'],
  keyset: {
    keys: [
      { expr: { col: 'age' }, direction: 'asc' },
      { expr: { col: 'id' }, direction: 'asc' },
    ],
    after: [last.age, last.id],
    limit: 25,
  },
});
```

The seek predicate is emitted in expanded lexicographic form — portable across all three dialects (MSSQL has no row-value comparison):

```sql
WHERE ("age" > $1 OR ("age" = $2 AND "id" > $3))
ORDER BY "age" ASC, "id" ASC
LIMIT 25
```

The same `keys` drive both the predicate and the `ORDER BY`, so the two can never disagree. Keys may **span the outer table and joined aliases** (a cross-table cursor) and use `COALESCE` for nullable columns:

```ts
await certificates.select({
  columns: ['id'],
  join: {
    table: locations,
    alias: 'l',
    on: ['locationId', 'id'],
    select: { columns: ['customerNumber'] },
  },
  keyset: {
    keys: [
      { expr: { alias: 'l', col: 'customerNumber' }, direction: 'asc' },
      {
        expr: { coalesce: [{ col: 'expiresOn' }, '9999-12-31'] },
        direction: 'asc',
      },
      { expr: { col: 'id' }, direction: 'asc' }, // tiebreaker
    ],
    after: ['C-100', '2026-01-01', 0],
    limit: 50,
  },
});
```

Unlike offset pagination over joins (which subquery-wraps the outer table), a keyset query pages the **joined result set directly** — it's designed for cursoring through ordered result rows.

### Where clause operators

Each field accepts a bare value (equality) or an operator object. Operators on one field AND together; fields AND together at the top level.

| Operator                 | SQL                  | Notes                                      |
| ------------------------ | -------------------- | ------------------------------------------ |
| `eq`                     | `=`                  | `eq: null` → `IS NULL`                     |
| `ne`                     | `<>`                 | `ne: null` → `IS NOT NULL`                 |
| `gt`, `gte`, `lt`, `lte` | `>`, `>=`, `<`, `<=` |                                            |
| `in`                     | `IN (...)`           | empty array → always-false (`1 = 0`)       |
| `nin`                    | `NOT IN (...)`       | empty array → always-true (`1 = 1`)        |
| `like`                   | `LIKE`               | string columns only (typed away on others) |

A bare `null` (`{ bio: null }`) translates to `IS NULL`. `not` is not yet supported.

### Combining conditions with `and` / `or`

`where` accepts two reserved group keys, `and` and `or`, each taking an array of nested `Where<T>` objects. Group keys sit alongside column conditions; sibling column conditions still AND together, and groups can nest arbitrarily.

```ts
// "active" = $1 AND ("name" LIKE $2 OR "age" > $3)
await users.select({
  where: {
    active: true,
    or: [{ email: { like: '%@example.com' } }, { age: { gt: 65 } }],
  },
});

// Nested: "active" = $1 AND ("email" LIKE $2 OR ("age" > $3 AND "bio" IS NOT NULL))
await users.select({
  where: {
    active: true,
    or: [
      { email: { like: '%@example.com' } },
      { and: [{ age: { gt: 65 } }, { bio: { ne: null } }] },
    ],
  },
});
```

Empty groups (`or: []`, `and: []`) and empty branches are skipped, so you can build them conditionally without guarding for the empty case. `and`, `or`, `exists`, `notExists`, and `search` are all reserved keys in `where`, so columns literally named that way can't be filtered through the property syntax — wrap them in a group instead.

### `EXISTS` / `NOT EXISTS` subqueries

`where` accepts two more reserved keys, `exists` and `notExists`, each taking one spec or an array. A spec is `{ table, on, where? }`: `on` correlates outer column(s) with the subquery's (`[outerCol, subCol]`, or an array of pairs for multi-column), and `where` adds further filters scoped to the subquery. This is how you filter the outer set against a related table without joining it.

```ts
// Active users who have at least one paid order
await users.select({
  where: {
    active: true,
    exists: {
      table: orders,
      on: ['id', 'userId'], // users.id = orders.userId
      where: { status: 'paid' },
    },
  },
});
```

```sql
SELECT * FROM "users"
WHERE "active" = $1
  AND EXISTS (
    SELECT 1 FROM "orders" AS "_ex0"
    WHERE "_ex0"."userId" = "users"."id" AND "_ex0"."status" = $2
  )
```

`notExists` emits `NOT EXISTS` (e.g. "users with no orders"). Pass an array to require several, and EXISTS works inside `and` / `or` groups too. Each subquery gets a unique `_exN` alias, so multiple (and nested) subqueries never collide.

### Searching across columns

`where` accepts a reserved `search` key for the search-box case: one term matched against several columns, any of which may hit.

```ts
await customers.select({
  where: {
    active: true,
    search: {
      term: 'jo smi',
      strings: ['firstName', 'lastName', 'street'],
      numbers: ['customerNumber'],
      match: 'words',
    },
  },
});
```

`strings` and `numbers` are typed to the columns of that kind and are compared differently, which is why they are listed separately. `match` chooses how the term is compared, and with it whether an index can answer the search:

| `match`              | A row matches when…                                     | SQL                                             | Index that makes it fast                           |
| -------------------- | ------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------- |
| `contains` (default) | the term appears anywhere in a column                   | `col LIKE '%term%'`                             | none: every row the rest of `where` leaves is read |
| `prefix`             | a column starts with the term                           | `col LIKE 'term%'`; integer ranges on `numbers` | an ordinary index on each searched column          |
| `exact`              | a column equals the term                                | `col = term`                                    | an ordinary index on each searched column          |
| `words`              | every word of the term begins a word in a string column | the engine's full-text predicate                | one full-text index over the `strings` columns     |

- **`contains` suits a list something else already narrows** (one customer's invoices). On a large table with nothing else to narrow it, it is a full scan on every keystroke.
- **`words` is the mode for a search box over a large table.** `'jo smi'` finds John Smith whether the two words sit in one column or two. It does not find Johnson from `'hns'`: a full-text index holds words, not fragments.
- **Numbers match by their digits.** Under `prefix` and `words`, `'647'` matches 647, 6470–6479, 64700–64799 and so on, written as ranges an index can seek. `words` consults `numbers` only when the whole term is a number. Values are limited to the 32-bit integer range.
- **Wildcards in the term are escaped** (`%`, `_`, and `[` on SQL Server), so they match literally.
- **Matching ignores case**: `LIKE` under the default collations of MySQL and SQL Server, `ILIKE` on PostgreSQL. `exact` uses `=` and follows the column's collation.
- **A blank or `undefined` term adds no condition**, so the term can come straight from an optional query parameter. A term that cannot match any listed column (letters against `numbers` only) matches nothing. `update` and `delete` reject a search with no term.
- **`search` composes like any other condition**: beside column conditions, inside `and` / `or`, and inside an `exists` sub-filter to search a related table.

#### Full-text indexes for `words`

`words` relies on an index you create once per table. Without it the query is an error on SQL Server and MySQL, and a scan on PostgreSQL.

```sql
-- SQL Server. Needs a full-text catalog; KEY INDEX names the table's
-- unique, single-column, non-nullable key index.
CREATE FULLTEXT INDEX ON dbo.Customer (FirstName, LastName, Street)
  KEY INDEX PK_Customer WITH STOPLIST = OFF;

-- MySQL. The index must cover exactly the columns listed in `strings`.
CREATE FULLTEXT INDEX ft_customer_search
  ON customer (firstName, lastName, street);

-- PostgreSQL. The expression must be the one Altacore emits: the `strings`
-- columns in order, each in coalesce(…, ''), joined with ' '.
CREATE INDEX customer_search ON customer USING GIN (
  to_tsvector('simple',
    coalesce("firstName", '') || ' ' || coalesce("lastName", '') || ' ' ||
    coalesce("street", ''))
);
```

Each engine decides for itself what a word is, so check `words` against your own data:

- **SQL Server** fills its index in the background; a new row can take a moment to become searchable.
- **MySQL** does not index words shorter than `innodb_ft_min_token_size` (3 by default) or words on its stopword list.
- **PostgreSQL** can also index `contains` and `prefix` searches, with a `pg_trgm` GIN index on the column.

### Ordering

`orderBy` accepts a single [column reference](#column-references-and-expressions) (or expression) or an array. `direction` defaults to `'asc'`.

```ts
// Single column
orderBy: { col: 'age', direction: 'desc' }

// Multiple columns (applied left to right)
orderBy: [
  { col: 'age', direction: 'desc' },
  { col: 'name' }, // direction omitted -> ASC
]

// Reference a joined alias, or order by a COALESCE expression
orderBy: [
  { alias: 'o', col: 'total', direction: 'desc' },
  { coalesce: [{ col: 'bio' }, ''], direction: 'asc' },
]
```

For cursor-style pagination, prefer [keyset pagination](#keyset-cursor-pagination), which derives a matching `ORDER BY` from the same keys.

#### Ordering by a rank

To order by something a column does not hold, rank the rows with a [`case` expression](#case-a-number-from-conditions) and sort by the rank. The usual case is a search box that lists the closest matches first:

```ts
// Names that start with the term, then names that contain it, then the
// rows that matched on another column. Ties fall through to the name.
await customers.select({
  where: { search: { term, strings: ['name', 'city'] } },
  orderBy: [
    {
      case: [
        {
          when: { search: { term, strings: ['name'], match: 'prefix' } },
          then: 0,
        },
        { when: { search: { term, strings: ['name'] } }, then: 1 },
      ],
      else: 2,
    },
    { col: 'name' },
    { col: 'id' },
  ],
  limit: 25,
});
```

```sql
ORDER BY CASE WHEN "name" ILIKE $3 ESCAPE '!' THEN 0
              WHEN "name" ILIKE $4 ESCAPE '!' THEN 1
              ELSE 2 END ASC,
         "name" ASC, "id" ASC
```

With a blank `term` the rank has nothing to test and is left out, so the same call lists every row by name. The rank is computed only for the rows `where` leaves, and all of those rows are sorted before `limit` applies. It is the `where` that decides whether an index is used, so narrow the rows there.

When you `orderBy` on MSSQL with `limit`/`offset`, your ordering is used directly. Without `orderBy`, MSSQL still requires _some_ ordering for `OFFSET/FETCH` — Altacore inserts a synthetic `ORDER BY (SELECT NULL)`, which means rows come back in whatever order the engine chose. If you care about pagination stability, supply an explicit `orderBy`.

### Per-driver return shapes

- `select(...)` returns `T[]` (or `Pick<T, K>[]` with column projection) on every driver. With `join`, rows include a `{ [alias]: <projected joined row> }` slot per join, `| undefined` for LEFT/FULL no-matches. With `limit`/`offset` + `join`, the outer table is subquery-wrapped so pagination applies to outer rows.
- `selectWithCount(...)` returns `{ rows, total }` on every driver — `rows` is whatever `select(...)` would return for the same options; `total` is `count(...)` over the same `where` + `join` with `limit`/`offset` dropped.
- `count(...)` returns `number` on every driver. `join` is accepted and counts the joined result rows.
- `insert(values: Partial<T>)` returns `T`:
  - **pg** uses `RETURNING *` — the row reflects DB-applied defaults, autogen IDs, and trigger-modified values.
  - **mssql** uses `OUTPUT INSERTED.*` — same.
  - **mysql** has no native equivalent; the input is echoed back as-is. Fields you didn't supply will be absent from the returned object — select if you need a full row.
- `update(...)` returns `T[]`:
  - **pg** uses `RETURNING *` — post-update rows.
  - **mssql** uses `OUTPUT INSERTED.*` — same.
  - **mysql** returns `[]`. If you need the rows back, query separately.
- `delete(...)` returns the affected row count (`number`) on every driver.

### Safety guards

- `update` and `delete` require a non-empty `where` clause. Calling either with `where: {}` throws — refusing to update or delete every row in the table.
- `update` and `delete` throw when their `where` holds an `undefined` value, at any depth (inside `and` / `or` branches and `exists` sub-filters too). `select` and `count` skip `undefined` values so a filter can be built conditionally, but on a write a skipped condition changes more rows than intended: `where: { orderId: 7, lineNo: undefined }` would write every line of order 7. Leave the key out to omit a condition, and use `null` to match `NULL`.
- `insert` requires at least one column with a defined value.
- `select` with [`lock`](#locking-the-rows-you-read) throws outside `db.transaction`, where the lock would be released as soon as the statement ended, and when combined with `join`, `aggregates` or `groupBy`.

### Null values in returned rows

Altacore replaces SQL `NULL` with JavaScript `undefined` in returned rows. Model nullable columns with `?:` instead of `| null`:

```ts
type User = {
  id: number;
  email: string;
  bio?: string; // nullable column — preferred
  // bio: string | null;  // also valid, but you'll handle null at every read
};
```

The replacement is shallow — JSON column values keep their internal nulls intact.

### Declaring a table's columns

A row type exists only at compile time, so by default nothing ties its keys to the table: `select()` emits `SELECT *` and each row carries whatever names the database reports.

MySQL, and SQL Server under its default collation, match identifiers without regard to case. A key spelled differently from its column — `woNumber` for a column declared `wonumber` — type-checks, filters and sorts correctly, and then reads back `undefined`, because the row holds `wonumber`.

Pass the keys to `createDbCore` and the core names every column it reads:

```ts
type WorkOrder = { id: number; woNumber: number; dueDate?: string };

const workOrders = createDbCore<WorkOrder>(db, 'wo', {
  columns: { id: true, woNumber: true, dueDate: true },
});

await workOrders.select({ where: { woNumber: 7 } });
// SELECT `id` AS `id`, `woNumber` AS `woNumber`, `dueDate` AS `dueDate`
// FROM `wo` WHERE `woNumber` = ?
```

- **Every key of the row type must be listed.** A missing or misspelled key is a compile error.
- **Each column is aliased to its key**, so a row comes back under the row type's spelling whatever name the engine reports for the bare column.
- **The list replaces `*` wherever the core reads its own table**: `select`, `selectWithCount`, hydration lookups into this core, and the row returned by `insert` / `update` (`RETURNING` on pg, `OUTPUT INSERTED` on mssql). A `columns` projection on a single call is aliased the same way.
- **Rows carry only the listed columns**, so a table you use a few columns of can be modeled with just those.
- **Without the option nothing changes**: `SELECT *`, and keys as the database spells them.

This covers spelling that differs by case. A key that differs from its column in any other way (`responseCode` for `response_code`) is not a valid column reference and fails in the database. So does a case difference on PostgreSQL, which compares quoted identifiers exactly.

## Database configuration

`createDatabase` is synchronous; the connection is established lazily on the first query.

```ts
const db = createDatabase({
  driver: 'pg', // 'pg' | 'mysql' | 'mssql'
  connectionString: process.env.DATABASE_URL!,
  pool: {
    max: 20,
    min: 2,
    idleTimeoutMillis: 30_000,
  },
});
```

### Pool config

`pool` is an optional, dialect-neutral subset of pool sizing knobs forwarded to the underlying driver:

| Field               | pg                  | mysql                                  | mssql                    |
| ------------------- | ------------------- | -------------------------------------- | ------------------------ |
| `max`               | `max`               | `connectionLimit`                      | `pool.max`               |
| `min`               | `min`               | _ignored — mysql2 has no minimum-idle_ | `pool.min`               |
| `idleTimeoutMillis` | `idleTimeoutMillis` | `idleTimeout`                          | `pool.idleTimeoutMillis` |

Anything outside this set should be configured by constructing the underlying driver directly — Altacore deliberately keeps this surface small.

## Transactions

`db.transaction` runs a function in one transaction, on one connection. It commits when the function's promise resolves, rolls back when it rejects, and passes the result or the error on.

```ts
const moved = await db.transaction(async () => {
  const [from] = await stock.select({ where: { warehouse: 'A', partNum } });
  if (!from || from.qty < qty) throw new Error('not enough stock'); // rolls back

  await stock.update({ where: { id: from.id }, set: { qty: from.qty - qty } });
  await transfers.insert({ partNum, qty, from: 'A', to: 'B' });
  return qty; // commits; db.transaction resolves to it
});
```

**The cores need no handle.** While the function is running, everything it does through `db` is part of the transaction: every core created from `db`, the helpers the function calls, hydration lookups, and `db.driver.query`. These are the cores you already have, created once at module level; nothing is passed along or rebuilt. Code running at the same time elsewhere, another request for instance, is not affected and goes on using the pool. (Altacore tracks which code is inside a transaction with Node's `AsyncLocalStorage`.)

The function receives a handle for raw SQL on the transaction's connection, for what the cores do not express:

```ts
await db.transaction(async (tx) => {
  await tx.query(
    'INSERT INTO stock_history (stock_id, qty) SELECT id, qty FROM stock WHERE warehouse = $1',
    ['A'],
  );
  await stock.update({ where: { warehouse: 'A' }, set: { qty: 0 } });
});
```

What to know:

- **Await everything the function starts.** A statement issued after the function has returned is rejected; it is not run outside the transaction. A missing `await` is the usual cause.
- **Statements run one at a time**, in the order they are issued, because a connection carries one at a time. `Promise.all` and `selectWithCount` are safe inside a transaction, but nothing in it runs in parallel.
- **A transaction started inside another joins it.** There is then one transaction, committed or rolled back as a whole when the outermost function finishes, so a function that opens its own transaction can be called alone or as a step of a larger one. If the inner function fails, the whole transaction rolls back, even when the outer function catches the error: `db.transaction` then rejects with an error whose `cause` is the inner failure. There are no savepoints.
- **Keep it short.** A transaction holds one pooled connection, and the locks it has taken, until it ends. Do the slow work (an HTTP call, a file upload) before or after.
- **Only `db` is covered.** A second `createDatabase` has its own pool and its own transactions, even when it points at the same server.
- **A failed statement follows the engine's own rule.** PostgreSQL refuses the rest of a transaction once a statement in it fails, and will not commit it: if the function catches that error and returns normally, `db.transaction` rejects, saying the transaction was rolled back. MySQL and SQL Server usually undo the failed statement alone and let the transaction go on.
- **Not supported yet:** choosing an isolation level. Each engine's default applies.

### Locking the rows you read

A transaction does not by itself stop two requests from reading the same row and each writing back a value computed from what it read: both read a `qty` of 10, both write 9, and one sale is lost. `lock` on a `select` holds the rows it reads until the transaction ends, so the second request waits for the first to finish and then reads the value the first one wrote.

```ts
await db.transaction(async () => {
  const [row] = await stock.select({ where: { id }, lock: 'update' });
  if (!row || row.qty < 1) throw new Error('out of stock');
  await stock.update({ where: { id }, set: { qty: row.qty - 1 } });
});
```

| `lock`     | Use it for                                                                                                                                                                     | PostgreSQL   | MySQL                | SQL Server                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ | -------------------- | -------------------------------- |
| `'update'` | Rows you are about to change. No other transaction can change them, or lock them for update itself, until yours ends.                                                          | `FOR UPDATE` | `FOR UPDATE`         | `WITH (UPDLOCK, ROWLOCK)`        |
| `'share'`  | Rows that must stay as they are while you write something that depends on them, such as a parent row while you insert its children. Others can still read and share-lock them. | `FOR SHARE`  | `LOCK IN SHARE MODE` | `WITH (REPEATABLEREAD, ROWLOCK)` |

A `select` without `lock` is not held up by either.

- **Only inside `db.transaction`.** Outside one, the lock would be released as soon as the statement ended, so the `select` throws instead of running.
- **One table.** `lock` cannot be combined with `join`, `aggregates` or `groupBy`: all three throw, and `join` is a compile error as well. Lock the rows with a select of their own, then read the related data in the same transaction. `hydrate` is allowed; its lookups are separate statements and take no lock.
- **Filter by a key or an indexed column.** A database locks what it reads to find the rows, not only what it returns. With no index to use, MySQL locks every row it scans, and SQL Server waits behind other transactions' locks on rows it only examines.
- **Lock rows in the same order everywhere** (pass `orderBy`). Otherwise two transactions can each hold a row the other wants, and the database ends one of them with a deadlock error.
- **A blocked transaction waits** for as long as the engine's lock timeout allows. There is no `NOWAIT` / `SKIP LOCKED` option yet; use `tx.query` for those.
- `selectWithCount` locks the rows of its select. Its count takes no lock.

## Raw queries (escape hatch)

If you need to drop down to raw SQL, the driver is exposed at `db.driver`:

```ts
const result = await db.driver.query<{ id: number; name: string }>(
  'SELECT id, name FROM users WHERE active = $1',
  [true],
);

console.log(result.rows); // { id, name }[]
console.log(result.rowCount); // number

await db.driver.close();
```

Inside [`db.transaction`](#transactions), `db.driver.query` runs on the transaction's connection like everything else. `db.driver.inTransaction()` tells you whether the calling code is inside one.

Placeholders are dialect-specific: `@p1` for MSSQL, `?` for MySQL, `$1` for PostgreSQL. The dialect helpers are also exposed at `db.driver.dialect`:

```ts
db.driver.dialect.placeholder(1); // '@p1' on mssql
db.driver.dialect.quoteIdentifier('users'); // '[users]' on mssql
```

## Development

```bash
npm install
npm run build       # tsup -> dist/ (esm + cjs + .d.ts)
npm test            # vitest
npm run typecheck   # tsc --noEmit
npm run lint        # eslint
npm run format      # prettier --write
```

## License

[Apache 2.0](LICENSE)

Copyright 2026 Jesse Brower. See [NOTICE](NOTICE) for attribution requirements.
