import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMysqlDriver } from './mysql.js';

// A stand-in for mysql2/promise: every call is logged, and `fails` names the
// connection method that throws.
const mysql = vi.hoisted(() => {
  const state = {
    log: [] as string[],
    fails: undefined as string | undefined,
    result: [] as unknown,
  };
  const step = (name: string) => {
    state.log.push(name);
    return state.fails === name
      ? Promise.reject(new Error(`${name} failed`))
      : Promise.resolve();
  };
  const execute = (who: string) => (sql: string, values: unknown[]) => {
    state.log.push(`${who} ${sql} ${JSON.stringify(values)}`);
    return Promise.resolve([state.result, []]);
  };
  const createPool = () => ({
    execute: execute('pool'),
    getConnection: () => {
      state.log.push('getConnection');
      return Promise.resolve({
        execute: execute('connection'),
        beginTransaction: () => step('beginTransaction'),
        commit: () => step('commit'),
        rollback: () => step('rollback'),
        release: () => {
          state.log.push('release');
        },
        destroy: () => {
          state.log.push('destroy');
        },
      });
    },
    end: () => Promise.resolve(),
  });
  return { state, createPool };
});

vi.mock('mysql2/promise', () => ({
  createPool: mysql.createPool,
  default: { createPool: mysql.createPool },
}));

const open = () =>
  createMysqlDriver({ driver: 'mysql', connectionString: 'x' });

beforeEach(() => {
  mysql.state.log = [];
  mysql.state.fails = undefined;
  mysql.state.result = [];
});

describe('mysql driver transactions', () => {
  it('runs the statements on one connection between begin and commit', async () => {
    const tx = await (await open()).begin();

    mysql.state.result = [{ id: 1 }];
    expect(await tx.query('SELECT ?', [7])).toEqual({
      rows: [{ id: 1 }],
      rowCount: 1,
    });
    // A write answers with a header, not rows.
    mysql.state.result = { affectedRows: 2 };
    expect(await tx.query('UPDATE t SET a = ?', [1])).toEqual({
      rows: [],
      rowCount: 2,
    });
    await tx.commit();

    expect(mysql.state.log).toEqual([
      'getConnection',
      'beginTransaction',
      'connection SELECT ? [7]',
      'connection UPDATE t SET a = ? [1]',
      'commit',
      'release',
    ]);
  });

  it('rolls back and returns the connection', async () => {
    const tx = await (await open()).begin();
    await tx.rollback();
    expect(mysql.state.log).toEqual([
      'getConnection',
      'beginTransaction',
      'rollback',
      'release',
    ]);
  });

  it('closes the connection when commit, rollback or begin fails', async () => {
    for (const step of ['commit', 'rollback'] as const) {
      mysql.state.log = [];
      mysql.state.fails = undefined;
      const tx = await (await open()).begin();
      mysql.state.fails = step;
      await expect(tx[step]()).rejects.toThrow(`${step} failed`);
      // Not released: it may still hold the open transaction.
      expect(mysql.state.log.slice(-2)).toEqual([step, 'destroy']);
    }

    mysql.state.log = [];
    mysql.state.fails = 'beginTransaction';
    await expect((await open()).begin()).rejects.toThrow(
      'beginTransaction failed',
    );
    expect(mysql.state.log).toEqual([
      'getConnection',
      'beginTransaction',
      'destroy',
    ]);
  });

  it('refuses a transaction on a closed driver, and still queries the pool before that', async () => {
    const driver = await open();
    await driver.query('SELECT ?', [1]);
    expect(mysql.state.log).toEqual(['pool SELECT ? [1]']);

    await driver.close();
    await expect(driver.begin()).rejects.toThrow(
      'altacore: cannot query a closed driver.',
    );
  });
});
