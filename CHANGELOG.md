# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-17

### Added

- **`columns` option on `createDbCore`** — declare the row type's keys so the core names every column it reads, each aliased to its key, in place of `SELECT *` / `RETURNING *` / `OUTPUT INSERTED.*`. This fixes rows reading back `undefined` on MySQL and SQL Server when a key differs from its column by case (`woNumber` for a column declared `wonumber`): those engines accept the key in `where` and `orderBy`, but a `SELECT *` row carries the column's own spelling. Usage: `createDbCore<T>(db, table, { columns: { id: true, woNumber: true } })`; every key of `T` is required at compile time. It applies to `select`, `selectWithCount`, hydration lookups into the core, and the rows returned by `insert` / `update` on pg and mssql. Opt-in: a core without it is unchanged.
- New public type export: `TableColumns`.
- **`search` condition in `where`** — one term matched against several columns, for search boxes: `where: { search: { term, strings, numbers, match } }`. `match` is `contains` (default, `LIKE '%term%'`), `prefix` (`LIKE 'term%'`, and seekable integer ranges on number columns), `exact`, or `words`, which uses the engine's full-text index (`CONTAINS` on SQL Server, `MATCH … AGAINST` on MySQL, `to_tsvector @@ to_tsquery` on PostgreSQL) so a multi-column search stays fast on a large table. Wildcards in the term are escaped per dialect, matching ignores case, a blank term adds no condition, and `strings` / `numbers` are typed to columns of that kind. It composes inside `and` / `or` and `exists` sub-filters. `words` needs a full-text index you create; see the README for the DDL per engine.
- New public type exports: `SearchSpec`, `SearchMatch`.
- **`case` expression** — order by something other than a column. `{ case: [{ when, then }, …], else }` renders `CASE WHEN … THEN n … ELSE n END`: each `when` is a `where` over the outer table (operators, `and` / `or`, `exists`, `search`), and `then` / `else` are numbers. It is accepted wherever an `Expr` is: in `orderBy` it ranks rows (search results with the closest matches first), and as an aggregate arg it counts or sums only the rows meeting a condition (`SUM(CASE WHEN … THEN 1 ELSE 0 END)`); it also works in `groupBy` and keyset keys.
  - `then` / `else` are written into the SQL as numeric literals, not bound, so every engine types the result as a number (PostgreSQL would type an all-parameter `CASE` as text). Anything but a finite number throws.
  - A `when` with nothing to test (a blank search term, an `undefined` value) is true for every row, as in `where`. A `case` left with no condition on a column is omitted from `ORDER BY` and `GROUP BY`, where SQL Server rejects an expression that names no column; a ranked search therefore runs unchanged with an empty search box.
  - With `join` and `limit` / `offset`, the pagination subquery computes the expression once into a column of its own (`_altacore_ord0`, …) and the outer query sorts by that column. The column is removed from the returned rows.
  - `min` / `max` over a `case` are typed `number` and coerced like `count` / `sum` / `avg`.
- New public type exports: `CaseExpr`, `CaseBranch`.
- **Transactions** — `db.transaction(async (tx) => { … })` runs a function in one transaction on one connection: committed when its promise resolves, rolled back when it rejects, with the result or the error passed on.
  - Cores need no handle. While the function runs, everything done through that database is part of the transaction: every core created from it, the helpers the function calls, hydration lookups and `db.driver.query`. Concurrent work elsewhere keeps using the pool. This uses Node's `AsyncLocalStorage`, and it holds for a `Database` that wraps another's driver, since the statements still reach the original.
  - `tx.query(sql, params?)` runs raw SQL on the transaction's connection.
  - Statements run one at a time in the order issued, so `Promise.all` and `selectWithCount` are safe inside a transaction.
  - A statement issued after the function has returned is rejected instead of running outside the transaction.
  - A transaction started inside another joins it (no savepoints). If the inner one fails, the whole transaction rolls back even when the outer function catches the error; the outer call rejects with the inner failure as `cause`.
  - On PostgreSQL, a `COMMIT` that the server answers with `ROLLBACK` (a statement in the transaction had failed) rejects instead of resolving as if it had committed.
  - Not included: isolation levels, savepoints.
- New public type export: `Transaction`.
- **`lock` option on `select`** — a locking read: `select({ where, lock: 'update' })` holds the rows it reads until the transaction ends, so a value read and then written back cannot be changed in between by another request. `'update'` is for rows about to be changed (`FOR UPDATE` on PostgreSQL and MySQL, `WITH (UPDLOCK, ROWLOCK)` on SQL Server); `'share'` is for rows that must stay as they are while dependent rows are written (`FOR SHARE`, `LOCK IN SHARE MODE`, `WITH (REPEATABLEREAD, ROWLOCK)`).
  - Only inside `db.transaction`. Outside one the lock would be released as soon as the statement ended, so the `select` throws before sending anything.
  - Single-table selects only. With `join`, `aggregates` or `groupBy` it throws, and `lock` beside `join` is also a compile error. It works with `where`, `columns`, `orderBy`, `limit` / `offset`, `keyset`, `hydrate` and `selectWithCount` (the rows are locked; the count and the hydration lookups are not).
  - No wait options (`NOWAIT`, `SKIP LOCKED`).
- **`db.driver.inTransaction()`** — whether the calling code is inside `db.transaction` on that database.
- New public type export: `LockMode`.

### Fixed

- **The ES-module build works in a pure ES-module process.** The drivers loaded their database package with `require()`, which the ESM bundle replaced with a shim that throws `Dynamic require of "mssql" is not supported` unless a global `require` exists. In a `"type": "module"` project every driver failed on its first query; the workaround was to install one (`globalThis.require ??= createRequire(import.meta.url)`), which can now be removed. Both builds load the package with `import()`. Installing a single driver still works.
- **`exists` / `notExists` inside an `update` or `delete` `where` now correlates to the row being written.** The outer column was emitted unqualified (`"_ex0"."userId" = "id"`), so when the subquery's table had a column of the same name it bound to that one instead and the subquery no longer depended on the outer row — the write then matched every row or none. The column is now qualified with the table name, as `select` and `count` already did.

### Changed

- **`update` and `delete` throw when `where` holds an `undefined` value**, at any depth (including `and` / `or` branches and `exists` sub-filters). The condition used to be dropped, so `where: { orderId: 7, lineNo: undefined }` wrote every line of order 7. `select` and `count` are unchanged and still skip `undefined` values. Code that relied on a write ignoring an `undefined` condition must leave the key out instead.
- **`DriverFactory` returns `Promise<Driver>`** (was `Driver`), because a factory now awaits the import of its package. Type-only; no public function accepts a `DriverFactory`.
- **`search` is now a reserved key in `where`**, alongside `and`, `or`, `exists` and `notExists`. A column literally named `search` can no longer be filtered through the property syntax.
- **`Database` has a second member, `transaction`.** `createDatabase` supplies it, so most code is unaffected. An object typed `Database` and assembled by hand (for example `{ driver: { ...db.driver, query: wrapped } }`) no longer type-checks until it carries the original's: `{ ...db, driver: { … } }`. `createDbCore` now accepts anything with a `driver`, so a test double that supplies only that still works when it is not annotated as `Database`.
- **`Expr` has a third member, `CaseExpr`** (and with it `OrderBy`, keyset keys and aggregate args). Code that only builds these values is unaffected; code that narrows an `Expr` by hand must handle the new member.
- **`SqlDialect` gains five required members**: `likeOperator`, `likeExtraWildcards`, `castToText` and `fullText`, used by `search`, and `rowLock`, used by `lock`. The three built-in dialects are unaffected; a hand-built `SqlDialect` must add them.
- **`Driver` gains an optional member, `inTransaction`.** A hand-built `Driver` still type-checks without it; a core over such a driver cannot tell whether it is in a transaction and runs a `lock` select as asked.
- **`selectWithCount` sends nothing when its select is refused.** The select's checks (an unknown `hydrate` key, an invalid option, a `lock` outside a transaction) now run before either query is issued. The count used to be sent anyway and its result discarded.

## [0.2.1] - 2026-08-17

### Fixed

- **Single-driver installation now works.** Users can install only the driver they need (e.g., `npm install altacore mssql`) without requiring the other optional drivers (`pg`, `mysql2`) to be installed. Driver packages are now lazy-loaded when a driver is instantiated, not at bundle top-level.

## [0.2.0] - 2026-07-29

### Breaking changes

- **`DbCore`, `SelectFn`, and `SelectWithCountFn` gained a second type parameter `H` (the hydration map), and every `select`/`selectWithCount` overload gained an `HK` type parameter capturing the requested hydrate keys.** All parameters default (`H = {}`, `HK = never`), so every existing call pattern, `DbCore<T>` annotation, and return type is unchanged. Only impact: code that assigns a custom implementation to a variable typed `SelectFn<T>` / `SelectWithCountFn<T>` without handling the widened generics may fail to type-check (same caveat as 0.0.3 / 0.1.0).

### Added

- **Hydration** — fetch single related records reached through an FK (many-to-one / one-to-one) without a join. `createDbCore<T, H>(db, table, { hydration })` declares the relations: `H` maps each hydration key to its related row type; the runtime spec supplies `{ table, on: [fkCol, targetCol] }` per key (`on` uses the same [outer, target] ordering as join/exists pairs). `select({ hydrate: ['org'] })` then issues one batched lookup per requested key (`WHERE target IN (<distinct FK values>)`) after the main query and grafts each match onto its row. Each requested key adds its declared type to the result rows (`Pick<H, K>`, preserving declared optionality).
  - No join, no row explosion: composes unchanged with `limit`/`offset`, keyset pagination, joins, projections, and `selectWithCount` (which hydrates `rows`; `total` is unaffected).
  - `table` accepts a `DbCore` or a thunk (`() => core`) so self-referential and mutually-referential tables can be wired regardless of declaration order.
  - Rows with a `NULL` FK or an unmatched FK leave the key absent — declare the key optional in `H` for nullable FKs. Rows sharing an FK value share the same related object.
  - Fail-fast validation before any SQL: an unconfigured `hydrate` key, or a `columns` projection that drops the FK column, throws a clear `TypeError`. A hydration key colliding with an existing row property (column or join alias) also throws instead of clobbering.
  - One-to-many ("lists") is deliberately not modeled — fetch child rows with their own select on the child table, or collapse them with `groupBy` + aggregates.
- New public type exports: `HydrationRelation`, `HydrationSpec`, `CreateDbCoreOptions`.

## [0.1.1] - 2026-06-02

### Fixed

- **Offset pagination over a join no longer emits an unbound joined-alias reference in the inner pagination subquery's `ORDER BY`.** When `select({ join, limit/offset, orderBy })` ordered by a joined column (`{ alias, col }`, or a `COALESCE` over one), that ref was passed verbatim into the outer-table-only subquery, producing e.g. `ORDER BY "l"."CustomerNumber"` where the alias was unbound — SQL Server raised "the multi-part identifier could not be bound." Alias-qualified `orderBy` entries are now dropped from the inner subquery (they still apply on the outer wrapper, where the join exists); MSSQL falls back to its synthetic `ORDER BY (SELECT NULL)` when no outer-column key remains. For pagination whose primary sort is a joined column, use keyset pagination.

## [0.1.0] - 2026-06-02

### Breaking changes

- **`SelectFn<T>` / `SelectWithCountFn<T>` overloads gained a generic alias-map (`M`) and an aggregates type parameter (`A`).** Every existing call pattern resolves to the same overload and return type. Only impact: code that declares a variable typed as `SelectFn<T>` / `SelectWithCountFn<T>` and assigns a function not handling the widened generics may fail to type-check.
- **`SqlDialect` gains a required `stringAgg(expr, separator)` method.** Consumers who construct a custom `SqlDialect` (the three built-in dialects are unaffected) must add it.

### Added

- **Qualified column references in `orderBy` and `groupBy`.** A ref is either `{ col }` (outer table) or `{ alias, col }` (any joined alias on the same call). The alias map is derived from the call's joins, so refs are type-checked against the real joined tables — and may target any column of a joined table, even one that isn't projected.
- **`groupBy`** option — one expression or an array; refs may span the outer table and joined aliases.
- **Keyset / cursor pagination** via `keyset: { keys, after, limit? }`. Emits the expanded lexicographic seek predicate (`(k0 > ?) OR (k0 = ? AND k1 > ?) …`, portable across all three dialects — no row-value comparison) and a matching `ORDER BY` from the same keys. Keys may span the outer table and joined aliases and use `COALESCE` for nullable columns. Pages the joined result set directly (flat emission); mutually exclusive with `limit`/`offset`.
- **`COALESCE` expression** (`{ coalesce: [ref, fallback] }`) usable anywhere an `Expr` is accepted (orderBy, groupBy, keyset keys, aggregate args) — portable nullable-column ordering/cursoring.
- **Aggregate output columns** via `aggregates: Aggregate[]`: `count` (with `'*'` or a column, optional `distinct`), `sum`/`avg`/`min`/`max`, and `stringAgg` (STRING_AGG on pg/mssql, GROUP_CONCAT on mysql). Each `as` becomes a typed result-row key (count/sum/avg → `number`, stringAgg → `string`, min/max → the column type for a plain outer-column arg). Numeric outputs are coerced from pg's bigint/numeric strings, mirroring `count()`.
- **`EXISTS` / `NOT EXISTS`** correlated subqueries in `where` via the reserved `exists` / `notExists` keys: `{ table, on, where? }`. `on` correlates outer column(s) with the subquery's; `where` adds alias-scoped sub-filters. Each subquery gets a unique `_exN` alias; nested EXISTS are supported.
- A join used purely to feed an aggregate (e.g. STRING_AGG over a joined column) may omit `select.columns` — it then projects nothing and need not appear in `GROUP BY`. Its alias contributes no result-row key.
- New public type exports: `ColRef`, `Expr`, `Keyset`, `KeysetKey`, `Aggregate`, `ExistsSpec`.

### Known limitations

- Ordered / `DISTINCT` string aggregation is not yet modeled (plain `STRING_AGG(expr, sep)` / `GROUP_CONCAT(expr SEPARATOR sep)` only).
- `count()` returns a scalar `COUNT(*)`; it does not count grouped rows. Use a wrapping query if you need group counts.

## [0.0.3] - 2026-05-13

### Breaking changes

- **`DbCore<T>` shape adds two required fields: `readonly tableName: string` and `selectWithCount: SelectWithCountFn<T>`.** Consumers who construct or mock `DbCore<T>` objects manually (test doubles, alternative implementations) must add both. Code that obtains `DbCore<T>` via `createDbCore()` is unaffected — the factory populates them automatically.
- **`SelectFn<T>` overload set expanded from 2 to 4** (added single-join and array-join overloads ahead of the existing column-projection and bare overloads). Every existing call pattern still resolves to the same overload and the same return type. Only impact: code that declares a variable typed as `SelectFn<T>` and assigns a function not handling the new overloads will fail to type-check.

### Added

- Typed `join` option on `select()` and `count()`. A `JoinSpec` carries `table`, `type` (`'inner'` (default) | `'left'` | `'right'` | `'full'`), `alias`, `on` (single tuple or array of tuples for multi-column ON), and a nested `select` describing the joined-table projection, filters, and further nested joins. `join` accepts either one `JoinSpec` or an array.
- Result rows are nested by alias: each join contributes `{ [alias]: <projected joined row> }`. LEFT/FULL joins with no match leave the slot as `undefined` (detected by all-joined-columns-undefined).
- Const-typed generic overloads on `SelectFn<T>` preserve literal `alias` / `type` / `select.columns` inference end-to-end, so consumers get exact nested return types without `as const`.
- `where` inside a join's `select` is AND-ed into the SQL `ON` clause (not the outer `WHERE`), preserving LEFT/FULL semantics. The README's "Joining tables" section documents the trap this avoids.
- Subquery-wrapped pagination for `select` with `join` + `limit`/`offset`: the outer table is paginated inside a derived `(SELECT ...) AS page` subquery, then joins are applied outside. `LIMIT 10` now means "10 outer rows," not "10 join-expanded result rows." The inner subquery drives the page; an outer `ORDER BY` keeps result rows in the same outer order after the join's row expansion.
- `selectWithCount(options?) → { rows, total }` on `DbCore<T>`. Runs `select` (with pagination if specified) and `count` (with `limit`/`offset` dropped) in parallel over the same `where` + `join`. Overloads mirror `select` end-to-end so column projection narrows `rows` and joins nest by alias.
- `DbCore<T>` now exposes `readonly tableName: string` (the SQL identifier passed at creation) so joins can reach through the `JoinSpec.table` reference; also useful for introspection.
- New public type exports: `JoinType`, `OnPair`, `OnSpec`, `JoinSelect`, `JoinSpec`, `AnyJoin`, `SelectFn`, `SelectWithCountFn`.

### Changed

- `buildWhere` accepts an optional `qualifier` parameter that prefixes column refs with `"<table>"."<col>"`. No behavior change for single-table callers.

### Known limitations

- **1:N joins still duplicate outer rows in the result.** The nested-by-alias result shape carries a single joined row per alias slot, so a 1:N join produces multiple result rows that share an outer row. Pagination correctly limits outer rows in the subquery, but `result.length` can exceed the page size when 1:N expands. `count()` (and `selectWithCount`'s `total`) counts join-result rows for the same reason. Array-shaped joined data is not modeled in v1.

## [0.0.2] - 2026-05-13

### Added

- `count(options?)` method on `DbCore<T>` returns the matching row count as a `number`. Accepts the same `where` syntax as `select`; omit `where` to count every row. PostgreSQL's bigint-string result is coerced so consumers always get a `number`.
- `CountOptions<T>` type exported from the public surface.

## [0.0.1] - 2026-05-11

### Added

- Initial release.
- Typed CRUD core via `createDbCore`: `select` (with column projection narrowing to `Pick<T, K>[]`), `insert`, `update`, `delete`.
- Typed `where` builder with `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `like`; `null` handling translates to `IS NULL` / `IS NOT NULL`; `and` / `or` group composition with arbitrary nesting.
- `orderBy` accepting a single column or an array (asc/desc).
- Drivers for PostgreSQL (`pg`), MySQL (`mysql2`), and Microsoft SQL Server (`mssql`), wired as optional peer dependencies.
- Row-returning `insert` / `update` via `RETURNING *` (pg) and `OUTPUT INSERTED.*` (mssql); mysql echoes input on insert and returns `[]` on update.
- Safety guards: `update` and `delete` refuse an empty `where`; `insert` requires at least one defined column.
- Connection pool config passthrough (`max`, `min`, `idleTimeoutMillis`).
- ESM + CJS dual package shipped via tsup, with `.d.ts` types for both.
