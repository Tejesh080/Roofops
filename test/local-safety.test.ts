/**
 * Local safety rails.
 *  - scripts/sql.ts --read-only runs hosted queries without approval (docs/master-plan.md), so it must not be able to
 *    write: one statement only, in a READ ONLY transaction that is always rolled back. Under the simple protocol
 *    `commit; update …` used to end that transaction and write; the Postgres engine (TEST_DATABASE_URL, as in CI)
 *    proves it no longer can.
 *  - The local Postgres container listens on this computer only.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { queryReadOnly, type Db } from '../src/db/db.ts';
import { TARGETS, freshDb } from './helpers/db.ts';

describe.each(TARGETS)('queryReadOnly (scripts/sql.ts --read-only) on %s', (target) => {
  let db: Db;
  const rows = async () => (await db.query<{ n: number }>('select n from t order by n')).map((r) => r.n);
  beforeEach(async () => {
    db = await freshDb(target);
    await db.exec('create table t (n int)');
  });
  afterEach(async () => { await db.close(); });

  it('reads', async () => {
    await db.exec('insert into t values (1)');
    expect(await queryReadOnly(db, 'select n from t')).toEqual([{ n: 1 }]);
  });

  it.each([
    ['a write', 'insert into t values (2)'],
    ['a write after ending the transaction', 'commit; insert into t values (2)'],
    ['a write after switching the transaction to read write', 'set transaction read write; insert into t values (2)'],
    ['a write after a rollback', 'rollback; insert into t values (2)'],
  ])('refuses %s, and nothing is written', async (_what, sql) => {
    await expect(queryReadOnly(db, sql)).rejects.toThrow();
    expect(await rows()).toEqual([]);
  });

  it('leaves the connection usable, outside any transaction', async () => {
    await expect(queryReadOnly(db, 'commit; insert into t values (2)')).rejects.toThrow();
    await db.exec('insert into t values (3)');
    expect(await rows()).toEqual([3]);
  });

  it.runIf(target === 'postgres')('the confirmed write mode still runs a whole script (a rollback file)', async () => {
    await db.query('insert into t values (4); insert into t values (5)');
    expect(await rows()).toEqual([4, 5]);
  });
});

describe('docker-compose.yml', () => {
  it('publishes Postgres on this computer only (127.0.0.1), never on every interface', () => {
    const ports = [...readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8').matchAll(/^\s*-\s*"([^"]*:\d+)"\s*$/gm)].map((m) => m[1]);
    expect(ports).toEqual(['127.0.0.1:54322:5432']);
  });
});
