import { describe, expect, it } from 'vitest';
import type { DbCore } from '../core/dbCore.js';
import { mssqlDialect, mysqlDialect, pgDialect } from './dialect.js';
import {
  assertWhereDefined,
  buildWhere,
  renderExpr,
  type ExprRuntime,
} from './where.js';

const pg = pgDialect;
const mysql = mysqlDialect;

type Row = {
  id: number;
  name: string;
  age: number;
  active: boolean;
  bio: string | null;
};

describe('buildWhere', () => {
  it('returns empty for undefined input', () => {
    expect(buildWhere<Row>(undefined, pg)).toEqual({ sql: '', params: [] });
  });

  it('returns empty for empty object', () => {
    expect(buildWhere<Row>({}, pg)).toEqual({ sql: '', params: [] });
  });

  it('treats bare value as equality', () => {
    expect(buildWhere<Row>({ id: 1 }, pg)).toEqual({
      sql: '"id" = $1',
      params: [1],
    });
  });

  it('joins multiple bare values with AND', () => {
    const r = buildWhere<Row>({ id: 1, name: 'foo' }, pg);
    expect(r.sql).toBe('"id" = $1 AND "name" = $2');
    expect(r.params).toEqual([1, 'foo']);
  });

  it('renders comparison operators', () => {
    const r = buildWhere<Row>({ age: { gt: 18, lte: 65 }, id: { ne: 0 } }, pg);
    expect(r.sql).toBe('"age" > $1 AND "age" <= $2 AND "id" <> $3');
    expect(r.params).toEqual([18, 65, 0]);
  });

  it('renders LIKE', () => {
    expect(buildWhere<Row>({ name: { like: 'a%' } }, pg)).toEqual({
      sql: '"name" LIKE $1',
      params: ['a%'],
    });
  });

  it('renders IN', () => {
    expect(buildWhere<Row>({ id: { in: [1, 2, 3] } }, pg)).toEqual({
      sql: '"id" IN ($1, $2, $3)',
      params: [1, 2, 3],
    });
  });

  it('renders NOT IN', () => {
    expect(buildWhere<Row>({ id: { nin: [1, 2] } }, pg)).toEqual({
      sql: '"id" NOT IN ($1, $2)',
      params: [1, 2],
    });
  });

  it('treats empty IN as always-false', () => {
    expect(buildWhere<Row>({ id: { in: [] } }, pg)).toEqual({
      sql: '1 = 0',
      params: [],
    });
  });

  it('treats empty NOT IN as always-true', () => {
    expect(buildWhere<Row>({ id: { nin: [] } }, pg)).toEqual({
      sql: '1 = 1',
      params: [],
    });
  });

  it('translates eq null to IS NULL', () => {
    expect(buildWhere<Row>({ bio: { eq: null } }, pg)).toEqual({
      sql: '"bio" IS NULL',
      params: [],
    });
  });

  it('translates ne null to IS NOT NULL', () => {
    expect(buildWhere<Row>({ bio: { ne: null } }, pg)).toEqual({
      sql: '"bio" IS NOT NULL',
      params: [],
    });
  });

  it('translates bare null to IS NULL', () => {
    expect(buildWhere<Row>({ bio: null }, pg)).toEqual({
      sql: '"bio" IS NULL',
      params: [],
    });
  });

  it('mixes bare and operator forms across columns', () => {
    const r = buildWhere<Row>({ id: 1, age: { gt: 18 } }, pg);
    expect(r.sql).toBe('"id" = $1 AND "age" > $2');
    expect(r.params).toEqual([1, 18]);
  });

  it('skips undefined column conditions', () => {
    const r = buildWhere<Row>({ id: undefined, name: 'foo' }, pg);
    expect(r.sql).toBe('"name" = $1');
    expect(r.params).toEqual(['foo']);
  });

  it('skips undefined operator values', () => {
    const r = buildWhere<Row>({ age: { gt: undefined, lte: 65 } }, pg);
    expect(r.sql).toBe('"age" <= $1');
    expect(r.params).toEqual([65]);
  });

  it('uses dialect-specific placeholders and quoting', () => {
    const r = buildWhere<Row>({ id: 1, name: 'foo' }, mysql);
    expect(r.sql).toBe('`id` = ? AND `name` = ?');
    expect(r.params).toEqual([1, 'foo']);
  });

  // The Row type above models `bio: string | null`; these cases also need to
  // typecheck on rows that follow the `?:` convention (V = string | undefined)
  // and on strictly non-null columns. Type-only assertions: if these compile
  // without `as` casts, the typing gap is closed.
  type StrictRow = { id: number; name: string };
  type OptionalRow = { id: number; bio?: string };

  it('eq null typechecks on a strictly non-null column', () => {
    expect(buildWhere<StrictRow>({ id: { eq: null } }, pg)).toEqual({
      sql: '"id" IS NULL',
      params: [],
    });
  });

  it('bare null typechecks on a strictly non-null column', () => {
    expect(buildWhere<StrictRow>({ id: null }, pg)).toEqual({
      sql: '"id" IS NULL',
      params: [],
    });
  });

  it('eq null typechecks on an optional (?:) column', () => {
    expect(buildWhere<OptionalRow>({ bio: { eq: null } }, pg)).toEqual({
      sql: '"bio" IS NULL',
      params: [],
    });
  });

  it('ne null typechecks on an optional (?:) column', () => {
    expect(buildWhere<OptionalRow>({ bio: { ne: null } }, pg)).toEqual({
      sql: '"bio" IS NOT NULL',
      params: [],
    });
  });

  it('throws on unknown operator', () => {
    expect(() =>
      // @ts-expect-error testing runtime guard against a non-typed operator
      buildWhere<Row>({ age: { greaterThan: 18 } }, pg),
    ).toThrow(/unknown operator "greaterThan"/);
  });

  it('throws when in/nin given a non-array', () => {
    expect(() =>
      // @ts-expect-error testing runtime guard
      buildWhere<Row>({ id: { in: 1 } }, pg),
    ).toThrow(/expects an array/);
  });

  it('renders an or group joined with sibling column conditions', () => {
    const r = buildWhere<Row>(
      {
        active: true,
        or: [{ name: { like: 'a%' } }, { age: { gt: 65 } }],
      },
      pg,
    );
    expect(r.sql).toBe('"active" = $1 AND ("name" LIKE $2 OR "age" > $3)');
    expect(r.params).toEqual([true, 'a%', 65]);
  });

  it('renders a standalone or group', () => {
    const r = buildWhere<Row>({ or: [{ id: 1 }, { id: 2 }, { id: 3 }] }, pg);
    expect(r.sql).toBe('("id" = $1 OR "id" = $2 OR "id" = $3)');
    expect(r.params).toEqual([1, 2, 3]);
  });

  it('renders an and group', () => {
    const r = buildWhere<Row>(
      { and: [{ age: { gte: 18 } }, { age: { lte: 65 } }] },
      pg,
    );
    expect(r.sql).toBe('("age" >= $1 AND "age" <= $2)');
    expect(r.params).toEqual([18, 65]);
  });

  it('parenthesizes a multi-part AND branch inside an or group', () => {
    const r = buildWhere<Row>(
      {
        or: [{ name: { like: 'a%' } }, { age: { gt: 65 }, bio: { ne: null } }],
      },
      pg,
    );
    expect(r.sql).toBe(
      '("name" LIKE $1 OR ("age" > $2 AND "bio" IS NOT NULL))',
    );
    expect(r.params).toEqual(['a%', 65]);
  });

  it('nests groups arbitrarily', () => {
    const r = buildWhere<Row>(
      {
        active: true,
        or: [
          { name: { like: 'a%' } },
          { and: [{ age: { gt: 65 } }, { bio: { ne: null } }] },
        ],
      },
      pg,
    );
    expect(r.sql).toBe(
      '"active" = $1 AND ("name" LIKE $2 OR ("age" > $3 AND "bio" IS NOT NULL))',
    );
    expect(r.params).toEqual([true, 'a%', 65]);
  });

  it('continues placeholder numbering past the offset through groups', () => {
    const r = buildWhere<Row>({ or: [{ id: 1 }, { id: 2 }] }, pg, 5);
    expect(r.sql).toBe('("id" = $6 OR "id" = $7)');
    expect(r.params).toEqual([1, 2]);
  });

  it('skips empty or/and groups', () => {
    expect(buildWhere<Row>({ id: 1, or: [] }, pg)).toEqual({
      sql: '"id" = $1',
      params: [1],
    });
    expect(buildWhere<Row>({ id: 1, and: [] }, pg)).toEqual({
      sql: '"id" = $1',
      params: [1],
    });
  });

  it('skips empty branches within a group', () => {
    const r = buildWhere<Row>({ or: [{}, { id: 1 }, { id: 2 }] }, pg);
    expect(r.sql).toBe('("id" = $1 OR "id" = $2)');
    expect(r.params).toEqual([1, 2]);
  });

  it('throws when or/and is not an array', () => {
    expect(() =>
      // @ts-expect-error testing runtime guard
      buildWhere<Row>({ or: { id: 1 } }, pg),
    ).toThrow(/"or" expects an array/);
  });
});

describe('assertWhereDefined', () => {
  const orders = { tableName: 'orders' } as DbCore<{
    userId: number;
    status: string;
  }>;

  it('accepts a where with every value defined', () => {
    expect(() =>
      assertWhereDefined<Row>(
        {
          id: 1,
          bio: null,
          age: { gt: 18, ne: null },
          or: [{ name: 'a' }, { name: { in: ['b', 'c'] } }],
          exists: {
            table: orders,
            on: ['id', 'userId'],
            where: { status: 'x' },
          },
        },
        'update',
      ),
    ).not.toThrow();
  });

  it('accepts a missing or empty where (the empty-where guard handles those)', () => {
    expect(() => assertWhereDefined<Row>(undefined, 'delete')).not.toThrow();
    expect(() => assertWhereDefined<Row>({}, 'delete')).not.toThrow();
  });

  it('throws on an undefined column value', () => {
    expect(() =>
      assertWhereDefined<Row>({ id: undefined, name: 'a' }, 'update'),
    ).toThrow(/update 'where' has an undefined value for column "id"/);
  });

  it('throws on an undefined operator value', () => {
    expect(() =>
      assertWhereDefined<Row>({ age: { gt: undefined, lte: 65 } }, 'delete'),
    ).toThrow(
      /delete 'where' has an undefined value for operator "gt" on column "age"/,
    );
  });

  it('throws on an undefined value inside an and/or branch', () => {
    expect(() =>
      assertWhereDefined<Row>(
        { or: [{ id: 1 }, { and: [{ name: undefined }] }] },
        'update',
      ),
    ).toThrow(/column "name"/);
  });

  it('throws on an undefined value inside an EXISTS sub-filter', () => {
    expect(() =>
      assertWhereDefined<Row>(
        {
          notExists: [
            {
              table: orders,
              on: ['id', 'userId'],
              where: { status: undefined },
            },
          ],
        },
        'delete',
      ),
    ).toThrow(/column "status"/);
  });

  it('still skips a group key that is itself undefined', () => {
    expect(() =>
      assertWhereDefined<Row>(
        { id: 1, or: undefined, exists: undefined },
        'update',
      ),
    ).not.toThrow();
  });
});

describe('buildWhere — search', () => {
  type Person = { id: number; first: string; last: string; active: boolean };

  it('ANDs a search with the other conditions and numbers params in order', () => {
    const r = buildWhere<Person>(
      {
        active: true,
        search: { term: 'smi', strings: ['first', 'last'] },
        id: { gt: 10 },
      },
      pg,
    );
    expect(r.sql).toBe(
      `"active" = $1 AND ("first" ILIKE $2 ESCAPE '!' OR ` +
        `"last" ILIKE $3 ESCAPE '!') AND "id" > $4`,
    );
    expect(r.params).toEqual([true, '%smi%', '%smi%', 10]);
  });

  it('continues placeholder numbering from the offset', () => {
    const r = buildWhere<Person>(
      { search: { term: 'smi', strings: ['last'], match: 'prefix' } },
      mssqlDialect,
      2,
    );
    expect(r.sql).toBe("[last] LIKE @p3 ESCAPE '!'");
  });

  it('qualifies searched columns with the table when one is given', () => {
    const r = buildWhere<Person>(
      {
        search: { term: 'jo smi', strings: ['first', 'last'], match: 'words' },
      },
      mysql,
      0,
      'people',
    );
    expect(r.sql).toBe(
      'MATCH(`people`.`first`, `people`.`last`) AGAINST (? IN BOOLEAN MODE)',
    );
    expect(r.params).toEqual(['+jo* +smi*']);
  });

  it('composes inside an or group', () => {
    const r = buildWhere<Person>(
      {
        or: [
          { id: 7 },
          {
            search: { term: 'smi', strings: ['first', 'last'], match: 'exact' },
          },
        ],
      },
      pg,
    );
    expect(r.sql).toBe('("id" = $1 OR ("first" = $2 OR "last" = $3))');
  });

  it('searches the sub-table inside an EXISTS filter, by its alias', () => {
    type Order = { personId: number; note: string };
    const orders = { tableName: 'orders' } as DbCore<Order>;
    const r = buildWhere<Person>(
      {
        exists: {
          table: orders,
          on: ['id', 'personId'],
          where: { search: { term: 'rush', strings: ['note'] } },
        },
      },
      pg,
      0,
      undefined,
      'people',
    );
    expect(r.sql).toBe(
      'EXISTS (SELECT 1 FROM "orders" AS "_ex0" WHERE ' +
        `"_ex0"."personId" = "people"."id" AND ` +
        `"_ex0"."note" ILIKE $1 ESCAPE '!')`,
    );
  });

  it('adds nothing for a blank term, leaving the rest of the where', () => {
    const r = buildWhere<Person>(
      { active: true, search: { term: ' ', strings: ['last'] } },
      pg,
    );
    expect(r).toEqual({ sql: '"active" = $1', params: [true] });
  });
});

describe('assertWhereDefined — search', () => {
  type Person = { id: number; last: string };

  it('accepts a search that has a term', () => {
    expect(() =>
      assertWhereDefined<Person>(
        { search: { term: 'smi', strings: ['last'] } },
        'update',
      ),
    ).not.toThrow();
  });

  it('throws on a search with a blank or missing term', () => {
    for (const term of ['', '  ', undefined]) {
      expect(() =>
        assertWhereDefined<Person>(
          { id: 1, search: { term, strings: ['last'] } },
          'delete',
        ),
      ).toThrow(
        `altacore: delete 'where' has a search with no term ` +
          `(refusing to ignore the condition on a write).`,
      );
    }
  });
});

describe('renderExpr', () => {
  const orders = { tableName: 'orders' } as DbCore<{ userId: number }>;
  // Renders against pg with two params already bound ahead of it.
  const render = (expr: ExprRuntime, qualifier?: string, table?: string) => {
    const params: unknown[] = [];
    const out = renderExpr(expr, pg, qualifier, params, 2, table);
    return { ...out, params };
  };

  it('renders a column ref and a COALESCE, neither constant', () => {
    expect(render({ col: 'name' })).toEqual({
      sql: '"name"',
      constant: false,
      params: [],
    });
    expect(render({ coalesce: [{ alias: 'o', col: 'total' }, 0] })).toEqual({
      sql: 'COALESCE("o"."total", $3)',
      constant: false,
      params: [0],
    });
  });

  it('renders a case, numbering params across its branches', () => {
    expect(
      render(
        {
          case: [
            { when: { name: 'a', age: { gt: 1 } }, then: 0 },
            { when: { or: [{ name: 'b' }, { bio: null }] }, then: 1 },
          ],
          else: 2,
        },
        'u',
      ),
    ).toEqual({
      sql:
        'CASE WHEN "u"."name" = $3 AND "u"."age" > $4 THEN 0 ' +
        'WHEN ("u"."name" = $5 OR "u"."bio" IS NULL) THEN 1 ELSE 2 END',
      constant: false,
      params: ['a', 1, 'b'],
    });
  });

  it('is constant when no when names a column', () => {
    // Nothing to test, a blank search term, an empty in/nin, a search no
    // listed column can satisfy, and groups made only of those.
    const constants: ExprRuntime[] = [
      { case: [{ when: {}, then: 0 }] },
      { case: [{ then: 0 }] },
      { case: [{ when: { name: undefined }, then: 0 }] },
      {
        case: [{ when: { search: { term: ' ', strings: ['name'] } }, then: 0 }],
      },
      { case: [{ when: { id: { in: [] } }, then: 0 }], else: 1 },
      { case: [{ when: { id: { nin: [] } }, then: 0 }], else: 1 },
      {
        case: [
          {
            when: { search: { term: 'abc', numbers: ['id'], match: 'prefix' } },
            then: 0,
          },
        ],
      },
      {
        case: [
          { when: { or: [{ id: { in: [] } }, { and: [{}] }] }, then: 0 },
          { when: { and: [{ id: { nin: [] } }] }, then: 1 },
        ],
      },
    ];
    for (const expr of constants) {
      expect(render(expr).constant, JSON.stringify(expr)).toBe(true);
    }
    expect(render(constants[0]!).sql).toBe('CASE WHEN 1 = 1 THEN 0 END');
    expect(render(constants[4]!).sql).toBe('CASE WHEN 1 = 0 THEN 0 ELSE 1 END');
  });

  it('is not constant once any when reads the row', () => {
    const reading: ExprRuntime[] = [
      { case: [{ when: { name: 'a' }, then: 0 }] },
      { case: [{ when: { bio: null }, then: 0 }] },
      { case: [{ when: { bio: { ne: null } }, then: 0 }] },
      { case: [{ when: { id: { in: [1] } }, then: 0 }] },
      {
        case: [{ when: { search: { term: 'a', strings: ['name'] } }, then: 0 }],
      },
      {
        case: [
          {
            when: { exists: { table: orders, on: ['id', 'userId'] } },
            then: 0,
          },
        ],
      },
      {
        case: [{ when: { or: [{ id: { in: [] } }, { name: 'a' }] }, then: 0 }],
      },
      {
        case: [
          { when: {}, then: 0 },
          { when: { name: 'a' }, then: 1 },
        ],
      },
    ];
    for (const expr of reading) {
      expect(render(expr).constant, JSON.stringify(expr)).toBe(false);
    }
  });

  it('correlates an EXISTS with the qualifier, or with the table when given', () => {
    const expr: ExprRuntime = {
      case: [
        { when: { exists: { table: orders, on: ['id', 'userId'] } }, then: 0 },
      ],
    };
    expect(render(expr, 'page').sql).toBe(
      'CASE WHEN EXISTS (SELECT 1 FROM "orders" AS "_ex0" ' +
        'WHERE "_ex0"."userId" = "page"."id") THEN 0 END',
    );
    expect(render(expr, undefined, 'users').sql).toBe(
      'CASE WHEN EXISTS (SELECT 1 FROM "orders" AS "_ex0" ' +
        'WHERE "_ex0"."userId" = "users"."id") THEN 0 END',
    );
  });

  it('builds a full-text when per dialect', () => {
    const params: unknown[] = [];
    const out = renderExpr(
      {
        case: [
          {
            when: {
              search: {
                term: 'jo smi',
                strings: ['first', 'last'],
                match: 'words',
              },
            },
            then: 0,
          },
        ],
        else: 1,
      },
      mssqlDialect,
      undefined,
      params,
      0,
    );
    expect(out.sql).toBe(
      'CASE WHEN (CONTAINS(([first], [last]), @p1) AND ' +
        'CONTAINS(([first], [last]), @p2)) THEN 0 ELSE 1 END',
    );
    expect(params).toEqual(['"jo*"', '"smi*"']);
  });
});
