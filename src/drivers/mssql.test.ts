import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMssqlDriver } from './mssql.js';

// A stand-in for the mssql package: every call is logged, and
// `rollbackError` is what the transaction's rollback() rejects with.
const mssql = vi.hoisted(() => {
  const state = {
    log: [] as string[],
    rollbackError: undefined as Error | undefined,
    result: {} as { recordset?: unknown[]; rowsAffected?: number[] },
  };
  const request = (who: string) => {
    const inputs: string[] = [];
    return {
      input: (name: string, value: unknown) => {
        inputs.push(`${name}=${JSON.stringify(value)}`);
      },
      query: (sql: string) => {
        state.log.push(`${who} ${sql} [${inputs.join(', ')}]`);
        return Promise.resolve(state.result);
      },
    };
  };
  class ConnectionPool {
    config = {};
    connect() {
      state.log.push('connect');
      return Promise.resolve(this);
    }
    request() {
      return request('pool');
    }
    transaction() {
      return {
        begin: () => {
          state.log.push('begin');
          return Promise.resolve();
        },
        request: () => request('transaction'),
        commit: () => {
          state.log.push('commit');
          return Promise.resolve();
        },
        rollback: () => {
          state.log.push('rollback');
          return state.rollbackError === undefined
            ? Promise.resolve()
            : Promise.reject(state.rollbackError);
        },
      };
    }
    close() {
      return Promise.resolve();
    }
  }
  return { state, ConnectionPool };
});

vi.mock('mssql', () => ({
  ConnectionPool: mssql.ConnectionPool,
  default: { ConnectionPool: mssql.ConnectionPool },
}));

const open = () =>
  createMssqlDriver({ driver: 'mssql', connectionString: 'x' });

beforeEach(() => {
  mssql.state.log = [];
  mssql.state.rollbackError = undefined;
  mssql.state.result = {};
});

describe('mssql driver transactions', () => {
  it('runs the statements on the transaction, each on a request of its own', async () => {
    const tx = await (await open()).begin();

    mssql.state.result = { recordset: [{ id: 1 }], rowsAffected: [1] };
    expect(await tx.query('SELECT @p1, @p2', [7, 'a'])).toEqual({
      rows: [{ id: 1 }],
      rowCount: 1,
    });
    mssql.state.result = { rowsAffected: [2, 1] };
    expect(await tx.query('UPDATE t SET a = @p1', [1])).toEqual({
      rows: [],
      rowCount: 3,
    });
    await tx.commit();

    expect(mssql.state.log).toEqual([
      'connect',
      'begin',
      'transaction SELECT @p1, @p2 [p1=7, p2="a"]',
      // The first request's parameters are not carried into the second.
      'transaction UPDATE t SET a = @p1 [p1=1]',
      'commit',
    ]);
  });

  it('rolls back', async () => {
    const tx = await (await open()).begin();
    await tx.rollback();
    expect(mssql.state.log).toEqual(['connect', 'begin', 'rollback']);
  });

  it('treats a rollback the server already did as done', async () => {
    // mssql's error once XACT_ABORT or a deadlock has ended the transaction.
    mssql.state.rollbackError = Object.assign(
      new Error('Transaction has been aborted.'),
      { code: 'EABORT' },
    );
    const tx = await (await open()).begin();
    await expect(tx.rollback()).resolves.toBeUndefined();
  });

  it('passes on any other rollback failure', async () => {
    mssql.state.rollbackError = Object.assign(new Error('socket hang up'), {
      code: 'ESOCKET',
    });
    const tx = await (await open()).begin();
    await expect(tx.rollback()).rejects.toThrow('socket hang up');
  });

  it('refuses a transaction on a closed driver, and still queries the pool before that', async () => {
    const driver = await open();
    await driver.query('SELECT @p1', [1]);
    expect(mssql.state.log).toEqual(['connect', 'pool SELECT @p1 [p1=1]']);

    await driver.close();
    await expect(driver.begin()).rejects.toThrow(
      'altacore: cannot query a closed driver.',
    );
  });
});
