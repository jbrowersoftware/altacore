import { AsyncLocalStorage } from 'node:async_hooks';

import { DIALECTS } from '../internal/dialect.js';
import { nullsToUndefined } from '../internal/normalize.js';
import {
  createTransactionScope,
  type TransactionScope,
} from '../internal/transaction.js';
import type {
  Driver,
  QueryResult,
  TransactionalDriver,
} from '../drivers/types.js';

export type DatabaseDriver = 'pg' | 'mysql' | 'mssql';

// Common pool sizing knobs forwarded to the underlying driver. Anything
// outside this small set should be configured by constructing the driver
// directly. `min` is honored on pg + mssql and ignored on mysql (mysql2
// has no minimum-idle equivalent).
export type PoolConfig = {
  max?: number;
  min?: number;
  idleTimeoutMillis?: number;
};

export type DatabaseConfig = {
  driver: DatabaseDriver;
  connectionString: string;
  pool?: PoolConfig;
};

// What a transaction callback receives: raw SQL on the transaction's
// connection. Cores need no handle; see Database.transaction.
export type Transaction = {
  query<R = unknown>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<R>>;
};

export type Database = {
  readonly driver: Driver;
  // Runs `work` in one transaction on one connection: committed when the
  // promise it returns resolves, rolled back when it rejects (the rejection
  // is passed on). Resolves to what `work` resolved to.
  //
  // While `work` is running, everything it does through this database is
  // part of the transaction: every core created from it, the helpers `work`
  // calls, hydration lookups, `driver.query`. Nothing has to be passed along.
  // Code running at the same time elsewhere (another request) is unaffected.
  //
  // - Statements run one at a time, in the order they are issued, so
  //   Promise.all inside a transaction is safe but gains nothing.
  // - A transaction started inside another joins it: one transaction, which
  //   commits or rolls back as a whole. If the inner one fails, the whole
  //   transaction rolls back, even if the outer callback catches the error.
  // - Await everything started in `work` before it returns. A statement
  //   issued after the transaction has ended is rejected.
  transaction<R>(work: (tx: Transaction) => Promise<R>): Promise<R>;
};

export function createDatabase(config: DatabaseConfig): Database {
  return databaseOver(config.driver, () => loadDriver(config));
}

// A Database over any driver loader. `createDatabase` is this with the
// built-in drivers; it is separate (and not exported from the package) so
// tests can supply a driver of their own.
//
// The `driver` is returned synchronously: kind + dialect are available
// immediately so SQL composition never has to await. The real backend driver
// is loaded on the first use and cached. Concurrent first uses share one load.
export function databaseOver(
  kind: DatabaseDriver,
  load: () => Promise<TransactionalDriver>,
): Database {
  const dialect = DIALECTS[kind];

  let real: TransactionalDriver | null = null;
  let loading: Promise<TransactionalDriver> | null = null;

  const ensure = (): Promise<TransactionalDriver> => {
    if (real) return Promise.resolve(real);
    if (loading) return loading;
    loading = load().then((d) => {
      real = d;
      loading = null;
      return d;
    });
    return loading;
  };

  // The transaction the running code is inside, if any. Node carries the
  // value across every await and callback started within `active.run`, and
  // nowhere else, so concurrent transactions never see each other's.
  const active = new AsyncLocalStorage<TransactionScope>();

  const driver: Driver = {
    kind,
    dialect,
    async query<R = unknown>(
      sql: string,
      params: readonly unknown[],
    ): Promise<QueryResult<R>> {
      const scope = active.getStore();
      if (scope) return scope.query<R>(sql, params);

      const pooled = await ensure();
      const raw = await pooled.query<R>(sql, params);
      return {
        rows: raw.rows.map((r) => nullsToUndefined(r)),
        rowCount: raw.rowCount,
      };
    },
    async close() {
      if (real) await real.close();
    },
    inTransaction: () => active.getStore() !== undefined,
  };

  const transaction = async <R>(
    work: (tx: Transaction) => Promise<R>,
  ): Promise<R> => {
    const outer = active.getStore();
    if (outer) return outer.join(work);

    const pooled = await ensure();
    const scope = createTransactionScope(await pooled.begin());
    return scope.run(() => active.run(scope, () => work(scope.handle)));
  };

  return { driver, transaction };
}

async function loadDriver(
  config: DatabaseConfig,
): Promise<TransactionalDriver> {
  const kind = config.driver;
  switch (kind) {
    case 'pg': {
      const mod = await import('../drivers/pg.js');
      return mod.createPgDriver(config);
    }
    case 'mysql': {
      const mod = await import('../drivers/mysql.js');
      return mod.createMysqlDriver(config);
    }
    case 'mssql': {
      const mod = await import('../drivers/mssql.js');
      return mod.createMssqlDriver(config);
    }
    default: {
      // Compile-time check
      const exhaustive: never = kind;
      // Run-time check
      throw new Error(`altacore: unknown driver "${String(exhaustive)}".`);
    }
  }
}
