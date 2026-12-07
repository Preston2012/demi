/**
 * S95, audit HR-17: has int8 VECTOR STORAGE ever been evaluated? It has not.
 *
 * The S43c kill record justified dropping int8 with "fp32/int8 cosine 0.93 is
 * below the 0.95 dedup floor". Audit finding D32 struck that clause: the 0.95
 * gate is compared against `1 - L2`, so the real floor was 0.99875, and
 * sqlite-vec's own round trip measures ~0.9978 mean cosine on random unit
 * vectors. A 0.93 can only describe the int8 ONNX MODEL's embeddings against
 * fp32's, which is a different question. The model kill stands on its own
 * separate reason (the persistent cache absorbs encode cost); int8 storage was
 * never on trial.
 *
 * This measures it on the real corpus rather than on random vectors, because
 * random unit vectors are nearly orthogonal and quantization error behaves
 * differently on real embeddings that cluster.
 *
 * Reports three things, and the third is the one that decides:
 *   1. round-trip fidelity: mean/min cosine between fp32 and its int8 form
 *   2. latency and size: fp32 vs int8 table, same vectors, same storage
 *   3. RANKING AGREEMENT: top-10 overlap against the fp32 ranking, which is
 *      what retrieval actually consumes. Fidelity near 1.0 can still reorder
 *      neighbours, and the ranking is the product.
 *
 * Usage: DB_PATH=/copy.db npx tsx scripts/vec-int8-storage.ts [--reps 20]
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import Database from 'better-sqlite3-multiple-ciphers';
import * as sqliteVec from 'sqlite-vec';

function value(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1]! : null;
}

function toFloats(b: Buffer): Float32Array {
  return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

async function main(): Promise<void> {
  const reps = Number.parseInt(value(process.argv.slice(2), '--reps') ?? '20', 10);
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const repo = new SqliteMemoryRepository(config);
  await repo.initialize();
  const src = (repo as unknown as { getDb(): Database.Database }).getDb();
  const rows = src.prepare(`SELECT id, embedding FROM memories_vec`).all() as Array<{ id: string; embedding: Buffer }>;
  const dim = config.embeddingDim;

  const db = new Database(':memory:');
  sqliteVec.load(db);
  db.exec(`CREATE VIRTUAL TABLE f32 USING vec0(id TEXT PRIMARY KEY, embedding float[${dim}] distance_metric=cosine)`);
  db.exec(`CREATE VIRTUAL TABLE i8 USING vec0(id TEXT PRIMARY KEY, embedding int8[${dim}] distance_metric=cosine)`);

  const insF = db.prepare(`INSERT INTO f32(id, embedding) VALUES (?, ?)`);
  const insI = db.prepare(`INSERT INTO i8(id, embedding) VALUES (?, vec_quantize_int8(vec_f32(?), 'unit'))`);
  let t0 = performance.now();
  db.transaction(() => {
    for (const r of rows) insF.run(r.id, r.embedding);
  })();
  const buildF = performance.now() - t0;
  t0 = performance.now();
  db.transaction(() => {
    for (const r of rows) insI.run(r.id, r.embedding);
  })();
  const buildI = performance.now() - t0;

  process.stdout.write(
    `# HR-17: int8 vector STORAGE on real vectors\nsource   ${config.dbPath}\nvectors  ${rows.length}  dim ${dim}\n\n` +
      `build    fp32 ${buildF.toFixed(0)}ms   int8 ${buildI.toFixed(0)}ms\n`,
  );

  // 1. round-trip fidelity on REAL vectors.
  //
  // sqlite-vec 0.1.9 has vec_quantize_int8 but NO vec_dequantize_int8, so the
  // stored bytes are read back raw and reconstructed here. 'unit' quantization
  // maps [-1,1] onto the signed byte range, so the inverse is b/127. Doing it in
  // JS also yields the storage ratio as a measurement rather than an assumption:
  // the byte length of each blob is the fact.
  const back = db.prepare(`SELECT embedding AS e FROM i8 WHERE id = ?`);
  let sum = 0;
  let min = 1;
  let checked = 0;
  let bytesI8 = 0;
  let bytesF32 = 0;
  for (let i = 0; i < rows.length; i += Math.max(1, Math.floor(rows.length / 300))) {
    const r = rows[i]!;
    const got = back.get(r.id) as { e: Buffer } | undefined;
    if (!got) continue;
    const raw = new Int8Array(got.e.buffer, got.e.byteOffset, got.e.length);
    const deq = new Float32Array(raw.length);
    for (let j = 0; j < raw.length; j += 1) deq[j] = raw[j]! / 127;
    const c = cosine(toFloats(r.embedding), deq);
    sum += c;
    min = Math.min(min, c);
    checked += 1;
    bytesI8 += got.e.length;
    bytesF32 += r.embedding.length;
  }
  process.stdout.write(
    `storage  fp32 ${(bytesF32 / checked).toFixed(0)}B/vector   int8 ${(bytesI8 / checked).toFixed(0)}B/vector   ` +
      `${(bytesF32 / Math.max(bytesI8, 1)).toFixed(2)}x smaller\n`,
  );
  process.stdout.write(`fidelity mean cosine ${(sum / checked).toFixed(5)}  worst ${min.toFixed(5)}  (n=${checked})\n`);

  // 2. latency, same storage for both
  const queries = rows.filter((_r, i) => i % Math.max(1, Math.floor(rows.length / reps)) === 0).slice(0, reps);
  const qF = db.prepare(`SELECT id FROM f32 WHERE embedding MATCH ? ORDER BY distance LIMIT 10`);
  const qI = db.prepare(
    `SELECT id FROM i8 WHERE embedding MATCH vec_quantize_int8(vec_f32(?), 'unit') ORDER BY distance LIMIT 10`,
  );
  qF.all(queries[0]!.embedding);
  t0 = performance.now();
  for (const q of queries) qF.all(q.embedding);
  const latF = (performance.now() - t0) / queries.length;
  qI.all(queries[0]!.embedding);
  t0 = performance.now();
  for (const q of queries) qI.all(q.embedding);
  const latI = (performance.now() - t0) / queries.length;
  process.stdout.write(
    `latency  fp32 ${latF.toFixed(2)}ms   int8 ${latI.toFixed(2)}ms   ${(latF / latI).toFixed(2)}x\n`,
  );

  // 3. ranking agreement, the number that decides
  let overlap = 0;
  let top1 = 0;
  for (const q of queries) {
    const a = (qF.all(q.embedding) as Array<{ id: string }>).map((r) => r.id);
    const b = (qI.all(q.embedding) as Array<{ id: string }>).map((r) => r.id);
    const setB = new Set(b);
    overlap += a.filter((id) => setB.has(id)).length / Math.max(a.length, 1);
    if (a[0] && a[0] === b[0]) top1 += 1;
  }
  process.stdout.write(
    `ranking  top-10 overlap ${((100 * overlap) / queries.length).toFixed(1)}pct   ` +
      `top-1 identical ${((100 * top1) / queries.length).toFixed(1)}pct  (n=${queries.length})\n\n` +
      `Fidelity near 1.0 does not imply the ranking survives. The ranking is what\n` +
      `retrieval consumes, so overlap is the number that decides, not cosine.\n`,
  );
}

void main();
