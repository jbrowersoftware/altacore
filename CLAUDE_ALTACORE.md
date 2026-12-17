# CLAUDE_ALTACORE.md — Altacore usage reference

Guidance for Claude Code when working in a project that **consumes the `altacore` npm package** (v0.2.x). This file is self-contained — everything needed to write correct Altacore code is here; do not read `node_modules/altacore`.

Altacore is a lightweight, functional, TypeScript-first ORM for **PostgreSQL (`pg`)**, **MySQL (`mysql2`)**, and **Microsoft SQL Server (`mssql`)**. One API across all three; drivers are optional peer dependencies (install only the one in use). Requires Node ≥ 20. Ships dual ESM/CJS with full `.d.ts` types. No classes, no decorators — factory functions and plain data only.

## Setup

```ts
import { createDatabase, createDbCore } from 'altacore';

const db = createDatabase({
  driver: 'pg', // 'pg' | 'mysql' | 'mssql'
  connectionString: process.env.DATABASE_URL!,
  pool: { max: 20, min: 2, idleTimeoutMillis: 30_000 }, // optional
});
```

- `createDatabase` is **synchronous**; the real driver module is dynamically imported and the connection established lazily on the first query. `await db.driver.close()` to shut down (idempotent).
- The returned `Database` is `{ driver, transaction }`. If a project wraps it (a hand-built `{ driver: {...} }`), keep `transaction` from the original: `{ ...db, driver: wrapped }`.
- `pool` is deliberately minimal: `max` / `min` / `idleTimeoutMillis` only, forwarded to the driver (`min` is ignored on mysql — mysql2 has no minimum-idle). Anything fancier: construct the underlying driver directly.

## Modeling row types

One plain TS type per table; bind it with `createDbCore<T>(db, 'table_name')`.

```ts
type User = {
  id: number; // DB-generated is fine — insert takes Partial<T>
  email: string;
  active: boolean;
  age: number;
  bio?: string; // nullable column → use `?:`, NOT `| null`
};
const users = createDbCore<User>(db, 'users');
```

**SQL `NULL` becomes `undefined` in every returned row** (shallow — nulls inside JSON column values are preserved). So model nullable columns with `?:`. Convention in this codebase: type reads strictly (`T`, not `Partial<T>`); the consumer marks `?:`/nullable where the schema warrants it.

**Keys must match the table's column names.** On MySQL and SQL Server identifiers match without regard to case, so a key that differs from its column only by case (`woNumber` for `wonumber`) compiles, filters and sorts correctly — and then reads back `undefined`, because `SELECT *` rows use the database's spelling. When the schema's spelling is not the keys' (a legacy or mixed-case schema), declare the keys:

```ts
const users = createDbCore<User>(db, 'users', {
  columns: { id: true, email: true, active: true, age: true, bio: true },
});
```

Every key of `T` must be listed (compile-enforced). The core then names each column, aliased to its key, in place of `SELECT *` / `RETURNING *` / `OUTPUT INSERTED.*`: `select`, `selectWithCount`, hydration lookups into the core, and pg/mssql `insert`/`update` all return rows under exactly those keys, and only those columns. A key that differs from its column by more than case is an invalid column reference and fails in the database.

`createDbCore` takes an optional second type parameter and third argument for [hydration](#hydration-fetching-fk-related-records): `createDbCore<User, UserHydration>(db, 'users', { hydration: {...} })`. `columns` and `hydration` go in the same options object.

## `DbCore<T, H = {}>` surface

```ts
{
  readonly tableName: string;
  select(options?): Promise<T[]>;                       // overloads narrow — see below
  selectWithCount(options?): Promise<{ rows; total }>;  // select + count in parallel
  count(options?): Promise<number>;
  insert(values: Partial<T>): Promise<T>;
  update({ where, set: Partial<T> }): Promise<T[]>;
  delete({ where }): Promise<number>;                   // affected row count
}
```

### Per-driver return-shape differences (important)

| Call     | pg                                                                        | mssql                        | mysql                                                                                             |
| -------- | ------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `insert` | full DB row via `RETURNING *` (defaults/autogen/trigger values reflected) | same via `OUTPUT INSERTED.*` | **echoes your input** — unsupplied fields are absent; `select` afterward if you need the full row |
| `update` | post-update rows `T[]`                                                    | same                         | **always `[]`** — query separately if you need rows back                                          |
| `delete` | affected count                                                            | affected count               | affected count                                                                                    |

`count()` always returns a `number` (pg's bigint string is coerced). Numeric aggregate outputs (`count`/`sum`/`avg`) are likewise coerced to `number`.

### Safety guards (throw at runtime)

- `update` / `delete` with an empty `where` (`{}`) throws — no accidental full-table writes.
- `update` / `delete` with an `undefined` value anywhere in `where` throws (including inside `and`/`or` branches and `exists` sub-filters). `select` / `count` skip `undefined` values instead, so read filters can be built conditionally. Omit the key to drop a condition; use `null` for `IS NULL`.
- `insert` requires at least one defined column.
- Every join used with `select()` must supply `select.columns` (exception: aggregate-feeder joins, below).
- `select` with `lock` throws outside `db.transaction`, and when combined with `join`, `aggregates` or `groupBy`.

## `select` options

```ts
users.select({
  where?: Where<T>,
  columns?: ['id', 'email'],        // narrows return to Pick<T, K>[]; omit = SELECT *; empty array rejected
  orderBy?: OrderBy | OrderBy[],    // { col, direction? } — direction defaults 'asc'
  limit?: number,
  offset?: number,
  join?: JoinSpec | JoinSpec[],
  groupBy?: Expr | Expr[],
  aggregates?: Aggregate[],
  keyset?: Keyset,                  // mutually exclusive with limit/offset
  hydrate?: ['org', ...],           // keys of H — see Hydration section
  lock?: 'update' | 'share',        // row locks held to the end of the transaction — see Transactions
});
```

Return types are fully inferred — column projection, join nesting, and aggregate keys all show up in the row type without `as const`.

## Where clauses

Each field takes a bare value (equality) or an operator object. Fields AND together; operators on one field AND together.

```ts
where: {
  active: true,                       // "active" = $1
  age: { gt: 18, lte: 65 },
  email: { like: '%@example.com' },   // like: string columns only (typed away otherwise)
  bio: null,                          // IS NULL  (also: { eq: null } / { ne: null } → IS NOT NULL)
  status: { in: ['a', 'b'] },         // empty in-array → always-false (1=0); empty nin → always-true
}
```

Operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `like`. There is **no `not`** operator yet.

**Reserved top-level keys** in `where`: `and`, `or`, `exists`, `notExists`, `search`. Columns literally named these can't use the property syntax — wrap them in a group.

### Search (one term, several columns)

For a search box, use `search` instead of hand-building `or` + `like`:

```ts
where: {
  active: true,
  search: {
    term: req.query.search,                 // blank / undefined → no condition
    strings: ['firstName', 'lastName', 'street'],
    numbers: ['customerNumber'],            // typed: only number columns allowed here
    match: 'words',                         // 'contains' (default) | 'prefix' | 'exact' | 'words'
  },
}
```

| `match`    | Row matches when…                                       | Needs to be fast                               |
| ---------- | ------------------------------------------------------- | ---------------------------------------------- |
| `contains` | term anywhere in a column (`LIKE '%term%'`)             | nothing helps — scans; fine on a narrowed list |
| `prefix`   | column starts with term (`LIKE 'term%'`, int ranges)    | ordinary index per searched column             |
| `exact`    | column equals term                                      | ordinary index per searched column             |
| `words`    | every word of the term begins a word in a string column | a **full-text index** over `strings`           |

- Pick `words` for a search box over a large, un-narrowed table; pick `contains` only when another condition already narrows the rows. `words` matches word prefixes, not fragments (`'smi'` finds Smith, `'mit'` does not).
- `words` throws a database error on MSSQL/MySQL if the table has no full-text index over those columns (MySQL: over exactly those columns). Adding one is a schema script, not something Altacore does.
- Wildcards in the term are escaped for you; matching ignores case; never pre-wrap the term in `%`.
- `numbers` under `prefix`/`words` match integers whose digits start with the term, as seekable ranges (32-bit range); `words` consults them only when the whole term is a number.
- A term that can't match any listed column yields a never-true clause. `update`/`delete` throw on a search with no term.
- Composes inside `and`/`or` and inside an `exists` sub-filter (to search a related table).

### Grouping

```ts
where: {
  active: true,
  or: [
    { email: { like: '%@example.com' } },
    { and: [{ age: { gt: 65 } }, { bio: { ne: null } }] },
  ],
}
```

Groups nest arbitrarily. Empty groups/branches (`or: []`) are silently skipped — safe to build conditionally.

### EXISTS / NOT EXISTS (cross-table filtering without a join)

```ts
where: {
  active: true,
  exists: {                       // or notExists; single spec or array
    table: orders,                // a DbCore<S>
    on: ['id', 'userId'],         // [outerCol, subCol]; array of pairs for multi-column
    where: { status: 'paid' },    // scoped to the subquery table
  },
}
// … AND EXISTS (SELECT 1 FROM "orders" AS "_ex0" WHERE "_ex0"."userId" = "users"."id" AND …)
```

This is the correct way to filter outer rows by a related table — **outer `where` cannot reference joined columns.**

## Joins

```ts
const out = await users.select({
  columns: ['id', 'email'],
  join: {
    table: orders,               // DbCore<R> for the joined table
    type: 'left',                // 'inner' (default) | 'left' | 'right' | 'full'
    alias: 'o',                  // nested key on each result row
    on: ['id', 'userId'],        // [outerCol, joinedCol]; array of pairs → multi-column ON (AND-ed)
    select: {
      columns: ['id', 'total'],  // REQUIRED for select() joins (projects the joined row)
      where: { status: 'paid' }, // ⚠ AND-ed into the ON clause — NOT the outer WHERE
      join: { ... },             // nested joins recurse here
    },
  },
});
// out: Array<{ id: number; email: string; o: { id: number; total: number } | undefined }>
```

Key semantics:

- **Result rows nest by alias**: each join contributes `{ [alias]: projectedRow }`. LEFT/FULL with no match → that slot is `undefined` (type includes `| undefined`).
- **`select.where` lands in the ON clause, not outer WHERE.** This is deliberate: putting it in WHERE would silently turn a LEFT join into an INNER one (NULL comparisons drop unmatched outer rows). If you actually want "only outer rows with a matching-and-filtered joined row," use `type: 'inner'`.
- `join` accepts an array for multiple parallel joins off the outer table; nest via `select.join` for chains.
- `count({ join })` accepts the same shape, ignores projections (columns may be omitted there), and **counts join-result rows** — a user with 3 matching orders contributes 3.
- Don't join on tables whose column names contain a literal `.` — the result mapper splits on dots to nest.
- **1:N joins duplicate outer rows** in the result (one result row per joined match; the alias slot holds a single row, never an array). Array-shaped joined data is not modeled. Collapse 1:N with `groupBy` + aggregates instead.

### Pagination + join

`limit`/`offset` with `join` subquery-wraps the outer table, so the page counts **outer rows**, not join-expanded rows ("first 10 users with their orders", not "first 10 user-order pairs"). With 1:N joins, `result.length` may still exceed `limit`. Caveat: alias-qualified `orderBy` entries can't influence which outer rows land on the page (the alias doesn't exist inside the pagination subquery) — if the page selection must be ordered by a joined column, use keyset pagination.

## Hydration (fetching FK-related records)

Fetches **single related records reached through an FK on this table** (many-to-one / one-to-one) without a join. One-to-many ("lists") is deliberately not modeled — fetch child rows with their own select on the child table, or collapse with `groupBy` + aggregates.

```ts
type Org = { id: number; name: string };
type User = { id: number; email: string; orgId: number; managerId?: number };
type UserHydration = { org: Org; manager?: User }; // key optional ⟺ FK nullable

const orgs = createDbCore<Org>(db, 'orgs');
const users: DbCore<User, UserHydration> = createDbCore<User, UserHydration>(
  db,
  'users',
  {
    hydration: {
      org: { table: orgs, on: ['orgId', 'id'] }, // on: [fkCol, targetCol]
      manager: { table: () => users, on: ['managerId', 'id'] }, // thunk for self/circular refs
    },
  },
);

const out = await users.select({ hydrate: ['org'] });
// out: Array<User & { org: Org }> — only requested keys land on the row
out[0]?.manager; // type error — not hydrated on this call
```

Semantics:

- One batched lookup per requested key (`SELECT * FROM orgs WHERE id IN (<distinct FK values>)`) **after** the main query; matches are grafted onto rows. No join → no row duplication; composes unchanged with `limit`/`offset`, `keyset`, `join`, `columns`, and `selectWithCount` (hydrates `rows`, `total` unaffected).
- Hydrated slots hold the **full related row**. NULL FK or unmatched FK → key absent; declare the key `?:` in `H` for that case.
- Rows sharing an FK value share the **same related object** — don't mutate it per-row.
- Every key declared in `H` must be wired in the `hydration` spec (compile-enforced when the spec is passed).
- Throws before any SQL: `hydrate` key with no configured relation; `columns` projection that drops the relation's FK column. Also throws if a hydration key collides with an existing row property (column or join alias).

## Column references / expressions

`orderBy`, `groupBy`, keyset keys, and aggregate args take references, not bare names:

- `{ col: 'age' }` — outer-table column
- `{ alias: 'o', col: 'total' }` — joined column, type-checked against the call's joins; may target **any** joined column, even unprojected ones
- `{ coalesce: [ref, fallback] }` — portable `COALESCE(col, fallback)` for nullable columns, usable anywhere a ref is
- `{ case: [{ when, then }, …], else? }` — `CASE WHEN … THEN n … ELSE n END`: a number per row from the first `when` it meets, usable anywhere a ref is

```ts
orderBy: [
  { alias: 'o', col: 'total', direction: 'desc' },
  { coalesce: [{ col: 'bio' }, ''] }, // direction defaults 'asc'
];
```

### `case` (order by a rank, conditional aggregates)

There is no raw-SQL `orderBy`. To order by something a column does not hold, rank the rows with `case` and sort by the rank:

```ts
// Search results, closest first: name starts with the term, then name
// contains it, then rows that matched on another column.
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
];

// Count only the rows meeting a condition
aggregates: [
  {
    fn: 'sum',
    arg: { case: [{ when: { status: 'overdue' }, then: 1 }], else: 0 },
    as: 'overdue',
  },
];
```

- `when` is a `Where<T>` over the **outer table** (operators, `and`/`or`, `exists`, `search`); it cannot test a joined column.
- `then` / `else` are **numbers** (inlined as SQL literals, never strings or column refs).
- Pass `else` when ordering: without it unmatched rows get `NULL`, which sorts last on pg and first on mysql/mssql.
- A `when` with nothing to test (blank search term, `undefined` value) is true for every row, as in `where`. A `case` left with no condition on a column is dropped from `orderBy`/`groupBy`, so the same call works with an empty search box.
- With `join` + `limit`/`offset`, a `case` entry does take part in choosing the page (it reads only the outer table).
- MSSQL: `exists` inside a `when` works in `orderBy` only (no subqueries in `GROUP BY` or aggregate args); don't put `match: 'words'` in a `when`.

MSSQL note: `limit`/`offset` without `orderBy` gets a synthetic `ORDER BY (SELECT NULL)` — pagination order is then engine-chosen. Supply an explicit `orderBy` for stable pages.

## Grouping and aggregates

```ts
const byStatus = await users.select({
  columns: ['status'],
  groupBy: { col: 'status' },
  aggregates: [{ fn: 'count', arg: '*', as: 'n' }],
});
// rows: Array<{ status: string; n: number }>
```

Aggregates (each `as` becomes a typed result key):

- `{ fn: 'count', arg: '*' | ref, distinct?: true, as }` → `number`
- `{ fn: 'sum' | 'avg', arg: ref, as }` → `number`
- `{ fn: 'min' | 'max', arg: ref, as }` → the column's type (plain outer-column arg; `number` over a `case`; `unknown` otherwise)
- `{ fn: 'stringAgg', arg: ref, separator: ', ', as }` → `string` (STRING_AGG on pg/mssql, GROUP_CONCAT on mysql)

An **aggregate-feeder join** may omit `select.columns` entirely — it projects nothing, needs no `GROUP BY` entry, contributes no nested key, and exists only so aggregates/refs can address it:

```ts
const usersWithRoles = await users.select({
  columns: ['id', 'email'],
  join: { table: roles, type: 'left', alias: 'r', on: ['id', 'userId'] }, // no select.columns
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

Not yet supported: ordered / DISTINCT string aggregation; `count()` of grouped rows (it's always a scalar `COUNT(*)`).

## Keyset (cursor) pagination

Preferred for deep or "load more" pagination. Mutually exclusive with `limit`/`offset` (carries its own `limit`). The same `keys` drive both the seek predicate and `ORDER BY`, so they can't disagree; the predicate is expanded lexicographic form, portable to all three dialects.

```ts
const page = await users.select({
  columns: ['id', 'email', 'age'],
  keyset: {
    keys: [
      { expr: { col: 'age' }, direction: 'asc' },
      { expr: { col: 'id' }, direction: 'asc' }, // always include a unique tiebreaker
    ],
    after: [lastRow.age, lastRow.id], // one cursor value per key; start-of-sequence values for page 1
    limit: 25,
  },
});
```

Keys may span joined aliases (`{ alias, col }`) and use `coalesce` for nullable columns. Unlike offset pagination over joins, keyset pages the **joined result set directly** (flat emission) — it's the right tool when the cursor's primary sort is a joined column.

## Paginated select + total

```ts
const { rows, total } = await users.selectWithCount({
  where: { active: true },
  orderBy: { col: 'id' },
  limit: 25,
  offset: page * 25,
});
```

Runs `select` and `count` in parallel over the same `where` + `join`, with `limit`/`offset` dropped from the count. Overloads mirror `select` exactly (projection narrows `rows`, joins nest). With 1:N joins, `total` counts join-result rows, not distinct outer rows.

## Transactions

```ts
const moved = await db.transaction(async (tx) => {
  const [from] = await stock.select({ where: { warehouse: 'A', partNum } });
  if (!from || from.qty < qty) throw new Error('not enough stock'); // → ROLLBACK, error rethrown
  await stock.update({ where: { id: from.id }, set: { qty: from.qty - qty } });
  await transfers.insert({ partNum, qty, from: 'A', to: 'B' });
  await tx.query('SELECT 1'); // raw SQL on the transaction's connection (params optional)
  return qty; // → COMMIT; db.transaction resolves to it
});
```

- **Use the existing module-level cores as they are.** Everything done through `db` while the callback runs is in the transaction automatically (cores, helpers it calls, hydration, `db.driver.query`), via `AsyncLocalStorage`. Do **not** pass `tx` into helpers or re-create cores; there is no `core.withTransaction`. Other requests are unaffected.
- Commit = the callback's promise resolves; rollback = it rejects or throws. There is no manual `commit()` / `rollback()`: throw to roll back.
- **`await` everything started in the callback.** A statement issued after it returns is rejected ("transaction that has already ended"), never silently run on the pool. No fire-and-forget queries, timers or background jobs inside it.
- Statements on a transaction run one at a time in issue order; `Promise.all` / `selectWithCount` are safe but not parallel.
- Nested `db.transaction` **joins** the outer one (one transaction, no savepoints). If the inner callback fails, the whole transaction rolls back even if the outer catches the error (the outer call rejects, with the inner error as `cause`).
- Only the `db` whose `transaction` was called is covered; a second `createDatabase` is separate.
- pg: after any failed statement the transaction cannot continue or commit; catching the error and returning still rejects. mysql/mssql usually undo only the failed statement.
- Keep transactions short (no HTTP calls inside): each holds a pooled connection and its locks.
- Not available: isolation level option, savepoints.

### Locking reads (`lock`)

Read a row, then write a value computed from it → lock it on the read, or two concurrent requests both read the old value and one write is lost:

```ts
await db.transaction(async () => {
  const [row] = await stock.select({ where: { id }, lock: 'update' });
  if (!row || row.qty < 1) throw new Error('out of stock');
  await stock.update({ where: { id }, set: { qty: row.qty - 1 } });
});
```

- `lock: 'update'` — rows about to be changed; other transactions cannot change them or lock them for update until this one ends (`FOR UPDATE` on pg/mysql, `WITH (UPDLOCK, ROWLOCK)` on mssql).
- `lock: 'share'` — rows that must not change while dependent rows are written (parent while inserting children); others can still read and share-lock them (`FOR SHARE` pg, `LOCK IN SHARE MODE` mysql, `WITH (REPEATABLEREAD, ROWLOCK)` mssql).
- **Do not write raw `… FOR UPDATE` through `tx.query` for a single-table read; use the option.** It emits the right SQL per engine.
- Only inside `db.transaction` — outside one the `select` throws.
- Single table only: not with `join` (compile error + throws), `aggregates` or `groupBy` (throw). Lock with a select of its own, then read related data in the same transaction. `hydrate` is allowed (its lookups are not locked). Works with `where`, `columns`, `orderBy`, `limit`/`offset`, `keyset`.
- Filter by a key or an indexed column (an unindexed `where` locks or waits on far more rows than it returns), and pass `orderBy` when locking several rows so every transaction locks them in the same order (avoids deadlocks).
- No `NOWAIT` / `SKIP LOCKED` option — `tx.query` for those.
- `db.driver.inTransaction()` → `boolean`: whether the calling code is inside `db.transaction`.

## Raw SQL escape hatch

```ts
const result = await db.driver.query<{ id: number }>(
  'SELECT id FROM users WHERE active = $1', // placeholders: $1 pg, ? mysql, @p1 mssql
  [true],
);
// result: { rows: R[]; rowCount: number }  — rowCount is affected rows for writes
db.driver.dialect.quoteIdentifier('users'); // "users" / `users` / [users]
db.driver.dialect.placeholder(1); // '$1' / '?' / '@p1'
```

`db.driver.query` also applies the null→undefined row normalization, and inside `db.transaction` it runs on the transaction's connection.

## Public exports

Values: `createDatabase`, `createDbCore`, `VERSION`.
Types: `Database`, `DatabaseConfig`, `DatabaseDriver`, `PoolConfig`, `Transaction`, `DbCore`, `CreateDbCoreOptions`, `HydrationRelation`, `HydrationSpec`, `TableColumns`, `SelectOptions`, `CountOptions`, `UpdateOptions`, `DeleteOptions`, `Where`, `WhereCondition`, `WhereOperators`, `ExistsSpec`, `SearchSpec`, `SearchMatch`, `ColRef`, `Expr`, `CaseExpr`, `CaseBranch`, `OrderBy`, `Keyset`, `KeysetKey`, `LockMode`, `Aggregate`, `JoinType`, `OnPair`, `OnSpec`, `JoinSelect`, `JoinSpec`, `AnyJoin`, `SelectFn`, `SelectWithCountFn`, `Driver`, `DriverFactory`, `QueryResult`.

Anything not in that list is internal and may change without a major bump. Do not mock `DbCore<T>` by hand-rolling partial objects — the shape includes `tableName` and `selectWithCount`; prefer building through `createDbCore` or typing mocks against `DbCore<T>` so additions surface as type errors.

## Quick gotcha checklist

1. Nullable columns → `?:` in the row type; returned rows use `undefined`, never `null`.
2. mysql: `insert` echoes input (missing fields absent), `update` returns `[]`.
3. Join `select.where` filters the **ON clause** — it does not remove outer rows on LEFT/FULL joins; use `type: 'inner'` or `exists` for that.
4. Outer `where` can't reference joined columns — use `exists`/`notExists`.
5. Every `select()` join needs `select.columns`, except aggregate-feeder joins.
6. `keyset` and `limit`/`offset` are mutually exclusive.
7. `count()` over a join counts join-expanded rows; so does `selectWithCount`'s `total`.
8. 1:N joined data is never array-shaped — rows duplicate; collapse with `groupBy` + aggregates.
9. `and`/`or`/`exists`/`notExists`/`search` are reserved `where` keys.
10. On MSSQL, always pass `orderBy` when paginating if you need stable pages.
11. `hydrate` is for single FK-related records only — never lists; the FK column must survive a `columns` projection.
12. Hydration keys must not share a name with a column or join alias on the same call — that throws.
13. `update` / `delete` throw on an `undefined` value in `where`; `select` / `count` skip it. Check a key is defined before writing by it.
14. MySQL / MSSQL: a row key that differs from its column by case reads back `undefined` unless the core declares `columns`.
15. Search boxes go through `where.search`; `match: 'contains'` scans the table, `'words'` needs a full-text index.
16. Ordering by a rank (or any non-column order) is a `case` expression in `orderBy`, not raw SQL; give it an `else`.
17. Multi-statement writes that must succeed or fail together go in `db.transaction(async () => { … })`, using the normal cores; await every query inside it.
18. Read-then-write of the same row inside a transaction → `select({ …, lock: 'update' })` on the read. `lock` works only inside `db.transaction` and only on a single-table select.
