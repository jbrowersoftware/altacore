export { createDatabase } from './core/database.js';
export type {
  Database,
  DatabaseConfig,
  DatabaseDriver,
  PoolConfig,
  Transaction,
} from './core/database.js';

export { createDbCore } from './core/dbCore.js';
export type {
  Aggregate,
  AnyJoin,
  CaseBranch,
  CaseExpr,
  ColRef,
  CountOptions,
  CreateDbCoreOptions,
  DbCore,
  DeleteOptions,
  ExistsSpec,
  Expr,
  HydrationRelation,
  HydrationSpec,
  JoinSelect,
  JoinSpec,
  JoinType,
  Keyset,
  KeysetKey,
  LockMode,
  OnPair,
  OnSpec,
  OrderBy,
  SearchMatch,
  SearchSpec,
  SelectFn,
  SelectOptions,
  SelectWithCountFn,
  TableColumns,
  UpdateOptions,
  Where,
  WhereCondition,
  WhereOperators,
} from './core/dbCore.js';

export type { Driver, DriverFactory, QueryResult } from './drivers/types.js';

export const VERSION = '0.3.0';
