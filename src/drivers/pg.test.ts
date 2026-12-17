import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgDriver } from './pg.js';

// A stand-in for the pg package: every call is logged, and `reply` decides
// what a statement on a checked-out client returns or throws.
const pg = vi.hoisted(() => {
  type Reply = { rows?: unknown[]; rowCount?: number; command?: string };
  const state = {
    log: [] as string[],
    listeners: 0,
    reply: (() => ({})) as (text: string) => Reply,
  };
  const answer = (text: string) => {
    const reply = state.reply(text);
    return {
      rows: reply.rows ?? [],
      rowCount: reply.rowCount ?? 0,
      command: reply.command ?? text.split(' ')[0],
    };
  };
  class Pool {
    query(text: string, values: unknown[]) {
      state.log.push(`pool ${text} ${JSON.stringify(values)}`);
      return Promise.resolve(answer(text));
    }
    connect() {
      state.log.push('connect');
      return Promise.resolve({
        query: (text: string, values?: unknown[]) => {
          state.log.push(
            values
              ? `client ${text} ${JSON.stringify(values)}`
              : `client ${text}`,
          );
          // A reply that throws becomes a rejection, as a failed statement is.
          return new Promise((resolve) => {
            resolve(answer(text));
          });
        },
        on: () => {
          state.listeners += 1;
        },
        removeListener: () => {
          state.listeners -= 1;
        },
        release: (broken?: boolean) => {
          state.log.push(broken ? 'release (discard)' : 'release');
        },
      });
    }
    end() {
      state.log.push('end');
      return Promise.resolve();
    }
  }
  return { state, Pool };
});

vi.mock('pg', () => ({ Pool: pg.Pool, default: { Pool: pg.Pool } }));

const open = () => createPgDriver({ driver: 'pg', connectionString: 'x' });
const failing = (statement: string) => (text: string) => {
  if (text === statement) throw new Error(`${statement} failed`);
  return {};
};

beforeEach(() => {
  pg.state.log = [];
  pg.state.listeners = 0;
  pg.state.reply = () => ({});
});

describe('pg driver transactions', () => {
  it('runs BEGIN, the statements and COMMIT on one checked-out client', async () => {
    pg.state.reply = (text) =>
      text.startsWith('UPDATE') ? { rowCount: 3 } : { rows: [{ n: 1 }] };
    const driver = await open();

    const tx = await driver.begin();
    expect(await tx.query('SELECT $1', [7])).toEqual({
      rows: [{ n: 1 }],
      rowCount: 0,
    });
    expect(await tx.query('UPDATE t SET a = $1', [1])).toEqual({
      rows: [],
      rowCount: 3,
    });
    await tx.commit();

    expect(pg.state.log).toEqual([
      'connect',
      'client BEGIN',
      'client SELECT $1 [7]',
      'client UPDATE t SET a = $1 [1]',
      'client COMMIT',
      'release',
    ]);
  });

  it('rolls back and returns the client', async () => {
    const tx = await (await open()).begin();
    await tx.rollback();
    expect(pg.state.log).toEqual([
      'connect',
      'client BEGIN',
      'client ROLLBACK',
      'release',
    ]);
  });

  it('listens for connection errors only while the client is checked out', async () => {
    const tx = await (await open()).begin();
    expect(pg.state.listeners).toBe(1);
    await tx.commit();
    expect(pg.state.listeners).toBe(0);
  });

  it('throws when PostgreSQL answers COMMIT with ROLLBACK', async () => {
    // What it does once a statement in the transaction has failed.
    pg.state.reply = (text) =>
      text === 'COMMIT' ? { command: 'ROLLBACK' } : {};
    const tx = await (await open()).begin();

    await expect(tx.commit()).rejects.toThrow(
      'altacore: the transaction was rolled back, not committed: ' +
        'a statement in it had failed.',
    );
    // The connection itself is fine.
    expect(pg.state.log.at(-1)).toBe('release');
  });

  it('discards the client when COMMIT, ROLLBACK or BEGIN fails', async () => {
    pg.state.reply = failing('COMMIT');
    await expect((await (await open()).begin()).commit()).rejects.toThrow(
      'COMMIT failed',
    );
    expect(pg.state.log.at(-1)).toBe('release (discard)');

    pg.state.reply = failing('ROLLBACK');
    await expect((await (await open()).begin()).rollback()).rejects.toThrow(
      'ROLLBACK failed',
    );
    expect(pg.state.log.at(-1)).toBe('release (discard)');

    pg.state.reply = failing('BEGIN');
    await expect((await open()).begin()).rejects.toThrow('BEGIN failed');
    expect(pg.state.log.at(-1)).toBe('release (discard)');
    expect(pg.state.listeners).toBe(0);
  });

  it('keeps a failed statement from ending the transaction by itself', async () => {
    pg.state.reply = failing('SELECT 1');
    const tx = await (await open()).begin();
    await expect(tx.query('SELECT 1', [])).rejects.toThrow('SELECT 1 failed');
    expect(pg.state.log).not.toContain('release');
    await tx.rollback();
    expect(pg.state.log.at(-1)).toBe('release');
  });

  it('refuses a transaction on a closed driver, and still queries the pool before that', async () => {
    const driver = await open();
    await driver.query('SELECT $1', [1]);
    expect(pg.state.log).toEqual(['pool SELECT $1 [1]']);

    await driver.close();
    await expect(driver.begin()).rejects.toThrow(
      'altacore: cannot query a closed driver.',
    );
  });
});
