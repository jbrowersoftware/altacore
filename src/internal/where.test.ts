import { describe, expect, it } from 'vitest';
import type { DbCore } from '../core/dbCore.js';
import { assertWhereDefined, buildWhere, type SqlDialect } from './where.js';

const pg: SqlDialect = {
  placeholder: (i) => `$${i}`,
  quoteIdentifier: (name) => `"${name}"`,
  formatLimitOffset: () => '',
  returningStrategy: 'none',
  stringAgg: (expr, sep) => `STRING_AGG(${expr}, ${sep})`,
};

const mysql: SqlDialect = {
  placeholder: () => '?',
  quoteIdentifier: (name) => `\`${name}\``,
  formatLimitOffset: () => '',
  returningStrategy: 'none',
  stringAgg: (expr, sep) => `GROUP_CONCAT(${expr} SEPARATOR ${sep})`,
};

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
