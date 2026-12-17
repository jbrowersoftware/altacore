import type { Database } from './database.js';
import {
  buildCount,
  buildDelete,
  buildInsert,
  buildSelect,
  buildUpdate,
  type SelectInput,
} from '../internal/sql.js';
import { assertJoinColumns, nestJoinedRow } from '../internal/nest.js';
import {
  hydrateRows,
  resolveHydration,
  type HydrationSpecRuntime,
} from '../internal/hydrate.js';

export type WhereOperators<V> = {
  // null is always permitted on eq/ne — translated to IS NULL / IS NOT NULL.
  // Legal SQL on any column regardless of nullability; on a NOT NULL column it
  // simply yields always-false / always-true.
  eq?: V | null;
  ne?: V | null;
  gt?: V;
  gte?: V;
  lt?: V;
  lte?: V;
  in?: readonly V[];
  nin?: readonly V[];
  like?: V extends string ? string : never;
};

// Bare null is also accepted (translated to IS NULL) for the same reason.
export type WhereCondition<V> = V | null | WhereOperators<V>;

// 'and'/'or'/'exists'/'notExists'/'search' are reserved keys at the top level
// of a Where<T>; columns with those names cannot be filtered via the property
// syntax.
type ReservedWhereKey = 'and' | 'or' | 'exists' | 'notExists' | 'search';

// The keys of T whose (non-null) value is a V.
type KeysOfValue<T, V> = {
  [K in keyof T & string]-?: NonNullable<T[K]> extends V ? K : never;
}[keyof T & string];

// How a search term is compared (see SearchSpec).
export type SearchMatch = 'contains' | 'prefix' | 'exact' | 'words';

// One term matched against several columns — a search box. A row matches
// when any listed column does. `strings` and `numbers` are separate because
// the two are compared differently and a row type is erased at runtime.
//
//   contains (default)  the term anywhere in a column (LIKE '%term%'). Works
//                       on any table, but no index can serve it: the database
//                       reads every row the rest of the where leaves.
//   prefix              a column starts with the term (LIKE 'term%'; integer
//                       ranges on numbers). An ordinary index on a searched
//                       column can seek it.
//   exact               a column equals the term. Seeks the same way.
//   words               every word of the term begins a word somewhere in the
//                       string columns ("jo smi" finds John Smith), through
//                       the engine's full-text index — the mode that stays
//                       fast across several columns of a large table. Needs a
//                       full-text index on `strings`; number columns match
//                       when the whole term is a number, by prefix.
//
// Wildcards in the term are escaped, matching ignores case, and a blank or
// undefined term adds no condition.
export type SearchSpec<T> = {
  term: string | undefined;
  strings?: readonly KeysOfValue<T, string>[];
  numbers?: readonly KeysOfValue<T, number>[];
  match?: SearchMatch;
};

type ColumnWhere<T> = {
  [K in keyof T as K extends ReservedWhereKey ? never : K]?: WhereCondition<
    T[K]
  >;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
// A correlated [NOT] EXISTS subquery. `on` correlates outer column(s) with the
// subquery's; `where` adds further filters scoped to the sub-table. The sub-row
// type `S` is open (defaults to `any` in `Where`, mirroring how `AnyJoin`
// leaves the joined row open) so the outer side stays typed (`keyof T`).
export type ExistsSpec<T, S> = {
  table: DbCore<S>;
  on:
    | readonly [keyof T & string, keyof S & string]
    | readonly (readonly [keyof T & string, keyof S & string])[];
  where?: Where<S>;
};

export type Where<T> = ColumnWhere<T> & {
  and?: readonly Where<T>[];
  or?: readonly Where<T>[];
  exists?: ExistsSpec<T, any> | readonly ExistsSpec<T, any>[];
  notExists?: ExistsSpec<T, any> | readonly ExistsSpec<T, any>[];
  search?: SearchSpec<T>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

// -----------------------------------------------------------------------------
// Column references & expressions
// -----------------------------------------------------------------------------
// `M` is an alias→row map ({ [alias]: joinedRow }) derived from the joins on
// the same call (see AliasMapOf below). When there are no joins it is the
// empty map, so only outer-table refs are allowed — preserving single-table
// behavior. A ColRef points at either an outer-table column (`{ col }`) or a
// joined column (`{ alias, col }`); an Expr additionally allows a portable
// COALESCE fallback, used for nullable-column ordering / keyset cursors, and
// a CASE that turns conditions into a number (see CaseExpr).

// `keyof EmptyAliasMap` is `never`, so the joined-ref branch of ColRef
// collapses to `never` and only `{ col }` remains.
type EmptyAliasMap = Record<never, never>;

// Default for the hydration map H (createDbCore's second type parameter) —
// same empty-record identity trick: `keyof NoHydration` is `never`, so the
// `hydrate` option accepts nothing and contributes nothing to the row type.
type NoHydration = Record<never, never>;

export type ColRef<T, M = EmptyAliasMap> =
  | { col: keyof T & string }
  | {
      [A in keyof M]: { alias: A & string; col: keyof M[A] & string };
    }[keyof M];

// A number chosen per row by the first condition the row meets:
//
//   CASE WHEN <when> THEN <then> [WHEN … THEN …] [ELSE <else>] END
//
// This is how to order by something other than a column: rank the rows and
// sort by the rank (names that start with the term first, the rest after). As
// an aggregate arg it counts or sums the rows meeting a condition.
//
// - `when` is a where over the outer table, with everything `where` takes
//   (operators, and/or, exists, search). Like `where`, it cannot test a
//   joined column.
// - `then` and `else` are numbers. They are written into the SQL as
//   literals, so every engine types the result as a number.
// - Without `else`, a row that meets no branch gets NULL. Engines place NULL
//   at different ends of a sort, so pass `else` when ordering.
// - A `when` with nothing to test (a blank search term, an undefined value)
//   is true for every row, as it would be in `where`. When that leaves a
//   `case` with no condition that reads the row, it has one value for all of
//   them, and `orderBy` / `groupBy` leave it out.
export type CaseBranch<T> = { when: Where<T>; then: number };
export type CaseExpr<T> = {
  case: readonly CaseBranch<T>[];
  else?: number;
};

export type Expr<T, M = EmptyAliasMap> =
  | ColRef<T, M>
  | { coalesce: readonly [ColRef<T, M>, string | number | boolean] }
  | CaseExpr<T>;

export type OrderBy<T, M = EmptyAliasMap> = Expr<T, M> & {
  direction?: 'asc' | 'desc';
};

// Keyset (cursor) pagination. `keys` are the ordered sort expressions — they
// may span the outer table and joined aliases, and use COALESCE for nullable
// columns. `after` carries one cursor value per key (the last row of the
// previous page). The same keys drive both the seek predicate and ORDER BY,
// so the two can never disagree. `limit` caps the page; keyset cannot be
// combined with the offset-based `limit`/`offset`.
export type KeysetKey<T, M = EmptyAliasMap> = {
  expr: Expr<T, M>;
  direction?: 'asc' | 'desc';
};

export type Keyset<T, M = EmptyAliasMap> = {
  keys: readonly KeysetKey<T, M>[];
  after: readonly unknown[];
  limit?: number;
};

// Aggregate output column. `as` names the result-row key. COUNT may take `'*'`
// or a column expression (with optional DISTINCT); sum/avg/min/max take a
// column expression; stringAgg joins values with `separator` (STRING_AGG on
// pg/mssql, GROUP_CONCAT on mysql). All are standard SQL across the three
// dialects. (Ordered/DISTINCT string aggregation is not yet supported.)
export type Aggregate<T, M = EmptyAliasMap> =
  | { fn: 'count'; arg: '*' | Expr<T, M>; distinct?: boolean; as: string }
  | { fn: 'sum' | 'avg' | 'min' | 'max'; arg: Expr<T, M>; as: string }
  | { fn: 'stringAgg'; arg: Expr<T, M>; separator: string; as: string };

// How a select locks the rows it reads until the transaction ends.
//
//   update  for rows about to be changed: no other transaction can change
//           them, or lock them for update itself, until this one ends, so a
//           value read here is still the stored value when it is written
//           back.
//   share   for rows that must hold still while related rows are written:
//           others can still read and share-lock them, but not change them.
//
// A transaction that is refused a row waits for the one holding it to end.
// Reads that ask for no lock are not held up. The database locks the rows
// it reads to answer the select, which without an index to use can be far
// more than the rows returned.
export type LockMode = 'update' | 'share';

export type SelectOptions<T, M = EmptyAliasMap> = {
  where?: Where<T>;
  limit?: number;
  offset?: number;
  orderBy?: OrderBy<T, M> | OrderBy<T, M>[];
  // Project a subset of columns. Omit to SELECT *.
  columns?: readonly (keyof T & string)[];
  // Group rows for aggregate queries. Refs may target the outer table or any
  // joined alias on the same call.
  groupBy?: Expr<T, M> | readonly Expr<T, M>[];
  // Keyset/cursor pagination — mutually exclusive with limit/offset.
  keyset?: Keyset<T, M>;
  // Lock the rows read (see LockMode). Only inside db.transaction(), and
  // only on a single-table select: not with join, aggregates or groupBy.
  lock?: LockMode;
};

// -----------------------------------------------------------------------------
// Join types
// -----------------------------------------------------------------------------
// `select` and `count` both accept `join`. The result row is nested: every
// join contributes `{ [alias]: <projected joined row> }` onto the outer row.
// LEFT/FULL joins with no match leave the joined slot as `undefined`.
//
// `where` inside `join.select` is AND-ed into the ON clause, NOT the outer
// WHERE — this preserves LEFT/FULL semantics. See docs/joins-where-semantics.md.
//
// Runtime constraint: when `select()` is called with joins, every join must
// supply `select.columns` so the SQL builder can emit alias-qualified
// projections (`"<alias>"."<col>" AS "<alias>.<col>"`) and the result mapper
// can nest rows by dotted key. `count()` ignores both `select` and `columns`
// since no projection is happening.

export type JoinType = 'inner' | 'left' | 'right' | 'full';

// One ON predicate. Multiple pairs AND together inside the ON clause.
//   on: ['otherId', 'id']                                       // single
//   on: [['tenantId', 'tenantId'], ['userId', 'id']]            // multi-column
export type OnPair<L, R> = readonly [keyof L & string, keyof R & string];
export type OnSpec<L, R> = OnPair<L, R> | readonly OnPair<L, R>[];

export type JoinSelect<R> = {
  columns?: readonly (keyof R & string)[];
  where?: Where<R>;
  join?: AnyJoin<R> | readonly AnyJoin<R>[];
};

export type JoinSpec<L, R, A extends string> = {
  table: DbCore<R>;
  type?: JoinType; // default 'inner'
  alias: A;
  on: OnSpec<L, R>;
  select?: JoinSelect<R>;
};

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-empty-object-type */
// Two lint exceptions in this block:
// - `any`: DbCore<T> is invariant in T (Partial<T> in insert is contravariant),
//   so `unknown` doesn't act as a supertype. The joined-row R and alias A are
//   re-inferred at the pattern-match sites downstream
//   (`J extends JoinSpec<any, infer R, any>`); this `any` only exists to
//   satisfy the recursive `join?` field in JoinSelect.
// - `{}`: used as the identity element for the intersection that composes
//   the joined-row type. Replacing with `object` or `unknown` would break
//   `X & {} ≡ X` and corrupt the alias-entry merging.
export type AnyJoin<L> = JoinSpec<L, any, string>;

// ---- Internal computed-row machinery (not exported) ----

type UnionToIntersection<U> = (U extends any ? (x: U) => void : never) extends (
  x: infer I,
) => void
  ? I
  : never;

type Optional<X, T extends JoinType | undefined> = T extends 'left' | 'full'
  ? X | undefined
  : X;

// `[K] extends [keyof R]` (non-distributive) is load-bearing — the bare
// `K extends keyof R` distributes over the column union, yielding
// `Pick<R, 'a'> | Pick<R, 'b'>` instead of `Pick<R, 'a' | 'b'>`.
// `C` omitted (no `select.columns`) → the join projects nothing, contributing
// an empty entry to the result row. Such joins exist only to be referenced by
// ON/where/aggregates (e.g. STRING_AGG over an unprojected joined column).
type ProjectColumns<R, C> = C extends readonly (infer K)[]
  ? [K] extends [keyof R]
    ? Pick<R, K>
    : never
  : Record<never, never>;

type JoinedRow<J> =
  J extends JoinSpec<any, infer R, any>
    ? ProjectColumns<
        R,
        J extends { select: { columns: infer C } } ? C : undefined
      > &
        NestedFromSelect<J extends { select: infer S } ? S : undefined>
    : never;

type NestedFromSelect<S> = S extends { join: infer J }
  ? J extends readonly any[]
    ? UnionToIntersection<JoinAliasEntry<J[number]>>
    : JoinAliasEntry<J>
  : {};

type JoinAliasEntry<J> =
  J extends JoinSpec<any, any, infer A>
    ? {
        [K in A]: Optional<
          JoinedRow<J>,
          J extends { type: infer T } ? T & JoinType : 'inner'
        >;
      }
    : {};

type AllJoinEntries<J extends readonly AnyJoin<any>[]> = UnionToIntersection<
  { [I in keyof J]: JoinAliasEntry<J[I]> }[number]
>;

// Alias→row map for ColRef/Expr targeting. Exposes the FULL joined row (not
// just `select.columns`): orderBy/groupBy/keyset/aggregate refs may address any
// column of a joined table regardless of what's projected — e.g. STRING_AGG
// over a joined column that isn't returned per-row. No LEFT/FULL `Optional`
// wrapper, since a ref addresses the column whether or not the row is present.
type AliasMapEntry<J> =
  J extends JoinSpec<any, infer R, infer A> ? { [K in A]: R } : {};

export type AliasMapOf<J> = J extends readonly AnyJoin<any>[]
  ? UnionToIntersection<{ [I in keyof J]: AliasMapEntry<J[I]> }[number]>
  : AliasMapEntry<J>;

// Output value type of one aggregate. count/sum/avg are numeric; min/max
// preserve the column type for a plain outer-column arg (e.g. a Date stays a
// Date), are numeric over a `case` (whose values are numbers), and fall back
// to `unknown` for aliased/coalesced args we can't resolve.
type AggValue<T, Item> = Item extends { fn: 'count' | 'sum' | 'avg' }
  ? number
  : Item extends { fn: 'stringAgg' }
    ? string
    : Item extends { fn: 'min' | 'max'; arg: { case: unknown } }
      ? number
      : Item extends { fn: 'min' | 'max'; arg: { col: infer C } }
        ? C extends keyof T
          ? T[C]
          : unknown
        : unknown;

// Maps an aggregates tuple to `{ [as]: value }`. Empty tuple → identity (`{}`)
// so the non-aggregated overloads keep returning exactly their row type.
type AggregateOut<T, A> = A extends readonly []
  ? EmptyAliasMap
  : A extends readonly (infer Item)[]
    ? UnionToIntersection<
        Item extends { as: infer N extends string }
          ? { [K in N]: AggValue<T, Item> }
          : never
      >
    : EmptyAliasMap;
/* eslint-enable @typescript-eslint/no-explicit-any */

type OuterRow<T, K> = [K] extends [never]
  ? T
  : Pick<T, K extends keyof T ? K : never>;

export type CountOptions<T> = {
  where?: Where<T>;
  join?: AnyJoin<T> | readonly AnyJoin<T>[];
};

export type UpdateOptions<T> = {
  where: Where<T>;
  set: Partial<T>;
};

export type DeleteOptions<T> = {
  where: Where<T>;
};

// -----------------------------------------------------------------------------
// Hydration
// -----------------------------------------------------------------------------
// H (createDbCore's second type parameter) maps hydration keys to the row
// types they resolve to — single related records reached through an FK on
// this table (many-to-one / one-to-one). One-to-many ("lists") is deliberately
// not modeled: fetch child rows with their own select on the child table.
//
// Each key declared in H needs a runtime relation in createDbCore's
// `hydration` option. `on` is `[fkCol, targetCol]` — [outer, target], the
// same ordering as join/exists `on` pairs. `table` may be a thunk
// (`() => core`) so self-referential and mutually-referential tables can be
// wired regardless of declaration order.
//
// select({ hydrate: ['org'] }) batches ONE lookup per requested key
// (`WHERE target IN (<distinct FK values>)`) after the main query and grafts
// each match onto its row — no join, no row explosion; composes with
// limit/offset, keyset, joins, and projections (the FK column must survive a
// `columns` projection). Rows whose FK is NULL, or whose FK has no match,
// leave the key absent — declare the key optional in H when the FK is
// nullable.

/* eslint-disable @typescript-eslint/no-explicit-any */
// `any` for the related core's own hydration map: whether the target table
// declares hydration of its own is irrelevant to this relation, and pinning
// it would reject such cores (DbCore is invariant in its parameters).
export type HydrationRelation<T, R> = {
  table: DbCore<R, any> | (() => DbCore<R, any>);
  on: OnPair<T, R>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

// `-?` so an optional declaration (`org?: Org` — nullable FK) still requires
// its relation to be configured.
export type HydrationSpec<T, H> = {
  [K in keyof H]-?: HydrationRelation<T, NonNullable<H[K]>>;
};

// -----------------------------------------------------------------------------
// Declared columns
// -----------------------------------------------------------------------------
// A row type exists only at compile time, so by default nothing ties its keys
// to the table: `select()` emits `SELECT *` and the rows carry whatever names
// the database reports. MySQL and SQL Server match identifiers without regard
// to case, so a key spelled differently from the column (`woNumber` for a
// column declared `wonumber`) type-checks, filters and sorts correctly — and
// then reads back `undefined`, because the row holds `wonumber`.
//
// Listing the columns in createDbCore's `columns` option gives the core the
// keys at runtime. It then names every column it reads, aliased to the key
// (`wonumber AS woNumber` in effect), in place of `SELECT *`, `RETURNING *`
// and `OUTPUT INSERTED.*`, so rows come back under the row type's own keys.
//
// Every key of T must be listed: `-?` makes an optional key required here, so
// a missing or misspelled column is a compile error.
export type TableColumns<T> = {
  readonly [K in keyof T & string]-?: true;
};

export type CreateDbCoreOptions<T, H> = {
  hydration?: HydrationSpec<T, H>;
  columns?: TableColumns<T>;
};

// `lock?: never` on the join overloads: a locking read covers one table, so
// `lock` beside `join` is a compile error (and throws at runtime).
//
// Overload ordering is significant — TS picks the first matching signature.
// Join-bearing overloads come first so they win when `join` is present;
// when absent, control falls through to the column-projection and bare-T[]
// overloads.
//
// `const J` (TS 5.0+) is load-bearing for the join overloads — without it,
// `alias: 'o'` widens to `string` (producing index-signature rows) and
// `select.columns: ['id', ...]` widens to `string[]` (collapsing the
// projected Pick to `never`).
export type SelectFn<T, H = NoHydration> = {
  // Single join object. `AliasMapOf<J>` is threaded into the options so
  // orderBy/groupBy/keyset/aggregate refs can target the joined alias by name.
  // `A` captures the aggregates tuple so each `as` becomes a typed row key;
  // `HK` captures the requested hydrate keys so each contributes its declared
  // related-row type (`Pick<H, HK>`, preserving optionality declared in H).
  <
    K extends keyof T & string,
    const J extends AnyJoin<T>,
    const A extends readonly Aggregate<T, AliasMapOf<J>>[] = readonly [],
    HK extends keyof H & string = never,
  >(
    options: SelectOptions<T, AliasMapOf<J>> & {
      columns?: readonly K[];
      join: J;
      aggregates?: A;
      hydrate?: readonly HK[];
      lock?: never;
    },
  ): Promise<
    Array<OuterRow<T, K> & JoinAliasEntry<J> & AggregateOut<T, A> & Pick<H, HK>>
  >;

  // Array of joins.
  <
    K extends keyof T & string,
    const J extends readonly AnyJoin<T>[],
    const A extends readonly Aggregate<T, AliasMapOf<J>>[] = readonly [],
    HK extends keyof H & string = never,
  >(
    options: SelectOptions<T, AliasMapOf<J>> & {
      columns?: readonly K[];
      join: J;
      aggregates?: A;
      hydrate?: readonly HK[];
      lock?: never;
    },
  ): Promise<
    Array<OuterRow<T, K> & AllJoinEntries<J> & AggregateOut<T, A> & Pick<H, HK>>
  >;

  // No-join, with column projection.
  <
    K extends keyof T & string,
    const A extends readonly Aggregate<T>[] = readonly [],
    HK extends keyof H & string = never,
  >(
    options: SelectOptions<T> & {
      columns: readonly K[];
      aggregates?: A;
      hydrate?: readonly HK[];
    },
  ): Promise<Array<Pick<T, K> & AggregateOut<T, A> & Pick<H, HK>>>;

  // No-join, no projection.
  <
    const A extends readonly Aggregate<T>[] = readonly [],
    HK extends keyof H & string = never,
  >(
    options?: SelectOptions<T> & { aggregates?: A; hydrate?: readonly HK[] },
  ): Promise<Array<T & AggregateOut<T, A> & Pick<H, HK>>>;
};

// Mirrors SelectFn<T> but wraps each row array in `{ rows; total }`. `total`
// is the count of rows matching the same where/join with limit/offset
// dropped — for 1:0..1 joins it equals the outer-row count; for 1:N joins
// it counts join-result rows (same as count() over a join).
export type SelectWithCountFn<T, H = NoHydration> = {
  // Single join object.
  <
    K extends keyof T & string,
    const J extends AnyJoin<T>,
    const A extends readonly Aggregate<T, AliasMapOf<J>>[] = readonly [],
    HK extends keyof H & string = never,
  >(
    options: SelectOptions<T, AliasMapOf<J>> & {
      columns?: readonly K[];
      join: J;
      aggregates?: A;
      hydrate?: readonly HK[];
      lock?: never;
    },
  ): Promise<{
    rows: Array<
      OuterRow<T, K> & JoinAliasEntry<J> & AggregateOut<T, A> & Pick<H, HK>
    >;
    total: number;
  }>;

  // Array of joins.
  <
    K extends keyof T & string,
    const J extends readonly AnyJoin<T>[],
    const A extends readonly Aggregate<T, AliasMapOf<J>>[] = readonly [],
    HK extends keyof H & string = never,
  >(
    options: SelectOptions<T, AliasMapOf<J>> & {
      columns?: readonly K[];
      join: J;
      aggregates?: A;
      hydrate?: readonly HK[];
      lock?: never;
    },
  ): Promise<{
    rows: Array<
      OuterRow<T, K> & AllJoinEntries<J> & AggregateOut<T, A> & Pick<H, HK>
    >;
    total: number;
  }>;

  // No-join, with column projection.
  <
    K extends keyof T & string,
    const A extends readonly Aggregate<T>[] = readonly [],
    HK extends keyof H & string = never,
  >(
    options: SelectOptions<T> & {
      columns: readonly K[];
      aggregates?: A;
      hydrate?: readonly HK[];
    },
  ): Promise<{
    rows: Array<Pick<T, K> & AggregateOut<T, A> & Pick<H, HK>>;
    total: number;
  }>;

  // No-join, no projection.
  <
    const A extends readonly Aggregate<T>[] = readonly [],
    HK extends keyof H & string = never,
  >(
    options?: SelectOptions<T> & { aggregates?: A; hydrate?: readonly HK[] },
  ): Promise<{
    rows: Array<T & AggregateOut<T, A> & Pick<H, HK>>;
    total: number;
  }>;
};

export type DbCore<T, H = NoHydration> = {
  // The SQL table name passed to createDbCore. Exposed because joins need
  // to reach through `JoinSpec.table` (a DbCore reference) to emit the
  // joined-table identifier; also useful for introspection.
  readonly tableName: string;
  select: SelectFn<T, H>;
  // Paginated select + total count in one call. Runs select() and count()
  // in parallel over the same where/join (count drops limit/offset).
  selectWithCount: SelectWithCountFn<T, H>;
  count: (options?: CountOptions<T>) => Promise<number>;
  insert: (values: Partial<T>) => Promise<T>;
  update: (options: UpdateOptions<T>) => Promise<T[]>;
  delete: (options: DeleteOptions<T>) => Promise<number>;
};

const NUMERIC_AGG_FNS: ReadonlySet<string> = new Set(['count', 'sum', 'avg']);

// Whether an aggregate's output is typed `number` (see AggValue): count, sum
// and avg always, min and max when taken over a `case`.
function isNumericAggregate(agg: { fn: string; arg?: unknown }): boolean {
  if (NUMERIC_AGG_FNS.has(agg.fn)) return true;
  const { arg } = agg;
  return (
    (agg.fn === 'min' || agg.fn === 'max') &&
    typeof arg === 'object' &&
    arg !== null &&
    'case' in arg
  );
}

// In place, coerce numeric aggregate outputs from driver-native strings (pg's
// bigint/numeric) to numbers. Aggregate `as` keys are top-level on every row
// (joined or flat), so this runs after nesting.
function coerceNumericAggregates(
  rows: Array<Record<string, unknown>>,
  aggregates:
    | ReadonlyArray<{ fn: string; arg?: unknown; as: string }>
    | undefined,
): void {
  const numericKeys = (aggregates ?? [])
    .filter(isNumericAggregate)
    .map((a) => a.as);
  if (numericKeys.length === 0) return;
  for (const row of rows) {
    for (const key of numericKeys) {
      const v = row[key];
      if (v !== null && v !== undefined) row[key] = Number(v);
    }
  }
}

// `hydrate` rides through the runtime select path alongside the SQL-building
// fields; the builders never read it. Same widening rationale as SelectInput.
type SelectRuntimeInput<T> = SelectInput<T> & { hydrate?: readonly string[] };

export function createDbCore<T, H = NoHydration>(
  // Only the driver is read, so a stand-in that supplies one (a test double,
  // a wrapped driver) is enough.
  db: Pick<Database, 'driver'>,
  table: string,
  coreOptions?: CreateDbCoreOptions<T, H>,
): DbCore<T, H> {
  const driver = db.driver;
  const dialect = driver.dialect;

  // Widen the typed spec for the structural runtime walk (keyof H is a
  // string union, so the keys line up; only the value types loosen).
  const hydrationSpec = coreOptions?.hydration as
    | HydrationSpecRuntime
    | undefined;

  const supportsReturn = dialect.returningStrategy !== 'none';

  // The keys of T, when the core was given them (see TableColumns).
  const declaredColumns = coreOptions?.columns
    ? (Object.keys(coreOptions.columns) as Array<keyof T & string>)
    : undefined;
  if (declaredColumns?.length === 0) {
    throw new TypeError(
      `altacore: 'columns' for table "${table}" cannot be empty. ` +
        `Omit the option or list every column.`,
    );
  }

  // With declared columns, a select that names none reads the declared list
  // instead of `*`, and every outer column is aliased to its key.
  const withDeclaredColumns = (
    options?: SelectRuntimeInput<T>,
  ): SelectRuntimeInput<T> | undefined =>
    declaredColumns
      ? {
          ...options,
          columns: options?.columns ?? declaredColumns,
          aliasColumns: true,
        }
      : options;

  // The single-signature implementation is shared between `select` and
  // `selectWithCount`. The overloads on SelectFn/SelectWithCountFn narrow
  // the return type at the call site; `SelectInput<T>` widens options to
  // include `join?` so the runtime can read it. Casts at assignment
  // restore each public multi-overload type.
  //
  // It comes in two steps. prepareSelect is everything that happens before
  // the database is reached, the checks and the SQL, and runSelect sends
  // what it made. They are apart so that selectWithCount can finish the
  // first before issuing either of its queries: a select that is refused
  // then sends no count.
  const prepareSelect = (callOptions?: SelectRuntimeInput<T>) => {
    const options = withDeclaredColumns(callOptions);
    // Outside a transaction each statement commits by itself, so the lock
    // would be gone before the caller could use what it read. A driver that
    // cannot say (a stand-in without `inTransaction`) is taken at its word.
    if (options?.lock !== undefined && driver.inTransaction?.() === false) {
      throw new TypeError(
        `altacore: select 'lock' needs a transaction. Outside ` +
          `db.transaction() the lock is released as soon as the statement ` +
          `ends.`,
      );
    }
    // Resolve + validate hydration before touching SQL so a bad hydrate key
    // or a projected-away FK column fails without a round-trip.
    const hydrations = resolveHydration(
      table,
      options?.hydrate,
      hydrationSpec,
      options?.columns,
    );
    const joins = options?.join;
    // Normally every join must project columns. But in an aggregate/grouped
    // query a join may exist purely to feed an aggregate (e.g. STRING_AGG over
    // a joined column) and project nothing — so columns can't be grouped and
    // must be omitted. Skip the projection requirement in that case.
    if (joins && !options?.aggregates && !options?.groupBy) {
      assertJoinColumns(joins);
    }
    const built = buildSelect<T>(table, dialect, options);
    return { built, joins, hydrations, aggregates: options?.aggregates };
  };

  const runSelect = async (prepared: ReturnType<typeof prepareSelect>) => {
    const { built, joins, hydrations, aggregates } = prepared;
    const result = await driver.query<Record<string, unknown>>(
      built.sql,
      built.params,
    );
    // Columns the builder read for itself are not part of the row.
    for (const column of built.internalColumns ?? []) {
      for (const row of result.rows) Reflect.deleteProperty(row, column);
    }
    const rows = joins
      ? result.rows.map((r) => nestJoinedRow(r, joins))
      : result.rows;
    // Same rationale as count(): pg returns COUNT/SUM/AVG as bigint/numeric
    // strings. Coerce those aggregate outputs to numbers (their typed result
    // shape). min/max are left as-is — they preserve the source column type.
    if (aggregates) coerceNumericAggregates(rows, aggregates);
    if (hydrations.length > 0) await hydrateRows(rows, hydrations);
    return rows as unknown as T[];
  };

  // An async function, so a select that is refused rejects instead of
  // throwing; the query is still issued before the call returns.
  const doSelect = async (callOptions?: SelectRuntimeInput<T>) => {
    const rows = await runSelect(prepareSelect(callOptions));
    return rows;
  };

  const select = doSelect as unknown as SelectFn<T, H>;

  const count = async (options?: CountOptions<T>): Promise<number> => {
    const { sql, params } = buildCount<T>(table, dialect, options);
    const result = await driver.query<{ count: number | string }>(sql, params);
    // pg returns COUNT(*) as a bigint string; coerce so consumers get a number.
    return Number(result.rows[0]?.count ?? 0);
  };

  const selectWithCount = (async (options?: SelectRuntimeInput<T>) => {
    const prepared = prepareSelect(options);
    // The count must reflect the unpaginated set, so drop limit/offset.
    // where + join are preserved so the count matches the rows' filter.
    // Cast on `join`: the internal SelectInput widens it to AnyJoin<any>
    // for the runtime path; the value originally came in through a typed
    // SelectFn overload constrained to AnyJoin<T>, so the cast is sound.
    const countOpts: CountOptions<T> = {
      where: options?.where,
      join: options?.join as CountOptions<T>['join'],
    };
    const [rows, total] = await Promise.all([
      runSelect(prepared),
      count(countOpts),
    ]);
    return { rows, total };
  }) as unknown as SelectWithCountFn<T, H>;
  const insert = async (values: Partial<T>): Promise<T> => {
    const { sql, params } = buildInsert<T>(
      table,
      dialect,
      values,
      supportsReturn,
      declaredColumns,
    );
    const result = await driver.query<T>(sql, params);
    const first = result.rows[0];
    // pg/mssql: first row is the DB's view of the inserted record (defaults,
    // triggers, autogen all reflected). mysql: no native return — echo the
    // input. Fields the user didn't supply will simply be absent on the
    // returned object; consumers needing a full row on mysql should select.
    if (supportsReturn && first !== undefined) return first;
    return values as T;
  };

  const update = async (options: UpdateOptions<T>): Promise<T[]> => {
    const { sql, params } = buildUpdate<T>(
      table,
      dialect,
      options,
      supportsReturn,
      declaredColumns,
    );
    const result = await driver.query<T>(sql, params);
    // pg/mssql: rows are the post-update state. mysql: no return — empty.
    return supportsReturn ? result.rows : [];
  };

  const del = async (options: DeleteOptions<T>): Promise<number> => {
    const { sql, params } = buildDelete<T>(table, dialect, options);
    const result = await driver.query(sql, params);
    return result.rowCount;
  };

  return {
    tableName: table,
    select,
    selectWithCount,
    count,
    insert,
    update,
    delete: del,
  };
}
