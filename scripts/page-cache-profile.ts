/**
 * S96: what does the dedup scan actually READ, and which cache is doing the work?
 *
 * Every remaining stage number in the S95 decomposition is dominated by cache
 * behaviour, and the export named this the blocker for further query-level work.
 * Timing alone cannot answer it: a stage that reads nothing and a stage that
 * reads the whole store both look like milliseconds. So this counts BYTES.
 * `read_bytes` in /proc/self/io is what the process pulled from the block
 * device, which is zero when a cache already holds the pages, and `dbstat` says
 * how large each table is, so the working set becomes a fraction of something
 * real rather than a guess from the file size.
 *
 * THERE ARE TWO CACHES AND THE FIRST VERSION OF THIS PROBE CONFLATED THEM. It
 * read the dbstat layout first, which scans the entire database, then dropped
 * the OS page cache and called that cold. SQLite keeps its own private page
 * cache in-process, `cache_size = -16000`, so up to 15.6MB of this 54MB store
 * was still resident inside the connection and the run reported a 0.32MB cold
 * working set that was really a partly warm one. Dropping the OS cache does not
 * empty the connection.
 *
 * So each call is measured in three states, which is the actual characterisation:
 *   BOTH COLD    OS cache dropped AND a fresh connection, the restart case
 *   OS COLD      OS cache dropped, same connection, so SQLite still holds pages
 *   BOTH WARM    steady state, what a running process sees
 *
 * The gap between the first two is what the SQLite cache is buying. The gap
 * between the last two is what the OS cache is buying. Requires root for the
 * drop; without it the run says so rather than printing cold numbers that are not.
 *
 * Usage: DB_PATH=/copy.db npx tsx scripts/page-cache-profile.ts [--reps 5] [--cache-curve]
 *
 * RESULT on the dogfood corpus, 4,877 rows, 54.20MB store, carried here so
 * nobody re-derives it.
 *
 *   working set          8.28MB, 15.3pct of the store, which is essentially the
 *                        whole memories_vec_vector_chunks00 table at 7.57MB
 *   both warm            3.38ms
 *   both cold            381.97ms, 113x the warm cost
 *   restart to answer    828.6ms and 16.92MB read, open plus first call
 *   private cache worth  372ms of that. The OS cache is worth 6ms.
 *
 * THE MECHANISM IS DECRYPTION, NOT DISK. Every arm of the cache_size curve reads
 * 0.00MB from the block device, and the curve still steps 10x:
 *
 *   cache_size   1MB    2MB    4MB    8MB   15.6MB   31.3MB
 *   encrypted   33.6   33.4   33.3   33.2    3.38     3.37 ms
 *   decrypted    5.0    4.9    4.8    4.5    4.37     5.20 ms
 *
 * The decrypted arm is the same store rekeyed on a copy, same data, same WAL
 * journal mode, and it is FLAT. So the SQLite page cache is functioning as a
 * decryption cache: a miss costs a ChaCha20 pass over 8.28MB of pages even when
 * every one of them is already in RAM.
 *
 * CONSEQUENCE. The default cache_size is -16000, 15.6MB, and the working set is
 * 8.28MB, so this store fits with 47pct of headroom. The vector chunk table
 * grows at roughly 1.63KB per vector, so the working set crosses 15.6MB at
 * somewhere near 9,200 vectors. The dogfood store holds 4,877. Past that line
 * every dedup scan, which is every write, moves from 3.4ms to the 33ms regime
 * and keeps climbing. That is a cliff with an arrival date, not a slope.
 *
 * This also explains why S95's stage numbers disagreed with themselves. A stage
 * timed after another stage has just pulled the vector pages into the cache is
 * measuring residency, not the stage.
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

interface Sample {
  ms: number;
  bytes: number;
}

interface DbHandle {
  prepare(s: string): { all(...a: unknown[]): unknown; get(...a: unknown[]): unknown };
  pragma(s: string, o?: unknown): unknown;
}

function flagValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function out(s: string): void {
  process.stdout.write(`${s}\n`);
}

function readBytes(): number {
  for (const line of readFileSync('/proc/self/io', 'utf-8').split('\n')) {
    if (line.startsWith('read_bytes:')) return Number(line.split(':')[1]?.trim() ?? 0);
  }
  return 0;
}

let dropWorks = true;
function dropCache(): void {
  try {
    execFileSync('sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches']);
  } catch {
    dropWorks = false;
  }
}

const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(2)}MB`;
const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length;

async function main(): Promise<void> {
  const reps = Number(flagValue('--reps') ?? 5);
  const { loadConfig } = await import('../src/config.js');
  const base = loadConfig();
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');

  const openRepo = async (): Promise<{
    repo: InstanceType<typeof SqliteMemoryRepository>;
    db: DbHandle;
    openMs: number;
    openBytes: number;
  }> => {
    const b0 = readBytes();
    const t0 = performance.now();
    const repo = new SqliteMemoryRepository(base);
    await repo.initialize();
    const openMs = performance.now() - t0;
    const openBytes = readBytes() - b0;
    return { repo, db: (repo as unknown as { getDb(): DbHandle }).getDb(), openMs, openBytes };
  };

  // Layout first, on a connection that is then thrown away, so its full-file
  // scan cannot warm the connection the measurements run on.
  const layout = await openRepo();
  const sizes = layout.db
    .prepare(`SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 8`)
    .all() as Array<{ name: string; bytes: number }>;
  const total = (layout.db.prepare(`SELECT SUM(pgsize) AS b FROM dbstat`).get() as { b: number }).b;
  const rows = layout.db.prepare(`SELECT id, user_id FROM memories LIMIT 30`).all() as Array<{
    id: string;
    user_id: string;
  }>;
  const userId = rows[0]?.user_id ?? 'system';
  const ids = rows.map((r) => r.id);
  const vecRow = layout.db.prepare(`SELECT embedding FROM memories_vec LIMIT 1`).get() as
    | { embedding: Buffer }
    | undefined;
  const embedding = vecRow
    ? Array.from(new Float32Array(vecRow.embedding.buffer, vecRow.embedding.byteOffset, base.embeddingDim))
    : [];
  const cacheKib = Math.abs(Number(layout.db.pragma('cache_size', { simple: true })));
  (layout.repo as unknown as { close?: () => void }).close?.();

  out(`# store ${mb(total)}, SQLite private cache ${(cacheKib / 1024).toFixed(1)}MB, page 4096`);
  for (const s of sizes) {
    out(`  ${s.name.padEnd(34)} ${mb(s.bytes).padStart(9)}  ${((s.bytes / total) * 100).toFixed(1).padStart(5)}pct`);
  }

  const timed = async (fn: () => Promise<unknown>): Promise<Sample> => {
    const b0 = readBytes();
    const t0 = performance.now();
    await fn();
    return { ms: performance.now() - t0, bytes: readBytes() - b0 };
  };

  const fn0 = async (r: InstanceType<typeof SqliteMemoryRepository>): Promise<unknown> =>
    r.findSimilar(embedding, 10, userId);

  const calls: Array<[string, (r: InstanceType<typeof SqliteMemoryRepository>) => Promise<unknown>]> = [
    ['findSimilar', async (r) => r.findSimilar(embedding, 10, userId)],
    ['getByIds', async (r) => r.getByIds(ids, userId)],
  ];

  for (const [name, fn] of calls) {
    if (name === 'findSimilar' && embedding.length === 0) continue;

    // BOTH COLD: nothing resident anywhere. This is the restart case.
    dropCache();
    const fresh = await openRepo();
    const bothCold = await timed(() => fn(fresh.repo));

    // BOTH WARM: steady state on that same connection.
    const warm: Sample[] = [];
    for (let i = 0; i < reps; i += 1) warm.push(await timed(() => fn(fresh.repo)));

    // OS COLD ONLY: drop the OS cache but keep the connection, so whatever
    // SQLite is holding stays held. The difference from BOTH COLD is what the
    // private cache is worth.
    dropCache();
    const osCold = await timed(() => fn(fresh.repo));
    (fresh.repo as unknown as { close?: () => void }).close?.();

    const warmMs = mean(warm.map((w) => w.ms));
    const warmBytes = mean(warm.map((w) => w.bytes));
    out(`\n## ${name}`);
    out(`  open + migrations       ${fresh.openMs.toFixed(1)}ms, read ${mb(fresh.openBytes)}`);
    out(
      `  both cold               ${bothCold.ms.toFixed(2)}ms, read ${mb(bothCold.bytes)} (${((bothCold.bytes / total) * 100).toFixed(1)}pct of store)`,
    );
    out(`  OS cold, SQLite warm    ${osCold.ms.toFixed(2)}ms, read ${mb(osCold.bytes)}`);
    out(
      `  both warm               ${warmMs.toFixed(2)}ms (${Math.min(...warm.map((w) => w.ms)).toFixed(2)} to ${Math.max(...warm.map((w) => w.ms)).toFixed(2)}), read ${mb(warmBytes)}`,
    );
    out(
      `  SQLite cache is worth   ${(bothCold.ms - osCold.ms).toFixed(2)}ms and ${mb(bothCold.bytes - osCold.bytes)} of block reads`,
    );
    out(`  OS cache is worth       ${(osCold.ms - warmMs).toFixed(2)}ms on top of that`);
    out(
      `  restart cost            ${(fresh.openMs + bothCold.ms).toFixed(1)}ms and ${mb(fresh.openBytes + bothCold.bytes)} before the first answer`,
    );
  }

  // CACHE CURVE. The rows above say the private cache is worth 372ms on this
  // store. That is only actionable if the dependency is measured rather than
  // asserted, so this sweeps cache_size and reads the steady-state cost at each
  // size. A flat curve above the working set and a rising one below it is what
  // "the vectors have to be resident" looks like as a number.
  if (process.argv.includes('--cache-curve') && embedding.length > 0) {
    out(`\n# cache_size curve, steady state after 3 warm-up calls, OS cache dropped before each arm`);
    out(`  cacheMB   findSimilar        read`);
    for (const kib of [1024, 2048, 4096, 8192, 16000, 32000]) {
      dropCache();
      const arm = await openRepo();
      arm.db.pragma(`cache_size = -${kib}`);
      for (let i = 0; i < 3; i += 1) await fn0(arm.repo);
      const s2: Sample[] = [];
      for (let i = 0; i < reps; i += 1) s2.push(await timed(() => fn0(arm.repo)));
      (arm.repo as unknown as { close?: () => void }).close?.();
      const ms = mean(s2.map((x) => x.ms));
      const by = mean(s2.map((x) => x.bytes));
      out(`  ${(kib / 1024).toFixed(1).padStart(6)}   ${ms.toFixed(2).padStart(8)}ms   ${mb(by).padStart(8)}`);
    }
  }

  if (!dropWorks) {
    out(`\nNOTE: the page cache could NOT be dropped, so every row labelled cold above`);
    out(`is warm. Re-run as root before reading them as anything.`);
  }
}

void main();
