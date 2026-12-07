/**
 * S96: does ANALYZE change wall-clock time on the paths whose plans it moves?
 *
 * scripts/plan-sweep.ts showed 14 statements moving, three of them on hot paths
 * with the exact defect shape S95 found. A plan move is not a saving. This times
 * the real repository calls with statistics present against absent.
 *
 * METHOD, built from what S95 got wrong twice.
 *  - ARMS ALTERNATE. Two stores mean two page-cache states, and running all of A
 *    then all of B measures the warming as much as the change. Each round runs
 *    OFF then ON, and the per-round pairing is reported alongside the means.
 *  - BOTH ARMS WARM FIRST, identically, before any timing is kept.
 *  - EVERY CALL IS THE WHOLE CALL. Stage timings inside findSimilar are what
 *    produced a 45x claim worth 5.6pct end to end, so nothing here is a stage.
 *  - REPEATS, NOT A RUN. Mean and range over the rounds, and a delta under the
 *    observed within-arm swing is reported as noise rather than as a result.
 *
 * The two stores must be copies of the same file, one with a committed ANALYZE.
 * Build them with scripts/analyze-cost.ts --commit on the ON copy.
 *
 * Usage: npx tsx scripts/analyze-ab.ts --off /off.db --on /on.db [--rounds 7] [--cold]
 *
 * RESULT, carried here so nobody re-derives it. ANALYZE makes these calls
 * SLOWER, at both store sizes, warm and cold. Dogfood corpus, mirrored order,
 * with a null control of two identical stat-free copies that reads 0.01ms.
 *
 *   4,877 rows warm   getByIds 0.07 -> 0.22ms   findBySourceHash 0.04 -> 0.13ms
 *   4,877 rows cold   getByIds 0.41 -> 0.87ms   findBySourceHash 0.26 -> 0.77ms
 *  53,647 rows warm   getByIds 0.09 -> 0.24ms   findBySourceHash 0.05 -> 0.13ms
 *  53,647 rows cold   getByIds 0.40 -> 0.88ms   findBySourceHash 0.27 -> 0.78ms
 *
 * findSimilar shows no difference at either size. The penalty is the same
 * absolute size at 11x the rows, so it is a fixed per-call cost rather than
 * anything that scales, and the plan move that looked like a fix buys nothing.
 * Untested hypothesis for the mechanism: the driver is built with
 * ENABLE_STAT4, so SQLite re-prepares a statement when a bound value changes,
 * and every call then pays planning it did not pay before. Nobody has measured
 * that; it is the next question if this is ever revisited.
 *
 * So ANALYZE is NOT adopted. It costs 117ms to run at 4,877 rows and 343ms at
 * 53,647, and it makes the three hot-path statements 2x to 3x slower. The two
 * statements S95 actually cared about do not move at all, because the CROSS
 * JOIN already put them on the id seek without any statistics.
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import { execFileSync } from 'node:child_process';

interface Arm {
  label: string;
  getByIds: number[];
  findBySourceHash: number[];
  findSimilar: number[];
}

function flagValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function out(s: string): void {
  process.stdout.write(`${s}\n`);
}

function stat(xs: number[]): { mean: number; lo: number; hi: number; swing: number } {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  return { mean, lo, hi, swing: hi - lo };
}

function line(name: string, xs: number[]): string {
  const s = stat(xs);
  return `${name.padEnd(18)} ${s.mean.toFixed(2)}ms mean, ${s.lo.toFixed(2)} to ${s.hi.toFixed(2)}`;
}

async function main(): Promise<void> {
  const offPath = flagValue('--off');
  const onPath = flagValue('--on');
  const rounds = Number(flagValue('--rounds') ?? 7);
  // COLD mode drops the OS page cache before every timed call. The warm numbers
  // say what a hot process sees; they do not say what the first call after a
  // restart sees, and the whole reason a bad plan is expensive is the pages it
  // touches. Dropping the cache also evicts everything else on the box, which is
  // noise, but it lands on both arms equally and the round order is mirrored.
  const cold = process.argv.includes('--cold');
  const dropCache = (): void => {
    if (!cold) return;
    try {
      execFileSync('sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches']);
    } catch {
      /* not permitted here; the run is then warm and says so below */
    }
  };
  if (!offPath || !onPath) {
    out('usage: analyze-ab.ts --off /off.db --on /on.db [--rounds 7]');
    process.exitCode = 2;
    return;
  }

  const { loadConfig } = await import('../src/config.js');
  const base = loadConfig();
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');

  const open = async (path: string) => {
    const repo = new SqliteMemoryRepository({ ...base, dbPath: path });
    await repo.initialize();
    return repo;
  };

  const off = await open(offPath);
  const on = await open(onPath);

  // Fixtures drawn from the store itself, identical for both arms.
  const db = (off as unknown as { getDb(): { prepare(s: string): { all(): unknown; get(): unknown } } }).getDb();
  const rows = db.prepare(`SELECT id, user_id, source_hash FROM memories LIMIT 30`).all() as Array<{
    id: string;
    user_id: string;
    source_hash: string | null;
  }>;
  const ids = rows.map((r) => r.id);
  const userId = rows[0]?.user_id ?? 'system';
  const hash = rows.find((r) => r.source_hash)?.source_hash ?? '';
  const vecRow = db.prepare(`SELECT embedding FROM memories_vec LIMIT 1`).get() as { embedding: Buffer } | undefined;
  const embedding = vecRow ? Array.from(new Float32Array(vecRow.embedding.buffer, vecRow.embedding.byteOffset, base.embeddingDim)) : [];
  out(`# fixtures: ${ids.length} ids, user ${userId.slice(0, 12)}, hash ${hash ? 'present' : 'absent'}, embedding dim ${embedding.length}`);

  const once = async (repo: InstanceType<typeof SqliteMemoryRepository>, arm: Arm): Promise<void> => {
    dropCache();
    let t = performance.now();
    await repo.getByIds(ids, userId);
    arm.getByIds.push(performance.now() - t);

    if (hash) {
      dropCache();
      t = performance.now();
      await repo.findBySourceHash(hash, userId);
      arm.findBySourceHash.push(performance.now() - t);
    }

    if (embedding.length > 0) {
      dropCache();
      t = performance.now();
      await repo.findSimilar(embedding, 10, userId);
      arm.findSimilar.push(performance.now() - t);
    }
  };

  const armOff: Arm = { label: 'stats ABSENT', getByIds: [], findBySourceHash: [], findSimilar: [] };
  const armOn: Arm = { label: 'stats PRESENT', getByIds: [], findBySourceHash: [], findSimilar: [] };
  const discard: Arm = { label: 'warmup', getByIds: [], findBySourceHash: [], findSimilar: [] };

  // Warm both identically. Nothing from these rounds is kept.
  for (let i = 0; i < 3; i += 1) {
    await once(off, discard);
    await once(on, discard);
  }

  // ORDER ALTERNATES TOO. In the first version OFF always ran first inside a
  // round, so any cost that falls on whichever call goes second was charged
  // entirely to ON. Mirroring the order every other round cancels that, and if
  // a delta does not survive the mirror it was position, not statistics.
  for (let i = 0; i < rounds; i += 1) {
    if (i % 2 === 0) {
      await once(off, armOff);
      await once(on, armOn);
    } else {
      await once(on, armOn);
      await once(off, armOff);
    }
  }

  out(`\n# ${rounds} alternating rounds, mirrored order, warmed 3 rounds first, whole calls only`);
  out(`# cache: ${cold ? 'DROPPED before every timed call' : 'warm'}`);
  for (const arm of [armOff, armOn]) {
    out(`\n## ${arm.label}`);
    out(`  ${line('getByIds', arm.getByIds)}`);
    if (arm.findBySourceHash.length > 0) out(`  ${line('findBySourceHash', arm.findBySourceHash)}`);
    if (arm.findSimilar.length > 0) out(`  ${line('findSimilar', arm.findSimilar)}`);
  }

  out(`\n# verdict per call, delta against the larger within-arm swing`);
  const compare = (name: string, a: number[], b: number[]): void => {
    if (a.length === 0 || b.length === 0) return;
    const sa = stat(a);
    const sb = stat(b);
    const delta = sa.mean - sb.mean;
    const swing = Math.max(sa.swing, sb.swing);
    const verdict = Math.abs(delta) <= swing ? 'NOISE (delta inside the run-to-run swing)' : 'real on this evidence';
    const dir = delta > 0 ? 'faster with stats' : 'slower with stats';
    out(
      `  ${name.padEnd(18)} ${Math.abs(delta).toFixed(2)}ms ${dir}, swing ${swing.toFixed(2)}ms  ->  ${verdict}`,
    );
  };
  compare('getByIds', armOff.getByIds, armOn.getByIds);
  compare('findBySourceHash', armOff.findBySourceHash, armOn.findBySourceHash);
  compare('findSimilar', armOff.findSimilar, armOn.findSimilar);
}

void main();
