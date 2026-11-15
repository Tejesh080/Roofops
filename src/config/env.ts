import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';

/**
 * Keys that reach a hosted system. They live only in the hosted env file (hostedEnvDir()), never in the repository,
 * so nothing working inside the repository picks them up by accident (docs/master-plan.md Task 0.1).
 */
export const HOSTED_ONLY_KEYS = [
  'SUPABASE_DB_URL', 'N8N_API_KEY', 'RECONCILE_TRIGGER_TOKEN', 'REISSUE_DISPATCH_TOKEN', 'LITE_REPLY_WEBHOOK_PASSWORD', 'LITE_LIVE_TEST_TO',
] as const;

/**
 * Loads .env then .env.local (both gitignored) into process.env without
 * printing anything. Secrets are only ever read from the environment.
 * Refuses a file that holds a hosted credential (HOSTED_ONLY_KEYS), naming the key and never its value.
 */
export function loadLocalEnv(cwd = process.cwd()): void {
  for (const f of ['.env', '.env.local']) {
    const path = join(cwd, f);
    if (!existsSync(path)) continue;
    const hosted = Object.keys(parseEnv(readFileSync(path, 'utf8'))).filter((k) => (HOSTED_ONLY_KEYS as readonly string[]).includes(k));
    if (hosted.length) {
      throw new Error(`HOSTED_ENV_INSIDE_REPO: ${f} defines ${hosted.join(', ')}. Hosted credentials live outside the repository: `
        + `move those lines to ${join(hostedEnvDir(cwd), 'hosted.env')} (docs/master-plan.md Task 0.1)`);
    }
    process.loadEnvFile(path);
  }
}

/** `dir`, resolved, if it is outside the repository at `cwd`; otherwise `${code}`. */
export function outsideRepo(dir: string, cwd: string, code: string, setting: string): string {
  const abs = resolve(dir);
  const rel = relative(resolve(cwd), abs);
  if (rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..')) {
    throw new Error(`${code}: ${abs} is inside ${resolve(cwd)}; set ${setting} to a folder outside the repository`);
  }
  return abs;
}

/** Where the hosted env files live: ROOFOPS_ENV_DIR, else ~/.roofops. Never inside the repository. */
export function hostedEnvDir(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  return outsideRepo(env.ROOFOPS_ENV_DIR || join(homedir(), '.roofops'), cwd, 'HOSTED_ENV_INSIDE_REPO', 'ROOFOPS_ENV_DIR');
}

export type HostedTarget = 'hosted' | 'staging';

/** The target a command line names: --staging selects staging.env, anything else the hosted project. Naming both is refused. */
export function hostedTarget(argv: readonly string[]): HostedTarget {
  const staging = argv.includes('--staging');
  if (staging && argv.includes('--hosted')) throw new Error('HOSTED_TARGET_AMBIGUOUS: name one target, --hosted or --staging, not both');
  return staging ? 'staging' : 'hosted';
}

/**
 * Where a provisioning script keeps a credential it creates: the hosted path as before, or for staging a file beside
 * staging.env, so a staging credential never replaces a hosted one and never lands in the repository.
 */
export function credentialFile(target: HostedTarget, hostedPath: string, stagingName: string, cwd = process.cwd()): string {
  return target === 'staging' ? join(hostedEnvDir(cwd), stagingName) : hostedPath;
}

/** Reads <hostedEnvDir()>/<target>.env and adds its keys to process.env (a key already set wins, as with --env-file). */
export function loadHostedEnv(target: HostedTarget = 'hosted', cwd = process.cwd()): NodeJS.Dict<string> {
  const path = join(hostedEnvDir(cwd), `${target}.env`);
  if (!existsSync(path)) throw new Error(`HOSTED_ENV_MISSING: ${path} does not exist (docs/master-plan.md Task 0.1)`);
  const vars = parseEnv(readFileSync(path, 'utf8'));
  for (const [k, v] of Object.entries(vars)) process.env[k] ??= v;
  return vars;
}

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name} (set it in .env.local)`);
  return v;
}

/** The file's text, or undefined when it does not exist: one read, so there is no exists-then-read race. */
export function readFileIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/**
 * Sets KEY=value lines in the text of an env file, keeping every other line (comments, other keys) as it was.
 * A key that already exists is replaced in place; a new key is appended. Used when a script owns only some keys.
 */
export function mergeEnvFile(existing: string, updates: Record<string, string>): string {
  const lines = existing.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const left = new Map(Object.entries(updates));
  const out = lines.map((line) => {
    const key = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    if (key === undefined || !left.has(key)) return line;
    const v = left.get(key)!; left.delete(key);
    return `${key}=${v}`;
  });
  for (const [k, v] of left) out.push(`${k}=${v}`);
  return out.join('\n') + '\n';
}

/** Host only: safe to log. Never log the full URL (it may embed a password). */
export function describeUrl(u: string): string {
  const url = new URL(u);
  return `${url.hostname}:${url.port || '(default)'}${url.pathname}`;
}

/** The local Docker database (docker-compose.yml). */
export const LOCAL_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/roofops';

/**
 * The database a local command uses: DATABASE_URL, else the Docker one. Only this computer is accepted. These commands
 * run without --confirm, so a hosted URL left in DATABASE_URL must stop them before they connect: otherwise
 * `npm run db:load` would migrate production unasked. The error names the host, never the password.
 */
export function localDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL || LOCAL_DATABASE_URL;
  if (!['127.0.0.1', 'localhost', '::1'].includes(new URL(url).hostname)) {
    throw new Error(`LOCAL_DB_REQUIRED: DATABASE_URL points at ${describeUrl(url)}, not this computer. Local commands use only a local `
      + 'database; a hosted run is --hosted --confirm <Supabase project ref>');
  }
  return url;
}

export interface HostedDbConfig { url: string; caPem?: string; verified: boolean }

/**
 * The hosted database, from the hosted env file only (a SUPABASE_DB_URL in the shell is ignored). A relative
 * SUPABASE_CA_CERT is read from the env directory. Staging is refused when its file names the hosted project.
 */
export function hostedDbConfig(target: HostedTarget = 'hosted', cwd = process.cwd()): HostedDbConfig {
  loadLocalEnv(cwd);
  const vars = loadHostedEnv(target, cwd);
  const url = vars.SUPABASE_DB_URL;
  if (!url) throw new Error(`Missing SUPABASE_DB_URL in ${join(hostedEnvDir(cwd), `${target}.env`)}`);
  if (target === 'staging') {
    const hosted = readFileIfExists(join(hostedEnvDir(cwd), 'hosted.env'));
    const production = hosted === undefined ? undefined : parseEnv(hosted).SUPABASE_DB_URL;
    if (production && supabaseProjectRef(production) === supabaseProjectRef(url)) {
      throw new Error(`STAGING_IS_PRODUCTION: ${join(hostedEnvDir(cwd), 'staging.env')} names the same Supabase project as hosted.env. `
        + 'Staging must be a project of its own (docs/master-plan.md Task 1.4)');
    }
  }
  const ca = vars.SUPABASE_CA_CERT;
  const caPath = ca && (isAbsolute(ca) ? ca : join(hostedEnvDir(cwd), ca));
  if (caPath && existsSync(caPath)) return { url, caPem: readFileSync(caPath, 'utf8'), verified: true };
  return { url, verified: false };
}

/** The Supabase project a connection string names: the pooler user <role>.<ref>, the direct host db.<ref>.supabase.co, else the host. */
export function supabaseProjectRef(url: string): string {
  const u = new URL(url);
  const user = decodeURIComponent(u.username);
  if (u.hostname.endsWith('.pooler.supabase.com') && user.includes('.')) return user.slice(user.indexOf('.') + 1);
  return /^db\.([a-z0-9]+)\.supabase\.co$/.exec(u.hostname)?.[1] ?? u.hostname;
}

/**
 * A hosted write runs only when its command line names the target: --confirm <Supabase project ref>. Whoever approves
 * the command sees which project it writes to, and no script writes to a hosted database by default or by accident.
 * The errors never print the expected ref.
 */
export function confirmHostedWrite(url: string, argv: readonly string[]): void {
  const i = argv.indexOf('--confirm');
  const given = i >= 0 ? argv[i + 1] : undefined;
  if (!given || given.startsWith('--')) {
    throw new Error('HOSTED_CONFIRM_REQUIRED: this command writes to the hosted database. Re-run it with --confirm <Supabase project ref> (Supabase › Project Settings › General)');
  }
  if (given !== supabaseProjectRef(url)) throw new Error(`HOSTED_CONFIRM_MISMATCH: --confirm ${given} does not name the project in the hosted env file`);
}
