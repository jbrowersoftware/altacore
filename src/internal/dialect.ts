import type { SqlDialect } from './where.js';
import type { DatabaseDriver } from '../core/database.js';

function ensureValidIdentifier(name: string, dialect: string): void {
  if (name.length === 0) {
    throw new TypeError(`altacore: empty identifier (dialect: ${dialect}).`);
  }
  if (name.includes('\0')) {
    throw new TypeError(
      `altacore: identifier contains a null byte (dialect: ${dialect}).`,
    );
  }
}

const standardLimitOffset = (limit?: number, offset?: number): string => {
  let sql = '';
  if (limit !== undefined) sql += ` LIMIT ${limit}`;
  if (offset !== undefined) sql += ` OFFSET ${offset}`;
  return sql;
};

const mssqlLimitOffset = (
  limit?: number,
  offset?: number,
  hasOrderBy = false,
): string => {
  if (limit === undefined && offset === undefined) return '';
  const off = offset ?? 0;
  // MSSQL OFFSET/FETCH requires ORDER BY. If the caller already emitted one,
  // skip the synthetic; otherwise insert (SELECT NULL) as a no-op ordering.
  const orderPrefix = hasOrderBy ? '' : ' ORDER BY (SELECT NULL)';
  let sql = `${orderPrefix} OFFSET ${off} ROWS`;
  if (limit !== undefined) sql += ` FETCH NEXT ${limit} ROWS ONLY`;
  return sql;
};

export const pgDialect: SqlDialect = {
  placeholder: (index) => `$${index}`,
  quoteIdentifier: (name) => {
    ensureValidIdentifier(name, 'pg');
    return `"${name.replaceAll('"', '""')}"`;
  },
  formatLimitOffset: standardLimitOffset,
  returningStrategy: 'returning',
  stringAgg: (expr, separator) => `STRING_AGG(${expr}, ${separator})`,
  rowLock: (mode) => ({
    tableHint: '',
    suffix: mode === 'update' ? ' FOR UPDATE' : ' FOR SHARE',
  }),
  likeOperator: 'ILIKE',
  likeExtraWildcards: '',
  castToText: (expr) => `CAST(${expr} AS TEXT)`,
  // The columns are joined into one document, so the tokens may sit in
  // different columns. The 'simple' configuration neither stems nor drops
  // stop words. A GIN index on this same to_tsvector expression serves it.
  fullText: (columns, tokens, addParam) => {
    const document = columns
      .map((column) => `coalesce(${column}, '')`)
      .join(` || ' ' || `);
    const query = tokens.map((token) => `${token}:*`).join(' & ');
    return (
      `to_tsvector('simple', ${document}) @@ ` +
      `to_tsquery('simple', ${addParam(query)})`
    );
  },
};

export const mysqlDialect: SqlDialect = {
  placeholder: () => '?',
  quoteIdentifier: (name) => {
    ensureValidIdentifier(name, 'mysql');
    return '`' + name.replaceAll('`', '``') + '`';
  },
  formatLimitOffset: standardLimitOffset,
  returningStrategy: 'none',
  stringAgg: (expr, separator) =>
    `GROUP_CONCAT(${expr} SEPARATOR ${separator})`,
  // LOCK IN SHARE MODE, not its newer spelling FOR SHARE: the two are
  // equivalent, and only the older one is accepted before MySQL 8.0.
  rowLock: (mode) => ({
    tableHint: '',
    suffix: mode === 'update' ? ' FOR UPDATE' : ' LOCK IN SHARE MODE',
  }),
  likeOperator: 'LIKE',
  likeExtraWildcards: '',
  castToText: (expr) => `CAST(${expr} AS CHAR)`,
  // MATCH reads its columns as one document, so the tokens may sit in
  // different columns; `+token*` requires a word that starts with the token.
  // Needs a FULLTEXT index over exactly these columns.
  fullText: (columns, tokens, addParam) => {
    const query = tokens.map((token) => `+${token}*`).join(' ');
    return `MATCH(${columns.join(', ')}) AGAINST (${addParam(query)} IN BOOLEAN MODE)`;
  },
};

export const mssqlDialect: SqlDialect = {
  placeholder: (index) => `@p${index}`,
  quoteIdentifier: (name) => {
    ensureValidIdentifier(name, 'mssql');
    return `[${name.replaceAll(']', ']]')}]`;
  },
  formatLimitOffset: mssqlLimitOffset,
  returningStrategy: 'output',
  stringAgg: (expr, separator) => `STRING_AGG(${expr}, ${separator})`,
  // SQL Server has no locking clause; a read is told what to lock by hints
  // on the table. UPDLOCK takes update locks and REPEATABLEREAD shared
  // locks, both held until the transaction ends. ROWLOCK asks for them on
  // rows, where the server might otherwise lock whole pages.
  rowLock: (mode) => ({
    tableHint:
      mode === 'update'
        ? ' WITH (UPDLOCK, ROWLOCK)'
        : ' WITH (REPEATABLEREAD, ROWLOCK)',
    suffix: '',
  }),
  likeOperator: 'LIKE',
  likeExtraWildcards: '[',
  castToText: (expr) => `CAST(${expr} AS NVARCHAR(50))`,
  // One CONTAINS per token. CONTAINS tests its condition against one column
  // at a time, so `"john*" AND "smi*"` in a single predicate would need both
  // words in the same column; separate predicates let them sit in different
  // ones. Needs a full-text index covering these columns.
  fullText: (columns, tokens, addParam) => {
    const target =
      columns.length === 1 ? columns[0]! : `(${columns.join(', ')})`;
    const predicates = tokens.map(
      (token) => `CONTAINS(${target}, ${addParam(`"${token}*"`)})`,
    );
    return predicates.length === 1
      ? predicates[0]!
      : `(${predicates.join(' AND ')})`;
  },
};

export const DIALECTS: Record<DatabaseDriver, SqlDialect> = {
  pg: pgDialect,
  mysql: mysqlDialect,
  mssql: mssqlDialect,
};
