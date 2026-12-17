import type { SqlDialect } from './where.js';

// Runtime shape of the public SearchSpec<T> (dbCore.ts): the same fields with
// untyped column names.
export type SearchSpecRuntime = {
  term?: unknown;
  strings?: readonly string[];
  numbers?: readonly string[];
  match?: unknown;
};

// The condition no row meets. Exported so a caller can tell a search that
// tests no column from one that does.
export const NO_MATCH = '1 = 0';

const MATCHES = ['contains', 'prefix', 'exact', 'words'] as const;
type Match = (typeof MATCHES)[number];

// Escapes a wildcard in the LIKE patterns built here. Not a backslash: MySQL
// also reads one as an escape inside the ESCAPE clause's own string literal,
// so `ESCAPE '\'` does not parse there. `!` means the same on all three.
const LIKE_ESCAPE = '!';

// Numeric search covers 32-bit integer values, the range of an INT column.
const INT_MAX = 2 ** 31 - 1;

// A pasted paragraph must not become an unbounded chain of predicates.
const MAX_TOKENS = 8;

// `text` as a LIKE pattern fragment that matches itself literally.
export function escapeLike(text: string, dialect: SqlDialect): string {
  const special = new Set([
    LIKE_ESCAPE,
    '%',
    '_',
    ...dialect.likeExtraWildcards,
  ]);
  let out = '';
  for (const char of text) {
    out += special.has(char) ? LIKE_ESCAPE + char : char;
  }
  return out;
}

// The term as an integer column value, or undefined when it cannot equal
// one: non-digits, a leading zero (an integer never prints with one), or a
// value past the 32-bit range.
export function wholeNumber(term: string): number | undefined {
  if (!/^(0|[1-9]\d*)$/.test(term)) return undefined;
  const n = Number(term);
  return n <= INT_MAX ? n : undefined;
}

// [lo, hi] ranges covering every integer whose decimal form starts with
// `term`: '647' → [647, 647], [6470, 6479], [64700, 64799], … These select the
// same rows as LIKE '647%' on the number's text, but an index on the column
// can seek them; the LIKE converts every row first.
export function numericPrefixRanges(term: string): Array<[number, number]> {
  const base = wholeNumber(term);
  if (base === undefined) return [];
  if (base === 0) return [[0, 0]];
  const ranges: Array<[number, number]> = [];
  for (let scale = 1; base * scale <= INT_MAX; scale *= 10) {
    const lo = base * scale;
    ranges.push([lo, Math.min(lo + scale - 1, INT_MAX)]);
  }
  return ranges;
}

// The words of a term: runs of letters and digits. Everything else separates
// words, which also keeps each engine's full-text query syntax (quotes, `+`,
// `*`, `&`, `:`) out of a token.
export function tokenize(term: string): string[] {
  return term
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token !== '')
    .slice(0, MAX_TOKENS);
}

function parseMatch(raw: unknown): Match {
  if (raw === undefined) return 'contains';
  if (typeof raw === 'string' && (MATCHES as readonly string[]).includes(raw)) {
    return raw as Match;
  }
  const shown = typeof raw === 'string' ? `"${raw}"` : `of type ${typeof raw}`;
  throw new TypeError(
    `altacore: unknown search match ${shown}. ` +
      `Expected one of: ${MATCHES.join(', ')}.`,
  );
}

// Renders a `search` where condition: one term matched against several
// columns, any of which may hit.
//
//   contains  LIKE '%term%'. Works on any table; no index can serve it, so
//             the database reads every row the rest of the where leaves.
//   prefix    LIKE 'term%' on strings, integer ranges on numbers. An ordinary
//             index on a searched column can seek it.
//   exact     Equality. Seeks the same way.
//   words     Every word of the term must begin a word somewhere in the
//             string columns, through the engine's full-text index — the one
//             mode that stays fast across several columns of a large table.
//             Number columns match when the whole term is a number, by prefix.
//
// `columnPrefix` is the rendered qualifier (`"users".`) or ''. `addParam`
// binds a value and returns its placeholder. Returns undefined when the term
// is blank: no term, no condition. A term that cannot match any listed column
// (letters against number columns only) yields a never-true clause instead,
// so the search still filters.
export function buildSearch(
  spec: SearchSpecRuntime,
  dialect: SqlDialect,
  columnPrefix: string,
  addParam: (value: unknown) => string,
): string | undefined {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError(`altacore: "search" expects an object.`);
  }

  const strings = spec.strings ?? [];
  const numbers = spec.numbers ?? [];
  if (strings.length === 0 && numbers.length === 0) {
    throw new TypeError(
      `altacore: search needs at least one column in 'strings' or 'numbers'.`,
    );
  }
  const match = parseMatch(spec.match);

  // An absent term is skipped like any other undefined where value.
  if (spec.term === undefined || spec.term === null) return undefined;
  if (typeof spec.term !== 'string') {
    throw new TypeError(`altacore: search 'term' must be a string.`);
  }
  const term = spec.term.trim();
  if (term === '') return undefined;

  const ref = (column: string) =>
    `${columnPrefix}${dialect.quoteIdentifier(column)}`;
  const like = (expr: string, pattern: string) =>
    `${expr} ${dialect.likeOperator} ${addParam(pattern)} ESCAPE '${LIKE_ESCAPE}'`;

  const numberPrefix = (): string[] => {
    const ranges = numericPrefixRanges(term);
    return numbers.flatMap((column) =>
      ranges.map(([lo, hi]) =>
        lo === hi
          ? `${ref(column)} = ${addParam(lo)}`
          : `${ref(column)} BETWEEN ${addParam(lo)} AND ${addParam(hi)}`,
      ),
    );
  };

  const clauses: string[] = [];

  if (match === 'exact') {
    for (const column of strings) {
      clauses.push(`${ref(column)} = ${addParam(term)}`);
    }
    const n = wholeNumber(term);
    if (n !== undefined) {
      for (const column of numbers) {
        clauses.push(`${ref(column)} = ${addParam(n)}`);
      }
    }
  } else if (match === 'prefix') {
    const pattern = `${escapeLike(term, dialect)}%`;
    for (const column of strings) clauses.push(like(ref(column), pattern));
    clauses.push(...numberPrefix());
  } else if (match === 'contains') {
    const pattern = `%${escapeLike(term, dialect)}%`;
    for (const column of strings) clauses.push(like(ref(column), pattern));
    for (const column of numbers) {
      clauses.push(like(dialect.castToText(ref(column)), pattern));
    }
  } else {
    const tokens = tokenize(term);
    if (strings.length > 0 && tokens.length > 0) {
      clauses.push(dialect.fullText(strings.map(ref), tokens, addParam));
    }
    clauses.push(...numberPrefix());
  }

  if (clauses.length === 0) return NO_MATCH;
  return clauses.length === 1 ? clauses[0]! : `(${clauses.join(' OR ')})`;
}
