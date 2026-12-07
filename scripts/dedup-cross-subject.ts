/**
 * S95: what does subject-scoped dedup actually lose?
 *
 * DEMIURGE_DEDUP_SUBJECT_SCAN bounds the per-write semantic dedup scan to rows
 * sharing the new memory's canonical_subject. That is what makes the vec0
 * partition key work, and it is the one behaviour change in the deal: a
 * near-duplicate filed under a DIFFERENT canonical subject stops being caught.
 *
 * S86 asserted that near-identical claims share a canonical subject anyway.
 * Nobody measured it. This does, against a real store, with zero API spend.
 *
 * Method. For every memory that has a vector, run the SAME global findSimilar
 * the production write path runs, at the SAME threshold, and drop the row's
 * match with itself. Every surviving hit is a pair the global scan catches.
 * Split those pairs by whether the two rows share a canonical_subject:
 *
 *   same-subject  -> subject-scoped dedup still catches it. No loss.
 *   cross-subject -> subject-scoped dedup MISSES it. This is the cost.
 *
 * Read-only. It opens the store, never writes, and should be pointed at a COPY
 * regardless, because opening a store with newer code runs migrations.
 *
 * Usage:
 *   DB_PATH=/tmp/copy.db npx tsx scripts/dedup-cross-subject.ts [--limit N] [--threshold T]
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

function value(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1]! : null;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const limit = Number.parseInt(value(argv, '--limit') ?? '0', 10);
  // --sample takes a deterministic RANDOM subset. --limit takes the first N,
  // which on this store is insertion order, so it would measure whichever
  // subjects happened to be written first rather than the corpus.
  const sample = Number.parseInt(value(argv, '--sample') ?? '0', 10);
  const seed = Number.parseInt(value(argv, '--seed') ?? '42', 10);

  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const threshold = Number.parseFloat(value(argv, '--threshold') ?? String(config.dedupSimilarityThreshold));
  if (!Number.isFinite(threshold)) {
    process.stderr.write('error: --threshold must be a number\n');
    process.exit(2);
    return;
  }

  const emb = await import('../src/embeddings/index.js');
  await emb.initialize(config.modelPath);
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const repo = new SqliteMemoryRepository(config);
  await repo.initialize();

  // Read the rows straight out of the store rather than through a paged API, so
  // the population is every current, trusted, non-deleted memory that has a
  // vector: exactly the set the dedup scan can return.
  const db = (repo as unknown as { getDb(): import('better-sqlite3-multiple-ciphers').Database }).getDb();
  const rows = db
    .prepare(
      `SELECT m.id AS id, m.user_id AS userId, m.canonical_subject AS subj, m.claim AS claim, v.embedding AS embedding
       FROM memories m
       JOIN memories_vec v ON v.id = m.id
       WHERE m.deleted_at IS NULL
         AND m.trust_class != 'rejected'
         AND m.review_status != 'rejected'
         AND m.invalid_at IS NULL`,
    )
    .all() as Array<{ id: string; userId: string; subj: string | null; claim: string; embedding: Buffer }>;

  let population = rows;
  let how = 'full census';
  if (sample > 0 && sample < rows.length) {
    // Mulberry32: deterministic, so a rerun at the same seed picks the same
    // rows and two measurements can be compared.
    let x = seed >>> 0;
    const rand = (): number => {
      x = (x + 0x6d2b79f5) >>> 0;
      let t = Math.imul(x ^ (x >>> 15), 1 | x);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const shuffled = [...rows];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
    }
    population = shuffled.slice(0, sample);
    how = `random sample of ${sample}, seed ${seed}`;
  } else if (limit > 0) {
    population = rows.slice(0, limit);
    how = `first ${limit} by insertion order, NOT representative`;
  }
  process.stdout.write(
    `# dedup cross-subject audit\nstore       ${config.dbPath}\nthreshold   ${threshold}\n` +
      `population  ${population.length} vectored current memories (of ${rows.length}), ${how}\n` +
      `subjects    ${new Set(rows.map((r) => r.subj ?? '(null)')).size} distinct canonical subjects\n` +
      `nullSubject ${rows.filter((r) => r.subj === null).length} rows (these fall back to the GLOBAL scan, no loss)\n\n`,
  );

  let withAnyMatch = 0;
  let sameOnly = 0;
  let crossAny = 0;
  const crossExamples: string[] = [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const startedAt = Date.now();

  for (let i = 0; i < population.length; i += 1) {
    const r = population[i]!;
    const embedding = Array.from(new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.length / 4));
    const hits = (await repo.findSimilar(embedding, threshold, r.userId)).filter((c) => c.id !== r.id);
    if (hits.length === 0) continue;
    withAnyMatch += 1;
    // A NULL subject on either side is not a cross-subject LOSS: the dedup
    // caller falls back to the global scan when it has no subject.
    const cross = hits.filter((h) => {
      const other = byId.get(h.id);
      if (!other) return false;
      if (r.subj === null || other.subj === null) return false;
      return other.subj !== r.subj;
    });
    if (cross.length === 0) sameOnly += 1;
    else {
      crossAny += 1;
      if (crossExamples.length < 8) {
        const o = byId.get(cross[0]!.id)!;
        crossExamples.push(
          `  [${r.subj}] ${r.claim.slice(0, 58)}\n    vs [${o.subj}] ${o.claim.slice(0, 58)}  score=${cross[0]!.vectorScore.toFixed(4)}`,
        );
      }
    }
    // Every 100, not every 500: at roughly 0.6s a row on an encrypted store a
    // 500-row gap is five silent minutes, which reads as a hang.
    if ((i + 1) % 100 === 0) {
      const rate = (Date.now() - startedAt) / (i + 1);
      process.stdout.write(
        `  scanned ${i + 1}/${population.length}  ${(rate / 1000).toFixed(2)}s/row  ` +
          `eta ${(((population.length - i - 1) * rate) / 60000).toFixed(1)}min\n`,
      );
    }
  }

  const pct = (n: number): string => ((100 * n) / Math.max(population.length, 1)).toFixed(2);
  process.stdout.write(
    `\nrows with at least one near-duplicate at or above ${threshold}: ${withAnyMatch} (${pct(withAnyMatch)}pct)\n` +
      `  all matches SAME subject  (subject-scoped still catches): ${sameOnly}\n` +
      `  at least one CROSS subject (subject-scoped would MISS):   ${crossAny} (${pct(crossAny)}pct of population)\n`,
  );
  if (crossExamples.length > 0) {
    process.stdout.write('\ncross-subject pairs, read them, they are the cost:\n');
    for (const e of crossExamples) process.stdout.write(`${e}\n`);
  } else {
    process.stdout.write('\nNo cross-subject near-duplicate found in this population.\n');
  }
  process.stdout.write('\nOne store, one threshold. This bounds the loss on THIS corpus and is not a general claim.\n');
}

void main();
