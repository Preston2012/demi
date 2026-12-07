/**
 * S95: why does filterValidIds cost 20.28ms to check 30 ids?
 *
 * The findSimilar decomposition on the real store puts the json_each validity
 * filter at 36.3pct of the whole dedup scan, second only to the vector MATCH.
 * Twenty milliseconds to look up thirty primary keys is not work, it is a plan
 * problem. This reads the plan rather than guessing at it, and times the same
 * statement with each predicate peeled off so the expensive one is named.
 *
 * Opens through the repository so encryption is handled by the code that owns
 * it, instead of a hand-rolled pragma that answered "file is not a database".
 *
 * Usage: DB_PATH=/copy.db npx tsx scripts/filter-query-plan.ts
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

  const userRow = db
    .prepare(`SELECT user_id AS u, COUNT(*) c FROM memories GROUP BY user_id ORDER BY c DESC LIMIT 1`)
    .get() as { u: string; c: number };
  const ids = JSON.stringify(
    (db.prepare(`SELECT id FROM memories LIMIT 30`).all() as Array<{ id: string }>).map((r) => r.id),
  );
  const nowIso = new Date().toISOString();
  const params = { ids, userId: userRow.u, nowIso };

  process.stdout.write(`# filterValidIds plan\nstore ${config.dbPath}\nuser  ${userRow.u} (${userRow.c} rows)\n\n`);

  const full = `SELECT id FROM memories
      WHERE id IN (SELECT value FROM json_each(@ids))
        AND user_id = @userId
        AND deleted_at IS NULL
        AND trust_class != 'rejected'
        AND review_status != 'rejected'
        AND (invalid_at IS NULL OR invalid_at > @nowIso)`;

  for (const p of db.prepare(`EXPLAIN QUERY PLAN ${full}`).all(params) as Array<{ detail: string }>) {
    process.stdout.write(`  ${p.detail}\n`);
  }

  // Peel the predicates back one at a time. Whichever removal collapses the
  // time is the one forcing the scan.
  const variants: Array<[string, string, Record<string, string>]> = [
    ['full statement', full, params],
    [
      'without the bi-temporal clause',
      full.replace(`\n        AND (invalid_at IS NULL OR invalid_at > @nowIso)`, ''),
      { ids, userId: userRow.u },
    ],
    [
      'without the review_status clause',
      full.replace(`\n        AND review_status != 'rejected'`, ''),
      params,
    ],
    [
      'ids and user only',
      `SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(@ids)) AND user_id = @userId`,
      { ids, userId: userRow.u },
    ],
    ['ids only', `SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(@ids))`, { ids }],
  ];

  // The candidate fix: make json_each the OUTER table so the id list drives the
  // lookup, instead of leaving SQLite free to enter through a user_id index that
  // covers 4869 of 4870 rows.
  const joined = `SELECT m.id FROM json_each(@ids) j
      JOIN memories m ON m.id = j.value
      WHERE m.user_id = @userId
        AND m.deleted_at IS NULL
        AND m.trust_class != 'rejected'
        AND m.review_status != 'rejected'
        AND (m.invalid_at IS NULL OR m.invalid_at > @nowIso)`;
  process.stdout.write(`\njoin-form plan:\n`);
  for (const p of db.prepare(`EXPLAIN QUERY PLAN ${joined}`).all(params) as Array<{ detail: string }>) {
    process.stdout.write(`  ${p.detail}\n`);
  }
  // Same rows out, or the speed is meaningless.
  const a = (db.prepare(full).all(params) as Array<{ id: string }>).map((r) => r.id).sort();
  const b = (db.prepare(joined).all(params) as Array<{ id: string }>).map((r) => r.id).sort();
  process.stdout.write(
    `  equivalence: ${a.length} vs ${b.length} rows, identical=${JSON.stringify(a) === JSON.stringify(b)}\n`,
  );

  variants.push(['JOIN form, id-driven', joined, params]);

  // The plain JOIN did not force anything: the planner still entered through
  // the user_id index and scanned json_each per row, which measured WORSE than
  // the original. Two documented ways to actually control this in SQLite:
  // CROSS JOIN fixes the join order outright, and a unary + on a term makes it
  // unusable as an index lookup so the planner stops entering there.
  const crossJoin = joined.replace('JOIN memories m', 'CROSS JOIN memories m');
  const plusUser = full.replace('AND user_id = @userId', 'AND +user_id = @userId');
  for (const [label, sql] of [
    ['CROSS JOIN, order forced', crossJoin],
    ['unary + on user_id', plusUser],
  ] as Array<[string, string]>) {
    process.stdout.write(`\n${label} plan:\n`);
    for (const p of db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as Array<{ detail: string }>) {
      process.stdout.write(`  ${p.detail}\n`);
    }
    const got = (db.prepare(sql).all(params) as Array<{ id: string }>).map((r) => r.id).sort();
    process.stdout.write(`  equivalence: identical=${JSON.stringify(got) === JSON.stringify(a)}\n`);
    variants.push([label, sql, params]);
  }

  process.stdout.write(`\nvariant                          mean over 20\n`);
  for (const [label, sql, prm] of variants) {
    const stmt = db.prepare(sql);
    stmt.all(prm);
    const t0 = performance.now();
    for (let i = 0; i < 20; i += 1) stmt.all(prm);
    const ms = (performance.now() - t0) / 20;
    process.stdout.write(`  ${label.padEnd(32)} ${ms.toFixed(2).padStart(7)}ms\n`);
  }
}

void main();
