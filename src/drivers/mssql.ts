import type { Request } from 'mssql';

import type { DatabaseConfig } from '../core/database.js';
import { mssqlDialect } from '../internal/dialect.js';
import { moduleExport } from '../internal/interop.js';
import type {
  DriverTransaction,
  QueryResult,
  TransactionalDriver,
  TransactionalDriverFactory,
} from './types.js';

// Runs one statement on a request, from the pool or from a transaction.
async function run<R>(
  request: Request,
  sqlText: string,
  params: readonly unknown[],
): Promise<QueryResult<R>> {
  params.forEach((value, i) => {
    request.input(`p${i + 1}`, value);
  });
  const result = await request.query<R>(sqlText);
  const recordset = result.recordset;
  const rows: R[] = recordset ?? [];
  const affected = (result.rowsAffected ?? []).reduce((a, b) => a + b, 0);
  return {
    rows,
    rowCount: recordset ? rows.length : affected,
  };
}

// mssql's own error for a transaction the server has already rolled back.
const isAborted = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === 'EABORT';

export const createMssqlDriver: TransactionalDriverFactory = async (
  config: DatabaseConfig,
): Promise<TransactionalDriver> => {
  // Loaded here, not at module top level, so mssql is only needed by a
  // consumer that uses this driver.
  const ConnectionPool = moduleExport(await import('mssql'), 'ConnectionPool');

  const pool = new ConnectionPool(config.connectionString);

  // The connection string is parsed in the constructor; layer pool overrides
  // onto the resulting config before connect() runs. `config` exists at
  // runtime but isn't exposed by @types/mssql, so we narrow through unknown.
  if (config.pool) {
    type PoolConfigInternal = {
      max?: number;
      min?: number;
      idleTimeoutMillis?: number;
    };
    const internal = pool as unknown as {
      config: { pool?: PoolConfigInternal };
    };
    internal.config.pool = {
      ...internal.config.pool,
      ...(config.pool.max !== undefined && { max: config.pool.max }),
      ...(config.pool.min !== undefined && { min: config.pool.min }),
      ...(config.pool.idleTimeoutMillis !== undefined && {
        idleTimeoutMillis: config.pool.idleTimeoutMillis,
      }),
    };
  }

  // Kick off the connect; share one promise across concurrent first queries.
  const ready = pool.connect();
  // Avoid an unhandled rejection if the consumer never queries before close.
  ready.catch(() => undefined);

  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new Error('altacore: cannot query a closed driver.');
  };

  return {
    kind: 'mssql',
    dialect: mssqlDialect,
    async query<R = unknown>(
      sqlText: string,
      params: readonly unknown[],
    ): Promise<QueryResult<R>> {
      assertOpen();
      await ready;
      return run<R>(pool.request(), sqlText, params);
    },
    async begin(): Promise<DriverTransaction> {
      assertOpen();
      await ready;
      // mssql's Transaction holds one pooled connection from begin() until it
      // commits or rolls back, and returns it itself.
      const transaction = pool.transaction();
      await transaction.begin();

      return {
        query: <R = unknown>(sqlText: string, params: readonly unknown[]) =>
          run<R>(transaction.request(), sqlText, params),
        commit: () => transaction.commit(),
        async rollback() {
          try {
            await transaction.rollback();
          } catch (error) {
            // The server rolls a transaction back on its own in some cases
            // (XACT_ABORT, being chosen as a deadlock victim). There is then
            // nothing left to undo, and mssql has released the connection.
            if (isAborted(error)) return;
            throw error;
          }
        },
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await ready;
      } catch {
        // pool failed to connect; pool.close() is still safe to call.
      }
      await pool.close();
    },
  };
};
