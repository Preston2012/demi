/**
 * S95: has the store ever been ANALYZEd?
 *
 * The validity filter took a bad plan (entering through a user_id index that
 * covers nearly every row) and the reproduction test showed why: the bad plan
 * only appears when `sqlite_stat1` is ABSENT. With stats present SQLite knows
 * user_id is not selective and picks the primary-key seek on its own.
 *
 * That makes this the cheaper question. If production has no stats, ANALYZE may
 * fix the plan with no query rewrite at all, and it would fix every other
 * statement the planner is currently guessing about rather than just the two
 * that were noticed.
 *
 * Read-only. Reports the plan before and after an ANALYZE run in a transaction
 * that is rolled back, so the store is not modified by the question.
 *
 * Usage: DB_PATH=/copy.db npx tsx scripts/db-stats-check.ts
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import type Database from 'better-sqlite3-multiple-ciphers';

async function main(): Promise<void> {
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const repo = new SqliteMemoryRepository(config);
  await repo.initialize();
  const db = (repo as unknown as { getDb(): Database.Database }).getDb();

  const has = db.prepare(`SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'`).get();
  process.stdout.write(`# db stats\nstore  ${config.dbPath}\nsqlite_stat1 present: ${Boolean(has)}\n`);
  if (has) {
    const rows = db.prepare(`SELECT idx, stat FROM sqlite_stat1 WHERE tbl = 'memories'`).all() as Array<{
      idx: string;
      stat: string;
    }>;
    process.stdout.write(`rows for memories: ${rows.length}\n`);
    for (const r of rows) process.stdout.write(`  ${r.idx}: ${r.stat}\n`);
  }

  const userRow = db
    .prepare(`SELECT user_id AS u, COUNT(*) c FROM memories GROUP BY user_id ORDER BY c DESC LIMIT 1`)
    .get() as { u: string; c: number };
  const ids = JSON.stringify(
    (db.prepare(`SELECT id FROM memories LIMIT 30`).all() as Array<{ id: string }>).map((r) => r.id),
  );
  const params = { ids, userId: userRow.u, nowIso: new Date().toISOString() };
  const oldShape = `SELECT id FROM memories
      WHERE id IN (SELECT value FROM json_each(@ids))
        AND user_id = @userId
        AND deleted_at IS NULL
        AND trust_class != 'rejected'
        AND review_status != 'rejected'
        AND (invalid_at IS NULL OR invalid_at > @nowIso)`;

  const planOf = (): string =>
    (db.prepare(`EXPLAIN QUERY PLAN ${oldShape}`).all(params) as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(' | ');

  process.stdout.write(`\nplan BEFORE analyze:\n  ${planOf()}\n`);

  // ANALYZE inside a transaction that is rolled back: the question must not
  // change the store it is asking about.
  db.exec('BEGIN');
  try {
    db.exec('ANALYZE');
    process.stdout.write(`plan AFTER analyze:\n  ${planOf()}\n`);
  } finally {
    db.exec('ROLLBACK');
  }
  const stillThere = db.prepare(`SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'`).get();
  process.stdout.write(`\nrolled back, sqlite_stat1 present now: ${Boolean(stillThere)}\n`);
}

void main();
