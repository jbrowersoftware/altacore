import type { SqlDialect } from '../internal/where.js';
import type { DatabaseConfig, DatabaseDriver } from '../core/database.js';

export type QueryResult<R = unknown> = {
  rows: R[];
  // rows.length for SELECT; affected rows for INSERT/UPDATE/DELETE.
  rowCount: number;
};

export type Driver = {
  readonly kind: DatabaseDriver;
  readonly dialect: SqlDialect;
  query<R = unknown>(
    sql: string,
    params: readonly unknown[],
  ): Promise<QueryResult<R>>;
  // Idempotent.
  close(): Promise<void>;
  // Whether the calling code is inside db.transaction() on this driver's
  // database. Optional: a driver written by hand need not know, and one
  // made by spreading a real driver keeps the real answer.
  inTransaction?(): boolean;
};

// Async because a factory loads its database package with `import()`: the
// packages are optional, so they cannot be imported at module top level.
export type DriverFactory = (config: DatabaseConfig) => Promise<Driver>;

// -----------------------------------------------------------------------------
// Transactions (internal: not re-exported from index.ts)
// -----------------------------------------------------------------------------

// One open transaction, on a connection taken out of the pool for it.
//
// The connection carries one statement at a time, so the caller must not
// start a statement before the last has settled (see internal/transaction.ts,
// which queues them). `commit` and `rollback` each end the transaction and
// hand the connection back; nothing may be called after either. When ending
// fails, the connection is discarded, not returned to the pool with a
// transaction still open on it.
export type DriverTransaction = {
  query<R = unknown>(
    sql: string,
    params: readonly unknown[],
  ): Promise<QueryResult<R>>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
};

// What the three built-in drivers are, beyond the public Driver.
export type TransactionalDriver = Driver & {
  begin(): Promise<DriverTransaction>;
};

export type TransactionalDriverFactory = (
  config: DatabaseConfig,
) => Promise<TransactionalDriver>;
