import type { PoolOptions, ResultSetHeader } from 'mysql2/promise';

import type { DatabaseConfig } from '../core/database.js';
import { mysqlDialect } from '../internal/dialect.js';
import { moduleExport } from '../internal/interop.js';
import type {
  DriverTransaction,
  QueryResult,
  TransactionalDriver,
  TransactionalDriverFactory,
} from './types.js';

// The part of mysql2's Pool and PoolConnection that runs a statement.
type Executable = {
  execute(sql: string, values: unknown[]): Promise<[unknown, unknown]>;
};

async function run<R>(
  target: Executable,
  sqlText: string,
  params: readonly unknown[],
): Promise<QueryResult<R>> {
  const [result] = await target.execute(sqlText, [...params]);

  // SELECT returns an array of row packets; INSERT/UPDATE/DELETE returns a
  // ResultSetHeader with affectedRows. Discriminate at runtime.
  if (Array.isArray(result)) {
    const rows = result as R[];
    return { rows, rowCount: rows.length };
  }
  const header = result as ResultSetHeader;
  return {
    rows: [],
    rowCount: header.affectedRows,
  };
}

export const createMysqlDriver: TransactionalDriverFactory = async (
  config: DatabaseConfig,
): Promise<TransactionalDriver> => {
  // Loaded here, not at module top level, so mysql2 is only needed by a
  // consumer that uses this driver.
  const createPool = moduleExport(await import('mysql2/promise'), 'createPool');

  // mysql2 takes pool sizing on the options object, not the URI.
  // `min` is intentionally not forwarded — mysql2 has no minimum-idle setting.
  const opts: PoolOptions = { uri: config.connectionString };
  if (config.pool?.max !== undefined) opts.connectionLimit = config.pool.max;
  if (config.pool?.idleTimeoutMillis !== undefined) {
    opts.idleTimeout = config.pool.idleTimeoutMillis;
  }
  const pool = createPool(opts);

  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new Error('altacore: cannot query a closed driver.');
  };

  // mysql2 types execute() params more strictly than our `unknown[]`; values
  // are runtime-safe, they come from the SQL builder.
  const executable = (target: unknown): Executable => target as Executable;

  return {
    kind: 'mysql',
    dialect: mysqlDialect,
    async query<R = unknown>(
      sqlText: string,
      params: readonly unknown[],
    ): Promise<QueryResult<R>> {
      assertOpen();
      return run<R>(executable(pool), sqlText, params);
    },
    async begin(): Promise<DriverTransaction> {
      assertOpen();
      const connection = await pool.getConnection();

      // Ends the transaction and returns the connection. If ending fails the
      // connection may still hold the transaction, so it is closed instead.
      const end = async (finish: () => Promise<void>): Promise<void> => {
        try {
          await finish();
        } catch (error) {
          connection.destroy();
          throw error;
        }
        connection.release();
      };

      try {
        await connection.beginTransaction();
      } catch (error) {
        connection.destroy();
        throw error;
      }

      return {
        query: <R = unknown>(sqlText: string, params: readonly unknown[]) =>
          run<R>(executable(connection), sqlText, params),
        commit: () => end(() => connection.commit()),
        rollback: () => end(() => connection.rollback()),
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
};
