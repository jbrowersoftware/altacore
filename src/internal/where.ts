import type { LockMode, Where } from '../core/dbCore.js';
import { buildSearch, NO_MATCH, type SearchSpecRuntime } from './search.js';

export type SqlDialect = {
  // Render the placeholder for a 1-based parameter index.
  // pg: i => `$${i}`, mysql: () => '?', mssql: i => `@p${i}`
  placeholder: (oneBasedIndex: number) => string;
  // Quote a column/table identifier safely for the target dialect.
  quoteIdentifier: (name: string) => string;
  // Render the LIMIT/OFFSET clause for SELECT. Result includes a leading
  // space when non-empty so callers can append directly. mssql diverges:
  // OFFSET/FETCH requires ORDER BY — when `hasOrderBy` is false a synthetic
  // ORDER BY is emitted; when true, the caller is trusted to have already
  // emitted one.
  formatLimitOffset: (
    limit?: number,
    offset?: number,
    hasOrderBy?: boolean,
  ) => string;
  // How (and whether) the dialect returns affected rows from INSERT/UPDATE.
  //   'returning' — pg-style `RETURNING *` suffix
  //   'output'    — mssql-style `OUTPUT INSERTED.*` mid-statement
  //   'none'      — not natively supported (mysql)
  returningStrategy: 'returning' | 'output' | 'none';
  // String aggregation. `expr` is the already-rendered column expression and
  // `separator` the already-rendered separator placeholder. pg/mssql use
  // STRING_AGG; mysql uses GROUP_CONCAT(... SEPARATOR ...). Returns the full
  // function call without the trailing `AS <alias>`.
  stringAgg: (expr: string, separator: string) => string;

  // How a select locks the rows it reads until its transaction ends (the
  // `lock` select option). A dialect does it one of two ways and leaves the
  // other part empty: a hint on the table reference (mssql), or a clause
  // that closes the statement (pg, mysql). Each part carries its own leading
  // space, so both can be appended as they are.
  rowLock: (mode: LockMode) => { tableHint: string; suffix: string };

  // --- Text search (the `search` where condition; see search.ts) ---

  // Pattern-match operator that ignores case: LIKE where the default
  // collations already do (mysql, mssql), ILIKE on pg.
  likeOperator: 'LIKE' | 'ILIKE';
  // Characters that are special in a LIKE pattern besides `%` and `_`
  // (mssql reads `[` as the start of a character class).
  likeExtraWildcards: string;
  // Render a non-text column as text so it can be pattern-matched.
  castToText: (expr: string) => string;
  // Full-text predicate: true when every token begins a word in at least one
  // of the columns. `columns` are rendered column references, `tokens` hold
  // only letters and digits, and `addParam` binds a value and returns its
  // placeholder. Needs a full-text index on those columns.
  fullText: (
    columns: readonly string[],
    tokens: readonly string[],
    addParam: (value: unknown) => string,
  ) => string;
};

export type WhereSql = {
  sql: string;
  params: unknown[];
};

const OPERATOR_KEYS = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'nin',
  'like',
] as const;

type OperatorKey = (typeof OPERATOR_KEYS)[number];
const OPERATOR_SET: ReadonlySet<string> = new Set(OPERATOR_KEYS);

const BINARY_SQL: Record<Exclude<OperatorKey, 'in' | 'nin'>, string> = {
  eq: '=',
  ne: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  like: 'LIKE',
};

function isOperatorObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Buffer)
  );
}

// The two conditions that name no column. `1 = 0` is shared with search.ts.
const ALWAYS_TRUE = '1 = 1';

type BuildOutput = WhereSql & {
  partCount: number;
  // Whether the SQL names a column or holds a subquery. False for an empty
  // condition and for one made only of `1 = 0` / `1 = 1` (an empty
  // `in`/`nin`, a search no listed column can satisfy): such a condition
  // has the same answer for every row. See renderExpr's `constant`.
  readsRow: boolean;
};

// Mutable counter so every EXISTS subquery (including nested ones across the
// whole where tree) gets a unique `_exN` alias.
type ExistsCtx = { n: number };

function buildInternal<T>(
  where: Where<T> | undefined,
  dialect: SqlDialect,
  offset: number,
  qualifier: string | undefined,
  // Outer table/alias used to qualify the outer side of EXISTS correlation
  // predicates. In single-table queries `qualifier` is undefined (columns stay
  // unqualified) but correlation still needs the outer table name to
  // disambiguate from the subquery alias.
  outerTable: string | undefined,
  existsCtx: ExistsCtx,
): BuildOutput {
  if (!where) return { sql: '', params: [], partCount: 0, readsRow: false };

  const parts: string[] = [];
  const params: unknown[] = [];
  let readsRow = false;

  const addParam = (value: unknown): string => {
    params.push(value);
    return dialect.placeholder(offset + params.length);
  };

  const prefix = qualifier ? `${dialect.quoteIdentifier(qualifier)}.` : '';

  for (const [column, condition] of Object.entries(where)) {
    if (condition === undefined) continue;

    if (column === 'and' || column === 'or') {
      if (!Array.isArray(condition)) {
        throw new TypeError(
          `altacore: "${column}" expects an array of where conditions.`,
        );
      }
      const branchSqls: string[] = [];
      for (const branch of condition as readonly Where<T>[]) {
        const sub = buildInternal(
          branch,
          dialect,
          offset + params.length,
          qualifier,
          outerTable,
          existsCtx,
        );
        if (!sub.sql) continue;
        if (sub.readsRow) readsRow = true;
        params.push(...sub.params);
        // A branch that is itself a multi-part AND must be parenthesized
        // before being joined under a different operator.
        branchSqls.push(sub.partCount > 1 ? `(${sub.sql})` : sub.sql);
      }
      if (branchSqls.length === 0) continue;
      const joiner = column === 'and' ? ' AND ' : ' OR ';
      const combined =
        branchSqls.length === 1 ? branchSqls[0]! : branchSqls.join(joiner);
      parts.push(branchSqls.length > 1 ? `(${combined})` : combined);
      continue;
    }

    if (column === 'search') {
      const sql = buildSearch(
        condition as SearchSpecRuntime,
        dialect,
        prefix,
        addParam,
      );
      if (sql) {
        parts.push(sql);
        if (sql !== NO_MATCH) readsRow = true;
      }
      continue;
    }

    if (column === 'exists' || column === 'notExists') {
      const specs = Array.isArray(condition) ? condition : [condition];
      for (const spec of specs as readonly ExistsSpecRuntime[]) {
        const r = buildExists(
          spec,
          column === 'notExists',
          dialect,
          outerTable ?? qualifier,
          offset + params.length,
          existsCtx,
        );
        params.push(...r.params);
        parts.push(r.sql);
        readsRow = true;
      }
      continue;
    }

    const col = `${prefix}${dialect.quoteIdentifier(column)}`;

    if (isOperatorObject(condition)) {
      const keys = Object.keys(condition);
      if (keys.length === 0) continue;

      for (const k of keys) {
        if (!OPERATOR_SET.has(k)) {
          throw new TypeError(
            `altacore: unknown operator "${k}" on column "${column}". ` +
              `Valid operators: ${OPERATOR_KEYS.join(', ')}.`,
          );
        }
      }

      for (const k of keys) {
        const op = k as OperatorKey;
        const value = (condition as Record<string, unknown>)[k];
        if (value === undefined) continue;

        if (op === 'in' || op === 'nin') {
          if (!Array.isArray(value)) {
            throw new TypeError(
              `altacore: operator "${op}" expects an array (column "${column}").`,
            );
          }
          if (value.length === 0) {
            // SQL forbids `IN ()`. Preserve correct boolean semantics for an empty list.
            parts.push(op === 'in' ? NO_MATCH : ALWAYS_TRUE);
            continue;
          }
          readsRow = true;
          const placeholders = (value as unknown[])
            .map((v) => addParam(v))
            .join(', ');
          parts.push(
            `${col} ${op === 'in' ? 'IN' : 'NOT IN'} (${placeholders})`,
          );
          continue;
        }

        readsRow = true;
        if ((op === 'eq' || op === 'ne') && value === null) {
          parts.push(`${col} IS ${op === 'eq' ? '' : 'NOT '}NULL`);
          continue;
        }

        parts.push(`${col} ${BINARY_SQL[op]} ${addParam(value)}`);
      }
      continue;
    }

    readsRow = true;
    if (condition === null) {
      parts.push(`${col} IS NULL`);
    } else {
      parts.push(`${col} = ${addParam(condition)}`);
    }
  }

  return {
    sql: parts.join(' AND '),
    params,
    partCount: parts.length,
    readsRow,
  };
}

export function buildWhere<T>(
  where: Where<T> | undefined,
  dialect: SqlDialect,
  // Offset for placeholder numbering — lets a WHERE clause be appended after
  // an existing parameter list (e.g. UPDATE's SET clause, or after a JOIN's
  // ON-AND predicates).
  offset = 0,
  // Optional table/alias name to prefix every column reference with. Used
  // by the join builder so outer-table refs become `"users"."col"` and
  // joined-table refs become `"<alias>"."col"`. When omitted, column refs
  // are emitted unqualified (existing single-table behavior).
  qualifier?: string,
  // Outer table name for EXISTS correlation. Defaults to `qualifier`; pass it
  // explicitly on the single-table path (where `qualifier` is undefined but
  // correlation still needs the outer table to disambiguate the subquery).
  outerTable?: string,
): WhereSql {
  const r = buildInternal(where, dialect, offset, qualifier, outerTable, {
    n: 0,
  });
  return { sql: r.sql, params: r.params };
}

// Throws when a write's `where` carries an undefined column value.
//
// buildWhere drops undefined values, which lets a read be filtered
// conditionally. On a write a dropped filter means more rows changed: with a
// two-part key, `{ orderId: 7, lineNo: undefined }` would write every line of
// order 7. A value that is undefined here is almost always a bug upstream (a
// misspelled property, a row that was never loaded), so refuse it.
//
// Only column values are checked, at any depth (and/or branches, EXISTS
// sub-filters). A group key left undefined (`or: undefined`) is still skipped.
export function assertWhereDefined<T>(
  where: Where<T> | undefined,
  operation: 'update' | 'delete',
): void {
  if (!where) return;

  const fail = (column: string, operator?: string): never => {
    const target = operator
      ? `operator "${operator}" on column "${column}"`
      : `column "${column}"`;
    throw new TypeError(
      `altacore: ${operation} 'where' has an undefined value for ${target} ` +
        `(refusing to ignore the condition on a write). ` +
        `Use null to match NULL.`,
    );
  };

  for (const [column, condition] of Object.entries(where)) {
    if (column === 'and' || column === 'or') {
      if (!Array.isArray(condition)) continue;
      for (const branch of condition as readonly Where<T>[]) {
        assertWhereDefined(branch, operation);
      }
      continue;
    }

    if (column === 'exists' || column === 'notExists') {
      if (condition === undefined) continue;
      const specs = Array.isArray(condition) ? condition : [condition];
      for (const spec of specs as readonly ExistsSpecRuntime[]) {
        assertWhereDefined(spec.where, operation);
      }
      continue;
    }

    // A search with no term adds no condition, which on a write is the same
    // hazard as an undefined value.
    if (column === 'search') {
      if (condition === undefined) continue;
      const term = (condition as SearchSpecRuntime).term;
      if (typeof term !== 'string' || term.trim() === '') {
        throw new TypeError(
          `altacore: ${operation} 'where' has a search with no term ` +
            `(refusing to ignore the condition on a write).`,
        );
      }
      continue;
    }

    if (condition === undefined) fail(column);

    if (isOperatorObject(condition)) {
      for (const [operator, value] of Object.entries(condition)) {
        if (value === undefined) fail(column, operator);
      }
    }
  }
}

// -----------------------------------------------------------------------------
// EXISTS / NOT EXISTS correlated subqueries
// -----------------------------------------------------------------------------
type ExistsCorrPair = readonly [string, string]; // [outerCol, subCol]
type ExistsSpecRuntime = {
  table: { tableName: string };
  on: ExistsCorrPair | readonly ExistsCorrPair[];
  where?: Where<unknown>;
};

function normalizeExistsOn(
  on: ExistsSpecRuntime['on'],
): readonly ExistsCorrPair[] {
  if (on.length === 0) {
    throw new TypeError(`altacore: exists 'on' cannot be empty.`);
  }
  return Array.isArray(on[0])
    ? (on as readonly ExistsCorrPair[])
    : [on as ExistsCorrPair];
}

function buildExists(
  spec: ExistsSpecRuntime,
  negate: boolean,
  dialect: SqlDialect,
  outerQualifier: string | undefined,
  offset: number,
  existsCtx: ExistsCtx,
): WhereSql {
  const subAlias = `_ex${existsCtx.n++}`;
  const subAliasQ = dialect.quoteIdentifier(subAlias);
  const subTableQ = dialect.quoteIdentifier(spec.table.tableName);
  const outerPrefix = outerQualifier
    ? `${dialect.quoteIdentifier(outerQualifier)}.`
    : '';

  // Correlation predicates compare columns — they bind no params.
  const conds = normalizeExistsOn(spec.on).map(([outerCol, subCol]) => {
    const outerRef = `${outerPrefix}${dialect.quoteIdentifier(outerCol)}`;
    const subRef = `${subAliasQ}.${dialect.quoteIdentifier(subCol)}`;
    return `${subRef} = ${outerRef}`;
  });

  // Extra sub-filters are scoped to the sub alias; their params continue from
  // the current offset (correlation added none). Share existsCtx so nested
  // EXISTS keep unique aliases.
  const sub = buildInternal(
    spec.where,
    dialect,
    offset,
    subAlias,
    subAlias,
    existsCtx,
  );
  if (sub.sql) conds.push(sub.sql);

  const inner = `SELECT 1 FROM ${subTableQ} AS ${subAliasQ} WHERE ${conds.join(
    ' AND ',
  )}`;
  return {
    sql: `${negate ? 'NOT ' : ''}EXISTS (${inner})`,
    params: sub.params,
  };
}

// -----------------------------------------------------------------------------
// Column references & expressions (shared by orderBy, groupBy, keyset, aggregates)
// -----------------------------------------------------------------------------
// Runtime shapes — the typed public surface (ColRef/Expr in dbCore.ts) narrows
// these to the columns actually available; here we only need to read `col`,
// the optional `alias`, the `coalesce` tuple and the `case` branches
// structurally.

// A bare `{ col }` ref resolves against `outerQualifier`; a `{ alias, col }`
// ref ignores it and qualifies by its own alias (joins are always aliased).
export type RefRuntime = { col: string; alias?: string };
// `when` is a Where over the outer table; it is left untyped here and handed
// to the where builder as is.
export type CaseRuntime = {
  case: readonly { when?: unknown; then: unknown }[];
  else?: unknown;
};
export type ExprRuntime =
  | RefRuntime
  | { coalesce: readonly [RefRuntime, unknown] }
  | CaseRuntime;

// An expression as SQL. `constant` is true when the SQL names no column and
// holds no subquery, so it has one value for every row. Only a `case` can be:
// its conditions come from a `where`, and a condition with nothing to test (a
// blank search term, an undefined value, an empty `in`) names no column.
// Callers building ORDER BY and GROUP BY leave a constant out: it would sort
// or group nothing, and SQL Server rejects such an expression in both.
export type RenderedExpr = { sql: string; constant: boolean };

export function renderRef(
  ref: RefRuntime,
  dialect: SqlDialect,
  outerQualifier?: string,
): string {
  const q = ref.alias ?? outerQualifier;
  const prefix = q ? `${dialect.quoteIdentifier(q)}.` : '';
  return `${prefix}${dialect.quoteIdentifier(ref.col)}`;
}

function isCoalesce(
  expr: ExprRuntime,
): expr is { coalesce: readonly [RefRuntime, unknown] } {
  return typeof expr === 'object' && expr !== null && 'coalesce' in expr;
}

function isCase(expr: ExprRuntime): expr is CaseRuntime {
  return typeof expr === 'object' && expr !== null && 'case' in expr;
}

// A `then`/`else` value as a SQL literal. Written into the statement, not
// bound: a CASE whose results are all parameters has no type of its own, and
// PostgreSQL then settles on text, which sorts 10 before 2 and cannot be
// summed. Only a finite number gets through, so nothing here can carry SQL.
function caseNumber(value: unknown, key: 'then' | 'else'): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    const got = typeof value === 'number' ? String(value) : typeof value;
    throw new TypeError(
      `altacore: case '${key}' must be a finite number (got ${got}).`,
    );
  }
  return String(value);
}

// CASE WHEN <when> THEN <n> … [ELSE <n>] END. Each `when` is built by the
// where builder, so it takes everything a `where` does. A `when` that builds
// to nothing is true for every row, as it would be in a `where`.
function renderCase(
  expr: CaseRuntime,
  dialect: SqlDialect,
  outerQualifier: string | undefined,
  params: unknown[],
  offset: number,
  outerTable: string | undefined,
): RenderedExpr {
  const branches: unknown = expr.case;
  if (!Array.isArray(branches) || branches.length === 0) {
    throw new TypeError(
      `altacore: 'case' needs at least one { when, then } branch.`,
    );
  }

  // One counter for the whole expression, so EXISTS subqueries in different
  // branches get different aliases.
  const existsCtx: ExistsCtx = { n: 0 };
  let constant = true;
  let sql = 'CASE';
  for (const branch of branches as readonly unknown[]) {
    if (branch === null || typeof branch !== 'object') {
      throw new TypeError(
        `altacore: each 'case' branch must be a { when, then } object.`,
      );
    }
    const { when, then } = branch as CaseRuntime['case'][number];
    const result = caseNumber(then, 'then');
    const condition = buildInternal(
      when as Where<unknown> | undefined,
      dialect,
      offset + params.length,
      outerQualifier,
      outerTable,
      existsCtx,
    );
    params.push(...condition.params);
    if (condition.readsRow) constant = false;
    sql += ` WHEN ${condition.sql || ALWAYS_TRUE} THEN ${result}`;
  }
  if (expr.else !== undefined) sql += ` ELSE ${caseNumber(expr.else, 'else')}`;
  return { sql: `${sql} END`, constant };
}

// Render an expression to SQL, pushing any bound params onto `params`.
// Placeholder numbering continues from `offset + params.length` so an
// expression can be appended after an existing parameter list (WHERE, ON, …).
// COALESCE and CASE are standard SQL across pg/mysql/mssql, so no per-dialect
// branch.
//
// `outerTable` matters only to a `case`: it names the table an EXISTS inside
// a `when` correlates with. It defaults to `outerQualifier`; pass it on the
// single-table path, where `outerQualifier` is undefined (see buildWhere).
export function renderExpr(
  expr: ExprRuntime,
  dialect: SqlDialect,
  outerQualifier: string | undefined,
  params: unknown[],
  offset: number,
  outerTable?: string,
): RenderedExpr {
  if (isCase(expr)) {
    return renderCase(
      expr,
      dialect,
      outerQualifier,
      params,
      offset,
      outerTable,
    );
  }
  if (isCoalesce(expr)) {
    const [ref, fallback] = expr.coalesce;
    params.push(fallback);
    const ph = dialect.placeholder(offset + params.length);
    return {
      sql: `COALESCE(${renderRef(ref, dialect, outerQualifier)}, ${ph})`,
      constant: false,
    };
  }
  return { sql: renderRef(expr, dialect, outerQualifier), constant: false };
}
