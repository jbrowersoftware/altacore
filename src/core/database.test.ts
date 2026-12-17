import { describe, expect, it } from 'vitest';
import { databaseOver, type Database } from './database.js';
import { createDbCore } from './dbCore.js';
import type {
  DriverTransaction,
  QueryResult,
  TransactionalDriver,
} from '../drivers/types.js';
import { pgDialect } from '../internal/dialect.js';

// Lets every pending microtask and timer callback run.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

type FakeOptions = {
  // Rows for a statement, by its SQL.
  rows?: (sql: string) => unknown[];
  // Statements that fail, by their SQL.
  fails?: (sql: string) => boolean;
  commitFails?: boolean;
  rollbackFails?: boolean;
  beginFails?: boolean;
};

// A driver that records where each statement ran: `pool`, or `tx1`, `tx2`, …
// in the order the transactions were opened. A transaction connection
// refuses a statement while another is running, as the real ones do.
function makeDb(options: FakeOptions = {}) {
  const log: string[] = [];
  let opened = 0;
  let loads = 0;

  const answer = <R>(sql: string): QueryResult<R> => {
    if (options.fails?.(sql)) throw new Error(`failed: ${sql}`);
    const rows = (options.rows?.(sql) ?? []) as R[];
    return { rows, rowCount: rows.length };
  };

  const begin = (): Promise<DriverTransaction> => {
    if (options.beginFails) return Promise.reject(new Error('cannot connect'));
    const id = `tx${++opened}`;
    log.push(`${id}: BEGIN`);
    let busy = false;
    const exclusive = async <V>(what: string, task: () => V): Promise<V> => {
      if (busy) throw new Error(`${id}: "${what}" overlapped a statement`);
      busy = true;
      log.push(`${id}: ${what}`);
      try {
        await settle();
        return task();
      } finally {
        busy = false;
      }
    };
    return Promise.resolve({
      query: <R>(sql: string) => exclusive(sql, () => answer<R>(sql)),
      commit: () =>
        exclusive('COMMIT', () => {
          if (options.commitFails) throw new Error('commit failed');
        }),
      rollback: () =>
        exclusive('ROLLBACK', () => {
          if (options.rollbackFails) throw new Error('rollback failed');
        }),
    });
  };

  const driver: TransactionalDriver = {
    kind: 'pg',
    dialect: pgDialect,
    async query<R>(sql: string): Promise<QueryResult<R>> {
      log.push(`pool: ${sql}`);
      await settle();
      return answer<R>(sql);
    },
    begin,
    async close() {},
  };

  const db = databaseOver('pg', () => {
    loads += 1;
    return Promise.resolve(driver);
  });
  return { db, log, loads: () => loads };
}

type Stock = { id: number; partNum: number; qty: number; binId?: number };
type Bin = { id: number; label: string };

describe('db.transaction', () => {
  it('commits when the callback resolves, and resolves to its value', async () => {
    const { db, log } = makeDb();
    const stock = createDbCore<Stock>(db, 'stock');

    const out = await db.transaction(async (tx) => {
      await stock.update({ where: { id: 1 }, set: { qty: 4 } });
      await db.driver.query('SELECT 1', []);
      await tx.query('SELECT 2');
      return 'done';
    });

    expect(out).toBe('done');
    expect(log).toEqual([
      'tx1: BEGIN',
      'tx1: UPDATE "stock" SET "qty" = $1 WHERE "id" = $2 RETURNING *',
      'tx1: SELECT 1',
      'tx1: SELECT 2',
      'tx1: COMMIT',
    ]);
  });

  it('rolls back when the callback rejects, and passes the error on', async () => {
    const { db, log } = makeDb();
    const stock = createDbCore<Stock>(db, 'stock');
    const failure = new Error('out of stock');

    await expect(
      db.transaction(async () => {
        await stock.delete({ where: { id: 1 } });
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(log).toEqual([
      'tx1: BEGIN',
      'tx1: DELETE FROM "stock" WHERE "id" = $1',
      'tx1: ROLLBACK',
    ]);
  });

  it('rolls back when a statement fails', async () => {
    const { db, log } = makeDb({ fails: (sql) => sql.startsWith('DELETE') });
    const stock = createDbCore<Stock>(db, 'stock');

    await expect(
      db.transaction(async () => {
        await stock.delete({ where: { id: 1 } });
        await stock.count();
      }),
    ).rejects.toThrow('failed: DELETE FROM "stock" WHERE "id" = $1');

    expect(log.at(-1)).toBe('tx1: ROLLBACK');
    expect(log).toHaveLength(3);
  });

  it('rolls back when the callback throws before returning a promise', async () => {
    const { db, log } = makeDb();
    await expect(
      db.transaction(() => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    expect(log).toEqual(['tx1: BEGIN', 'tx1: ROLLBACK']);
  });

  it('leaves statements outside the callback on the pool', async () => {
    const { db, log } = makeDb();
    const stock = createDbCore<Stock>(db, 'stock');

    await stock.count();
    await db.transaction(() => stock.count());
    await stock.count();

    const count = 'SELECT COUNT(*) AS count FROM "stock"';
    expect(log).toEqual([
      `pool: ${count}`,
      'tx1: BEGIN',
      `tx1: ${count}`,
      'tx1: COMMIT',
      `pool: ${count}`,
    ]);
  });

  it('reaches into the helpers the callback calls', async () => {
    const { db, log } = makeDb();
    const stock = createDbCore<Stock>(db, 'stock');
    // Knows nothing about transactions.
    const adjust = async (id: number, qty: number) => {
      await settle();
      const rows = await stock.select({ where: { id } });
      await stock.update({ where: { id }, set: { qty } });
      return rows.length;
    };

    await db.transaction(async () => {
      await adjust(1, 5);
      await Promise.all([adjust(2, 6), adjust(3, 7)]);
    });

    expect(log.every((line) => line.startsWith('tx1: '))).toBe(true);
    expect(log.filter((line) => line.includes('UPDATE'))).toHaveLength(3);
  });

  it('keeps concurrent transactions, and the pool, apart', async () => {
    const { db, log } = makeDb();
    const stock = createDbCore<Stock>(db, 'stock');
    const move = (id: number) =>
      db.transaction(async () => {
        await stock.select({ where: { id } });
        await settle();
        await stock.update({ where: { id }, set: { qty: id } });
      });

    await Promise.all([move(1), move(2), stock.count(), move(3)]);

    for (const tx of ['tx1', 'tx2', 'tx3']) {
      const own = log.filter((line) => line.startsWith(`${tx}: `));
      expect(own.map((line) => line.split(' ')[1])).toEqual([
        'BEGIN',
        'SELECT',
        'UPDATE',
        'COMMIT',
      ]);
    }
    expect(log.filter((line) => line.startsWith('pool: '))).toEqual([
      'pool: SELECT COUNT(*) AS count FROM "stock"',
    ]);
  });

  it('runs statements issued together one at a time, in order', async () => {
    const { db, log } = makeDb({
      rows: (sql) => (sql.includes('COUNT') ? [{ count: 2 }] : []),
    });
    const stock = createDbCore<Stock>(db, 'stock');

    // The fake rejects a statement that overlaps another.
    const out = await db.transaction((tx) =>
      Promise.all([
        tx.query('SELECT 1'),
        stock.selectWithCount({ limit: 1 }),
        tx.query('SELECT 2'),
      ]),
    );

    expect(out[1].total).toBe(2);
    expect(log).toEqual([
      'tx1: BEGIN',
      'tx1: SELECT 1',
      'tx1: SELECT * FROM "stock" LIMIT 1',
      'tx1: SELECT COUNT(*) AS count FROM "stock"',
      'tx1: SELECT 2',
      'tx1: COMMIT',
    ]);
  });

  it('runs hydration lookups inside the transaction', async () => {
    const { db, log } = makeDb({
      rows: (sql) =>
        sql.includes('"bin"')
          ? [{ id: 9, label: 'A1' }]
          : [{ id: 1, partNum: 5, qty: 2, binId: 9 }],
    });
    const bins = createDbCore<Bin>(db, 'bin');
    const stock = createDbCore<Stock, { bin: Bin }>(db, 'stock', {
      hydration: { bin: { table: bins, on: ['binId', 'id'] } },
    });

    const rows = await db.transaction(() => stock.select({ hydrate: ['bin'] }));

    expect(rows[0]?.bin).toEqual({ id: 9, label: 'A1' });
    expect(log).toEqual([
      'tx1: BEGIN',
      'tx1: SELECT * FROM "stock"',
      'tx1: SELECT * FROM "bin" WHERE "id" IN ($1)',
      'tx1: COMMIT',
    ]);
  });

  it('normalizes rows like the pool does', async () => {
    const { db } = makeDb({ rows: () => [{ id: 1, binId: null }] });
    await db.transaction(async (tx) => {
      const viaHandle = await tx.query('SELECT 1');
      const viaDriver = await db.driver.query('SELECT 1', []);
      expect(viaHandle.rows).toEqual([{ id: 1, binId: undefined }]);
      expect(viaDriver.rows).toEqual([{ id: 1, binId: undefined }]);
      expect('binId' in (viaHandle.rows[0] as object)).toBe(true);
    });
  });

  it('runs a statement left unawaited before the commit', async () => {
    const { db, log } = makeDb();
    await db.transaction((tx) => {
      void tx.query('SELECT 1');
      return Promise.resolve();
    });
    expect(log).toEqual(['tx1: BEGIN', 'tx1: SELECT 1', 'tx1: COMMIT']);
  });

  it('rejects a statement issued after the transaction has ended', async () => {
    const { db, log } = makeDb();
    const stock = createDbCore<Stock>(db, 'stock');
    const late: unknown[] = [];
    const caught = (error: unknown) => late.push(error);

    await db.transaction(async (tx) => {
      // Outlives the callback, still carrying the transaction.
      setTimeout(() => {
        stock.count().catch(caught);
        tx.query('SELECT 1').catch(caught);
      }, 1);
      await Promise.resolve();
    });
    await settle();
    await settle();

    expect(late).toHaveLength(2);
    for (const error of late) {
      expect(String(error)).toMatch(/transaction that has already ended/);
      expect(String(error)).toMatch(/has to be awaited/);
    }
    // They reached neither the finished connection nor the pool.
    expect(log).toEqual(['tx1: BEGIN', 'tx1: COMMIT']);
  });

  it('reports the callback error when the rollback fails too', async () => {
    const { db } = makeDb({ rollbackFails: true });
    await expect(
      db.transaction(async () => {
        await settle();
        throw new Error('the real problem');
      }),
    ).rejects.toThrow('the real problem');
  });

  it('rejects when the commit fails', async () => {
    const { db } = makeDb({ commitFails: true });
    await expect(db.transaction(() => Promise.resolve(1))).rejects.toThrow(
      'commit failed',
    );
  });

  it('rejects without running the callback when no transaction can be opened', async () => {
    const { db } = makeDb({ beginFails: true });
    let ran = false;
    await expect(
      db.transaction(async () => {
        ran = true;
        await settle();
      }),
    ).rejects.toThrow('cannot connect');
    expect(ran).toBe(false);
  });

  it('loads the driver once, however it is first used', async () => {
    const { db, loads } = makeDb();
    await Promise.all([
      db.transaction((tx) => tx.query('SELECT 1')),
      db.driver.query('SELECT 2', []),
      db.transaction((tx) => tx.query('SELECT 3')),
    ]);
    expect(loads()).toBe(1);
  });

  it('covers a database that wraps the driver', async () => {
    const { db, log } = makeDb({ rows: () => [{ id: 1 }] });
    // A consumer's own layer over every result, keeping `transaction`.
    const wrapped: Database = {
      ...db,
      driver: {
        ...db.driver,
        async query<R = unknown>(sql: string, params: readonly unknown[]) {
          const result = await db.driver.query<R>(sql, params);
          return {
            ...result,
            rows: result.rows.map((row) => ({ ...row, seen: true })),
          };
        },
      },
    };
    const stock = createDbCore<Stock>(wrapped, 'stock');

    const rows = await wrapped.transaction(() => stock.select());

    expect(rows).toEqual([{ id: 1, seen: true }]);
    expect(log).toEqual([
      'tx1: BEGIN',
      'tx1: SELECT * FROM "stock"',
      'tx1: COMMIT',
    ]);
  });

  it('does not capture another database', async () => {
    const a = makeDb();
    const b = makeDb();
    const other = createDbCore<Stock>(b.db, 'stock');

    await a.db.transaction(async (tx) => {
      await tx.query('SELECT 1');
      await other.count();
    });

    expect(a.log).toEqual(['tx1: BEGIN', 'tx1: SELECT 1', 'tx1: COMMIT']);
    expect(b.log).toEqual(['pool: SELECT COUNT(*) AS count FROM "stock"']);
  });

  describe('locking reads', () => {
    it('runs a locking select on the transaction, ahead of the write', async () => {
      const { db, log } = makeDb({
        rows: () => [{ id: 1, partNum: 7, qty: 3 }],
      });
      const stock = createDbCore<Stock>(db, 'stock');

      await db.transaction(async () => {
        const [row] = await stock.select({ where: { id: 1 }, lock: 'update' });
        await stock.update({
          where: { id: 1 },
          set: { qty: (row?.qty ?? 0) - 1 },
        });
      });

      expect(log).toEqual([
        'tx1: BEGIN',
        'tx1: SELECT * FROM "stock" WHERE "id" = $1 FOR UPDATE',
        'tx1: UPDATE "stock" SET "qty" = $1 WHERE "id" = $2 RETURNING *',
        'tx1: COMMIT',
      ]);
    });

    it('refuses a locking select outside a transaction', async () => {
      const { db, log, loads } = makeDb();
      const stock = createDbCore<Stock>(db, 'stock');

      await expect(
        stock.select({ where: { id: 1 }, lock: 'update' }),
      ).rejects.toThrow(/select 'lock' needs a transaction/);

      // Nothing was sent, and the driver was not even loaded.
      expect(log).toEqual([]);
      expect(loads()).toBe(0);
    });

    it('refuses one issued beside a transaction, not inside it', async () => {
      const { db, log } = makeDb();
      const stock = createDbCore<Stock>(db, 'stock');
      const locked = () => stock.select({ where: { id: 1 }, lock: 'share' });

      const [inside, outside] = await Promise.allSettled([
        db.transaction(locked),
        locked(),
      ]);

      expect(inside.status).toBe('fulfilled');
      expect(outside.status).toBe('rejected');
      expect(log).toEqual([
        'tx1: BEGIN',
        'tx1: SELECT * FROM "stock" WHERE "id" = $1 FOR SHARE',
        'tx1: COMMIT',
      ]);
    });

    it('rejects one issued after its transaction has ended', async () => {
      const { db, log } = makeDb();
      const stock = createDbCore<Stock>(db, 'stock');
      let late: unknown;

      await db.transaction(async () => {
        setTimeout(() => {
          stock
            .select({ where: { id: 1 }, lock: 'update' })
            .catch((error: unknown) => {
              late = error;
            });
        }, 1);
        await Promise.resolve();
      });
      await settle();
      await settle();

      expect(String(late)).toMatch(/has already ended/);
      expect(log).toEqual(['tx1: BEGIN', 'tx1: COMMIT']);
    });

    it('db.driver.inTransaction() tells the two apart', async () => {
      const { db } = makeDb();
      const other = makeDb();
      // A consumer's wrapped driver keeps the answer.
      const wrapped = { ...db.driver };
      const seen: Array<boolean | undefined> = [];

      seen.push(db.driver.inTransaction?.());
      await db.transaction(async () => {
        await settle();
        seen.push(db.driver.inTransaction?.());
        seen.push(wrapped.inTransaction?.());
        seen.push(other.db.driver.inTransaction?.());
      });
      seen.push(db.driver.inTransaction?.());

      expect(seen).toEqual([false, true, true, false, false]);
    });
  });

  describe('started inside another', () => {
    it('joins it: one transaction, one commit', async () => {
      const { db, log } = makeDb();
      // Opens a transaction of its own; usable alone or inside a larger one.
      const transfer = (from: number) =>
        db.transaction(async (tx) => {
          await tx.query(`UPDATE stock ${from}`);
          return from;
        });

      const out = await db.transaction(async (tx) => {
        await tx.query('SELECT 1');
        const moved = [await transfer(1), await transfer(2)];
        await tx.query('SELECT 2');
        return moved;
      });

      expect(out).toEqual([1, 2]);
      expect(log).toEqual([
        'tx1: BEGIN',
        'tx1: SELECT 1',
        'tx1: UPDATE stock 1',
        'tx1: UPDATE stock 2',
        'tx1: SELECT 2',
        'tx1: COMMIT',
      ]);
    });

    it('rolls everything back when the inner one fails', async () => {
      const { db, log } = makeDb();
      const failure = new Error('inner');

      await expect(
        db.transaction(async (tx) => {
          await tx.query('SELECT 1');
          await db.transaction(async (inner) => {
            await inner.query('UPDATE a');
            throw failure;
          });
        }),
      ).rejects.toBe(failure);

      expect(log).toEqual([
        'tx1: BEGIN',
        'tx1: SELECT 1',
        'tx1: UPDATE a',
        'tx1: ROLLBACK',
      ]);
    });

    it('rolls everything back even when the outer callback catches the failure', async () => {
      const { db, log } = makeDb();
      const failure = new Error('inner');

      const outcome = db.transaction(async (tx) => {
        await db
          .transaction(async (inner) => {
            await inner.query('UPDATE a');
            throw failure;
          })
          .catch(() => undefined);
        await tx.query('UPDATE b');
        return 'carried on';
      });

      await expect(outcome).rejects.toThrow(
        /rolled back: a transaction started inside it failed/,
      );
      await expect(outcome).rejects.toHaveProperty('cause', failure);
      expect(log).toEqual([
        'tx1: BEGIN',
        'tx1: UPDATE a',
        'tx1: UPDATE b',
        'tx1: ROLLBACK',
      ]);
    });

    it('rejects when the transaction it would join has ended', async () => {
      const { db, log } = makeDb();
      let late: unknown;
      let ran = false;

      await db.transaction(async () => {
        setTimeout(() => {
          db.transaction((tx) => {
            ran = true;
            return tx.query('SELECT 1');
          }).catch((error: unknown) => {
            late = error;
          });
        }, 1);
        await Promise.resolve();
      });
      await settle();
      await settle();

      expect(String(late)).toMatch(/has already ended/);
      expect(ran).toBe(false);
      expect(log).toEqual(['tx1: BEGIN', 'tx1: COMMIT']);
    });
  });
});

// One transaction through everything added beside it: declared columns, a
// search, a rank to order by, a locking read, an exists condition and the
// guard on writes.
describe('features together', () => {
  type Part = { id: number; name: string; bin: string; qty: number };
  type Move = { id: number; partId: number; qty: number };
  const columns = { id: true, name: true, bin: true, qty: true } as const;
  const partColumns =
    '"id" AS "id", "name" AS "name", "bin" AS "bin", "qty" AS "qty"';

  // Names that start with the term first.
  const startsWith = (term: string) =>
    ({
      case: [
        {
          when: { search: { term, strings: ['name'], match: 'prefix' } },
          then: 0,
        },
      ],
      else: 1,
    }) as const;

  const lockedSearch =
    `SELECT ${partColumns} FROM "part" ` +
    `WHERE ("name" ILIKE $1 ESCAPE '!' OR "bin" ILIKE $2 ESCAPE '!') ` +
    `ORDER BY CASE WHEN "name" ILIKE $3 ESCAPE '!' THEN 0 ELSE 1 END ASC, ` +
    `"id" ASC LIMIT 1 FOR UPDATE`;

  it('locks the best match of a search, then writes by it', async () => {
    const { db, log } = makeDb({
      rows: (sql) =>
        sql.startsWith('SELECT')
          ? [{ id: 4, name: 'Bolt', bin: 'A1', qty: 9 }]
          : [],
    });
    const parts = createDbCore<Part>(db, 'part', { columns });
    const moves = createDbCore<Move>(db, 'move');

    const taken = await db.transaction(async () => {
      const [part] = await parts.select({
        where: { search: { term: 'bolt', strings: ['name', 'bin'] } },
        orderBy: [startsWith('bolt'), { col: 'id' }],
        limit: 1,
        lock: 'update',
      });
      await parts.update({
        where: { id: part?.id, exists: { table: moves, on: ['id', 'partId'] } },
        set: { qty: 0 },
      });
      await moves.delete({ where: { partId: part?.id } });
      return part?.qty;
    });

    expect(taken).toBe(9);
    expect(log).toEqual([
      'tx1: BEGIN',
      `tx1: ${lockedSearch}`,
      'tx1: UPDATE "part" SET "qty" = $1 WHERE "id" = $2 AND EXISTS ' +
        '(SELECT 1 FROM "move" AS "_ex0" WHERE "_ex0"."partId" = "part"."id") ' +
        `RETURNING ${partColumns}`,
      'tx1: DELETE FROM "move" WHERE "partId" = $1',
      'tx1: COMMIT',
    ]);
  });

  it('rolls back, sending no write, when the locked row was not found', async () => {
    const { db, log } = makeDb();
    const parts = createDbCore<Part>(db, 'part', { columns });

    await expect(
      db.transaction(async () => {
        const [part] = await parts.select({
          where: { search: { term: 'bolt', strings: ['name', 'bin'] } },
          orderBy: [startsWith('bolt'), { col: 'id' }],
          limit: 1,
          lock: 'update',
        });
        // No row, so no id: the guard refuses a write that would otherwise
        // have reached every part.
        await parts.update({ where: { id: part?.id }, set: { qty: 0 } });
      }),
    ).rejects.toThrow(/update 'where' has an undefined value for column "id"/);

    expect(log).toEqual([
      'tx1: BEGIN',
      `tx1: ${lockedSearch}`,
      'tx1: ROLLBACK',
    ]);
  });

  it('pages a ranked search over a join, with its count, on the transaction', async () => {
    const { db, log } = makeDb({
      rows: (sql) =>
        sql.includes('COUNT(*)')
          ? [{ count: '3' }]
          : [
              {
                id: 4,
                name: 'Bolt',
                bin: 'A1',
                qty: 9,
                _altacore_ord0: 0,
                'm.qty': 2,
              },
            ],
    });
    const parts = createDbCore<Part>(db, 'part');
    const moves = createDbCore<Move>(db, 'move');

    const page = await db.transaction(() =>
      parts.selectWithCount({
        where: { search: { term: 'bolt', strings: ['name', 'bin'] } },
        join: {
          table: moves,
          alias: 'm',
          on: ['id', 'partId'],
          select: { columns: ['qty'] },
        },
        orderBy: [startsWith('bolt'), { col: 'id' }],
        limit: 10,
      }),
    );

    // The rank the builder computed for itself is not part of the row.
    expect(page).toEqual({
      rows: [{ id: 4, name: 'Bolt', bin: 'A1', qty: 9, m: { qty: 2 } }],
      total: 3,
    });
    expect(log).toHaveLength(4);
    expect(log[1]).toContain('AS "_altacore_ord0" FROM "part"');
    expect(log[2]).toBe(
      'tx1: SELECT COUNT(*) AS count FROM "part" INNER JOIN "move" AS "m" ' +
        `ON "part"."id" = "m"."partId" WHERE ("part"."name" ILIKE $1 ESCAPE '!' ` +
        `OR "part"."bin" ILIKE $2 ESCAPE '!')`,
    );
    expect(log.every((line) => line.startsWith('tx1: '))).toBe(true);
  });
});
