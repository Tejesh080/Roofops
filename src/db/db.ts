import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import pg from 'pg';

/** Minimal database port. One connection; PGlite and node-postgres both implement it. */
export interface Db {
  readonly kind: 'pglite' | 'postgres';
  exec(sql: string): Promise<void>;
  /**
   * Rows of `sql`. With `{ oneStatement: true }` the text must be exactly one statement (Postgres's extended protocol;
   * PGlite's query always is): a second one, such as the `update` in `commit; update …`, is refused before anything runs.
   */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { oneStatement?: boolean }): Promise<T[]>;
  close(): Promise<void>;
}

/**
 * One statement inside a READ ONLY transaction that is always rolled back. It cannot write, and, being one statement,
 * it cannot end the transaction and write after it. scripts/sql.ts --read-only runs hosted queries through this
 * without approval (docs/master-plan.md), so this is the guarantee that approval rests on.
 */
export async function queryReadOnly<T = Record<string, unknown>>(db: Db, sql: string): Promise<T[]> {
  await db.exec('begin transaction read only');
  try {
    return await db.query<T>(sql, [], { oneStatement: true });
  } finally {
    await db.exec('rollback').catch(() => undefined);
  }
}

export async function withTransaction<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  await db.exec('begin');
  try {
    const out = await fn();
    await db.exec('commit');
    return out;
  } catch (e) {
    await db.exec('rollback');
    throw e;
  }
}

export async function openPglite(dataDir?: string): Promise<Db> {
  // pgcrypto: staff sign-in checks bcrypt hashes inside the database (as Postgres and Supabase do).
  const lite = new PGlite({ ...(dataDir ? { dataDir } : {}), extensions: { pgcrypto } });
  await lite.waitReady;
  return {
    kind: 'pglite',
    exec: async (sql) => { await lite.exec(sql); },
    query: async <T>(sql: string, params: unknown[] = []) => (await lite.query<T>(sql, params)).rows,
    close: () => lite.close(),
  };
}

export interface PostgresTls {
  /** PEM of the server's root CA. When given, the certificate chain and hostname are fully verified. */
  caPem?: string;
}

/**
 * Local connections (127.0.0.1) use plain TCP. Any other host requires TLS:
 * fully verified when a CA is supplied, otherwise encrypted-but-unverified
 * (reported loudly by callers, never silently).
 */
export async function openPostgres(connectionString: string, tls?: PostgresTls): Promise<Db> {
  const url = new URL(connectionString);
  const local = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  url.search = '';   // TLS is configured explicitly below, not via sslmode query params
  const ssl = local ? undefined : tls?.caPem ? { ca: tls.caPem, rejectUnauthorized: true } : { rejectUnauthorized: false };
  const client = new pg.Client({ connectionString: url.toString(), ...(ssl ? { ssl } : {}) });
  await client.connect();
  return {
    kind: 'postgres',
    exec: async (sql) => { await client.query(sql); },
    // Without params node-postgres uses the simple protocol, which runs every statement in the text; 'extended' runs
    // exactly one (pg supports queryMode; @types/pg does not declare it yet).
    query: async <T>(sql: string, params: unknown[] = [], opts?: { oneStatement?: boolean }) =>
      (await client.query((opts?.oneStatement ? { text: sql, values: params, queryMode: 'extended' } : { text: sql, values: params }) as pg.QueryConfig)).rows as T[],
    close: () => client.end(),
  };
}
