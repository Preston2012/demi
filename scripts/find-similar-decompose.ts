/**
 * S95: where does the per-write dedup scan actually spend its time?
 *
 * This exists because a whole optimisation was built on an unexamined premise.
 * The write-path scan was assumed to be dominated by the sqlite-vec brute-force
 * KNN, so a vec0 partition key was built to prune it. The partition key turned
 * out to be a net loss (PR 218, closed unmerged), and along the way the premise
 * itself failed: a raw global MATCH on the real 4870-vector store is 2.75ms,
 * while write-profile reported findSimilar at 68.6ms. The scan was never the
 * cost. Nothing should be optimised here until this probe says what is.
 *
 * findSimilar calls searchVector, which has four separable stages:
 *   1. MATCH        the sqlite-vec KNN, overfetched by candidateOverfetchMultiplier
 *   2. filter       filterValidIds / filterTrustedIds, one json_each IN-clause
 *   3. hydrate      getByIds, one batched IN-clause over `memories`
 *   4. span()       the telemetry wrapper around the whole thing
 *
 * Each is timed separately AND the whole call is timed, so the parts can be
 * checked against the total rather than assumed to sum to it. When they do not
 * sum, that gap is itself the finding: the previous write-profile subtracted
 * stages it had timed as separate calls and printed negative durations.
 *
 * S95 WARNING, read before trusting any number this prints. The stages
 * INTERFERE. Each iteration runs MATCH, then the filter, then getByIds, then the
 * whole searchVector call, and every one of those touches pages that evict the
 * others from the cache of a 56MB encrypted store. Measured consequence: MATCH
 * reads 30.64ms here and 3.04ms when timed alone in a tight loop against the
 * same table in the same file (scripts/vec-table-aging.ts). Both numbers are
 * real and they answer different questions.
 *
 * So the shares this prints are not a work breakdown. They are the cost of each
 * stage WHEN INTERLEAVED with the others, which is what a production write
 * actually does, and that makes them the more honest figure for sizing a write
 * but a misleading one for sizing an optimisation. The 45x query-plan fix on the
 * filter moved the total by 3.1ms, not by 20ms, because the slow filter had been
 * pre-warming the cache that hydration then needed: filter 20.28 to 0.75ms and
 * hydrate 3.60 to 20.46ms in the same pair of runs.
 *
 * Usage: DB_PATH=/copy.db npx tsx scripts/find-similar-decompose.ts [--reps 30]
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import type Database from 'better-sqlite3-multiple-ciphers';

function value(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1]! : null;
}

function stats(xs: number[]): { mean: number; p50: number; max: number } {
  const s = [...xs].sort((a, b) => a - b);
  return {
    mean: xs.reduce((a, b) => a + b, 0) / xs.length,
    p50: s[Math.floor(s.length / 2)]!,
    max: s[s.length - 1]!,
  };
}

async function main(): Promise<void> {
  const reps = Number.parseInt(value(process.argv.slice(2), '--reps') ?? '30', 10);
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const repo = new SqliteMemoryRepository(config);
  await repo.initialize();
  const inner = repo as unknown as {
    getDb(): Database.Database;
    getStmts(): Record<string, { all(p: unknown): unknown[] }>;
    searchVector(e: number[], l: number, u?: string, n?: string): Promise<unknown[]>;
  };
  const db = inner.getDb();

  const rows = db.prepare(`SELECT id, embedding FROM memories_vec`).all() as Array<{ id: string; embedding: Buffer }>;
  const userRow = db
    .prepare(`SELECT user_id AS u, COUNT(*) c FROM memories GROUP BY user_id ORDER BY c DESC LIMIT 1`)
    .get() as { u: string; c: number } | undefined;
  const userId = userRow?.u ?? 'system';
  const limit = 10;
  const overfetch = Math.max(limit * config.candidateOverfetchMultiplier, limit);
  const nowIso = new Date().toISOString();

  process.stdout.write(
    `# findSimilar decomposition\nsource    ${config.dbPath}\nvectors   ${rows.length}\n` +
      `user      ${userId} (${userRow?.c ?? 0} memories)\nlimit     ${limit}  overfetch ${overfetch}\nreps      ${reps}\n\n`,
  );

  const queries = rows.filter((_r, i) => i % Math.max(1, Math.floor(rows.length / reps)) === 0).slice(0, reps);
  const matchStmt = db.prepare(
    `SELECT id, distance FROM memories_vec WHERE embedding MATCH ? ORDER BY distance LIMIT ?`,
  );

  const tMatch: number[] = [];
  const tFilter: number[] = [];
  const tHydrate: number[] = [];
  const tWhole: number[] = [];

  for (const q of queries) {
    const emb = Array.from(new Float32Array(q.embedding.buffer, q.embedding.byteOffset, q.embedding.length / 4));

    let t = performance.now();
    const hits = matchStmt.all(new Float32Array(emb), overfetch) as Array<{ id: string; distance: number }>;
    tMatch.push(performance.now() - t);

    const ids = JSON.stringify(hits.map((r) => r.id));
    t = performance.now();
    const stmts = inner.getStmts();
    (stmts.filterValidIds as { all(p: unknown): unknown[] }).all({ ids, userId, nowIso });
    tFilter.push(performance.now() - t);

    t = performance.now();
    await repo.getByIds(
      hits.slice(0, limit).map((r) => r.id),
      userId,
    );
    tHydrate.push(performance.now() - t);

    // The whole call, through the real path including the span() wrapper.
    t = performance.now();
    await inner.searchVector(emb, limit, userId, nowIso);
    tWhole.push(performance.now() - t);
  }

  const m = stats(tMatch);
  const f = stats(tFilter);
  const h = stats(tHydrate);
  const w = stats(tWhole);
  const parts = m.mean + f.mean + h.mean;
  const pct = (x: number): string => ((100 * x) / w.mean).toFixed(1).padStart(5);

  process.stdout.write(`stage         mean      p50      max    share of whole\n`);
  process.stdout.write(
    `MATCH     ${m.mean.toFixed(2).padStart(8)}ms ${m.p50.toFixed(2).padStart(7)}ms ${m.max.toFixed(2).padStart(7)}ms   ${pct(m.mean)}pct\n`,
  );
  process.stdout.write(
    `filter    ${f.mean.toFixed(2).padStart(8)}ms ${f.p50.toFixed(2).padStart(7)}ms ${f.max.toFixed(2).padStart(7)}ms   ${pct(f.mean)}pct\n`,
  );
  process.stdout.write(
    `hydrate   ${h.mean.toFixed(2).padStart(8)}ms ${h.p50.toFixed(2).padStart(7)}ms ${h.max.toFixed(2).padStart(7)}ms   ${pct(h.mean)}pct\n`,
  );
  process.stdout.write(
    `WHOLE     ${w.mean.toFixed(2).padStart(8)}ms ${w.p50.toFixed(2).padStart(7)}ms ${w.max.toFixed(2).padStart(7)}ms   100.0pct\n`,
  );
  process.stdout.write(
    `\nparts sum ${parts.toFixed(2)}ms against a whole of ${w.mean.toFixed(2)}ms, ` +
      `unattributed ${(w.mean - parts).toFixed(2)}ms (${pct(w.mean - parts)}pct).\n` +
      `That residual is span() telemetry plus per-call JS. It is reported, not subtracted:\n` +
      `the previous probe subtracted separately-timed stages from a total and printed\n` +
      `negative durations, which is how a decomposition lies.\n`,
  );
}

void main();
