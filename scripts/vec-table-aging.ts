/**
 * S95: is the vector MATCH slow because of N, or because the table is old?
 *
 * The dedup decomposition puts MATCH at 30.64ms, 58pct of the scan and now the
 * dominant cost. But a FRESHLY BUILT encrypted table holding the same 4870
 * vectors answered the same query in 2.75ms. Same rows, same dimension, same
 * encryption, same disk. The only difference is that production's memories_vec
 * was written incrementally over months and the fresh one in a single pass.
 *
 * If that 11x is fragmentation, a rebuild is worth more than every query
 * optimisation attempted in this session put together, and it costs a
 * maintenance window rather than a design change.
 *
 * Times MATCH on the store's own table, rebuilds memories_vec into a new table
 * in the SAME file (so page size, encryption and disk are held constant), and
 * times it again. Works on a COPY: it writes.
 *
 * Usage: DB_PATH=/copy.db npx tsx scripts/vec-table-aging.ts [--reps 10]
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import type Database from 'better-sqlite3-multiple-ciphers';

function value(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1]! : null;
}

async function main(): Promise<void> {
  const reps = Number.parseInt(value(process.argv.slice(2), '--reps') ?? '10', 10);
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  if (!/copy|tmp/.test(config.dbPath)) {
    process.stderr.write(`refusing: ${config.dbPath} does not look like a copy, and this writes\n`);
    process.exit(2);
    return;
  }
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const repo = new SqliteMemoryRepository(config);
  await repo.initialize();
  const db = (repo as unknown as { getDb(): Database.Database }).getDb();

  const rows = db.prepare(`SELECT id, embedding FROM memories_vec`).all() as Array<{ id: string; embedding: Buffer }>;
  const queries = rows.filter((_r, i) => i % Math.max(1, Math.floor(rows.length / reps)) === 0).slice(0, reps);
  const dim = config.embeddingDim;

  function time(table: string): number {
    const stmt = db.prepare(`SELECT id FROM ${table} WHERE embedding MATCH ? ORDER BY distance LIMIT 10`);
    stmt.all(queries[0]!.embedding);
    const t0 = performance.now();
    for (const q of queries) stmt.all(q.embedding);
    return (performance.now() - t0) / queries.length;
  }

  const aged = time('memories_vec');
  process.stdout.write(
    `# vec table aging\nstore     ${config.dbPath}\nvectors   ${rows.length}\nreps      ${reps}\n\n` +
      `aged table (production, written incrementally): ${aged.toFixed(2)}ms per MATCH\n`,
  );

  // Rebuild into a fresh table in the SAME file, so page size, encryption and
  // disk are held constant and only the table's write history differs.
  db.exec(
    `CREATE VIRTUAL TABLE memories_vec_rebuilt USING vec0(id TEXT PRIMARY KEY, embedding float[${dim}] distance_metric=cosine)`,
  );
  const ins = db.prepare(`INSERT INTO memories_vec_rebuilt(id, embedding) VALUES (?, ?)`);
  const t0 = performance.now();
  db.transaction(() => {
    for (const r of rows) ins.run(r.id, r.embedding);
  })();
  const rebuildMs = performance.now() - t0;

  const fresh = time('memories_vec_rebuilt');
  const after = (db.prepare(`SELECT COUNT(*) c FROM memories_vec_rebuilt`).get() as { c: number }).c;
  process.stdout.write(
    `rebuilt table, same file, same ${after} vectors:     ${fresh.toFixed(2)}ms per MATCH\n` +
      `rebuild cost ${rebuildMs.toFixed(0)}ms\n\n` +
      `ratio ${(aged / fresh).toFixed(2)}x. Above 1 means the table's write history, not its\n` +
      `row count, is what the query is paying for, and a rebuild recovers it.\n`,
  );
  if (after !== rows.length) {
    process.stderr.write(`rebuild carried ${after} of ${rows.length} vectors, the comparison is void\n`);
    process.exit(1);
  }
}

void main();
