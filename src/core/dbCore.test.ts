import { describe, expect, it } from 'vitest';
import { createDbCore, type DbCore } from './dbCore.js';
import type { Database, DatabaseDriver } from './database.js';
import type { Driver, QueryResult } from '../drivers/types.js';
import { mssqlDialect, mysqlDialect, pgDialect } from '../internal/dialect.js';
import type { SqlDialect } from '../internal/where.js';

type Captured = { sql: string; params: unknown[] };

// A core reads only the driver, so the doubles here supply nothing else.
type FakeDatabase = Pick<Database, 'driver'>;

function makeFakeDb(
  rows: unknown[] = [],
  rowCount = 0,
  dialect: SqlDialect = pgDialect,
  kind: DatabaseDriver = 'pg',
): { db: FakeDatabase; calls: Captured[] } {
  const calls: Captured[] = [];
  const driver: Driver = {
    kind,
    dialect,
    query<R>(sql: string, params: readonly unknown[]): Promise<QueryResult<R>> {
      calls.push({ sql, params: [...params] });
      return Promise.resolve({ rows: rows as R[], rowCount });
    },
    async close() {},
  };
  return { db: { driver }, calls };
}

type Row = { id: number; name: string; age: number; active: boolean };

describe('createDbCore', () => {
  it('select composes SELECT and forwards rows', async () => {
    const { db, calls } = makeFakeDb([{ id: 1, name: 'a', age: 30 }], 1);
    const things = createDbCore<Row>(db, 'things');

    const out = await things.select({
      where: { age: { gt: 18 } },
      limit: 5,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toBe(
      'SELECT * FROM "things" WHERE "age" > $1 LIMIT 5',
    );
    expect(calls[0]?.params).toEqual([18]);
    expect(out).toEqual([{ id: 1, name: 'a', age: 30 }]);
  });

  it('select with columns narrows the row shape and projects in SQL', async () => {
    const { db, calls } = makeFakeDb([{ id: 1, name: 'a' }], 1);
    const things = createDbCore<Row>(db, 'things');

    const out = await things.select({ columns: ['id', 'name'] });

    expect(calls[0]?.sql).toBe('SELECT "id", "name" FROM "things"');
    // Type-level: out is Pick<Row, 'id' | 'name'>[] — `age` is not on the row.
    expect(out).toEqual([{ id: 1, name: 'a' }]);
    // @ts-expect-error projected rows do not include unselected columns
    void out[0]?.age;
  });

  it('insert composes INSERT with RETURNING and returns the first row (pg)', async () => {
    const { db, calls } = makeFakeDb([{ id: 1, name: 'a', age: 30 }], 1);
    const things = createDbCore<Row>(db, 'things');

    const out = await things.insert({ name: 'a', age: 30 });

    expect(calls[0]?.sql).toBe(
      'INSERT INTO "things" ("name", "age") VALUES ($1, $2) RETURNING *',
    );
    expect(calls[0]?.params).toEqual(['a', 30]);
    // First row from RETURNING reflects DB-applied defaults (e.g. id=1).
    expect(out).toEqual({ id: 1, name: 'a', age: 30 });
  });

  it('update composes UPDATE with RETURNING and returns post-state rows (pg)', async () => {
    const { db, calls } = makeFakeDb([{ id: 1, name: 'b', age: 31 }], 1);
    const things = createDbCore<Row>(db, 'things');

    const out = await things.update({
      set: { name: 'b', age: 31 },
      where: { id: 1 },
    });

    expect(calls[0]?.sql).toBe(
      'UPDATE "things" SET "name" = $1, "age" = $2 WHERE "id" = $3 RETURNING *',
    );
    expect(calls[0]?.params).toEqual(['b', 31, 1]);
    expect(out).toEqual([{ id: 1, name: 'b', age: 31 }]);
  });

  it('count composes SELECT COUNT(*) and returns a number', async () => {
    const { db, calls } = makeFakeDb([{ count: 7 }], 1);
    const things = createDbCore<Row>(db, 'things');

    const n = await things.count({ where: { age: { gt: 18 } } });

    expect(calls[0]?.sql).toBe(
      'SELECT COUNT(*) AS count FROM "things" WHERE "age" > $1',
    );
    expect(calls[0]?.params).toEqual([18]);
    expect(n).toBe(7);
  });

  it('count coerces pg bigint-string results to a number', async () => {
    const { db } = makeFakeDb([{ count: '42' }], 1);
    const things = createDbCore<Row>(db, 'things');

    const n = await things.count();

    expect(n).toBe(42);
  });

  it('count works with no options (no WHERE clause)', async () => {
    const { db, calls } = makeFakeDb([{ count: 3 }], 1);
    const things = createDbCore<Row>(db, 'things');

    const n = await things.count();

    expect(calls[0]?.sql).toBe('SELECT COUNT(*) AS count FROM "things"');
    expect(calls[0]?.params).toEqual([]);
    expect(n).toBe(3);
  });

  it('delete composes DELETE and returns rowCount', async () => {
    const { db, calls } = makeFakeDb([], 3);
    const things = createDbCore<Row>(db, 'things');

    const n = await things.delete({ where: { id: 1 } });

    expect(calls[0]?.sql).toBe('DELETE FROM "things" WHERE "id" = $1');
    expect(calls[0]?.params).toEqual([1]);
    expect(n).toBe(3);
  });

  it('insert echoes input and emits no RETURNING on mysql', async () => {
    const { db, calls } = makeFakeDb([], 1, mysqlDialect, 'mysql');
    const things = createDbCore<Row>(db, 'things');

    const out = await things.insert({ id: 1, name: 'a', age: 30 });

    expect(calls[0]?.sql).toBe(
      'INSERT INTO `things` (`id`, `name`, `age`) VALUES (?, ?, ?)',
    );
    // mysql has no native RETURNING — we echo the input.
    expect(out).toEqual({ id: 1, name: 'a', age: 30 });
  });

  it('update returns [] and emits no RETURNING on mysql', async () => {
    const { db, calls } = makeFakeDb([], 1, mysqlDialect, 'mysql');
    const things = createDbCore<Row>(db, 'things');

    const out = await things.update({
      set: { name: 'b' },
      where: { id: 1 },
    });

    expect(calls[0]?.sql).toBe('UPDATE `things` SET `name` = ? WHERE `id` = ?');
    expect(out).toEqual([]);
  });

  it('select with a single join nests joined columns under the alias', async () => {
    type Order = { id: number; userId: number; total: number };
    const { db, calls } = makeFakeDb(
      [
        { id: 1, name: 'A', age: 30, 'o.id': 10, 'o.total': 100 },
        { id: 2, name: 'B', age: 31, 'o.id': 12, 'o.total': 200 },
      ],
      2,
    );
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    const out = await things.select({
      columns: ['id', 'name'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id', 'total'] },
      },
    });

    expect(calls[0]?.sql).toBe(
      'SELECT "things"."id", "things"."name", "o"."id" AS "o.id", "o"."total" AS "o.total" ' +
        'FROM "things" ' +
        'INNER JOIN "orders" AS "o" ON "things"."id" = "o"."userId"',
    );
    expect(out).toEqual([
      { id: 1, name: 'A', age: 30, o: { id: 10, total: 100 } },
      { id: 2, name: 'B', age: 31, o: { id: 12, total: 200 } },
    ]);
  });

  it('select() accepts qualified orderBy/groupBy refs against the join alias', async () => {
    type Order = { id: number; userId: number; total: number };
    const { db, calls } = makeFakeDb([], 0);
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    await things.select({
      columns: ['id'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id', 'total'] },
      },
      // `o` is a known alias and `total` a known column on it — type-checks.
      orderBy: [
        { alias: 'o', col: 'total', direction: 'desc' },
        { col: 'name' },
      ],
      groupBy: { alias: 'o', col: 'total' },
    });

    expect(calls[0]?.sql).toBe(
      'SELECT "things"."id", "o"."id" AS "o.id", "o"."total" AS "o.total" ' +
        'FROM "things" ' +
        'INNER JOIN "orders" AS "o" ON "things"."id" = "o"."userId" ' +
        'GROUP BY "o"."total" ' +
        'ORDER BY "o"."total" DESC, "things"."name" ASC',
    );
  });

  it('select() with aggregates: emits SQL, coerces numeric outputs, types keys', async () => {
    // pg returns COUNT/SUM as bigint/numeric strings — verify coercion.
    const { db, calls } = makeFakeDb(
      [{ active: true, n: '5', distinctAges: '3' }],
      1,
    );
    const things = createDbCore<Row>(db, 'things');

    const out = await things.select({
      columns: ['active'],
      groupBy: { col: 'active' },
      aggregates: [
        { fn: 'count', arg: '*', as: 'n' },
        {
          fn: 'count',
          arg: { col: 'age' },
          distinct: true,
          as: 'distinctAges',
        },
      ],
    });

    expect(calls[0]?.sql).toBe(
      'SELECT "active", COUNT(*) AS "n", COUNT(DISTINCT "age") AS "distinctAges" ' +
        'FROM "things" GROUP BY "active"',
    );
    // String aggregate outputs are coerced to numbers.
    expect(out[0]?.n).toBe(5);
    expect(out[0]?.distinctAges).toBe(3);
    // Type-level: each `as` key is present and typed `number`.
    const n: number = out[0]!.n;
    const d: number = out[0]!.distinctAges;
    expect(n + d).toBe(8);
  });

  it('select() filters with a correlated EXISTS subquery', async () => {
    type Order = { id: number; userId: number; status: string };
    const { db, calls } = makeFakeDb([], 0);
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    await things.select({
      where: {
        active: true,
        exists: {
          table: orders,
          on: ['id', 'userId'],
          where: { status: 'paid' },
        },
      },
    });

    expect(calls[0]?.sql).toBe(
      'SELECT * FROM "things" WHERE "active" = $1 AND EXISTS ' +
        '(SELECT 1 FROM "orders" AS "_ex0" WHERE "_ex0"."userId" = "things"."id" ' +
        'AND "_ex0"."status" = $2)',
    );
    expect(calls[0]?.params).toEqual([true, 'paid']);
  });

  it('select() composes STRING_AGG + EXISTS + nullable keyset (users/list shape)', async () => {
    type Role = { id: number; userId: number; name: string };
    type Audit = { id: number; userId: number };
    const { db, calls } = makeFakeDb(
      [{ id: 1, name: 'Ann', roles: 'admin,ops' }],
      1,
    );
    const users = createDbCore<Row>(db, 'users');
    const roles = createDbCore<Role>(db, 'roles');
    const audits = createDbCore<Audit>(db, 'audits');

    const out = await users.select({
      columns: ['id', 'name'],
      // LEFT join purely to aggregate roles.name — it projects nothing, so
      // it doesn't need to appear in GROUP BY.
      join: {
        table: roles,
        type: 'left',
        alias: 'r',
        on: ['id', 'userId'],
      },
      aggregates: [
        {
          fn: 'stringAgg',
          arg: { alias: 'r', col: 'name' },
          separator: ',',
          as: 'roles',
        },
      ],
      where: { exists: { table: audits, on: ['id', 'userId'] } },
      groupBy: [{ col: 'id' }, { col: 'name' }],
      keyset: {
        keys: [
          { expr: { coalesce: [{ col: 'name' }, ''] }, direction: 'asc' },
          { expr: { col: 'id' }, direction: 'asc' },
        ],
        after: ['M', 0],
        limit: 50,
      },
    });

    expect(calls[0]?.sql).toBe(
      'SELECT "users"."id", "users"."name", STRING_AGG("r"."name", $1) AS "roles" ' +
        'FROM "users" LEFT JOIN "roles" AS "r" ON "users"."id" = "r"."userId" ' +
        'WHERE EXISTS (SELECT 1 FROM "audits" AS "_ex0" WHERE "_ex0"."userId" = "users"."id") ' +
        'AND (COALESCE("users"."name", $2) > $3 OR ' +
        '(COALESCE("users"."name", $4) = $5 AND "users"."id" > $6)) ' +
        'GROUP BY "users"."id", "users"."name" ' +
        'ORDER BY COALESCE("users"."name", $7) ASC, "users"."id" ASC LIMIT 50',
    );
    expect(calls[0]?.params).toEqual([',', '', 'M', '', 'M', 0, '']);
    // `roles` is typed as string; the unprojected join contributes no row key.
    const r: string = out[0]!.roles;
    expect(r).toBe('admin,ops');
  });

  it('select() pages a cross-table keyset cursor and nests the result', async () => {
    type Order = { id: number; userId: number; total: number };
    const { db, calls } = makeFakeDb(
      [{ id: 2, name: 'B', age: 31, 'o.total': 200 }],
      1,
    );
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    const out = await things.select({
      columns: ['id', 'name'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['total'] },
      },
      keyset: {
        // Key spans the outer table and the joined alias — the cross-table
        // cursor that the offset/subquery path can't express.
        keys: [
          { expr: { col: 'name' }, direction: 'asc' },
          { expr: { alias: 'o', col: 'total' }, direction: 'desc' },
        ],
        after: ['A', 300],
        limit: 25,
      },
    });

    expect(calls[0]?.sql).toBe(
      'SELECT "things"."id", "things"."name", "o"."total" AS "o.total" ' +
        'FROM "things" ' +
        'INNER JOIN "orders" AS "o" ON "things"."id" = "o"."userId" ' +
        'WHERE ("things"."name" > $1 OR ("things"."name" = $2 AND "o"."total" < $3)) ' +
        'ORDER BY "things"."name" ASC, "o"."total" DESC LIMIT 25',
    );
    expect(calls[0]?.params).toEqual(['A', 'A', 300]);
    expect(out).toEqual([{ id: 2, name: 'B', age: 31, o: { total: 200 } }]);
  });

  it('select() rejects keyset refs to unknown aliases (type-level)', async () => {
    type Order = { id: number; userId: number; total: number };
    const { db } = makeFakeDb([], 0);
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    await things.select({
      columns: ['id'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['total'] },
      },
      keyset: {
        // @ts-expect-error 'q' is not a join alias on this call
        keys: [{ expr: { alias: 'q', col: 'total' } }],
        after: [1],
      },
    });
  });

  it('select() rejects orderBy refs to unknown aliases/columns (type-level)', async () => {
    type Order = { id: number; userId: number; total: number };
    const { db } = makeFakeDb([], 0);
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    await things.select({
      columns: ['id'],
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id', 'total'] },
      },
      orderBy: [
        // @ts-expect-error 'x' is not a join alias on this call
        { alias: 'x', col: 'total' },
        // @ts-expect-error 'nope' is not a column on alias 'o'
        { alias: 'o', col: 'nope' },
      ],
    });
  });

  it('LEFT join with no match sets the joined slot to undefined', async () => {
    type Order = { id: number; userId: number; total: number };
    // Carol has no order — joined cols come back undefined (post null-normalization)
    const { db } = makeFakeDb(
      [
        { id: 1, name: 'A', age: 30, 'o.id': 10, 'o.total': 100 },
        {
          id: 3,
          name: 'Carol',
          age: 32,
          'o.id': undefined,
          'o.total': undefined,
        },
      ],
      2,
    );
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    const out = await things.select({
      columns: ['id', 'name'],
      join: {
        table: orders,
        type: 'left',
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id', 'total'] },
      },
    });

    expect(out[0]?.o).toEqual({ id: 10, total: 100 });
    expect(out[1]?.o).toBeUndefined();
  });

  it('select() throws when a join is missing select.columns', async () => {
    type Order = { id: number; userId: number };
    const { db } = makeFakeDb([], 0);
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    await expect(
      things.select({
        join: {
          table: orders,
          alias: 'o',
          on: ['id', 'userId'],
        },
      }),
    ).rejects.toThrow(/Missing or empty columns on alias "o"/);
  });

  it('count with join emits joined COUNT(*) and returns the number', async () => {
    type Order = { id: number; userId: number; status: string };
    const { db, calls } = makeFakeDb([{ count: 5 }], 1);
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    const n = await things.count({
      join: {
        table: orders,
        alias: 'o',
        on: ['id', 'userId'],
        select: { where: { status: 'paid' } },
      },
    });

    expect(calls[0]?.sql).toBe(
      'SELECT COUNT(*) AS count FROM "things" ' +
        'INNER JOIN "orders" AS "o" ON "things"."id" = "o"."userId" AND "o"."status" = $1',
    );
    expect(calls[0]?.params).toEqual(['paid']);
    expect(n).toBe(5);
  });

  it('reads the joined table name from DbCore.tableName', () => {
    const { db } = makeFakeDb([], 0);
    const orders = createDbCore<{ id: number }>(db, 'orders');
    expect(orders.tableName).toBe('orders');
  });

  // selectWithCount needs the driver to return different rows for the page
  // query and the count query. Branch on SQL content.
  function makeSplitFakeDb(
    pageRows: unknown[],
    total: number,
  ): { db: FakeDatabase; calls: Captured[] } {
    const calls: Captured[] = [];
    const driver: Driver = {
      kind: 'pg',
      dialect: pgDialect,
      query<R>(
        sql: string,
        params: readonly unknown[],
      ): Promise<QueryResult<R>> {
        calls.push({ sql, params: [...params] });
        if (sql.startsWith('SELECT COUNT(*)')) {
          return Promise.resolve({
            rows: [{ count: total }] as unknown as R[],
            rowCount: 1,
          });
        }
        return Promise.resolve({
          rows: pageRows as R[],
          rowCount: pageRows.length,
        });
      },
      async close() {},
    };
    return { db: { driver }, calls };
  }

  it('selectWithCount returns { rows, total } and issues both queries', async () => {
    const { db, calls } = makeSplitFakeDb(
      [
        { id: 1, name: 'a', age: 30 },
        { id: 2, name: 'b', age: 31 },
      ],
      42,
    );
    const things = createDbCore<Row>(db, 'things');

    const out = await things.selectWithCount({
      where: { active: true },
      limit: 2,
      offset: 0,
    });

    expect(out.total).toBe(42);
    expect(out.rows).toEqual([
      { id: 1, name: 'a', age: 30 },
      { id: 2, name: 'b', age: 31 },
    ]);
    expect(calls).toHaveLength(2);
  });

  it('selectWithCount drops limit/offset from the count query', async () => {
    const { db, calls } = makeSplitFakeDb([{ id: 1, name: 'a', age: 30 }], 17);
    const things = createDbCore<Row>(db, 'things');

    await things.selectWithCount({
      where: { active: true },
      limit: 10,
      offset: 20,
    });

    const selectCall = calls.find((c) => c.sql.startsWith('SELECT *'));
    const countCall = calls.find((c) => c.sql.startsWith('SELECT COUNT'));

    expect(selectCall?.sql).toContain('LIMIT 10');
    expect(selectCall?.sql).toContain('OFFSET 20');
    expect(countCall?.sql).not.toContain('LIMIT');
    expect(countCall?.sql).not.toContain('OFFSET');
    // The where clause appears in both.
    expect(selectCall?.params).toEqual([true]);
    expect(countCall?.params).toEqual([true]);
  });

  it('selectWithCount + join nests rows and counts join-result rows', async () => {
    type Order = { id: number; userId: number; total: number };
    const { db, calls } = makeSplitFakeDb(
      [{ id: 1, name: 'a', age: 30, 'o.id': 10, 'o.total': 100 }],
      5,
    );
    const things = createDbCore<Row>(db, 'things');
    const orders = createDbCore<Order>(db, 'orders');

    const out = await things.selectWithCount({
      columns: ['id', 'name'],
      join: {
        table: orders,
        type: 'left',
        alias: 'o',
        on: ['id', 'userId'],
        select: { columns: ['id', 'total'] },
      },
      limit: 1,
    });

    expect(out.total).toBe(5);
    expect(out.rows).toEqual([
      { id: 1, name: 'a', age: 30, o: { id: 10, total: 100 } },
    ]);
    // Page query: subquery-wrapped because limit is present.
    const pageCall = calls.find((c) => c.sql.includes('AS "page"'));
    expect(pageCall).toBeDefined();
    // Count query: COUNT(*) over the join, no LIMIT.
    const countCall = calls.find((c) => c.sql.startsWith('SELECT COUNT'));
    expect(countCall?.sql).toContain('LEFT JOIN "orders"');
    expect(countCall?.sql).not.toContain('LIMIT');
  });

  it('selectWithCount runs the two queries in parallel', async () => {
    // Verify Promise.all is used — both queries reach the driver before
    // either resolves. Resolve them in reverse arrival order to make sure
    // the result still wires up to the right side.
    const calls: Captured[] = [];
    const resolvers: Array<(v: unknown) => void> = [];
    const driver: Driver = {
      kind: 'pg',
      dialect: pgDialect,
      query<R>(
        sql: string,
        params: readonly unknown[],
      ): Promise<QueryResult<R>> {
        calls.push({ sql, params: [...params] });
        return new Promise<QueryResult<R>>((resolve) => {
          resolvers.push((v) => resolve(v as QueryResult<R>));
        });
      },
      async close() {},
    };
    const things = createDbCore<Row>({ driver }, 'things');

    const promise = things.selectWithCount({ where: { active: true } });

    // Both queries should have been issued before either resolves.
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(2);

    // Resolve the count first, then the select — Promise.all should still
    // assemble them in the right slots.
    const countIdx = calls.findIndex((c) => c.sql.startsWith('SELECT COUNT'));
    const selectIdx = 1 - countIdx;
    resolvers[countIdx]!({ rows: [{ count: 99 }], rowCount: 1 });
    resolvers[selectIdx]!({
      rows: [{ id: 1, name: 'a', age: 30 }],
      rowCount: 1,
    });

    const out = await promise;
    expect(out.total).toBe(99);
    expect(out.rows).toEqual([{ id: 1, name: 'a', age: 30 }]);
  });

  it('selectWithCount sends nothing when its select is refused', async () => {
    const { db, calls } = makeFakeDb([{ count: 1 }], 1);
    const things = createDbCore<Row>(db, 'things');

    await expect(
      things.selectWithCount({ where: { active: true }, columns: [] }),
    ).rejects.toThrow(/'columns' cannot be empty/);

    // Not even the count, whose own options were fine.
    expect(calls).toEqual([]);
  });
});

describe('hydration', () => {
  type Org = { id: number; name: string };
  type UserRow = {
    id: number;
    email: string;
    orgId?: number;
    managerId?: number;
  };
  type UserHydration = { org?: Org; manager?: UserRow };

  // Queue-based fake: each query consumes the next response, so one db can
  // serve the main select and a follow-up hydration lookup with different rows.
  function makeQueueDb(responses: Array<unknown[]>): {
    db: FakeDatabase;
    calls: Captured[];
  } {
    const calls: Captured[] = [];
    const queue = [...responses];
    const driver: Driver = {
      kind: 'pg',
      dialect: pgDialect,
      query<R>(
        sql: string,
        params: readonly unknown[],
      ): Promise<QueryResult<R>> {
        calls.push({ sql, params: [...params] });
        const rows = (queue.shift() ?? []) as R[];
        return Promise.resolve({ rows, rowCount: rows.length });
      },
      async close() {},
    };
    return { db: { driver }, calls };
  }

  function makeCores(userResponses: Array<unknown[]>, orgRows: unknown[]) {
    const { db: orgDb, calls: orgCalls } = makeFakeDb(orgRows, orgRows.length);
    const orgs = createDbCore<Org>(orgDb, 'orgs');
    const { db: userDb, calls: userCalls } = makeQueueDb(userResponses);
    const users: DbCore<UserRow, UserHydration> = createDbCore<
      UserRow,
      UserHydration
    >(userDb, 'users', {
      hydration: {
        org: { table: orgs, on: ['orgId', 'id'] },
        // Thunk: self-referential relation, resolved at query time.
        manager: { table: () => users, on: ['managerId', 'id'] },
      },
    });
    return { users, orgs, userCalls, orgCalls };
  }

  it('select({ hydrate }) batches one deduped lookup and grafts each row', async () => {
    const { users, userCalls, orgCalls } = makeCores(
      [
        [
          { id: 1, email: 'a@x.com', orgId: 10 },
          { id: 2, email: 'b@x.com', orgId: 11 },
          { id: 3, email: 'c@x.com', orgId: 10 },
          { id: 4, email: 'd@x.com', orgId: undefined },
        ],
      ],
      [
        { id: 10, name: 'A' },
        { id: 11, name: 'B' },
      ],
    );

    const out = await users.select({ hydrate: ['org'] });

    // Main select untouched by hydration; lookup went to the orgs core.
    expect(userCalls).toHaveLength(1);
    expect(userCalls[0]?.sql).toBe('SELECT * FROM "users"');
    expect(orgCalls).toHaveLength(1);
    expect(orgCalls[0]?.sql).toBe(
      'SELECT * FROM "orgs" WHERE "id" IN ($1, $2)',
    );
    expect(orgCalls[0]?.params).toEqual([10, 11]); // deduped, first-appearance order

    expect(out[0]?.org).toEqual({ id: 10, name: 'A' });
    expect(out[1]?.org).toEqual({ id: 11, name: 'B' });
    expect(out[2]?.org).toEqual({ id: 10, name: 'A' });
    expect(out[3]?.org).toBeUndefined(); // NULL FK — left absent
    // Type-level: only the hydrated key lands on the row.
    void out[0]?.org?.name;
    // @ts-expect-error 'manager' was not hydrated on this call
    void out[0]?.manager;
  });

  it('rows without hydrate never expose hydration keys', async () => {
    const { users } = makeCores([[{ id: 1, email: 'a@x.com' }]], []);
    const out = await users.select({});
    // @ts-expect-error 'org' is only present when hydrated
    void out[0]?.org;
    // @ts-expect-error unknown hydrate keys are rejected
    await users.select({ hydrate: ['bogus'] }).catch(() => {});
  });

  it('hydrates a self-referential relation through the table thunk', async () => {
    const { users, userCalls } = makeCores(
      [
        [{ id: 1, email: 'a@x.com', managerId: 7 }],
        [{ id: 7, email: 'boss@x.com', managerId: undefined }],
      ],
      [],
    );

    const out = await users.select({ hydrate: ['manager'] });

    expect(userCalls).toHaveLength(2);
    expect(userCalls[1]?.sql).toBe('SELECT * FROM "users" WHERE "id" IN ($1)');
    expect(userCalls[1]?.params).toEqual([7]);
    expect(out[0]?.manager?.email).toBe('boss@x.com');
  });

  it('hydrates multiple relations in parallel on one call', async () => {
    const { users, orgCalls, userCalls } = makeCores(
      [
        [{ id: 1, email: 'a@x.com', orgId: 10, managerId: 7 }],
        [{ id: 7, email: 'boss@x.com' }],
      ],
      [{ id: 10, name: 'A' }],
    );

    const out = await users.select({ hydrate: ['org', 'manager'] });

    expect(orgCalls).toHaveLength(1);
    expect(userCalls).toHaveLength(2); // main select + manager lookup
    expect(out[0]?.org?.name).toBe('A');
    expect(out[0]?.manager?.email).toBe('boss@x.com');
  });

  it('composes with a columns projection that keeps the FK', async () => {
    const { users, orgCalls } = makeCores(
      [[{ id: 1, orgId: 10 }]],
      [{ id: 10, name: 'A' }],
    );

    const out = await users.select({
      columns: ['id', 'orgId'],
      hydrate: ['org'],
    });

    expect(orgCalls).toHaveLength(1);
    expect(out[0]?.org?.name).toBe('A');
    // @ts-expect-error projected rows do not include unselected columns
    void out[0]?.email;
  });

  it('throws before any SQL when a columns projection drops the FK', async () => {
    const { users, userCalls, orgCalls } = makeCores([], []);

    await expect(
      users.select({ columns: ['id', 'email'], hydrate: ['org'] }),
    ).rejects.toThrow(/FK column "orgId", which is not in 'columns'/);
    expect(userCalls).toHaveLength(0);
    expect(orgCalls).toHaveLength(0);
  });

  it('throws before any SQL when hydrate is used without a configured spec', async () => {
    const { db, calls } = makeQueueDb([]);
    // H declared but no hydration option passed — compile-time fine,
    // runtime must fail fast.
    const users = createDbCore<UserRow, UserHydration>(db, 'users');

    await expect(users.select({ hydrate: ['org'] })).rejects.toThrow(
      /hydrate key "org" has no relation configured for table "users"/,
    );
    expect(calls).toHaveLength(0);
  });

  it('selectWithCount hydrates the page rows and leaves total intact', async () => {
    const { users, orgCalls, userCalls } = makeCores(
      [[{ id: 1, email: 'a@x.com', orgId: 10 }], [{ count: '5' }]],
      [{ id: 10, name: 'A' }],
    );

    const { rows, total } = await users.selectWithCount({
      limit: 1,
      hydrate: ['org'],
    });

    expect(total).toBe(5);
    expect(rows[0]?.org).toEqual({ id: 10, name: 'A' });
    expect(userCalls).toHaveLength(2); // select + count
    expect(userCalls[1]?.sql).toContain('COUNT(*)');
    expect(orgCalls).toHaveLength(1);
  });

  it('a hydration-enabled core still composes as a join table and exists target', async () => {
    const { users } = makeCores([[]], []);
    const { db } = makeFakeDb([], 0);
    const things = createDbCore<Row>(db, 'things');

    // Compile-time compatibility is the point; both calls must also run.
    await things.select({
      columns: ['id'],
      join: {
        table: users,
        type: 'left',
        alias: 'u',
        on: ['id', 'id'],
        select: { columns: ['email'] },
      },
    });
    await things.select({
      where: { exists: { table: users, on: ['id', 'id'] } },
    });
  });

  it('a locking select leaves its hydration lookups unlocked', async () => {
    const { users, userCalls, orgCalls } = makeCores(
      [[{ id: 1, email: 'a@x.com', orgId: 10 }]],
      [{ id: 10, name: 'A' }],
    );

    const out = await users.select({
      where: { id: 1 },
      hydrate: ['org'],
      lock: 'update',
    });

    expect(userCalls[0]?.sql).toBe(
      'SELECT * FROM "users" WHERE "id" = $1 FOR UPDATE',
    );
    expect(orgCalls[0]?.sql).toBe('SELECT * FROM "orgs" WHERE "id" IN ($1)');
    expect(out[0]?.org).toEqual({ id: 10, name: 'A' });
  });
});

describe('declared columns', () => {
  // A table whose DDL spells its columns differently from the row type's
  // keys (`wonumber`, `duedate`) — the case the option exists for.
  type WorkOrder = { id: number; woNumber: number; dueDate?: string };
  const columns = { id: true, woNumber: true, dueDate: true } as const;

  type Line = { id: number; woId: number; qty: number };

  it('select() names every declared column, aliased, instead of SELECT *', async () => {
    const { db, calls } = makeFakeDb([], 0, mysqlDialect, 'mysql');
    const orders = createDbCore<WorkOrder>(db, 'wo', { columns });

    await orders.select({ where: { woNumber: 7 } });

    expect(calls[0]?.sql).toBe(
      'SELECT `id` AS `id`, `woNumber` AS `woNumber`, `dueDate` AS `dueDate` ' +
        'FROM `wo` WHERE `woNumber` = ?',
    );
  });

  it('aliases an explicit columns projection too', async () => {
    const { db, calls } = makeFakeDb([], 0, mysqlDialect, 'mysql');
    const orders = createDbCore<WorkOrder>(db, 'wo', { columns });

    await orders.select({ columns: ['woNumber'], limit: 1 });

    expect(calls[0]?.sql).toBe(
      'SELECT `woNumber` AS `woNumber` FROM `wo` LIMIT 1',
    );
  });

  it('leaves a core without declared columns on SELECT *', async () => {
    const { db, calls } = makeFakeDb([], 0, mysqlDialect, 'mysql');
    const orders = createDbCore<WorkOrder>(db, 'wo');

    await orders.select();
    await orders.select({ columns: ['woNumber'] });

    expect(calls[0]?.sql).toBe('SELECT * FROM `wo`');
    expect(calls[1]?.sql).toBe('SELECT `woNumber` FROM `wo`');
  });

  it('names the outer columns of a join, qualified by the table', async () => {
    const { db, calls } = makeFakeDb([], 0);
    const orders = createDbCore<WorkOrder>(db, 'wo', { columns });
    const lines = createDbCore<Line>(db, 'woline');

    await orders.select({
      join: {
        table: lines,
        alias: 'l',
        on: ['id', 'woId'],
        select: { columns: ['qty'] },
      },
    });

    expect(calls[0]?.sql).toBe(
      'SELECT "wo"."id" AS "id", "wo"."woNumber" AS "woNumber", ' +
        '"wo"."dueDate" AS "dueDate", "l"."qty" AS "l.qty" FROM "wo" ' +
        'INNER JOIN "woline" AS "l" ON "wo"."id" = "l"."woId"',
    );
  });

  it('names the outer columns of a paginated join off the page subquery', async () => {
    const { db, calls } = makeFakeDb([], 0);
    const orders = createDbCore<WorkOrder>(db, 'wo', { columns });
    const lines = createDbCore<Line>(db, 'woline');

    await orders.select({
      limit: 10,
      join: {
        table: lines,
        type: 'left',
        alias: 'l',
        on: ['id', 'woId'],
        select: { columns: ['qty'] },
      },
    });

    // The inner subquery keeps `*`: it only feeds the `page` alias, and the
    // join's ON columns must be reachable through it.
    expect(calls[0]?.sql).toBe(
      'SELECT "page"."id" AS "id", "page"."woNumber" AS "woNumber", ' +
        '"page"."dueDate" AS "dueDate", "l"."qty" AS "l.qty" ' +
        'FROM (SELECT * FROM "wo" LIMIT 10) AS "page" ' +
        'LEFT JOIN "woline" AS "l" ON "page"."id" = "l"."woId"',
    );
  });

  it('names the declared columns under keyset pagination', async () => {
    const { db, calls } = makeFakeDb([], 0);
    const orders = createDbCore<WorkOrder>(db, 'wo', { columns });

    await orders.select({
      keyset: { keys: [{ expr: { col: 'id' } }], after: [40], limit: 20 },
    });

    expect(calls[0]?.sql).toBe(
      'SELECT "id" AS "id", "woNumber" AS "woNumber", "dueDate" AS "dueDate" ' +
        'FROM "wo" WHERE "id" > $1 ORDER BY "id" ASC LIMIT 20',
    );
  });

  it('selectWithCount names the columns on the rows query only', async () => {
    const { db, calls } = makeFakeDb([{ count: 3 }], 1);
    const orders = createDbCore<WorkOrder>(db, 'wo', { columns });

    await orders.selectWithCount({ limit: 5 });

    expect(calls.map((c) => c.sql).sort()).toEqual([
      'SELECT "id" AS "id", "woNumber" AS "woNumber", "dueDate" AS "dueDate" ' +
        'FROM "wo" LIMIT 5',
      'SELECT COUNT(*) AS count FROM "wo"',
    ]);
  });

  it('insert and update return the declared columns on pg', async () => {
    const { db, calls } = makeFakeDb([{ id: 1, woNumber: 7 }], 1);
    const orders = createDbCore<WorkOrder>(db, 'wo', { columns });

    await orders.insert({ woNumber: 7 });
    await orders.update({ where: { id: 1 }, set: { woNumber: 8 } });

    const returning =
      'RETURNING "id" AS "id", "woNumber" AS "woNumber", "dueDate" AS "dueDate"';
    expect(calls[0]?.sql).toBe(
      `INSERT INTO "wo" ("woNumber") VALUES ($1) ${returning}`,
    );
    expect(calls[1]?.sql).toBe(
      `UPDATE "wo" SET "woNumber" = $1 WHERE "id" = $2 ${returning}`,
    );
  });

  it('insert and update return the declared columns on mssql', async () => {
    const { db, calls } = makeFakeDb(
      [{ id: 1, woNumber: 7 }],
      1,
      mssqlDialect,
      'mssql',
    );
    const orders = createDbCore<WorkOrder>(db, 'wo', { columns });

    await orders.insert({ woNumber: 7 });
    await orders.update({ where: { id: 1 }, set: { woNumber: 8 } });

    const output =
      'OUTPUT INSERTED.[id] AS [id], INSERTED.[woNumber] AS [woNumber], ' +
      'INSERTED.[dueDate] AS [dueDate]';
    expect(calls[0]?.sql).toBe(
      `INSERT INTO [wo] ([woNumber]) ${output} VALUES (@p1)`,
    );
    expect(calls[1]?.sql).toBe(
      `UPDATE [wo] SET [woNumber] = @p1 ${output} WHERE [id] = @p2`,
    );
  });

  it('writes on mysql are unchanged (no rows are returned to name)', async () => {
    const { db, calls } = makeFakeDb([], 1, mysqlDialect, 'mysql');
    const orders = createDbCore<WorkOrder>(db, 'wo', { columns });

    await orders.insert({ woNumber: 7 });
    await orders.update({ where: { id: 1 }, set: { woNumber: 8 } });

    expect(calls[0]?.sql).toBe('INSERT INTO `wo` (`woNumber`) VALUES (?)');
    expect(calls[1]?.sql).toBe('UPDATE `wo` SET `woNumber` = ? WHERE `id` = ?');
  });

  it('a hydration lookup uses the related core’s declared columns', async () => {
    const { db: woDb, calls: woCalls } = makeFakeDb([{ id: 5, woNumber: 7 }]);
    const { db: lineDb } = makeFakeDb([{ id: 1, woId: 5, qty: 2 }]);
    const orders = createDbCore<WorkOrder>(woDb, 'wo', { columns });
    const lines = createDbCore<Line, { order: WorkOrder }>(lineDb, 'woline', {
      hydration: { order: { table: orders, on: ['woId', 'id'] } },
    });

    const out = await lines.select({ hydrate: ['order'] });

    expect(woCalls[0]?.sql).toBe(
      'SELECT "id" AS "id", "woNumber" AS "woNumber", "dueDate" AS "dueDate" ' +
        'FROM "wo" WHERE "id" IN ($1)',
    );
    expect(out[0]?.order).toEqual({ id: 5, woNumber: 7 });
  });

  it('requires every key of the row type and no others (type-level)', () => {
    const { db } = makeFakeDb();

    createDbCore<WorkOrder>(db, 'wo', {
      // @ts-expect-error `dueDate` is a key of WorkOrder and must be listed
      columns: { id: true, woNumber: true },
    });

    createDbCore<WorkOrder>(db, 'wo', {
      // @ts-expect-error `wonumber` is not a key of WorkOrder
      columns: { id: true, woNumber: true, dueDate: true, wonumber: true },
    });
  });

  it('throws when the column list is empty', () => {
    const { db } = makeFakeDb();
    expect(() =>
      createDbCore<WorkOrder>(db, 'wo', {
        columns: {} as { id: true; woNumber: true; dueDate: true },
      }),
    ).toThrow(`altacore: 'columns' for table "wo" cannot be empty.`);
  });
});

describe('search', () => {
  type Customer = {
    id: number;
    number: number;
    firstName: string;
    lastName: string;
    street?: string;
    active: boolean;
    createdAt: Date;
  };

  it('select() filters by a multi-column search alongside other conditions', async () => {
    const { db, calls } = makeFakeDb([], 0, mssqlDialect, 'mssql');
    const customers = createDbCore<Customer>(db, 'Customer');

    await customers.select({
      where: {
        active: true,
        search: {
          term: 'jo smi',
          strings: ['firstName', 'lastName', 'street'],
          numbers: ['number'],
          match: 'words',
        },
      },
      orderBy: { col: 'lastName' },
      limit: 25,
    });

    expect(calls[0]?.sql).toBe(
      'SELECT * FROM [Customer] WHERE [active] = @p1 AND ' +
        '(CONTAINS(([firstName], [lastName], [street]), @p2) AND ' +
        'CONTAINS(([firstName], [lastName], [street]), @p3)) ' +
        'ORDER BY [lastName] ASC OFFSET 0 ROWS FETCH NEXT 25 ROWS ONLY',
    );
    expect(calls[0]?.params).toEqual([true, '"jo*"', '"smi*"']);
  });

  it('selectWithCount applies the same search to the rows and the count', async () => {
    const { db, calls } = makeFakeDb([{ count: 2 }], 1, mysqlDialect, 'mysql');
    const customers = createDbCore<Customer>(db, 'customer');

    await customers.selectWithCount({
      where: {
        search: { term: 'smi', strings: ['lastName'], match: 'prefix' },
      },
      limit: 10,
    });

    expect(calls.map((c) => c.sql).sort()).toEqual([
      "SELECT * FROM `customer` WHERE `lastName` LIKE ? ESCAPE '!' LIMIT 10",
      "SELECT COUNT(*) AS count FROM `customer` WHERE `lastName` LIKE ? ESCAPE '!'",
    ]);
  });

  it('types strings and numbers to columns of that kind (type-level)', async () => {
    const { db } = makeFakeDb([{ count: 0 }]);
    const customers = createDbCore<Customer>(db, 'customer');

    // An optional string column is searchable; the rest must fail to compile
    // exactly where marked. (The builder does not know column types, so these
    // still run.)
    await customers.count({
      where: { search: { term: 'x', strings: ['street'], numbers: ['id'] } },
    });
    await customers.count({
      // @ts-expect-error `number` is not a string column
      where: { search: { term: 'x', strings: ['number'] } },
    });
    await customers.count({
      // @ts-expect-error `lastName` is not a number column
      where: { search: { term: 'x', numbers: ['lastName'] } },
    });
    await customers.count({
      // @ts-expect-error a Date column is neither
      where: { search: { term: 'x', strings: ['createdAt'] } },
    });
    await expect(
      customers.count({
        // @ts-expect-error unknown match
        where: { search: { term: 'x', strings: ['lastName'], match: 'fuzzy' } },
      }),
    ).rejects.toThrow(/unknown search match "fuzzy"/);
  });
});

describe('case expressions', () => {
  type Customer = {
    id: number;
    name: string;
    city: string | null;
    balance: number;
    active: boolean;
  };
  type Invoice = { id: number; customerId: number; total: number };

  // Names that start with the term first, names that hold it next.
  const rank = (term: string | undefined) =>
    ({
      case: [
        {
          when: { search: { term, strings: ['name'], match: 'prefix' } },
          then: 0,
        },
        { when: { search: { term, strings: ['name', 'city'] } }, then: 1 },
      ],
      else: 2,
    }) as const;

  it('select() orders a search by rank', async () => {
    const { db, calls } = makeFakeDb([], 0, mssqlDialect, 'mssql');
    const customers = createDbCore<Customer>(db, 'Customer');

    await customers.select({
      where: {
        active: true,
        search: { term: 'jo', strings: ['name', 'city'] },
      },
      orderBy: [rank('jo'), { col: 'name' }, { col: 'id' }],
      limit: 25,
    });

    expect(calls[0]?.sql).toBe(
      'SELECT * FROM [Customer] WHERE [active] = @p1 AND ' +
        "([name] LIKE @p2 ESCAPE '!' OR [city] LIKE @p3 ESCAPE '!') " +
        "ORDER BY CASE WHEN [name] LIKE @p4 ESCAPE '!' THEN 0 " +
        "WHEN ([name] LIKE @p5 ESCAPE '!' OR [city] LIKE @p6 ESCAPE '!') " +
        'THEN 1 ELSE 2 END ASC, [name] ASC, [id] ASC ' +
        'OFFSET 0 ROWS FETCH NEXT 25 ROWS ONLY',
    );
    expect(calls[0]?.params).toEqual([
      true,
      '%jo%',
      '%jo%',
      'jo%',
      '%jo%',
      '%jo%',
    ]);
  });

  it('select() with no term orders by the remaining entries alone', async () => {
    const { db, calls } = makeFakeDb([], 0, mssqlDialect, 'mssql');
    const customers = createDbCore<Customer>(db, 'Customer');

    await customers.select({
      where: { search: { term: undefined, strings: ['name', 'city'] } },
      orderBy: [rank(undefined), { col: 'name' }],
      limit: 25,
    });

    expect(calls[0]).toEqual({
      sql: 'SELECT * FROM [Customer] ORDER BY [name] ASC OFFSET 0 ROWS FETCH NEXT 25 ROWS ONLY',
      params: [],
    });
  });

  it('removes the computed order column from paginated-join rows', async () => {
    const { db, calls } = makeFakeDb([
      { id: 1, name: 'Jo', _altacore_ord0: 0, 'i.total': 5 },
      { id: 2, name: 'Major', _altacore_ord0: 1, 'i.total': 7 },
    ]);
    const customers = createDbCore<Customer>(db, 'customer');
    const invoices = createDbCore<Invoice>(db, 'invoice');

    const rows = await customers.select({
      join: {
        table: invoices,
        alias: 'i',
        on: ['id', 'customerId'],
        select: { columns: ['total'] },
      },
      orderBy: [rank('jo'), { col: 'id' }],
      limit: 10,
    });

    expect(calls[0]?.sql).toContain('AS "_altacore_ord0" FROM "customer"');
    expect(calls[0]?.sql).toContain('ORDER BY "page"."_altacore_ord0" ASC');
    expect(rows).toEqual([
      { id: 1, name: 'Jo', i: { total: 5 } },
      { id: 2, name: 'Major', i: { total: 7 } },
    ]);
  });

  it('keeps the computed column inside the subquery when columns are declared', async () => {
    const { db, calls } = makeFakeDb([]);
    const customers = createDbCore<Customer>(db, 'customer', {
      columns: {
        id: true,
        name: true,
        city: true,
        balance: true,
        active: true,
      },
    });
    const invoices = createDbCore<Invoice>(db, 'invoice');

    await customers.select({
      columns: ['id'],
      join: {
        table: invoices,
        alias: 'i',
        on: ['id', 'customerId'],
        select: { columns: ['total'] },
      },
      orderBy: rank('jo'),
      limit: 10,
    });

    expect(
      calls[0]?.sql.startsWith(
        'SELECT "page"."id" AS "id", "i"."total" AS "i.total" FROM (SELECT *, CASE ',
      ),
    ).toBe(true);
  });

  it('counts and sums the rows meeting a condition, as numbers', async () => {
    // pg hands SUM back as a string, and MAX of a fractional CASE too.
    const { db, calls } = makeFakeDb([
      { active: true, overdue: '3', anyBig: '1.5', n: '9' },
    ]);
    const customers = createDbCore<Customer>(db, 'customer');

    const rows = await customers.select({
      columns: ['active'],
      groupBy: { col: 'active' },
      aggregates: [
        {
          fn: 'sum',
          arg: { case: [{ when: { balance: { gt: 0 } }, then: 1 }], else: 0 },
          as: 'overdue',
        },
        {
          fn: 'max',
          arg: {
            case: [{ when: { balance: { gt: 1000 } }, then: 1.5 }],
            else: 0,
          },
          as: 'anyBig',
        },
        { fn: 'count', arg: '*', as: 'n' },
      ],
    });

    expect(calls[0]).toEqual({
      sql:
        'SELECT "active", ' +
        'SUM(CASE WHEN "balance" > $1 THEN 1 ELSE 0 END) AS "overdue", ' +
        'MAX(CASE WHEN "balance" > $2 THEN 1.5 ELSE 0 END) AS "anyBig", ' +
        'COUNT(*) AS "n" FROM "customer" GROUP BY "active"',
      params: [0, 1000],
    });
    expect(rows).toEqual([{ active: true, overdue: 3, anyBig: 1.5, n: 9 }]);
    // Type-level: each is a number on the row.
    const first = rows[0]!;
    const total: number = first.overdue + first.anyBig + first.n;
    expect(total).toBe(13.5);
  });

  it('types when to the table and then/else to numbers (type-level)', async () => {
    const { db } = makeFakeDb([]);
    const customers = createDbCore<Customer>(db, 'customer');
    const invoices = createDbCore<Invoice>(db, 'invoice');
    const when = { active: true } as const;

    // Everything a where takes, in every place an expression goes.
    await customers.select({
      orderBy: {
        case: [
          { when: { city: null, balance: { gte: 0 } }, then: 0 },
          { when: { or: [{ name: { like: 'A%' } }, when] }, then: 1 },
          {
            when: { exists: { table: invoices, on: ['id', 'customerId'] } },
            then: 2,
          },
        ],
        else: 3,
        direction: 'desc',
      },
      groupBy: { case: [{ when, then: 0 }] },
      keyset: {
        keys: [{ expr: { case: [{ when, then: 0 }], else: 1 } }],
        after: [0],
      },
    });

    await expect(
      customers.select({
        // @ts-expect-error `then` must be a number
        orderBy: { case: [{ when, then: 'first' }] },
      }),
    ).rejects.toThrow(/case 'then' must be a finite number/);

    await expect(
      customers.select({
        // @ts-expect-error `else` must be a number
        orderBy: { case: [{ when, then: 0 }], else: 'last' },
      }),
    ).rejects.toThrow(/case 'else' must be a finite number/);

    await customers.select({
      // @ts-expect-error `nmae` is not a column of the table
      orderBy: { case: [{ when: { nmae: 'x' }, then: 0 }] },
    });

    // A when tests the outer table: a joined table's column is not there.
    await customers.select({
      columns: ['id'],
      join: {
        table: invoices,
        alias: 'i',
        on: ['id', 'customerId'],
        select: { columns: ['total'] },
      },
      // @ts-expect-error `total` belongs to the joined table
      orderBy: { case: [{ when: { total: { gt: 100 } }, then: 0 }] },
    });
  });
});

describe('lock', () => {
  type Stock = { id: number; partNum: number; qty: number };
  type Bin = { id: number; stockId: number; label: string };

  // A database whose driver says whether it is in a transaction.
  const makeLockDb = (inTransaction: boolean) => {
    const { db, calls } = makeFakeDb([{ id: 1, partNum: 7, qty: 3 }], 1);
    const answering: FakeDatabase = {
      driver: { ...db.driver, inTransaction: () => inTransaction },
    };
    return { db: answering, calls };
  };

  it('select() locks the rows it reads inside a transaction', async () => {
    const { db, calls } = makeLockDb(true);
    const stock = createDbCore<Stock>(db, 'stock');

    const rows = await stock.select({
      where: { partNum: 7 },
      orderBy: { col: 'id' },
      lock: 'update',
    });

    expect(calls).toEqual([
      {
        sql: 'SELECT * FROM "stock" WHERE "partNum" = $1 ORDER BY "id" ASC FOR UPDATE',
        params: [7],
      },
    ]);
    expect(rows).toEqual([{ id: 1, partNum: 7, qty: 3 }]);
  });

  it('select() refuses a lock outside a transaction, before any query', async () => {
    const { db, calls } = makeLockDb(false);
    const stock = createDbCore<Stock>(db, 'stock');

    await expect(
      stock.select({ where: { id: 1 }, lock: 'update' }),
    ).rejects.toThrow(
      "altacore: select 'lock' needs a transaction. Outside db.transaction() " +
        'the lock is released as soon as the statement ends.',
    );
    await expect(stock.selectWithCount({ lock: 'share' })).rejects.toThrow(
      /needs a transaction/,
    );
    expect(calls).toEqual([]);
  });

  it('leaves an unlocked select alone outside a transaction', async () => {
    const { db, calls } = makeLockDb(false);
    const stock = createDbCore<Stock>(db, 'stock');

    await stock.select({ where: { id: 1 } });

    expect(calls[0]?.sql).toBe('SELECT * FROM "stock" WHERE "id" = $1');
  });

  it('runs the lock on a driver that cannot say whether it is in a transaction', async () => {
    const { db, calls } = makeFakeDb([], 0, mssqlDialect, 'mssql');
    const stock = createDbCore<Stock>(db, 'stock');

    await stock.select({ where: { id: 1 }, lock: 'share' });

    expect(calls[0]?.sql).toBe(
      'SELECT * FROM [stock] WITH (REPEATABLEREAD, ROWLOCK) WHERE [id] = @p1',
    );
  });

  it('keeps the lock with declared columns', async () => {
    const { db, calls } = makeFakeDb([], 0, mysqlDialect, 'mysql');
    const stock = createDbCore<Stock>(db, 'stock', {
      columns: { id: true, partNum: true, qty: true },
    });

    await stock.select({ where: { id: 1 }, lock: 'update' });

    expect(calls[0]?.sql).toBe(
      'SELECT `id` AS `id`, `partNum` AS `partNum`, `qty` AS `qty` ' +
        'FROM `stock` WHERE `id` = ? FOR UPDATE',
    );
  });

  it('selectWithCount() locks the rows, not the count', async () => {
    const { db, calls } = makeLockDb(true);
    const stock = createDbCore<Stock>(db, 'stock');

    await stock.selectWithCount({
      where: { partNum: 7 },
      limit: 10,
      lock: 'update',
    });

    expect(calls.map((call) => call.sql)).toEqual([
      'SELECT * FROM "stock" WHERE "partNum" = $1 LIMIT 10 FOR UPDATE',
      'SELECT COUNT(*) AS count FROM "stock" WHERE "partNum" = $1',
    ]);
  });

  it('refuses a lock beside a join, at compile time and at runtime', async () => {
    const { db, calls } = makeLockDb(true);
    const stock = createDbCore<Stock>(db, 'stock');
    const bins = createDbCore<Bin>(db, 'bin');

    await expect(
      stock.select({
        // @ts-expect-error — `lock` rules out the overloads that take a
        // join, so the compiler reports the join; without `lock` this
        // call compiles.
        join: {
          table: bins,
          alias: 'b',
          on: ['id', 'stockId'],
          select: { columns: ['label'] },
        },
        lock: 'update',
      }),
    ).rejects.toThrow(/'lock' cannot be combined with 'join'/);
    expect(calls).toEqual([]);
  });
});
