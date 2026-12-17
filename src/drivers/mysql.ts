import type { PoolOptions, ResultSetHeader } from 'mysql2/promise';

import type { DatabaseConfig } from '../core/database.js';
import { mysqlDialect } from '../internal/dialect.js';
import { moduleExport } from '../internal/interop.js';
import type { Driver, DriverFactory, QueryResult } from './types.js';

export const createMysqlDriver: DriverFactory = async (
  config: DatabaseConfig,
): Promise<Driver> => {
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

  return {
    kind: 'mysql',
    dialect: mysqlDialect,
    async query<R = unknown>(
      sqlText: string,
      params: readonly unknown[],
    ): Promise<QueryResult<R>> {
      if (closed) {
        throw new Error('altacore: cannot query a closed driver.');
      }
      // mysql2 types execute() params more strictly than our `unknown[]`;
      // values are runtime-safe, they come from the SQL builder.
      const [result] = await pool.execute(sqlText, [
        ...params,
      ] as unknown as Parameters<typeof pool.execute>[1]);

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
    },
    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
};
