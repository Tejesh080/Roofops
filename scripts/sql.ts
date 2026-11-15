/**
 * Ad-hoc query against the HOSTED DB as owner (dev/ops tool). Prints rows only, never connection details.
 *   npx tsx scripts/sql.ts --confirm <project-ref> "select ..."
 *   npx tsx scripts/sql.ts --confirm <project-ref> -f ops/some-action.sql   (an audited CTE, or a rollback script)
 *   npx tsx scripts/sql.ts --read-only -f ops/reissue-demo-preflight.sql   (no --confirm: it cannot write)
 *                    (exactly one statement, inside a READ ONLY transaction that is always rolled back: a write, or a
 *                     second statement such as `commit; update …`, is refused)
 */
import { readFileSync } from 'node:fs';
import { openPostgres, queryReadOnly } from '../src/db/db.js';
import { confirmHostedWrite, hostedDbConfig } from '../src/config/env.js';

const readOnly = process.argv[2] === '--read-only';
const args = process.argv.slice(readOnly ? 3 : 2).filter((a, i, all) => a !== '--confirm' && all[i - 1] !== '--confirm');
const sql = args[0] === '-f' ? readFileSync(args[1] ?? '', 'utf8') : args.join(' ');
const cfg = hostedDbConfig();
if (!readOnly) confirmHostedWrite(cfg.url, process.argv);
const db = await openPostgres(cfg.url, cfg.caPem ? { caPem: cfg.caPem } : undefined);
try {
  console.table(readOnly ? await queryReadOnly(db, sql) : await db.query(sql));
} finally {
  await db.close();
}
