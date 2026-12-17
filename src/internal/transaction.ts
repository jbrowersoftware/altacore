import type { Transaction } from '../core/database.js';
import type { DriverTransaction, QueryResult } from '../drivers/types.js';
import { nullsToUndefined } from './normalize.js';

// One running transaction: the connection it holds, and the rules for using
// it. A Database keeps the scope of the transaction a piece of code is inside
// in an AsyncLocalStorage (see core/database.ts), and sends that code's
// statements here instead of to the pool.
export type TransactionScope = {
  // Runs a statement on the transaction's connection. Rows are normalized
  // like the pool's (null → undefined).
  query<R = unknown>(
    sql: string,
    params: readonly unknown[],
  ): Promise<QueryResult<R>>;
  // Runs `body` as the transaction: commits when it resolves, rolls back
  // when it rejects. Called once, by whoever opened the scope.
  run<R>(body: () => Promise<R>): Promise<R>;
  // Runs `work` as a transaction started inside this one.
  join<R>(work: (tx: Transaction) => Promise<R>): Promise<R>;
  // What a transaction callback receives.
  readonly handle: Transaction;
};

const noop = (): void => undefined;

export function createTransactionScope(
  connection: DriverTransaction,
): TransactionScope {
  // False from the moment the commit or rollback is requested.
  let open = true;
  // Set when a transaction nested in this one fails. See `join`.
  let doomed: { cause: unknown } | undefined;

  // A connection carries one statement at a time, but callers do not wait
  // their turn: selectWithCount issues two statements at once, hydration one
  // per relation, and a callback may use Promise.all. Each statement is
  // chained behind the one before it, in the order it was issued.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <V>(task: () => Promise<V>): Promise<V> => {
    const result = tail.then(task);
    tail = result.then(noop, noop);
    return result;
  };

  const assertOpen = (): void => {
    if (open) return;
    // Reached by code that outlived the callback: a promise left unawaited,
    // a timer. It still carries the scope, and must not fall through to the
    // pool, where its statement would run outside any transaction.
    throw new Error(
      'altacore: a statement was issued in a transaction that has already ' +
        'ended. Everything started inside db.transaction() has to be ' +
        'awaited before its callback returns.',
    );
  };

  // `async` so a closed scope rejects instead of throwing; the body still
  // runs synchronously up to `enqueue`, which keeps statements in the order
  // they were issued.
  const query = async <R = unknown>(
    sql: string,
    params: readonly unknown[],
  ): Promise<QueryResult<R>> => {
    assertOpen();
    return enqueue(async () => {
      const raw = await connection.query<R>(sql, params);
      return {
        rows: raw.rows.map((row) => nullsToUndefined(row)),
        rowCount: raw.rowCount,
      };
    });
  };

  // Closes the scope to new statements at once; the commit or rollback
  // itself waits behind the statements already issued.
  const end = (how: 'commit' | 'rollback'): Promise<void> => {
    open = false;
    return enqueue(() => connection[how]());
  };

  const handle: Transaction = {
    query: (sql, params = []) => query(sql, params),
  };

  return {
    query,
    handle,
    async run(body) {
      let result: Awaited<ReturnType<typeof body>>;
      try {
        result = await body();
      } catch (error) {
        // The body's error is the one to report, whatever the rollback does.
        await end('rollback').catch(noop);
        throw error;
      }
      if (doomed) {
        await end('rollback').catch(noop);
        throw new Error(
          'altacore: the transaction was rolled back: a transaction started ' +
            'inside it failed, and the two succeed or fail together.',
          { cause: doomed.cause },
        );
      }
      await end('commit');
      return result;
    },
    // A transaction started inside another shares its connection, so the two
    // are one transaction to the database: there is nothing separate to
    // commit, and no way to undo only the inner one's statements. If the
    // inner one fails, the whole transaction is therefore marked to roll
    // back, even when the outer callback catches the error and carries on.
    async join(work) {
      assertOpen();
      try {
        return await work(handle);
      } catch (error) {
        doomed ??= { cause: error };
        throw error;
      }
    },
  };
}
