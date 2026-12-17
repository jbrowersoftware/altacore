import { describe, expect, it } from 'vitest';

import { mssqlDialect, mysqlDialect, pgDialect } from './dialect.js';
import {
  buildSearch,
  escapeLike,
  numericPrefixRanges,
  tokenize,
  wholeNumber,
  type SearchSpecRuntime,
} from './search.js';
import type { SqlDialect } from './where.js';

// Runs buildSearch the way the where builder does: params collected in order,
// placeholders numbered from 1.
function run(spec: SearchSpecRuntime, dialect: SqlDialect, prefix = '') {
  const params: unknown[] = [];
  const addParam = (value: unknown) => {
    params.push(value);
    return dialect.placeholder(params.length);
  };
  return { sql: buildSearch(spec, dialect, prefix, addParam), params };
}

const NAMES = ['first', 'last'] as const;

describe('buildSearch — contains', () => {
  it('is the default: LIKE %term% on every string column, OR-ed', () => {
    expect(run({ term: 'smi', strings: NAMES }, mssqlDialect)).toEqual({
      sql: "([first] LIKE @p1 ESCAPE '!' OR [last] LIKE @p2 ESCAPE '!')",
      params: ['%smi%', '%smi%'],
    });
  });

  it('leaves a single column unparenthesized', () => {
    expect(run({ term: 'smi', strings: ['last'] }, mysqlDialect)).toEqual({
      sql: "`last` LIKE ? ESCAPE '!'",
      params: ['%smi%'],
    });
  });

  it('uses ILIKE on pg so matching ignores case there too', () => {
    expect(run({ term: 'smi', strings: ['last'] }, pgDialect).sql).toBe(
      `"last" ILIKE $1 ESCAPE '!'`,
    );
  });

  it('matches number columns through a text cast, per dialect', () => {
    const spec = { term: '42', numbers: ['num'] };
    expect(run(spec, pgDialect).sql).toBe(
      `CAST("num" AS TEXT) ILIKE $1 ESCAPE '!'`,
    );
    expect(run(spec, mysqlDialect).sql).toBe(
      "CAST(`num` AS CHAR) LIKE ? ESCAPE '!'",
    );
    expect(run(spec, mssqlDialect).sql).toBe(
      "CAST([num] AS NVARCHAR(50)) LIKE @p1 ESCAPE '!'",
    );
  });

  it('escapes wildcards in the term so they match literally', () => {
    const term = '50%_off!';
    expect(run({ term, strings: ['last'] }, pgDialect).params).toEqual([
      '%50!%!_off!!%',
    ]);
  });

  it('also escapes [ on mssql, where it opens a character class', () => {
    expect(escapeLike('[a]', mssqlDialect)).toBe('![a]');
    expect(escapeLike('[a]', pgDialect)).toBe('[a]');
    expect(escapeLike('[a]', mysqlDialect)).toBe('[a]');
  });

  it('trims the term', () => {
    expect(
      run({ term: '  smi ', strings: ['last'] }, pgDialect).params,
    ).toEqual(['%smi%']);
  });

  it('qualifies columns with the given prefix', () => {
    expect(run({ term: 'smi', strings: ['last'] }, pgDialect, '"u".').sql).toBe(
      `"u"."last" ILIKE $1 ESCAPE '!'`,
    );
  });
});

describe('buildSearch — prefix', () => {
  it('emits LIKE term% on string columns', () => {
    expect(
      run({ term: 'smi', strings: NAMES, match: 'prefix' }, mssqlDialect),
    ).toEqual({
      sql: "([first] LIKE @p1 ESCAPE '!' OR [last] LIKE @p2 ESCAPE '!')",
      params: ['smi%', 'smi%'],
    });
  });

  it('turns a number into seekable integer ranges on number columns', () => {
    // Every int starting with 21474836, clipped at the 32-bit maximum.
    expect(
      run({ term: '21474836', numbers: ['num'], match: 'prefix' }, pgDialect),
    ).toEqual({
      sql: '("num" = $1 OR "num" BETWEEN $2 AND $3 OR "num" BETWEEN $4 AND $5)',
      params: [21474836, 214748360, 214748369, 2147483600, 2147483647],
    });
  });

  it('searches strings and numbers together', () => {
    const out = run(
      { term: '7', strings: ['last'], numbers: ['num'], match: 'prefix' },
      mysqlDialect,
    );
    expect(
      out.sql?.startsWith("(`last` LIKE ? ESCAPE '!' OR `num` = ? OR "),
    ).toBe(true);
    expect(out.params.slice(0, 4)).toEqual(['7%', 7, 70, 79]);
  });

  it('is never true when the term cannot match any listed column', () => {
    expect(
      run({ term: 'smith', numbers: ['num'], match: 'prefix' }, pgDialect),
    ).toEqual({ sql: '1 = 0', params: [] });
  });
});

describe('buildSearch — exact', () => {
  it('compares strings with =, and numbers when the term is one', () => {
    expect(
      run(
        { term: '1042', strings: ['last'], numbers: ['num'], match: 'exact' },
        pgDialect,
      ),
    ).toEqual({
      sql: '("last" = $1 OR "num" = $2)',
      params: ['1042', 1042],
    });
  });

  it('skips number columns for a term that is not a whole number', () => {
    expect(
      run(
        { term: '007', strings: ['last'], numbers: ['num'], match: 'exact' },
        pgDialect,
      ),
    ).toEqual({ sql: '"last" = $1', params: ['007'] });
  });
});

describe('buildSearch — words', () => {
  const spec = { term: 'john smi', strings: NAMES, match: 'words' };

  it('mssql: one CONTAINS per word so they may sit in different columns', () => {
    expect(run(spec, mssqlDialect)).toEqual({
      sql:
        '(CONTAINS(([first], [last]), @p1) AND ' +
        'CONTAINS(([first], [last]), @p2))',
      params: ['"john*"', '"smi*"'],
    });
  });

  it('mssql: a single column is passed bare, a single word unparenthesized', () => {
    expect(
      run({ term: 'smi', strings: ['last'], match: 'words' }, mssqlDialect),
    ).toEqual({ sql: 'CONTAINS([last], @p1)', params: ['"smi*"'] });
  });

  it('mysql: one boolean-mode MATCH requiring every word as a prefix', () => {
    expect(run(spec, mysqlDialect)).toEqual({
      sql: 'MATCH(`first`, `last`) AGAINST (? IN BOOLEAN MODE)',
      params: ['+john* +smi*'],
    });
  });

  it('pg: a prefix tsquery over one document built from the columns', () => {
    expect(run(spec, pgDialect)).toEqual({
      sql:
        `to_tsvector('simple', coalesce("first", '') || ' ' || ` +
        `coalesce("last", '')) @@ to_tsquery('simple', $1)`,
      params: ['john:* & smi:*'],
    });
  });

  it('keeps full-text query syntax out of the words', () => {
    const out = run(
      { term: `"smith" +o'brien* & x:y`, strings: ['last'], match: 'words' },
      mysqlDialect,
    );
    expect(out.params).toEqual(['+smith* +o* +brien* +x* +y*']);
  });

  it('matches number columns by prefix when the whole term is a number', () => {
    const out = run(
      { term: '2147483', strings: ['last'], numbers: ['num'], match: 'words' },
      mssqlDialect,
    );
    expect(out.sql).toBe(
      '(CONTAINS([last], @p1) OR [num] = @p2 OR ' +
        '[num] BETWEEN @p3 AND @p4 OR [num] BETWEEN @p5 AND @p6 OR ' +
        '[num] BETWEEN @p7 AND @p8)',
    );
    expect(out.params).toEqual([
      '"2147483*"',
      2147483,
      21474830,
      21474839,
      214748300,
      214748399,
      2147483000,
      2147483647,
    ]);
  });

  it('leaves number columns out when the term has more than a number', () => {
    expect(
      run(
        {
          term: 'smith 42',
          strings: ['last'],
          numbers: ['num'],
          match: 'words',
        },
        mysqlDialect,
      ),
    ).toEqual({
      sql: 'MATCH(`last`) AGAINST (? IN BOOLEAN MODE)',
      params: ['+smith* +42*'],
    });
  });

  it('is never true for a term with no letters or digits', () => {
    expect(
      run({ term: '-- //', strings: ['last'], match: 'words' }, pgDialect),
    ).toEqual({ sql: '1 = 0', params: [] });
  });
});

describe('buildSearch — term and spec handling', () => {
  it('adds no condition for a blank or absent term', () => {
    expect(
      run({ term: '   ', strings: ['last'] }, pgDialect).sql,
    ).toBeUndefined();
    expect(
      run({ term: undefined, strings: ['last'] }, pgDialect).sql,
    ).toBeUndefined();
  });

  it('throws on a term that is not a string', () => {
    expect(() => run({ term: 42, strings: ['last'] }, pgDialect)).toThrow(
      `altacore: search 'term' must be a string.`,
    );
  });

  it('throws when no column is listed', () => {
    expect(() => run({ term: 'smi' }, pgDialect)).toThrow(
      `altacore: search needs at least one column in 'strings' or 'numbers'.`,
    );
  });

  it('throws on an unknown match', () => {
    expect(() =>
      run({ term: 'smi', strings: ['last'], match: 'fuzzy' }, pgDialect),
    ).toThrow(/unknown search match "fuzzy"/);
  });
});

describe('search helpers', () => {
  it('wholeNumber accepts plain non-negative 32-bit integers only', () => {
    expect(wholeNumber('0')).toBe(0);
    expect(wholeNumber('647')).toBe(647);
    expect(wholeNumber('2147483647')).toBe(2147483647);
    expect(wholeNumber('2147483648')).toBeUndefined();
    expect(wholeNumber('007')).toBeUndefined();
    expect(wholeNumber('-5')).toBeUndefined();
    expect(wholeNumber('6.5')).toBeUndefined();
    expect(wholeNumber('abc')).toBeUndefined();
  });

  it('numericPrefixRanges covers every int starting with the digits', () => {
    expect(numericPrefixRanges('0')).toEqual([[0, 0]]);
    expect(numericPrefixRanges('abc')).toEqual([]);
    expect(numericPrefixRanges('647').slice(0, 3)).toEqual([
      [647, 647],
      [6470, 6479],
      [64700, 64799],
    ]);
    // 647 × 10^6 is the last scale under the 32-bit maximum.
    expect(numericPrefixRanges('647')).toHaveLength(7);
  });

  it('tokenize splits on anything but letters and digits, capped at 8', () => {
    expect(tokenize('Smith-Jones, 12 Main St.')).toEqual([
      'Smith',
      'Jones',
      '12',
      'Main',
      'St',
    ]);
    expect(tokenize('José Ñandú')).toEqual(['José', 'Ñandú']);
    expect(tokenize('a b c d e f g h i j')).toHaveLength(8);
  });
});
