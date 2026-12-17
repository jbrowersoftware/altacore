// Loads the built package the two ways a consumer can — as an ES module and
// through require() — and makes every driver load its database package.
//
// The unit tests run the TypeScript source, where a `require` is always in
// scope, so they cannot see a build that only works under CommonJS. This runs
// as a plain ES module, where there is none.
//
// No database is needed: each query and each transaction is aimed at a closed
// local port, so a driver that loaded its package fails with a connection
// error. Anything else (a missing export, "Dynamic require of … is not
// supported") is a failure.
//
// Run after `npm run build`: `npm run smoke`.
import { createRequire } from 'node:module';
import process from 'node:process';

const TARGETS = {
  pg: 'postgres://user:pass@127.0.0.1:1/db',
  mysql: 'mysql://user:pass@127.0.0.1:1/db',
  mssql:
    'Server=127.0.0.1,1;Database=db;User Id=user;Password=pass;Encrypt=false;Connect Timeout=5',
};

// What "the package loaded and tried to connect" looks like per driver.
const CONNECTION_ERROR_CODES = new Set(['ECONNREFUSED', 'ESOCKET', 'ETIMEOUT']);

const requireCjs = createRequire(import.meta.url);

const builds = {
  esm: await import('../dist/index.js'),
  cjs: requireCjs('../dist/index.cjs'),
};

let failed = false;

// The two ways a database is reached: a pooled query, and a connection taken
// out of the pool for a transaction.
const ATTEMPTS = {
  query: (db) => db.driver.query('SELECT 1', []),
  transaction: (db) => db.transaction((tx) => tx.query('SELECT 1')),
};

for (const [format, altacore] of Object.entries(builds)) {
  for (const [driver, connectionString] of Object.entries(TARGETS)) {
    for (const [what, attempt] of Object.entries(ATTEMPTS)) {
      const db = altacore.createDatabase({ driver, connectionString });
      let outcome;
      try {
        await attempt(db);
        outcome = `${what} unexpectedly succeeded`;
      } catch (error) {
        outcome = CONNECTION_ERROR_CODES.has(error?.code)
          ? undefined
          : `${error?.name}: ${error?.message}`;
      } finally {
        await db.driver.close();
      }

      if (outcome === undefined) {
        console.log(`ok    ${format} ${driver} ${what}`);
      } else {
        failed = true;
        console.error(`FAIL  ${format} ${driver} ${what} — ${outcome}`);
      }
    }
  }
}

process.exit(failed ? 1 : 0);
