import type { DatabaseConfig } from '../core/database.js';
import { pgDialect } from '../internal/dialect.js';
import { moduleExport } from '../internal/interop.js';
import type {
  DriverTransaction,
  QueryResult,
  TransactionalDriver,
  TransactionalDriverFactory,
} from './types.js';

// The part of pg's Pool and PoolClient that runs a statement.
type Queryable = {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: unknown[]; rowCount: number | null; command: string }>;
};

async function run<R>(
  target: Queryable,
  sqlText: string,
  params: readonly unknown[],
): Promise<QueryResult<R>> {
  const result = await target.query(sqlText, [...params]);
  return {
    rows: result.rows as R[],
    rowCount: result.rowCount ?? 0,
  };
}

export const createPgDriver: TransactionalDriverFactory = async (
  config: DatabaseConfig,
): Promise<TransactionalDriver> => {
  // Loaded here, not at module top level, so pg is only needed by a consumer
  // that uses this driver.
  const Pool = moduleExport(await import('pg'), 'Pool');

  const pool = new Pool({
    connectionString: config.connectionString,
    max: config.pool?.max,
    min: config.pool?.min,
    idleTimeoutMillis: config.pool?.idleTimeoutMillis,
  });

  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new Error('altacore: cannot query a closed driver.');
  };

  return {
    kind: 'pg',
    dialect: pgDialect,
    async query<R = unknown>(
      sqlText: string,
      params: readonly unknown[],
    ): Promise<QueryResult<R>> {
      assertOpen();
      return run<R>(pool, sqlText, params);
    },
    async begin(): Promise<DriverTransaction> {
      assertOpen();
      const client = await pool.connect();

      // A connection that drops while it is checked out emits 'error' on the
      // client, and an 'error' nobody listens for is thrown by Node. Listen,
      // and let the next statement report the failure.
      const ignore = (): void => undefined;
      client.on('error', ignore);

      let released = false;
      // `broken` makes the pool discard the connection instead of reusing it.
      const release = (broken: boolean): void => {
        if (released) return;
        released = true;
        client.removeListener('error', ignore);
        client.release(broken);
      };

      try {
        await client.query('BEGIN');
      } catch (error) {
        release(true);
        throw error;
      }

      return {
        query: <R = unknown>(sqlText: string, params: readonly unknown[]) =>
          run<R>(client, sqlText, params),
        async commit() {
          let command: string;
          try {
            command = (await client.query('COMMIT')).command;
          } catch (error) {
            release(true);
            throw error;
          }
          release(false);
          // Once a statement fails, PostgreSQL refuses the rest of the
          // transaction, and answers its COMMIT with ROLLBACK and no error.
          if (command === 'ROLLBACK') {
            throw new Error(
              'altacore: the transaction was rolled back, not committed: ' +
                'a statement in it had failed.',
            );
          }
        },
        async rollback() {
          try {
            await client.query('ROLLBACK');
          } catch (error) {
            release(true);
            throw error;
          }
          release(false);
        },
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
};
