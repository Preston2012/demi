/**
 * S96: what does ANALYZE cost on a real store, and where should it live?
 *
 * S95 established that the validity filter's bad plan appears only when
 * `sqlite_stat1` is ABSENT, and that ANALYZE alone flips the ORIGINAL statement
 * onto the primary-key seek. S96 confirmed the absence on both live stores.
 * That makes placement the open question rather than the diagnosis, and the
 * engine has no ANALYZE and no `PRAGMA optimize` call site anywhere in src/.
 *
 * Placement matters because `runMigrations` runs on EVERY repository open, so
 * anything put there is paid at every process start, on every host, forever.
 * This probe measures that price instead of arguing about it.
 *
 * METHOD (I-263). Every ANALYZE below is timed ALONE inside its own transaction
 * that is then rolled back, never interleaved with query work, because a stage
 * timed inside a loop and the same stage timed alone are different questions and
 * the difference has already been 10x once on this store. `cold` is the first
 * run on a freshly opened connection. `warm` are the repeats after it. A single
 * number is not reported as a finding (G-041): warm is a mean with its range.
 *
 * WRITES. The default run modifies nothing. `--commit` and `--dup` write, and
 * both refuse to run against a known live store path, because the only correct
 * target for them is a copy.
 *
 * Usage:
 *   DB_PATH=/copy.db npx tsx scripts/analyze-cost.ts --reps 5
 *   DB_PATH=/throwaway.db npx tsx scripts/analyze-cost.ts --reps 5 --commit
 *   DB_PATH=/throwaway.db npx tsx scripts/analyze-cost.ts --dup 50000 --reps 5 --commit
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import { readFileSync } from 'node:fs';
import { openCipherDb } from '../src/db/cipher-open.js';

/** Paths whose contents are somebody's real memory, never a scratch target. */
const LIVE_PREFIXES = ['/root/demiurge/data', '/root/demiurge-dogfood/data', '/app/data'];

function flagValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function summarize(xs: number[]): string {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  return `${mean.toFixed(1)}ms mean, ${lo.toFixed(1)} to ${hi.toFixed(1)}, n=${xs.length}`;
}

function out(s: string): void {
  process.stdout.write(`${s}\n`);
}

/**
 * Lifts a prepared statement's SQL out of queries.ts rather than copying it in
 * here, so this probe plans the text the engine actually prepares (I-264).
 */
function shippedSql(name: string): string {
  const src = readFileSync('src/repository/sqlite/queries.ts', 'utf-8');
  const start = src.indexOf(`${name}: db.prepare(\``);
  if (start < 0) throw new Error(`${name} not found in queries.ts`);
  const from = src.indexOf('`', start + name.length + 12) + 1;
  return src.slice(from, src.indexOf('`', from));
}

const ORIGINAL_VALID = `SELECT id FROM memories
  WHERE id IN (SELECT value FROM json_each(@ids))
    AND user_id = @userId
    AND deleted_at IS NULL
    AND trust_class != 'rejected'
    AND review_status != 'rejected'
    AND (invalid_at IS NULL OR invalid_at > @nowIso)`;

async function main(): Promise<void> {
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const dbPath = config.dbPath;
  const reps = Number(flagValue('--reps') ?? 5);
  const dup = Number(flagValue('--dup') ?? 0);
  const commit = process.argv.includes('--commit');
  // SQLite caps how many rows ANALYZE samples per index when analysis_limit is
  // set, which is the difference between a cost that grows with the store and
  // one that does not. 400 is the value SQLite's own guidance uses.
  const analysisLimit = Number(flagValue('--limit') ?? 0);

  if ((commit || dup > 0) && LIVE_PREFIXES.some((p) => dbPath.startsWith(p))) {
    out(`REFUSED: ${dbPath} is a live store and --commit/--dup write. Copy it first.`);
    process.exitCode = 2;
    return;
  }

  const // S102: pragma order lives once, in the cipher-open helper.
    db = openCipherDb(dbPath, { key: config.dbEncryptionKey });
  if (analysisLimit > 0) db.pragma(`analysis_limit=${analysisLimit}`);

  const rowsOf = (t: string): number => (db.prepare(`SELECT count(*) c FROM ${t}`).get() as { c: number }).c;
  const pages = (): number => db.pragma('page_count', { simple: true }) as number;
  const pageSize = db.pragma('page_size', { simple: true }) as number;
  const idxCount = (
    db.prepare(`SELECT count(*) c FROM sqlite_master WHERE type='index' AND tbl_name='memories'`).get() as { c: number }
  ).c;
  const tableCount = (db.prepare(`SELECT count(*) c FROM sqlite_master WHERE type='table'`).get() as { c: number }).c;
  const hasStats = (): boolean => Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE name='sqlite_stat1'`).get());

  if (dup > 0) {
    const cols = (db.prepare(`PRAGMA table_xinfo('memories')`).all() as Array<{ name: string; hidden: number }>)
      .filter((c) => c.hidden === 0)
      .map((c) => c.name);
    const list = cols.map((c) => `"${c}"`).join(', ');
    // Columns that carry a UNIQUE constraint have to stay unique in the copies,
    // and external_ref is unique per user. NULL stays NULL: concatenating onto it
    // would turn absent into present and change what the rows mean.
    const mustStayUnique = new Set(['id', 'external_ref']);
    const sel = cols
      .map((c) => (mustStayUnique.has(c) ? `CASE WHEN "${c}" IS NULL THEN NULL ELSE "${c}" || @suffix END` : `"${c}"`))
      .join(', ');
    const ins = db.prepare(`INSERT INTO memories (${list}) SELECT ${sel} FROM memories WHERE id NOT LIKE '%-dup%'`);
    const base = rowsOf('memories');
    const passes = Math.max(0, Math.ceil(dup / base) - 1);
    out(`# growing memories from ${base} rows by ${passes} copy passes toward ${dup}`);
    const t = performance.now();
    db.transaction(() => {
      for (let i = 0; i < passes; i += 1) ins.run({ suffix: `-dup${i}` });
    })();
    out(`grown to ${rowsOf('memories')} rows in ${(performance.now() - t).toFixed(0)}ms`);
    out(`NOTE: the memories table and its ${idxCount} indexes are scaled. The vector`);
    out(`shadow tables are NOT, so this is the marginal ANALYZE curve for the dominant`);
    out(`table, not a semantic corpus at that size.`);
  }

  out(`\n# store`);
  out(`path            ${dbPath}`);
  out(`memories rows   ${rowsOf('memories')}`);
  out(`tables          ${tableCount}`);
  out(`indexes on memories ${idxCount}`);
  out(`size            ${((pages() * pageSize) / 1024 / 1024).toFixed(1)}MB (${pages()} pages of ${pageSize})`);
  out(`sqlite_stat1    present: ${hasStats()}`);
  out(`analysis_limit  ${analysisLimit > 0 ? String(analysisLimit) : 'unset (full scan per index)'}`);

  const timeRolledBack = (): number => {
    db.exec('BEGIN');
    const t = performance.now();
    db.exec('ANALYZE');
    const ms = performance.now() - t;
    db.exec('ROLLBACK');
    return ms;
  };

  const cold = timeRolledBack();
  const warm: number[] = [];
  for (let i = 0; i < reps; i += 1) warm.push(timeRolledBack());
  out(`\n# ANALYZE cost, each run timed alone in a rolled-back transaction`);
  out(`cold            ${cold.toFixed(1)}ms`);
  out(`warm            ${summarize(warm)}`);
  out(`store unchanged: sqlite_stat1 present ${hasStats()}`);

  const userRow = db
    .prepare(`SELECT user_id AS u, COUNT(*) c FROM memories GROUP BY user_id ORDER BY c DESC LIMIT 1`)
    .get() as { u: string; c: number };
  const ids = JSON.stringify(
    (db.prepare(`SELECT id FROM memories LIMIT 30`).all() as Array<{ id: string }>).map((r) => r.id),
  );
  const params = { ids, userId: userRow.u, nowIso: new Date().toISOString() };
  const planOf = (sql: string, prm: Record<string, string>): string =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(prm) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');

  out(`\n# dominant tenant: ${userRow.c} of ${rowsOf('memories')} rows`);
  out(`\n# plans BEFORE`);
  out(`original filterValidIds: ${planOf(ORIGINAL_VALID, params)}`);
  out(`deployed  filterValidIds: ${planOf(shippedSql('filterValidIds'), params)}`);
  out(`deployed  filterTrustedIds: ${planOf(shippedSql('filterTrustedIds'), { ids, userId: userRow.u })}`);

  if (commit) {
    const before = pages();
    const t = performance.now();
    db.exec('ANALYZE');
    const committedMs = performance.now() - t;
    const statRows = (db.prepare(`SELECT count(*) c FROM sqlite_stat1`).get() as { c: number }).c;
    const forMemories = (db.prepare(`SELECT count(*) c FROM sqlite_stat1 WHERE tbl='memories'`).get() as { c: number })
      .c;
    out(`\n# committed ANALYZE`);
    out(`cost            ${committedMs.toFixed(1)}ms`);
    out(`sqlite_stat1    ${statRows} rows total, ${forMemories} for memories`);
    out(`pages           ${before} to ${pages()} (${(((pages() - before) * pageSize) / 1024).toFixed(1)}KB added)`);
    out(`\n# plans AFTER`);
    out(`original filterValidIds: ${planOf(ORIGINAL_VALID, params)}`);
    out(`deployed  filterValidIds: ${planOf(shippedSql('filterValidIds'), params)}`);
    out(`deployed  filterTrustedIds: ${planOf(shippedSql('filterTrustedIds'), { ids, userId: userRow.u })}`);
  }

  db.close();
}

void main();
