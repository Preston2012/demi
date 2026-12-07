/**
 * Linkage census. READ ONLY.
 *
 * WHY THIS EXISTS. Every architecture conversation about supersession,
 * versioning and contradiction resolution has been argued from code reading,
 * and code reading cannot tell you whether a code path ever executed. This
 * answers one question from the store instead: how much of it is LINKED to
 * another fact, as against stored as an independent claim.
 *
 * The first run, S102 on the dogfood store at 29a30f0, returned zero for every
 * linkage column: supersedes 0, memory_supersedes 0, conflicts_with 0,
 * version_number > 1 zero, hub_id 0, memory_hubs 0, hub_links 0, invalid_at 0,
 * across 4,984 live rows. The only linkage anywhere was 34 memory_versions
 * rows, all of them written by explicit human corrections. A comment in
 * src/write/index.ts describing the invalidation half as already working was
 * wrong, and this is what showed it.
 *
 * WHAT IT DOES NOT MEAN. The subject concentration section reports the shape of
 * whatever store it is pointed at, and a store's shape is partly its writer.
 * The dogfood store takes its subjects from the author's write wrapper, which
 * supplies a category, so its slots read as folders. A store written by the extractor
 * assigns attribute subjects and will not look like this. Run it against the
 * store you intend to reason about, and never carry one store's numbers to
 * another.
 *
 * Every count is a population, never a sample.
 *
 * Usage, from the repo root:  npx tsx scripts/linkage-census.ts
 *        against a copy:      DB_PATH=/copy.db npx tsx scripts/linkage-census.ts
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import type Database from 'better-sqlite3-multiple-ciphers';

/** A count that reports -1 rather than throwing, so one absent table cannot
 *  end the census and leave every later number unmeasured. */
function one(db: Database.Database, sql: string): number {
  try {
    const r = db.prepare(sql).get() as { c: number } | undefined;
    return r ? r.c : -1;
  } catch {
    return -1;
  }
}

async function main(): Promise<void> {
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const repo = new SqliteMemoryRepository(config);
  await repo.initialize();
  const db = (repo as unknown as { getDb(): Database.Database }).getDb();

  const out: string[] = [];
  const p = (s: string): void => {
    out.push(s);
  };
  const row = (label: string, n: number): void => {
    p(`  ${label.padEnd(30)}${n === -1 ? 'n/a (no such table or column)' : n}`);
  };

  p(`store ${config.dbPath}`);
  p('');
  p('--- population ---');
  const live = one(db, `SELECT COUNT(*) c FROM memories WHERE deleted_at IS NULL`);
  row('live memories', live);
  row('all memories incl deleted', one(db, `SELECT COUNT(*) c FROM memories`));

  p('');
  p('--- linkage: does a fact point at another fact ---');
  row('supersedes non-null', one(db, `SELECT COUNT(*) c FROM memories WHERE supersedes IS NOT NULL`));
  row('memory_supersedes edges', one(db, `SELECT COUNT(*) c FROM memory_supersedes`));
  row(
    'conflicts_with non-empty',
    one(db, `SELECT COUNT(*) c FROM memories WHERE conflicts_with IS NOT NULL AND conflicts_with NOT IN ('[]','')`),
  );
  row('version_number > 1', one(db, `SELECT COUNT(*) c FROM memories WHERE version_number > 1`));
  row('memory_versions rows', one(db, `SELECT COUNT(*) c FROM memory_versions`));
  row('hub_id non-null', one(db, `SELECT COUNT(*) c FROM memories WHERE hub_id IS NOT NULL`));
  row('memory_hubs rows', one(db, `SELECT COUNT(*) c FROM memory_hubs`));
  row('hub_links rows', one(db, `SELECT COUNT(*) c FROM hub_links`));
  row('invalid_at non-null', one(db, `SELECT COUNT(*) c FROM memories WHERE invalid_at IS NOT NULL`));

  p('');
  p('--- audit trail ---');
  row('audit rows total', one(db, `SELECT COUNT(*) c FROM audit_log`));
  try {
    const acts = db
      .prepare(`SELECT action a, COUNT(*) c FROM audit_log GROUP BY action ORDER BY c DESC LIMIT 12`)
      .all() as Array<{ a: string; c: number }>;
    for (const r of acts) p(`    ${r.a.padEnd(26)}${r.c}`);
  } catch {
    p('    audit_log not readable');
  }

  p('');
  p('--- the addressable population for versioning ---');
  p('  subject is the attribute slot (src/write/subject-cardinality.ts). A slot');
  p('  holding two or more live claims is where a version chain could exist at');
  p('  all. A slot holding one can never version, whatever the write path does.');
  const slots = one(
    db,
    `SELECT COUNT(*) c FROM (SELECT user_id, subject FROM memories WHERE deleted_at IS NULL GROUP BY user_id, subject)`,
  );
  const multi = one(
    db,
    `SELECT COUNT(*) c FROM (SELECT user_id, subject FROM memories WHERE deleted_at IS NULL GROUP BY user_id, subject HAVING COUNT(*) > 1)`,
  );
  const inMulti = one(
    db,
    `SELECT COALESCE(SUM(n),0) c FROM (SELECT COUNT(*) n FROM memories WHERE deleted_at IS NULL GROUP BY user_id, subject HAVING COUNT(*) > 1)`,
  );
  row('distinct (user, subject) slots', slots);
  row('  slots holding exactly 1', slots >= 0 && multi >= 0 ? slots - multi : -1);
  row('  slots holding 2 or more', multi);
  row('  memories inside a 2+ slot', inMulti);
  if (live > 0 && inMulti >= 0) {
    p(`  that is ${((inMulti / live) * 100).toFixed(1)}% of live memories`);
  }

  p('');
  p('--- slot concentration: is subject an ADDRESS or a CATEGORY ---');
  p('  An address names one attribute of one entity. A category collects many.');
  p('  A slot holding hundreds of claims is a folder, and recency-wins');
  p('  supersession inside a folder destroys valid facts rather than stale ones.');
  const top = db
    .prepare(
      `SELECT subject s, COUNT(*) n FROM memories WHERE deleted_at IS NULL
       GROUP BY user_id, subject ORDER BY n DESC LIMIT 12`,
    )
    .all() as Array<{ s: string; n: number }>;
  for (const r of top) p(`  ${String(r.n).padStart(6)}  ${r.s.slice(0, 60)}`);

  process.stdout.write(out.join('\n') + '\n');
  process.exit(0);
}

main().catch((e: unknown) => {
  process.stderr.write(String(e) + '\n');
  process.exit(1);
});
