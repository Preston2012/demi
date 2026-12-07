/**
 * S95: the partition-count curve. ONE cell per process, on purpose.
 *
 * A vec0 partition key made the dedup scan 6.5x cheaper and made the unfiltered
 * MATCH that retrieval runs catastrophically slower: on the real dogfood corpus
 * (4870 vectors, 2731 subjects) a partition-filtered MATCH is 18.94ms and a
 * global one is 17918ms, measured on the SAME table so storage and encryption
 * are shared and the gap is the partition scan alone.
 *
 * k=8 was fine and k=2731 is fatal, so the question is where it breaks. This
 * measures one k and exits, because building a high-k table is itself expensive
 * enough to drive a 4-core box to load 40 and, in one run, to kill the process
 * with no JS error at all. Four tables in one process is how that happened; one
 * table per process with a timeout around it is how it stops happening.
 *
 * Reports BUILD time as well as query time. Inserts pay the partition cost too,
 * and a write path that cannot load the table is not saved by a fast lookup.
 *
 * S95 RESULT, kept here because the instrument without its answer invites the
 * same question to be re-litigated from scratch. Real dogfood vectors, N=4870,
 * disk-encrypted, only the bucketing varying:
 *
 *   k=1 flat   build   121ms   global     2.75ms   filtered   n/a
 *   k=64       build   652ms   global   371.90ms   filtered  4.23ms
 *   k=512      build  3958ms   global  2965.01ms   filtered  4.28ms
 *   k=2731     build 20501ms   global 17452.29ms   filtered  5.22ms
 *
 * Global cost is LINEAR in partition count, about 6.39ms per partition on disk
 * and 0.24ms in memory: partitioning is a flat tax on every unfiltered MATCH,
 * which is what retrieval runs. Filtered cost is flat in k, which is real
 * pruning. In memory at k=2731 the build was OOM-killed at 4.5GB resident,
 * roughly 1.65MB per partition.
 *
 * The number that ended it: filtered at k=2731 is 5.22ms and flat global is
 * 2.75ms. At bucket size 1.8 the per-partition overhead is larger than the scan
 * it removes, so on this corpus the partitioned lookup is SLOWER than scanning
 * everything. Crossover is near 9200 vectors; dogfood is at 4870. Revisit above
 * roughly 10k, not before.
 *
 * Usage: DB_PATH=/copy.db npx tsx scripts/vec-partition-curve.ts --k 64 [--reps 4] [--disk /tmp/x.db]
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import Database from 'better-sqlite3-multiple-ciphers';
import * as sqliteVec from 'sqlite-vec';
import { openCipherDb } from '../src/db/cipher-open.js';

function value(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1]! : null;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const k = Number.parseInt(value(argv, '--k') ?? '0', 10);
  const reps = Number.parseInt(value(argv, '--reps') ?? '4', 10);
  if (!Number.isFinite(k) || k < 1) {
    process.stderr.write('error: --k must be >= 1 (1 means a flat table, no partition key)\n');
    process.exit(2);
    return;
  }

  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const repo = new SqliteMemoryRepository(config);
  await repo.initialize();
  const src = (repo as unknown as { getDb(): Database.Database }).getDb();
  const rows = src.prepare(`SELECT id, embedding FROM memories_vec`).all() as Array<{ id: string; embedding: Buffer }>;
  const dim = config.embeddingDim;

  // --disk builds the scratch table in an ENCRYPTED file rather than in memory,
  // so it can be compared like for like against the real store. The measured
  // k=2731 numbers (18.94ms filtered, 17918ms global) came off an encrypted
  // on-disk table, and an in-memory control cannot separate partition cost from
  // storage cost. The key is read from config inside this process and never
  // passes through a shell.
  const diskPath = value(argv, '--disk');
  const // S102: pragma order lives once, in the cipher-open helper.
    db = openCipherDb(diskPath ?? ':memory:', { key: config.dbEncryptionKey });
  sqliteVec.load(db);
  const partitioned = k > 1;
  db.exec(
    partitioned
      ? `CREATE VIRTUAL TABLE t USING vec0(canonical_subject TEXT PARTITION KEY, id TEXT PRIMARY KEY, embedding float[${dim}] distance_metric=cosine)`
      : `CREATE VIRTUAL TABLE t USING vec0(id TEXT PRIMARY KEY, embedding float[${dim}] distance_metric=cosine)`,
  );

  const ins = partitioned
    ? db.prepare(`INSERT INTO t(canonical_subject, id, embedding) VALUES (?, ?, ?)`)
    : db.prepare(`INSERT INTO t(id, embedding) VALUES (?, ?)`);
  const t0 = performance.now();
  db.transaction(() => {
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]!;
      if (partitioned) ins.run(`b${i % k}`, r.id, r.embedding);
      else ins.run(r.id, r.embedding);
    }
  })();
  const buildMs = performance.now() - t0;

  const queries = rows.filter((_r, i) => i % Math.max(1, Math.floor(rows.length / reps)) === 0).slice(0, reps);
  const globalStmt = db.prepare(`SELECT id FROM t WHERE embedding MATCH ? ORDER BY distance LIMIT 10`);
  globalStmt.all(queries[0]!.embedding);
  let t1 = performance.now();
  for (const q of queries) globalStmt.all(q.embedding);
  const globalMs = (performance.now() - t1) / queries.length;

  let filteredMs = Number.NaN;
  if (partitioned) {
    const f = db.prepare(
      `SELECT id FROM t WHERE canonical_subject = ? AND embedding MATCH ? ORDER BY distance LIMIT 10`,
    );
    f.all('b0', queries[0]!.embedding);
    t1 = performance.now();
    for (let i = 0; i < queries.length; i += 1) f.all(`b${i % k}`, queries[i]!.embedding);
    filteredMs = (performance.now() - t1) / queries.length;
  }

  process.stdout.write(
    `CURVE k=${k} store=${diskPath ? 'disk-encrypted' : 'memory'} n=${rows.length} bucket=${(rows.length / k).toFixed(1)} ` +
      `build=${buildMs.toFixed(0)}ms global=${globalMs.toFixed(2)}ms ` +
      `filtered=${Number.isNaN(filteredMs) ? 'n/a' : filteredMs.toFixed(2) + 'ms'}\n`,
  );
}

void main();
