import { describe, expect, it } from 'vitest';
import {
  buildCount,
  buildDelete,
  buildInsert,
  buildSelect,
  buildUpdate,
  type SelectInput,
} from './sql.js';
import { mssqlDialect, mysqlDialect, pgDialect } from './dialect.js';
import type { DbCore } from '../core/dbCore.js';

// Stub DbCore for join targets — buildSelect only reads `tableName`.
const stubDb = <T>(name: string): DbCore<T> =>
  ({ tableName: name }) as DbCore<T>;

type Row = {
  id: number;
  name: string;
  age: number;
  active: boolean;
  bio: string | null;
};

describe('buildSelect', () => {
  it('emits SELECT * with no clauses', () => {
    expect(buildSelect<Row>('users', pgDialect)).toEqual({
      sql: 'SELECT * FROM "users"',
      params: [],
    });
  });

  it('appends WHERE when provided', () => {
    expect(buildSelect<Row>('users', pgDialect, { where: { id: 1 } })).toEqual({
      sql: 'SELECT * FROM "users" WHERE "id" = $1',
      params: [1],
    });
  });

  it('appends LIMIT/OFFSET on pg', () => {
    expect(
      buildSelect<Row>('users', pgDialect, { limit: 10, offset: 5 }),
    ).toEqual({
      sql: 'SELECT * FROM "users" LIMIT 10 OFFSET 5',
      params: [],
    });
  });

  it('uses MSSQL OFFSET/FETCH with synthetic ORDER BY', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, { limit: 10, offset: 5 }),
    ).toEqual({
      sql: 'SELECT * FROM [users] ORDER BY (SELECT NULL) OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY',
      params: [],
    });
  });

  it('combines WHERE + LIMIT', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: { active: true },
        limit: 5,
      }),
    ).toEqual({
      sql: 'SELECT * FROM "users" WHERE "active" = $1 LIMIT 5',
      params: [true],
    });
  });

  it('appends ORDER BY (single column)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        orderBy: { col: 'age', direction: 'desc' },
      }),
    ).toEqual({
      sql: 'SELECT * FROM "users" ORDER BY "age" DESC',
      params: [],
    });
  });

  it('appends ORDER BY (multiple columns)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        orderBy: [{ col: 'age', direction: 'desc' }, { col: 'name' }],
      }),
    ).toEqual({
      sql: 'SELECT * FROM "users" ORDER BY "age" DESC, "name" ASC',
      params: [],
    });
  });

  it('combines WHERE + ORDER BY + LIMIT (pg)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: { active: true },
        orderBy: { col: 'name' },
        limit: 5,
      }),
    ).toEqual({
      sql: 'SELECT * FROM "users" WHERE "active" = $1 ORDER BY "name" ASC LIMIT 5',
      params: [true],
    });
  });

  it('mssql skips synthetic ORDER BY when one is provided', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        orderBy: { col: 'age', direction: 'desc' },
        limit: 10,
        offset: 5,
      }),
    ).toEqual({
      sql: 'SELECT * FROM [users] ORDER BY [age] DESC OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY',
      params: [],
    });
  });

  it('mssql adds synthetic ORDER BY when paginating without one', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, { limit: 10, offset: 5 }),
    ).toEqual({
      sql: 'SELECT * FROM [users] ORDER BY (SELECT NULL) OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY',
      params: [],
    });
  });

  it('projects a subset of columns when supplied', () => {
    expect(
      buildSelect<Row>('users', pgDialect, { columns: ['id', 'name'] }),
    ).toEqual({
      sql: 'SELECT "id", "name" FROM "users"',
      params: [],
    });
  });

  it('combines projected columns with WHERE / ORDER BY / LIMIT', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id', 'age'],
        where: { active: true },
        orderBy: { col: 'age', direction: 'desc' },
        limit: 5,
      }),
    ).toEqual({
      sql:
        'SELECT "id", "age" FROM "users" WHERE "active" = $1 ' +
        'ORDER BY "age" DESC LIMIT 5',
      params: [true],
    });
  });

  it('quotes projected columns per dialect', () => {
    expect(
      buildSelect<Row>('users', mysqlDialect, { columns: ['id', 'name'] }),
    ).toEqual({
      sql: 'SELECT `id`, `name` FROM `users`',
      params: [],
    });
  });

  it('throws when columns is an empty array', () => {
    expect(() => buildSelect<Row>('users', pgDialect, { columns: [] })).toThrow(
      /'columns' cannot be empty/,
    );
  });

  it('rejects non-integer or negative limit/offset', () => {
    expect(() => buildSelect<Row>('users', pgDialect, { limit: -1 })).toThrow(
      /limit must be a non-negative integer/,
    );
    expect(() => buildSelect<Row>('users', pgDialect, { limit: 1.5 })).toThrow(
      /limit must be a non-negative integer/,
    );
    expect(() => buildSelect<Row>('users', pgDialect, { offset: -1 })).toThrow(
      /offset must be a non-negative integer/,
    );
  });
});

describe('buildCount', () => {
  it('emits SELECT COUNT(*) with no clauses', () => {
    expect(buildCount<Row>('users', pgDialect)).toEqual({
      sql: 'SELECT COUNT(*) AS count FROM "users"',
      params: [],
    });
  });

  it('appends WHERE when provided', () => {
    expect(
      buildCount<Row>('users', pgDialect, { where: { active: true } }),
    ).toEqual({
      sql: 'SELECT COUNT(*) AS count FROM "users" WHERE "active" = $1',
      params: [true],
    });
  });

  it('quotes the table per dialect', () => {
    expect(buildCount<Row>('users', mysqlDialect).sql).toBe(
      'SELECT COUNT(*) AS count FROM `users`',
    );
    expect(buildCount<Row>('users', mssqlDialect).sql).toBe(
      'SELECT COUNT(*) AS count FROM [users]',
    );
  });

  it('emits JOIN clauses without projection aliases', () => {
    type Order = { id: number; userId: number; status: string };
    const orders = stubDb<Order>('orders');
    expect(
      buildCount<Row>('users', pgDialect, {
        where: { active: true },
        join: {
          table: orders,
          type: 'left',
          alias: 'o',
          on: ['id', 'userId'],
          select: { where: { status: 'paid' } },
        },
      }),
    ).toEqual({
      sql:
        'SELECT COUNT(*) AS count FROM "users" ' +
        'LEFT JOIN "orders" AS "o" ON "users"."id" = "o"."userId" AND "o"."status" = $1 ' +
        'WHERE "users"."active" = $2',
      params: ['paid', true],
    });
  });
});

describe('buildSelect with joins', () => {
  type Order = {
    id: number;
    userId: number;
    total: number;
    status: string;
  };
  type Item = { id: number; orderId: number; sku: string };

  const orders = stubDb<Order>('orders');
  const items = stubDb<Item>('items');

  it('emits a single INNER join with alias-prefixed projections', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id', 'name'],
        join: {
          table: orders,
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id', 'total'] },
        },
      }),
    ).toEqual({
      sql:
        'SELECT "users"."id", "users"."name", "o"."id" AS "o.id", "o"."total" AS "o.total" ' +
        'FROM "users" ' +
        'INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId"',
      params: [],
    });
  });

  it('uses <table>.* when outer columns are omitted', () => {
    const out = buildSelect<Row>('users', pgDialect, {
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id'] },
      },
    });
    expect(
      out.sql.startsWith('SELECT "users".*, "o"."id" AS "o.id" FROM'),
    ).toBe(true);
  });

  it('emits LEFT JOIN and AND-s join.where into the ON clause', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          type: 'left',
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id'], where: { status: 'paid' } },
        },
      }),
    ).toEqual({
      sql:
        'SELECT "users"."id", "o"."id" AS "o.id" FROM "users" ' +
        'LEFT JOIN "orders" AS "o" ON "users"."id" = "o"."userId" AND "o"."status" = $1',
      params: ['paid'],
    });
  });

  it('threads placeholder numbering across join WHERE and outer WHERE', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        where: { active: true },
        join: {
          table: orders,
          type: 'left',
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id'], where: { status: 'paid' } },
        },
      }).params,
    ).toEqual(['paid', true]);
  });

  it('emits multi-column ON pairs joined by AND', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          alias: 'o',
          on: [
            ['id', 'userId'],
            ['id', 'id'],
          ],
          select: { columns: ['id'] },
        },
      }).sql,
    ).toBe(
      'SELECT "users"."id", "o"."id" AS "o.id" FROM "users" ' +
        'INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId" AND "users"."id" = "o"."id"',
    );
  });

  it('emits nested joins with full alias path in projections, immediate parent in ON', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          alias: 'o',
          on: ['id', 'userId'],
          select: {
            columns: ['id'],
            join: {
              table: items,
              alias: 'it',
              on: ['id', 'orderId'],
              select: { columns: ['sku'] },
            },
          },
        },
      }).sql,
    ).toBe(
      'SELECT "users"."id", "o"."id" AS "o.id", "it"."sku" AS "o.it.sku" ' +
        'FROM "users" ' +
        'INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId" ' +
        'INNER JOIN "items" AS "it" ON "o"."id" = "it"."orderId"',
    );
  });

  it('emits multiple parallel joins (array form)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: [
          {
            table: orders,
            alias: 'o',
            on: ['id', 'userId'],
            select: { columns: ['id'] },
          },
          {
            table: items,
            type: 'left',
            alias: 'i',
            on: ['id', 'orderId'],
            select: { columns: ['sku'] },
          },
        ],
      }).sql,
    ).toBe(
      'SELECT "users"."id", "o"."id" AS "o.id", "i"."sku" AS "i.sku" ' +
        'FROM "users" ' +
        'INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId" ' +
        'LEFT JOIN "items" AS "i" ON "users"."id" = "i"."orderId"',
    );
  });

  it('supports RIGHT and FULL join keywords', () => {
    const opt = {
      columns: ['id'] as const,
      join: {
        table: orders,
        alias: 'o' as const,
        on: ['id', 'userId'] as const,
        select: { columns: ['id'] as const },
      },
    };
    expect(
      buildSelect<Row>('users', pgDialect, {
        ...opt,
        join: { ...opt.join, type: 'right' },
      }).sql,
    ).toContain('RIGHT JOIN');
    expect(
      buildSelect<Row>('users', pgDialect, {
        ...opt,
        join: { ...opt.join, type: 'full' },
      }).sql,
    ).toContain('FULL JOIN');
  });

  it('quotes identifiers per dialect (mysql backticks)', () => {
    expect(
      buildSelect<Row>('users', mysqlDialect, {
        columns: ['id'],
        join: {
          table: orders,
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id'] },
        },
      }).sql,
    ).toBe(
      'SELECT `users`.`id`, `o`.`id` AS `o.id` FROM `users` ' +
        'INNER JOIN `orders` AS `o` ON `users`.`id` = `o`.`userId`',
    );
  });

  it('quotes identifiers per dialect (mssql brackets, @p placeholders)', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        columns: ['id'],
        join: {
          table: orders,
          type: 'left',
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id'], where: { status: 'paid' } },
        },
      }),
    ).toEqual({
      sql:
        'SELECT [users].[id], [o].[id] AS [o.id] FROM [users] ' +
        'LEFT JOIN [orders] AS [o] ON [users].[id] = [o].[userId] AND [o].[status] = @p1',
      params: ['paid'],
    });
  });

  it('throws when a join supplies an empty on array', () => {
    expect(() =>
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          alias: 'o',
          on: [] as unknown as readonly [string, string],
          select: { columns: ['id'] },
        },
      }),
    ).toThrow(/join 'on' cannot be empty/);
  });

  it('throws when a join supplies an empty columns array', () => {
    expect(() =>
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: [] },
        },
      }),
    ).toThrow(/join 'select\.columns' cannot be empty/);
  });

  it('paginated join wraps the outer table in a subquery (LIMIT only)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id', 'name'],
        where: { active: true },
        join: {
          table: orders,
          type: 'left',
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id', 'total'], where: { status: 'paid' } },
        },
        limit: 10,
      }),
    ).toEqual({
      sql:
        'SELECT "page"."id", "page"."name", "o"."id" AS "o.id", "o"."total" AS "o.total" ' +
        'FROM (SELECT * FROM "users" WHERE "active" = $1 LIMIT 10) AS "page" ' +
        'LEFT JOIN "orders" AS "o" ON "page"."id" = "o"."userId" AND "o"."status" = $2',
      params: [true, 'paid'],
    });
  });

  it('paginated join honors OFFSET as well as LIMIT', () => {
    const out = buildSelect<Row>('users', pgDialect, {
      columns: ['id'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id'] },
      },
      limit: 10,
      offset: 20,
    });
    expect(out.sql).toContain(
      '(SELECT * FROM "users" LIMIT 10 OFFSET 20) AS "page"',
    );
    expect(out.sql).toContain('"page"."id" = "o"."userId"');
  });

  it('paginated join applies ORDER BY both inside (pagination) and outside (result ordering)', () => {
    const out = buildSelect<Row>('users', pgDialect, {
      columns: ['id'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id'] },
      },
      orderBy: { col: 'id', direction: 'desc' },
      limit: 5,
    });
    // Inner ORDER BY drives the pagination.
    expect(out.sql).toContain('ORDER BY "id" DESC LIMIT 5');
    // Outer ORDER BY keeps the post-join result rows in the same outer order.
    expect(out.sql.endsWith('ORDER BY "page"."id" DESC')).toBe(true);
  });

  it('paginated join keeps an alias-qualified orderBy out of the inner subquery', () => {
    // Regression: the joined alias only exists in the outer wrapper, not the
    // inner pagination subquery. Emitting "o"."total" inside the subquery
    // throws "multi-part identifier could not be bound" on SQL Server.
    const out = buildSelect<Row>('users', pgDialect, {
      columns: ['id'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['total'] },
      },
      orderBy: { alias: 'o', col: 'total', direction: 'desc' },
      limit: 10,
    });
    // Inner subquery has NO ORDER BY (the only entry referenced a joined alias).
    expect(out.sql).toContain('(SELECT * FROM "users" LIMIT 10) AS "page"');
    // Outer wrapper orders by the joined alias, which is bound there.
    expect(out.sql.endsWith('ORDER BY "o"."total" DESC')).toBe(true);
  });

  it('paginated join: inner ORDER BY keeps outer refs, drops joined refs; outer keeps both', () => {
    const out = buildSelect<Row>('users', pgDialect, {
      columns: ['id'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['total'] },
      },
      orderBy: [
        { col: 'age', direction: 'desc' },
        { alias: 'o', col: 'total' },
      ],
      limit: 10,
    });
    // Inner: only the outer column drives pagination.
    expect(out.sql).toContain(
      '(SELECT * FROM "users" ORDER BY "age" DESC LIMIT 10) AS "page"',
    );
    // Outer: full ordering — outer col via page alias, joined col via its alias.
    expect(
      out.sql.endsWith('ORDER BY "page"."age" DESC, "o"."total" ASC'),
    ).toBe(true);
  });

  it('paginated join on mssql: all-joined orderBy leaves inner with synthetic order', () => {
    const out = buildSelect<Row>('users', mssqlDialect, {
      columns: ['id'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['total'] },
      },
      orderBy: { alias: 'o', col: 'total', direction: 'desc' },
      limit: 10,
      offset: 5,
    });
    // The joined ref can't live in the subquery; MSSQL still requires an
    // ORDER BY for OFFSET/FETCH, so the synthetic one is emitted there.
    expect(out.sql).toContain(
      '(SELECT * FROM [users] ORDER BY (SELECT NULL) OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY) AS [page]',
    );
    expect(out.sql.endsWith('ORDER BY [o].[total] DESC')).toBe(true);
  });

  it('paginated join with no outer columns falls back to page.*', () => {
    const out = buildSelect<Row>('users', pgDialect, {
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id'] },
      },
      limit: 5,
    });
    expect(out.sql.startsWith('SELECT "page".*, "o"."id" AS "o.id" FROM')).toBe(
      true,
    );
  });

  it('paginated join on mssql injects the synthetic ORDER BY inside the subquery', () => {
    // OFFSET/FETCH requires ORDER BY; the inner subquery is what paginates,
    // so the synthetic order goes there — not on the outer SELECT.
    const out = buildSelect<Row>('users', mssqlDialect, {
      columns: ['id'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id'] },
      },
      limit: 10,
      offset: 5,
    });
    expect(out.sql).toContain(
      '(SELECT * FROM [users] ORDER BY (SELECT NULL) OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY) AS [page]',
    );
  });

  it('paginated join threads placeholders: outer WHERE first, then join WHERE', () => {
    const out = buildSelect<Row>('users', pgDialect, {
      columns: ['id'],
      where: { active: true },
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id'], where: { status: 'paid' } },
      },
      limit: 10,
    });
    // Order: outer.where ($1) inside the subquery, then join.where ($2) in ON.
    expect(out.params).toEqual([true, 'paid']);
    expect(out.sql).toContain('WHERE "active" = $1 LIMIT 10');
    expect(out.sql).toContain('AND "o"."status" = $2');
  });

  it('throws on an invalid join type', () => {
    // Cast bypasses the literal-union check so we can exercise the runtime
    // guard. Consumers writing TypeScript can't actually pass an invalid
    // type because the JoinType union narrows it at the call site.
    expect(() =>
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          type: 'cross' as 'inner',
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id'] },
        },
      }),
    ).toThrow(/invalid join type "cross"/);
  });
});

describe('buildSelect — qualified orderBy & COALESCE', () => {
  type Order = { id: number; userId: number; total: number; status: string };
  const orders = stubDb<Order>('orders');

  it('orders by a joined alias column (qualified)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id'] },
        },
        orderBy: [
          { alias: 'o', col: 'total', direction: 'desc' },
          { col: 'name' },
        ],
      }).sql,
    ).toBe(
      'SELECT "users"."id", "o"."id" AS "o.id" FROM "users" ' +
        'INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId" ' +
        'ORDER BY "o"."total" DESC, "users"."name" ASC',
    );
  });

  it('orders by COALESCE(col, fallback) — single table', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        orderBy: { coalesce: [{ col: 'bio' }, ''], direction: 'asc' },
      }),
    ).toEqual({
      sql: 'SELECT * FROM "users" ORDER BY COALESCE("bio", $1) ASC',
      params: [''],
    });
  });

  it('numbers COALESCE order params after the WHERE params', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: { active: true },
        orderBy: { coalesce: [{ col: 'bio' }, 'z'] },
      }),
    ).toEqual({
      sql: 'SELECT * FROM "users" WHERE "active" = $1 ORDER BY COALESCE("bio", $2) ASC',
      params: [true, 'z'],
    });
  });

  it('keeps COALESCE order params before LIMIT/FETCH on mssql', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        orderBy: { coalesce: [{ col: 'bio' }, 'z'] },
        limit: 5,
      }),
    ).toEqual({
      sql: 'SELECT * FROM [users] ORDER BY COALESCE([bio], @p1) ASC OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY',
      params: ['z'],
    });
  });
});

describe('buildSelect — case expressions', () => {
  type Order = { id: number; userId: number; total: number; status: string };
  const orders = stubDb<Order>('orders');
  const ordersJoin = {
    table: orders,
    alias: 'o',
    on: ['id', 'userId'],
    select: { columns: ['total'] },
  } as const;

  // Names that start with the term, then names or bios that hold it, then
  // the rest: the ranking a search box sorts by.
  const rank = (term: string | undefined) =>
    ({
      case: [
        {
          when: { search: { term, strings: ['name'], match: 'prefix' } },
          then: 0,
        },
        { when: { search: { term, strings: ['name', 'bio'] } }, then: 1 },
      ],
      else: 2,
    }) as const;

  describe('orderBy', () => {
    it('orders by CASE WHEN … THEN n ELSE n END', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          orderBy: {
            case: [
              { when: { active: true }, then: 0 },
              { when: { age: { gte: 65 }, bio: null }, then: 1 },
            ],
            else: 2,
          },
        }),
      ).toEqual({
        sql:
          'SELECT * FROM "users" ORDER BY CASE WHEN "active" = $1 THEN 0 ' +
          'WHEN "age" >= $2 AND "bio" IS NULL THEN 1 ELSE 2 END ASC',
        params: [true, 65],
      });
    });

    it('omits ELSE when there is none, and honors direction', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          orderBy: {
            case: [{ when: { active: true }, then: 1 }],
            direction: 'desc',
          },
        }).sql,
      ).toBe(
        'SELECT * FROM "users" ORDER BY CASE WHEN "active" = $1 THEN 1 END DESC',
      );
    });

    it('writes then/else as literals, negative and fractional included', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          orderBy: {
            case: [{ when: { active: true }, then: -1 }],
            else: 2.5,
          },
        }),
      ).toEqual({
        sql: 'SELECT * FROM "users" ORDER BY CASE WHEN "active" = $1 THEN -1 ELSE 2.5 END ASC',
        params: [true],
      });
    });

    it('numbers its params after WHERE and before later order entries', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          where: { active: true },
          orderBy: [
            { case: [{ when: { age: { lt: 18 } }, then: 0 }], else: 1 },
            { coalesce: [{ col: 'bio' }, 'z'] },
            { col: 'id' },
          ],
        }),
      ).toEqual({
        sql:
          'SELECT * FROM "users" WHERE "active" = $1 ' +
          'ORDER BY CASE WHEN "age" < $2 THEN 0 ELSE 1 END ASC, ' +
          'COALESCE("bio", $3) ASC, "id" ASC',
        params: [true, 18, 'z'],
      });
    });

    it('ranks a search: prefix hits, then contains hits, then the rest', () => {
      expect(
        buildSelect<Row>('users', mssqlDialect, {
          where: { active: true },
          orderBy: [rank('jo'), { col: 'name' }],
          limit: 10,
        }),
      ).toEqual({
        sql:
          'SELECT * FROM [users] WHERE [active] = @p1 ' +
          "ORDER BY CASE WHEN [name] LIKE @p2 ESCAPE '!' THEN 0 " +
          "WHEN ([name] LIKE @p3 ESCAPE '!' OR [bio] LIKE @p4 ESCAPE '!') " +
          'THEN 1 ELSE 2 END ASC, [name] ASC ' +
          'OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY',
        params: [true, 'jo%', '%jo%', '%jo%'],
      });
    });

    it('keeps positional params in SQL order (mysql)', () => {
      expect(
        buildSelect<Row>('users', mysqlDialect, {
          where: { active: true },
          orderBy: [rank('jo'), { col: 'name' }],
          limit: 10,
        }),
      ).toEqual({
        sql:
          'SELECT * FROM `users` WHERE `active` = ? ' +
          "ORDER BY CASE WHEN `name` LIKE ? ESCAPE '!' THEN 0 " +
          "WHEN (`name` LIKE ? ESCAPE '!' OR `bio` LIKE ? ESCAPE '!') " +
          'THEN 1 ELSE 2 END ASC, `name` ASC LIMIT 10',
        params: [true, 'jo%', '%jo%', '%jo%'],
      });
    });

    it('treats a when with nothing to test as true for every row', () => {
      // The second branch still reads the row, so the expression stays.
      expect(
        buildSelect<Row>('users', pgDialect, {
          orderBy: {
            case: [
              { when: { age: { gt: 65 } }, then: 0 },
              { when: { name: undefined }, then: 1 },
            ],
          },
        }).sql,
      ).toBe(
        'SELECT * FROM "users" ORDER BY CASE WHEN "age" > $1 THEN 0 ' +
          'WHEN 1 = 1 THEN 1 END ASC',
      );
    });

    it('leaves out a case that reads no column, with the params it bound', () => {
      // A blank term empties every when: the rank is the same for all rows.
      expect(
        buildSelect<Row>('users', pgDialect, {
          where: { active: true },
          orderBy: [rank(''), { coalesce: [{ col: 'bio' }, 'z'] }],
        }),
      ).toEqual({
        sql: 'SELECT * FROM "users" WHERE "active" = $1 ORDER BY COALESCE("bio", $2) ASC',
        params: [true, 'z'],
      });
    });

    it('emits no ORDER BY when the only entry reads no column', () => {
      expect(
        buildSelect<Row>('users', pgDialect, { orderBy: rank(undefined) }),
      ).toEqual({ sql: 'SELECT * FROM "users"', params: [] });
      // An empty `in` matches nothing, an empty `nin` everything: constants.
      expect(
        buildSelect<Row>('users', pgDialect, {
          orderBy: {
            case: [
              { when: { id: { in: [] } }, then: 0 },
              { when: { id: { nin: [] } }, then: 1 },
            ],
          },
        }),
      ).toEqual({ sql: 'SELECT * FROM "users"', params: [] });
    });

    it('falls back to the synthetic order on mssql when the case is left out', () => {
      // SQL Server rejects an ORDER BY expression that names no column, and
      // OFFSET/FETCH still needs an ORDER BY.
      expect(
        buildSelect<Row>('users', mssqlDialect, {
          orderBy: rank(' '),
          limit: 10,
        }),
      ).toEqual({
        sql: 'SELECT * FROM [users] ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY',
        params: [],
      });
    });

    it('keeps a case when a constant sits beside a column condition', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          orderBy: {
            case: [{ when: { id: { in: [] }, name: 'x' }, then: 0 }],
            else: 1,
          },
        }),
      ).toEqual({
        sql: 'SELECT * FROM "users" ORDER BY CASE WHEN 1 = 0 AND "name" = $1 THEN 0 ELSE 1 END ASC',
        params: ['x'],
      });
    });

    it('correlates an EXISTS in a when with the table (single table)', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          orderBy: {
            case: [
              {
                when: {
                  exists: {
                    table: orders,
                    on: ['id', 'userId'],
                    where: { status: 'paid' },
                  },
                },
                then: 0,
              },
              {
                when: { exists: { table: orders, on: ['id', 'userId'] } },
                then: 1,
              },
            ],
            else: 2,
          },
        }),
      ).toEqual({
        sql:
          'SELECT * FROM "users" ORDER BY CASE ' +
          'WHEN EXISTS (SELECT 1 FROM "orders" AS "_ex0" WHERE ' +
          '"_ex0"."userId" = "users"."id" AND "_ex0"."status" = $1) THEN 0 ' +
          'WHEN EXISTS (SELECT 1 FROM "orders" AS "_ex1" WHERE ' +
          '"_ex1"."userId" = "users"."id") THEN 1 ELSE 2 END ASC',
        params: ['paid'],
      });
    });

    it('qualifies when-conditions by the outer table under a join', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          columns: ['id'],
          join: ordersJoin,
          orderBy: [
            { case: [{ when: { name: 'x' }, then: 0 }], else: 1 },
            { alias: 'o', col: 'total', direction: 'desc' },
          ],
        }),
      ).toEqual({
        sql:
          'SELECT "users"."id", "o"."total" AS "o.total" FROM "users" ' +
          'INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId" ' +
          'ORDER BY CASE WHEN "users"."name" = $1 THEN 0 ELSE 1 END ASC, ' +
          '"o"."total" DESC',
        params: ['x'],
      });
    });
  });

  describe('paginated joins', () => {
    it('computes the case in the subquery and sorts the wrapper by that column', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          where: { active: true },
          join: {
            ...ordersJoin,
            select: { columns: ['total'], where: { status: 'paid' } },
          },
          orderBy: [
            {
              case: [{ when: { name: 'x' }, then: 0 }],
              else: 1,
              direction: 'desc',
            },
            { alias: 'o', col: 'total' },
            { col: 'id' },
          ],
          limit: 10,
        }),
      ).toEqual({
        sql:
          'SELECT "page".*, "o"."total" AS "o.total" FROM (' +
          'SELECT *, CASE WHEN "name" = $1 THEN 0 ELSE 1 END AS "_altacore_ord0" ' +
          'FROM "users" WHERE "active" = $2 ' +
          'ORDER BY CASE WHEN "name" = $3 THEN 0 ELSE 1 END DESC, "id" ASC ' +
          'LIMIT 10) AS "page" ' +
          'INNER JOIN "orders" AS "o" ON "page"."id" = "o"."userId" ' +
          'AND "o"."status" = $4 ' +
          'ORDER BY "page"."_altacore_ord0" DESC, "o"."total" ASC, "page"."id" ASC',
        params: ['x', true, 'x', 'paid'],
        // `page.*` returns the computed column with the table's own.
        internalColumns: ['_altacore_ord0'],
      });
    });

    it('names each case of several, in order', () => {
      const out = buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: ordersJoin,
        orderBy: [
          { case: [{ when: { active: true }, then: 0 }], else: 1 },
          { col: 'name' },
          { case: [{ when: { bio: null }, then: 0 }], else: 1 },
        ],
        limit: 5,
      });
      expect(out.sql).toContain(
        'SELECT *, CASE WHEN "active" = $1 THEN 0 ELSE 1 END AS "_altacore_ord0", ' +
          'CASE WHEN "bio" IS NULL THEN 0 ELSE 1 END AS "_altacore_ord1" FROM "users"',
      );
      expect(
        out.sql.endsWith(
          'ORDER BY "page"."_altacore_ord0" ASC, "page"."name" ASC, ' +
            '"page"."_altacore_ord1" ASC',
        ),
      ).toBe(true);
      expect(out.params).toEqual([true, true]);
      // The outer columns are named, so the computed ones never leave `page`.
      expect(out.internalColumns).toBeUndefined();
    });

    it('still sorts the wrapper by the column when the case reads no column', () => {
      // The subquery cannot order by the constant; the wrapper orders by the
      // column that holds it, which is a column like any other.
      expect(
        buildSelect<Row>('users', mssqlDialect, {
          columns: ['id'],
          join: ordersJoin,
          orderBy: rank(''),
          limit: 10,
        }),
      ).toEqual({
        sql:
          'SELECT [page].[id], [o].[total] AS [o.total] FROM (' +
          'SELECT *, CASE WHEN 1 = 1 THEN 0 WHEN 1 = 1 THEN 1 ELSE 2 END AS [_altacore_ord0] ' +
          'FROM [users] ORDER BY (SELECT NULL) ' +
          'OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY) AS [page] ' +
          'INNER JOIN [orders] AS [o] ON [page].[id] = [o].[userId] ' +
          'ORDER BY [page].[_altacore_ord0] ASC',
        params: [],
      });
    });

    it('reports no internal columns when nothing is computed', () => {
      const out = buildSelect<Row>('users', pgDialect, {
        join: ordersJoin,
        orderBy: { col: 'name' },
        limit: 5,
      });
      expect(out).not.toHaveProperty('internalColumns');
    });
  });

  describe('keyset', () => {
    it('seeks and orders by a case key', () => {
      const key = { case: [{ when: { active: true }, then: 0 }], else: 1 };
      expect(
        buildSelect<Row>('users', pgDialect, {
          keyset: {
            keys: [{ expr: key }, { expr: { col: 'id' } }],
            after: [0, 40],
            limit: 5,
          },
        }),
      ).toEqual({
        sql:
          'SELECT * FROM "users" WHERE (' +
          'CASE WHEN "active" = $1 THEN 0 ELSE 1 END > $2 OR ' +
          '(CASE WHEN "active" = $3 THEN 0 ELSE 1 END = $4 AND "id" > $5)) ' +
          'ORDER BY CASE WHEN "active" = $6 THEN 0 ELSE 1 END ASC, "id" ASC ' +
          'LIMIT 5',
        params: [true, 0, true, 0, 40, true],
      });
    });
  });

  describe('aggregates and groupBy', () => {
    it('sums and counts the rows that meet a condition', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          columns: ['active'],
          where: { age: { gt: 18 } },
          groupBy: { col: 'active' },
          aggregates: [
            {
              fn: 'sum',
              arg: { case: [{ when: { bio: null }, then: 1 }], else: 0 },
              as: 'noBio',
            },
            {
              fn: 'count',
              arg: { case: [{ when: { name: { like: 'A%' } }, then: 1 }] },
              as: 'startsWithA',
            },
          ],
        }),
      ).toEqual({
        sql:
          'SELECT "active", ' +
          'SUM(CASE WHEN "bio" IS NULL THEN 1 ELSE 0 END) AS "noBio", ' +
          'COUNT(CASE WHEN "name" LIKE $1 THEN 1 END) AS "startsWithA" ' +
          'FROM "users" WHERE "age" > $2 GROUP BY "active"',
        // The SELECT list comes first, so its params do too.
        params: ['A%', 18],
      });
    });

    it('keeps a case that reads no column inside an aggregate', () => {
      // Valid in a SELECT list on every engine, and the count is still right.
      expect(
        buildSelect<Row>('users', pgDialect, {
          columns: ['active'],
          groupBy: { col: 'active' },
          aggregates: [
            {
              fn: 'sum',
              arg: { case: [{ when: { name: undefined }, then: 1 }], else: 0 },
              as: 'n',
            },
          ],
        }).sql,
      ).toBe(
        'SELECT "active", SUM(CASE WHEN 1 = 1 THEN 1 ELSE 0 END) AS "n" ' +
          'FROM "users" GROUP BY "active"',
      );
    });

    it('qualifies an aggregate case under a join', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          columns: ['id'],
          join: { table: orders, alias: 'o', on: ['id', 'userId'] },
          groupBy: { col: 'id' },
          aggregates: [
            {
              fn: 'max',
              arg: { case: [{ when: { active: true }, then: 1 }], else: 0 },
              as: 'flag',
            },
          ],
        }).sql,
      ).toBe(
        'SELECT "users"."id", ' +
          'MAX(CASE WHEN "users"."active" = $1 THEN 1 ELSE 0 END) AS "flag" ' +
          'FROM "users" INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId" ' +
          'GROUP BY "users"."id"',
      );
    });

    it('groups by a case beside a column', () => {
      const minor = { case: [{ when: { age: { lt: 18 } }, then: 1 }], else: 0 };
      expect(
        buildSelect<Row>('users', pgDialect, {
          columns: ['active'],
          groupBy: [{ col: 'active' }, minor],
          aggregates: [
            // The grouped value itself, read back through an aggregate.
            { fn: 'min', arg: minor, as: 'minor' },
            { fn: 'count', arg: '*', as: 'n' },
          ],
        }),
      ).toEqual({
        sql:
          'SELECT "active", ' +
          'MIN(CASE WHEN "age" < $1 THEN 1 ELSE 0 END) AS "minor", ' +
          'COUNT(*) AS "n" FROM "users" ' +
          'GROUP BY "active", CASE WHEN "age" < $2 THEN 1 ELSE 0 END',
        params: [18, 18],
      });
    });

    it('leaves a case that reads no column out of GROUP BY', () => {
      expect(
        buildSelect<Row>('users', pgDialect, {
          columns: ['active'],
          groupBy: [
            { col: 'active' },
            { case: [{ when: { name: undefined }, then: 0 }], else: 1 },
          ],
        }).sql,
      ).toBe('SELECT "active" FROM "users" GROUP BY "active"');
    });
  });

  describe('validation', () => {
    const orderBy = (expr: unknown) => () =>
      buildSelect<Row>('users', pgDialect, { orderBy: expr as never });

    it('rejects a case with no branches', () => {
      expect(orderBy({ case: [] })).toThrow(
        /'case' needs at least one \{ when, then \} branch/,
      );
      expect(orderBy({ case: 'name' })).toThrow(/needs at least one/);
    });

    it('rejects a branch that is not an object', () => {
      expect(orderBy({ case: [null] })).toThrow(
        /each 'case' branch must be a \{ when, then \} object/,
      );
    });

    it('rejects a then or else that is not a finite number', () => {
      const when = { active: true };
      expect(
        orderBy({ case: [{ when, then: '0; DROP TABLE users' }] }),
      ).toThrow(/case 'then' must be a finite number \(got string\)/);
      expect(orderBy({ case: [{ when }] })).toThrow(/got undefined/);
      expect(orderBy({ case: [{ when, then: NaN }] })).toThrow(/got NaN/);
      expect(orderBy({ case: [{ when, then: 0 }], else: Infinity })).toThrow(
        /case 'else' must be a finite number \(got Infinity\)/,
      );
      expect(orderBy({ case: [{ when, then: 0 }], else: null })).toThrow(
        /case 'else' must be a finite number \(got object\)/,
      );
    });
  });
});

describe('buildSelect — groupBy', () => {
  type Order = { id: number; userId: number; total: number; status: string };
  const orders = stubDb<Order>('orders');

  it('emits GROUP BY for a single column (single table)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['active'],
        groupBy: { col: 'active' },
      }).sql,
    ).toBe('SELECT "active" FROM "users" GROUP BY "active"');
  });

  it('orders WHERE / GROUP BY / ORDER BY and threads params', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['active'],
        where: { age: { gt: 18 } },
        groupBy: { col: 'active' },
        orderBy: { col: 'active' },
      }),
    ).toEqual({
      sql: 'SELECT "active" FROM "users" WHERE "age" > $1 GROUP BY "active" ORDER BY "active" ASC',
      params: [18],
    });
  });

  it('groups by outer and joined alias columns', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id'] },
        },
        groupBy: [{ col: 'id' }, { alias: 'o', col: 'status' }],
      }).sql,
    ).toBe(
      'SELECT "users"."id", "o"."id" AS "o.id" FROM "users" ' +
        'INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId" ' +
        'GROUP BY "users"."id", "o"."status"',
    );
  });

  it('quotes GROUP BY per dialect (mysql)', () => {
    expect(
      buildSelect<Row>('users', mysqlDialect, {
        columns: ['active'],
        groupBy: { col: 'active' },
      }).sql,
    ).toBe('SELECT `active` FROM `users` GROUP BY `active`');
  });
});

describe('buildSelect — aggregates', () => {
  type Order = { id: number; userId: number; total: number; status: string };
  const orders = stubDb<Order>('orders');

  it('emits COUNT(*) alongside a grouped column', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['active'],
        groupBy: { col: 'active' },
        aggregates: [{ fn: 'count', arg: '*', as: 'n' }],
      }).sql,
    ).toBe('SELECT "active", COUNT(*) AS "n" FROM "users" GROUP BY "active"');
  });

  it('emits COUNT(DISTINCT col)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['active'],
        groupBy: { col: 'active' },
        aggregates: [
          { fn: 'count', arg: { col: 'id' }, distinct: true, as: 'ids' },
        ],
      }).sql,
    ).toBe(
      'SELECT "active", COUNT(DISTINCT "id") AS "ids" FROM "users" GROUP BY "active"',
    );
  });

  it('emits SUM and threads WHERE params after (param-less) aggregate', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['active'],
        where: { age: { gt: 18 } },
        groupBy: { col: 'active' },
        aggregates: [{ fn: 'sum', arg: { col: 'age' }, as: 'totalAge' }],
      }),
    ).toEqual({
      sql:
        'SELECT "active", SUM("age") AS "totalAge" FROM "users" ' +
        'WHERE "age" > $1 GROUP BY "active"',
      params: [18],
    });
  });

  it('counts a DISTINCT joined-alias column with GROUP BY on the outer table', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id'] },
        },
        groupBy: { col: 'id' },
        aggregates: [
          {
            fn: 'count',
            arg: { alias: 'o', col: 'id' },
            distinct: true,
            as: 'orderCount',
          },
        ],
      }).sql,
    ).toBe(
      'SELECT "users"."id", "o"."id" AS "o.id", ' +
        'COUNT(DISTINCT "o"."id") AS "orderCount" FROM "users" ' +
        'INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId" ' +
        'GROUP BY "users"."id"',
    );
  });

  it('numbers a COALESCE aggregate arg before the WHERE params', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['active'],
        where: { active: true },
        groupBy: { col: 'active' },
        aggregates: [
          { fn: 'sum', arg: { coalesce: [{ col: 'age' }, 0] }, as: 's' },
        ],
      }),
    ).toEqual({
      sql:
        'SELECT "active", SUM(COALESCE("age", $1)) AS "s" FROM "users" ' +
        'WHERE "active" = $2 GROUP BY "active"',
      params: [0, true],
    });
  });

  it('quotes aggregate output + DISTINCT col per dialect (mssql)', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        columns: ['active'],
        groupBy: { col: 'active' },
        aggregates: [
          { fn: 'count', arg: { col: 'id' }, distinct: true, as: 'ids' },
        ],
      }).sql,
    ).toBe(
      'SELECT [active], COUNT(DISTINCT [id]) AS [ids] FROM [users] GROUP BY [active]',
    );
  });

  it('emits STRING_AGG with a bound separator (pg)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['active'],
        groupBy: { col: 'active' },
        aggregates: [
          {
            fn: 'stringAgg',
            arg: { col: 'name' },
            separator: ', ',
            as: 'names',
          },
        ],
      }),
    ).toEqual({
      sql:
        'SELECT "active", STRING_AGG("name", $1) AS "names" FROM "users" ' +
        'GROUP BY "active"',
      params: [', '],
    });
  });

  it('emits GROUP_CONCAT(... SEPARATOR ?) on mysql', () => {
    expect(
      buildSelect<Row>('users', mysqlDialect, {
        columns: ['active'],
        groupBy: { col: 'active' },
        aggregates: [
          {
            fn: 'stringAgg',
            arg: { col: 'name' },
            separator: ', ',
            as: 'names',
          },
        ],
      }),
    ).toEqual({
      sql:
        'SELECT `active`, GROUP_CONCAT(`name` SEPARATOR ?) AS `names` ' +
        'FROM `users` GROUP BY `active`',
      params: [', '],
    });
  });

  it('emits STRING_AGG on mssql with @p separator', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        columns: ['active'],
        groupBy: { col: 'active' },
        aggregates: [
          {
            fn: 'stringAgg',
            arg: { col: 'name' },
            separator: '; ',
            as: 'names',
          },
        ],
      }),
    ).toEqual({
      sql:
        'SELECT [active], STRING_AGG([name], @p1) AS [names] FROM [users] ' +
        'GROUP BY [active]',
      params: ['; '],
    });
  });
});

describe('buildSelect — EXISTS / NOT EXISTS', () => {
  type Order = { id: number; userId: number; total: number; status: string };
  type Item = { id: number; orderId: number; sku: string };
  const orders = stubDb<Order>('orders');
  const items = stubDb<Item>('items');

  it('emits a correlated EXISTS with the outer column qualified', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: { exists: { table: orders, on: ['id', 'userId'] } },
      }),
    ).toEqual({
      sql:
        'SELECT * FROM "users" WHERE EXISTS (SELECT 1 FROM "orders" AS "_ex0" ' +
        'WHERE "_ex0"."userId" = "users"."id")',
      params: [],
    });
  });

  it('emits NOT EXISTS with an extra alias-scoped sub-filter', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: {
          notExists: {
            table: orders,
            on: ['id', 'userId'],
            where: { status: 'paid' },
          },
        },
      }),
    ).toEqual({
      sql:
        'SELECT * FROM "users" WHERE NOT EXISTS (SELECT 1 FROM "orders" AS "_ex0" ' +
        'WHERE "_ex0"."userId" = "users"."id" AND "_ex0"."status" = $1)',
      params: ['paid'],
    });
  });

  it('threads params across a column condition and the EXISTS sub-filter', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: {
          active: true,
          exists: {
            table: orders,
            on: ['id', 'userId'],
            where: { total: { gt: 100 } },
          },
        },
      }),
    ).toEqual({
      sql:
        'SELECT * FROM "users" WHERE "active" = $1 AND EXISTS ' +
        '(SELECT 1 FROM "orders" AS "_ex0" WHERE "_ex0"."userId" = "users"."id" ' +
        'AND "_ex0"."total" > $2)',
      params: [true, 100],
    });
  });

  it('gives each EXISTS in an array a unique alias', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: {
          exists: [
            { table: orders, on: ['id', 'userId'] },
            { table: items, on: ['id', 'orderId'] },
          ],
        },
      }).sql,
    ).toBe(
      'SELECT * FROM "users" WHERE ' +
        'EXISTS (SELECT 1 FROM "orders" AS "_ex0" WHERE "_ex0"."userId" = "users"."id") ' +
        'AND EXISTS (SELECT 1 FROM "items" AS "_ex1" WHERE "_ex1"."orderId" = "users"."id")',
    );
  });

  it('supports multi-column correlation', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: {
          exists: {
            table: orders,
            on: [
              ['id', 'userId'],
              ['age', 'total'],
            ],
          },
        },
      }).sql,
    ).toBe(
      'SELECT * FROM "users" WHERE EXISTS (SELECT 1 FROM "orders" AS "_ex0" ' +
        'WHERE "_ex0"."userId" = "users"."id" AND "_ex0"."total" = "users"."age")',
    );
  });

  it('works inside an OR group', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: {
          or: [
            { active: true },
            { exists: { table: orders, on: ['id', 'userId'] } },
          ],
        },
      }),
    ).toEqual({
      sql:
        'SELECT * FROM "users" WHERE ("active" = $1 OR EXISTS ' +
        '(SELECT 1 FROM "orders" AS "_ex0" WHERE "_ex0"."userId" = "users"."id"))',
      params: [true],
    });
  });

  it('quotes the EXISTS subquery per dialect (mssql)', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        where: {
          exists: {
            table: orders,
            on: ['id', 'userId'],
            where: { status: 'paid' },
          },
        },
      }),
    ).toEqual({
      sql:
        'SELECT * FROM [users] WHERE EXISTS (SELECT 1 FROM [orders] AS [_ex0] ' +
        'WHERE [_ex0].[userId] = [users].[id] AND [_ex0].[status] = @p1)',
      params: ['paid'],
    });
  });

  it('correlates EXISTS inside a count() WHERE', () => {
    expect(
      buildCount<Row>('users', pgDialect, {
        where: { exists: { table: orders, on: ['id', 'userId'] } },
      }),
    ).toEqual({
      sql:
        'SELECT COUNT(*) AS count FROM "users" WHERE EXISTS ' +
        '(SELECT 1 FROM "orders" AS "_ex0" WHERE "_ex0"."userId" = "users"."id")',
      params: [],
    });
  });
});

describe('buildSelect — keyset cursor', () => {
  type Order = { id: number; userId: number; total: number; status: string };
  const orders = stubDb<Order>('orders');

  it('emits an expanded lexicographic seek for a 2-key cursor (single table)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        keyset: {
          keys: [
            { expr: { col: 'age' }, direction: 'asc' },
            { expr: { col: 'id' }, direction: 'asc' },
          ],
          after: [30, 100],
          limit: 20,
        },
      }),
    ).toEqual({
      sql:
        'SELECT * FROM "users" ' +
        'WHERE ("age" > $1 OR ("age" = $2 AND "id" > $3)) ' +
        'ORDER BY "age" ASC, "id" ASC LIMIT 20',
      params: [30, 30, 100],
    });
  });

  it('spans outer + joined alias columns with mixed directions', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        columns: ['id'],
        join: {
          table: orders,
          alias: 'o',
          on: ['id', 'userId'],
          select: { columns: ['id'] },
        },
        keyset: {
          keys: [
            { expr: { col: 'name' }, direction: 'asc' },
            { expr: { alias: 'o', col: 'total' }, direction: 'desc' },
          ],
          after: ['Acme', 500],
          limit: 50,
        },
      }),
    ).toEqual({
      sql:
        'SELECT "users"."id", "o"."id" AS "o.id" FROM "users" ' +
        'INNER JOIN "orders" AS "o" ON "users"."id" = "o"."userId" ' +
        'WHERE ("users"."name" > $1 OR ("users"."name" = $2 AND "o"."total" < $3)) ' +
        'ORDER BY "users"."name" ASC, "o"."total" DESC LIMIT 50',
      params: ['Acme', 'Acme', 500],
    });
  });

  it('supports a COALESCE key for nullable-column cursors', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        keyset: {
          keys: [
            { expr: { coalesce: [{ col: 'bio' }, ''] }, direction: 'asc' },
            { expr: { col: 'id' }, direction: 'asc' },
          ],
          after: ['x', 5],
          limit: 10,
        },
      }),
    ).toEqual({
      sql:
        'SELECT * FROM "users" ' +
        'WHERE (COALESCE("bio", $1) > $2 OR ' +
        '(COALESCE("bio", $3) = $4 AND "id" > $5)) ' +
        'ORDER BY COALESCE("bio", $6) ASC, "id" ASC LIMIT 10',
      params: ['', 'x', '', 'x', 5, ''],
    });
  });

  it('AND-s a regular WHERE with the seek predicate (single key unwrapped)', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: { active: true },
        keyset: { keys: [{ expr: { col: 'id' } }], after: [5], limit: 10 },
      }),
    ).toEqual({
      sql:
        'SELECT * FROM "users" WHERE "active" = $1 AND "id" > $2 ' +
        'ORDER BY "id" ASC LIMIT 10',
      params: [true, 5],
    });
  });

  it('uses MSSQL OFFSET/FETCH (keyset always has ORDER BY)', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        keyset: {
          keys: [{ expr: { col: 'age' } }, { expr: { col: 'id' } }],
          after: [30, 100],
          limit: 20,
        },
      }),
    ).toEqual({
      sql:
        'SELECT * FROM [users] ' +
        'WHERE ([age] > @p1 OR ([age] = @p2 AND [id] > @p3)) ' +
        'ORDER BY [age] ASC, [id] ASC OFFSET 0 ROWS FETCH NEXT 20 ROWS ONLY',
      params: [30, 30, 100],
    });
  });

  it('rejects keyset combined with limit/offset', () => {
    expect(() =>
      buildSelect<Row>('users', pgDialect, {
        limit: 5,
        keyset: { keys: [{ expr: { col: 'id' } }], after: [1] },
      }),
    ).toThrow(/'keyset' cannot be combined with 'limit'\/'offset'/);
  });

  it('rejects an after-list whose length differs from keys', () => {
    expect(() =>
      buildSelect<Row>('users', pgDialect, {
        keyset: {
          keys: [{ expr: { col: 'age' } }, { expr: { col: 'id' } }],
          after: [30],
        },
      }),
    ).toThrow(/one value per key/);
  });

  it('rejects an empty keys array', () => {
    expect(() =>
      buildSelect<Row>('users', pgDialect, {
        keyset: { keys: [], after: [] },
      }),
    ).toThrow(/keyset 'keys' cannot be empty/);
  });
});

describe('buildSelect — lock', () => {
  type Order = { id: number; userId: number; total: number };
  const orders = stubDb<Order>('orders');
  const join = {
    table: orders,
    alias: 'o',
    on: ['id', 'userId'],
    select: { columns: ['total'] },
  } as const;

  it('closes a pg select with FOR UPDATE / FOR SHARE', () => {
    expect(
      buildSelect<Row>('users', pgDialect, {
        where: { id: 1 },
        lock: 'update',
      }),
    ).toEqual({
      sql: 'SELECT * FROM "users" WHERE "id" = $1 FOR UPDATE',
      params: [1],
    });
    expect(
      buildSelect<Row>('users', pgDialect, { where: { id: 1 }, lock: 'share' }),
    ).toEqual({
      sql: 'SELECT * FROM "users" WHERE "id" = $1 FOR SHARE',
      params: [1],
    });
  });

  it('closes a mysql select with FOR UPDATE / LOCK IN SHARE MODE', () => {
    expect(
      buildSelect<Row>('users', mysqlDialect, {
        where: { id: 1 },
        lock: 'update',
      }).sql,
    ).toBe('SELECT * FROM `users` WHERE `id` = ? FOR UPDATE');
    expect(
      buildSelect<Row>('users', mysqlDialect, {
        where: { id: 1 },
        lock: 'share',
      }).sql,
    ).toBe('SELECT * FROM `users` WHERE `id` = ? LOCK IN SHARE MODE');
  });

  it('hints the table on mssql', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        where: { id: 1 },
        lock: 'update',
      }),
    ).toEqual({
      sql: 'SELECT * FROM [users] WITH (UPDLOCK, ROWLOCK) WHERE [id] = @p1',
      params: [1],
    });
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        where: { id: 1 },
        lock: 'share',
      }).sql,
    ).toBe(
      'SELECT * FROM [users] WITH (REPEATABLEREAD, ROWLOCK) WHERE [id] = @p1',
    );
  });

  it('puts the clause after ORDER BY and LIMIT / OFFSET', () => {
    const options = {
      columns: ['id', 'age'],
      where: { active: true },
      orderBy: { col: 'id' },
      limit: 5,
      offset: 10,
      lock: 'update',
    } as const;

    expect(buildSelect<Row>('users', pgDialect, options).sql).toBe(
      'SELECT "id", "age" FROM "users" WHERE "active" = $1 ' +
        'ORDER BY "id" ASC LIMIT 5 OFFSET 10 FOR UPDATE',
    );
    expect(buildSelect<Row>('users', mysqlDialect, options).sql).toBe(
      'SELECT `id`, `age` FROM `users` WHERE `active` = ? ' +
        'ORDER BY `id` ASC LIMIT 5 OFFSET 10 FOR UPDATE',
    );
    expect(buildSelect<Row>('users', mssqlDialect, options).sql).toBe(
      'SELECT [id], [age] FROM [users] WITH (UPDLOCK, ROWLOCK) ' +
        'WHERE [active] = @p1 ' +
        'ORDER BY [id] ASC OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY',
    );
  });

  it('locks every row of the table when there is no where', () => {
    expect(buildSelect<Row>('users', pgDialect, { lock: 'share' }).sql).toBe(
      'SELECT * FROM "users" FOR SHARE',
    );
    expect(buildSelect<Row>('users', mssqlDialect, { lock: 'share' }).sql).toBe(
      'SELECT * FROM [users] WITH (REPEATABLEREAD, ROWLOCK)',
    );
  });

  it('locks a keyset page of a single table', () => {
    const options = {
      where: { active: true },
      keyset: { keys: [{ expr: { col: 'id' } }], after: [5], limit: 10 },
      lock: 'update',
    } as const;

    expect(buildSelect<Row>('users', pgDialect, options)).toEqual({
      sql:
        'SELECT * FROM "users" WHERE "active" = $1 AND "id" > $2 ' +
        'ORDER BY "id" ASC LIMIT 10 FOR UPDATE',
      params: [true, 5],
    });
    expect(buildSelect<Row>('users', mssqlDialect, options).sql).toBe(
      'SELECT * FROM [users] WITH (UPDLOCK, ROWLOCK) ' +
        'WHERE [active] = @p1 AND [id] > @p2 ' +
        'ORDER BY [id] ASC OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY',
    );
  });

  it('adds nothing without the option', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, { where: { id: 1 } }).sql,
    ).toBe('SELECT * FROM [users] WHERE [id] = @p1');
  });

  it('rejects a lock on a select that joins', () => {
    const message = /'lock' cannot be combined with 'join'/;
    expect(() =>
      buildSelect<Row>('users', pgDialect, { join, lock: 'update' }),
    ).toThrow(message);
    // The paginated and the keyset join paths.
    expect(() =>
      buildSelect<Row>('users', pgDialect, { join, limit: 5, lock: 'update' }),
    ).toThrow(message);
    expect(() =>
      buildSelect<Row>('users', pgDialect, {
        join,
        keyset: { keys: [{ expr: { col: 'id' } }], after: [5] },
        lock: 'share',
      }),
    ).toThrow(message);
  });

  it('rejects a lock on grouped or aggregated rows', () => {
    const message = /'lock' cannot be combined with 'aggregates' or 'groupBy'/;
    expect(() =>
      buildSelect<Row>('users', pgDialect, {
        columns: ['age'],
        groupBy: { col: 'age' },
        lock: 'update',
      }),
    ).toThrow(message);
    expect(() =>
      buildSelect<Row>('users', pgDialect, {
        columns: ['age'],
        groupBy: { col: 'age' },
        aggregates: [{ fn: 'count', arg: '*', as: 'n' }],
        lock: 'update',
      }),
    ).toThrow(message);
  });

  it('rejects an unknown lock', () => {
    expect(() =>
      buildSelect<Row>('users', pgDialect, { lock: 'exclusive' as never }),
    ).toThrow(
      "altacore: unknown lock \"exclusive\". Expected 'update' or 'share'.",
    );
    expect(() =>
      buildSelect<Row>('users', pgDialect, { lock: true as never }),
    ).toThrow(/unknown lock of type boolean/);
  });
});

// The options were added one at a time; these pin what they emit side by
// side, where each has to leave room for the others: a table hint beside a
// WHERE, a locking clause after a LIMIT, and parameters numbered across a
// where, a CASE and a cursor.
describe('buildSelect — features together', () => {
  const startsWith = (term: string | undefined) =>
    ({
      case: [
        {
          when: { search: { term, strings: ['name'], match: 'prefix' } },
          then: 0,
        },
      ],
      else: 1,
    }) as const;

  it('locks a ranked search page on each dialect', () => {
    const options = {
      where: { active: true, search: { term: 'jo', strings: ['name', 'bio'] } },
      orderBy: [startsWith('jo'), { col: 'id' }],
      limit: 5,
      lock: 'update',
    } satisfies SelectInput<Row>;
    const params = [true, '%jo%', '%jo%', 'jo%'];

    expect(buildSelect<Row>('users', pgDialect, options)).toEqual({
      sql:
        'SELECT * FROM "users" WHERE "active" = $1 AND ' +
        `("name" ILIKE $2 ESCAPE '!' OR "bio" ILIKE $3 ESCAPE '!') ` +
        `ORDER BY CASE WHEN "name" ILIKE $4 ESCAPE '!' THEN 0 ELSE 1 END ASC, ` +
        '"id" ASC LIMIT 5 FOR UPDATE',
      params,
    });
    expect(buildSelect<Row>('users', mysqlDialect, options)).toEqual({
      sql:
        'SELECT * FROM `users` WHERE `active` = ? AND ' +
        "(`name` LIKE ? ESCAPE '!' OR `bio` LIKE ? ESCAPE '!') " +
        "ORDER BY CASE WHEN `name` LIKE ? ESCAPE '!' THEN 0 ELSE 1 END ASC, " +
        '`id` ASC LIMIT 5 FOR UPDATE',
      params,
    });
    expect(buildSelect<Row>('users', mssqlDialect, options)).toEqual({
      sql:
        'SELECT * FROM [users] WITH (UPDLOCK, ROWLOCK) WHERE [active] = @p1 AND ' +
        "([name] LIKE @p2 ESCAPE '!' OR [bio] LIKE @p3 ESCAPE '!') " +
        "ORDER BY CASE WHEN [name] LIKE @p4 ESCAPE '!' THEN 0 ELSE 1 END ASC, " +
        '[id] ASC OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY',
      params,
    });
  });

  it('keeps the lock when a blank term leaves nothing to search or rank by', () => {
    const options = {
      where: { search: { term: '  ', strings: ['name', 'bio'] } },
      orderBy: startsWith(undefined),
      limit: 5,
      lock: 'update',
    } as const;

    expect(buildSelect<Row>('users', pgDialect, options)).toEqual({
      sql: 'SELECT * FROM "users" LIMIT 5 FOR UPDATE',
      params: [],
    });
    expect(buildSelect<Row>('users', mssqlDialect, options)).toEqual({
      sql:
        'SELECT * FROM [users] WITH (UPDLOCK, ROWLOCK) ' +
        'ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY',
      params: [],
    });
  });

  it('share-locks a full-text search on each dialect', () => {
    const options = {
      where: {
        search: { term: 'jo sm', strings: ['name', 'bio'], match: 'words' },
      },
      lock: 'share',
    } as const;

    expect(buildSelect<Row>('users', pgDialect, options)).toEqual({
      sql:
        `SELECT * FROM "users" WHERE to_tsvector('simple', ` +
        `coalesce("name", '') || ' ' || coalesce("bio", '')) ` +
        `@@ to_tsquery('simple', $1) FOR SHARE`,
      params: ['jo:* & sm:*'],
    });
    expect(buildSelect<Row>('users', mysqlDialect, options)).toEqual({
      sql:
        'SELECT * FROM `users` WHERE MATCH(`name`, `bio`) ' +
        'AGAINST (? IN BOOLEAN MODE) LOCK IN SHARE MODE',
      params: ['+jo* +sm*'],
    });
    expect(buildSelect<Row>('users', mssqlDialect, options)).toEqual({
      sql:
        'SELECT * FROM [users] WITH (REPEATABLEREAD, ROWLOCK) WHERE ' +
        '(CONTAINS(([name], [bio]), @p1) AND CONTAINS(([name], [bio]), @p2))',
      params: ['"jo*"', '"sm*"'],
    });
  });

  it('locks a keyset page whose cursor leads with a rank', () => {
    expect(
      buildSelect<Row>('users', mssqlDialect, {
        keyset: {
          keys: [{ expr: startsWith('jo') }, { expr: { col: 'id' } }],
          after: [0, 40],
          limit: 10,
        },
        lock: 'update',
      }),
    ).toEqual({
      sql:
        'SELECT * FROM [users] WITH (UPDLOCK, ROWLOCK) WHERE ' +
        "(CASE WHEN [name] LIKE @p1 ESCAPE '!' THEN 0 ELSE 1 END > @p2 OR " +
        "(CASE WHEN [name] LIKE @p3 ESCAPE '!' THEN 0 ELSE 1 END = @p4 " +
        'AND [id] > @p5)) ' +
        "ORDER BY CASE WHEN [name] LIKE @p6 ESCAPE '!' THEN 0 ELSE 1 END ASC, " +
        '[id] ASC OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY',
      params: ['jo%', 0, 'jo%', 0, 40, 'jo%'],
    });
  });
});

describe('buildInsert', () => {
  it('emits INSERT with the supplied columns', () => {
    expect(
      buildInsert<Row>('users', pgDialect, {
        id: 1,
        name: 'a',
        age: 30,
        active: true,
        bio: null,
      }),
    ).toEqual({
      sql: 'INSERT INTO "users" ("id", "name", "age", "active", "bio") VALUES ($1, $2, $3, $4, $5)',
      params: [1, 'a', 30, true, null],
    });
  });

  it('skips undefined values (treats them as omitted)', () => {
    expect(
      buildInsert<Row>('users', pgDialect, {
        id: 1,
        name: 'a',
        age: undefined,
        active: true,
        bio: null,
      }),
    ).toEqual({
      sql: 'INSERT INTO "users" ("id", "name", "active", "bio") VALUES ($1, $2, $3, $4)',
      params: [1, 'a', true, null],
    });
  });

  it('throws when no columns survive after filtering', () => {
    expect(() => buildInsert<Row>('users', pgDialect, {})).toThrow(
      /at least one column value/,
    );
  });

  it('appends RETURNING * on pg when returnRows is true', () => {
    expect(
      buildInsert<Row>(
        'users',
        pgDialect,
        { id: 1, name: 'a', age: 30, active: true, bio: null },
        true,
      ).sql,
    ).toBe(
      'INSERT INTO "users" ("id", "name", "age", "active", "bio") VALUES ($1, $2, $3, $4, $5) RETURNING *',
    );
  });

  it('injects OUTPUT INSERTED.* mid-statement on mssql when returnRows is true', () => {
    expect(
      buildInsert<Row>(
        'users',
        mssqlDialect,
        { id: 1, name: 'a', age: 30, active: true, bio: null },
        true,
      ).sql,
    ).toBe(
      'INSERT INTO [users] ([id], [name], [age], [active], [bio]) OUTPUT INSERTED.* VALUES (@p1, @p2, @p3, @p4, @p5)',
    );
  });

  it('does not add returning syntax on mysql even when requested', () => {
    expect(
      buildInsert<Row>(
        'users',
        mysqlDialect,
        { id: 1, name: 'a', age: 30, active: true, bio: null },
        true,
      ).sql,
    ).toBe(
      'INSERT INTO `users` (`id`, `name`, `age`, `active`, `bio`) VALUES (?, ?, ?, ?, ?)',
    );
  });
});

describe('buildUpdate', () => {
  it('emits UPDATE with SET and WHERE; placeholder numbering is contiguous', () => {
    expect(
      buildUpdate<Row>('users', pgDialect, {
        set: { name: 'b', age: 31 },
        where: { id: 1 },
      }),
    ).toEqual({
      sql: 'UPDATE "users" SET "name" = $1, "age" = $2 WHERE "id" = $3',
      params: ['b', 31, 1],
    });
  });

  it('renders null in SET as literal NULL', () => {
    expect(
      buildUpdate<Row>('users', pgDialect, {
        set: { bio: null },
        where: { id: 1 },
      }),
    ).toEqual({
      sql: 'UPDATE "users" SET "bio" = NULL WHERE "id" = $1',
      params: [1],
    });
  });

  it('throws when SET is empty', () => {
    expect(() =>
      buildUpdate<Row>('users', pgDialect, {
        set: {},
        where: { id: 1 },
      }),
    ).toThrow(/at least one column in 'set'/);
  });

  it('throws when WHERE is empty (refuses to update all rows)', () => {
    expect(() =>
      buildUpdate<Row>('users', pgDialect, {
        set: { name: 'b' },
        where: {},
      }),
    ).toThrow(/refusing to update all rows/);
  });

  it('appends RETURNING * on pg when returnRows is true', () => {
    expect(
      buildUpdate<Row>(
        'users',
        pgDialect,
        { set: { name: 'b' }, where: { id: 1 } },
        true,
      ).sql,
    ).toBe('UPDATE "users" SET "name" = $1 WHERE "id" = $2 RETURNING *');
  });

  it('injects OUTPUT INSERTED.* between SET and WHERE on mssql', () => {
    expect(
      buildUpdate<Row>(
        'users',
        mssqlDialect,
        { set: { name: 'b' }, where: { id: 1 } },
        true,
      ).sql,
    ).toBe(
      'UPDATE [users] SET [name] = @p1 OUTPUT INSERTED.* WHERE [id] = @p2',
    );
  });

  it('emits no returning syntax on mysql even when requested', () => {
    expect(
      buildUpdate<Row>(
        'users',
        mysqlDialect,
        { set: { name: 'b' }, where: { id: 1 } },
        true,
      ).sql,
    ).toBe('UPDATE `users` SET `name` = ? WHERE `id` = ?');
  });

  it('throws on an undefined where value instead of dropping the condition', () => {
    // Would otherwise run as `WHERE "name" = $2` and write every row named b.
    expect(() =>
      buildUpdate<Row>('users', pgDialect, {
        set: { age: 31 },
        where: { id: undefined, name: 'b' },
      }),
    ).toThrow(
      `altacore: update 'where' has an undefined value for column "id" ` +
        `(refusing to ignore the condition on a write). Use null to match NULL.`,
    );
  });

  it('names the undefined value when it is the only condition', () => {
    expect(() =>
      buildUpdate<Row>('users', pgDialect, {
        set: { age: 31 },
        where: { id: undefined },
      }),
    ).toThrow(/undefined value for column "id"/);
  });

  it('qualifies the outer column of an EXISTS subquery', () => {
    // A bare "id" inside the subquery would bind to orders.id, not users.id.
    type Order = { id: number; userId: number; status: string };
    const orders = stubDb<Order>('orders');
    expect(
      buildUpdate<Row>('users', pgDialect, {
        set: { active: false },
        where: {
          name: 'b',
          exists: {
            table: orders,
            on: ['id', 'userId'],
            where: { status: 'void' },
          },
        },
      }),
    ).toEqual({
      sql:
        'UPDATE "users" SET "active" = $1 WHERE "name" = $2 AND EXISTS ' +
        '(SELECT 1 FROM "orders" AS "_ex0" ' +
        'WHERE "_ex0"."userId" = "users"."id" AND "_ex0"."status" = $3)',
      params: [false, 'b', 'void'],
    });
  });
});

describe('buildDelete', () => {
  it('emits DELETE with WHERE', () => {
    expect(buildDelete<Row>('users', pgDialect, { where: { id: 1 } })).toEqual({
      sql: 'DELETE FROM "users" WHERE "id" = $1',
      params: [1],
    });
  });

  it('throws when WHERE is empty (refuses to delete all rows)', () => {
    expect(() => buildDelete<Row>('users', pgDialect, { where: {} })).toThrow(
      /refusing to delete all rows/,
    );
  });

  it('throws on an undefined where value instead of dropping the condition', () => {
    expect(() =>
      buildDelete<Row>('users', pgDialect, {
        where: { id: undefined, active: false },
      }),
    ).toThrow(
      `altacore: delete 'where' has an undefined value for column "id" ` +
        `(refusing to ignore the condition on a write). Use null to match NULL.`,
    );
  });

  it('qualifies the outer column of an EXISTS subquery', () => {
    type Order = { id: number; userId: number };
    const orders = stubDb<Order>('orders');
    expect(
      buildDelete<Row>('users', mysqlDialect, {
        where: { notExists: { table: orders, on: ['id', 'userId'] } },
      }),
    ).toEqual({
      sql:
        'DELETE FROM `users` WHERE NOT EXISTS ' +
        '(SELECT 1 FROM `orders` AS `_ex0` ' +
        'WHERE `_ex0`.`userId` = `users`.`id`)',
      params: [],
    });
  });
});
