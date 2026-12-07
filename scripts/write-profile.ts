/* eslint-disable -- S86 dev/analysis tooling, exempt from engine lint */
// S86 write-path stage profiler. Pinpoints the super-linear per-write cost.
// Times three components at two store sizes (default 2000, 8000) on a FILE-backed DB:
//   encode      = BGE embed of the claim (expected: flat, N-independent)
//   findSimilar = per-write semantic dedup scan (sqlite-vec brute-force over all N vectors)
//   insertRest  = fullAdd - encode - findSimilar (insert + audit + triples + facets)
// If findSimilar grows ~linearly with N and dominates, dedup scan is the root cause.
//
// S95 measurement note, learned the hard way. Two arms of a flag A/B must not be
// run back to back against a shared embedding cache. The second arm encodes the
// SAME claim text the first one just encoded, so its `encode` stage reads 0.1ms
// against the first arm's 24.4ms, and `fullAdd` inherits that saving and reports
// it as though the flag caused it. `findSimilar` is unaffected and is the honest
// comparison. For a like-for-like fullAdd, run each arm against a cold cache or
// alternate the order and take both.
// COST: $0 (SPOT_CHECK_RATE=0, FACT_DEDUP=false, no answer LLM, local encode only).
process.env.SPOT_CHECK_RATE = '0';
process.env.FACT_DEDUP = 'false';

async function main() {
  const dotenv = await import('dotenv');
  dotenv.config({ path: '/root/demiurge-dogfood/.env' });
  dotenv.config({ path: '/root/demiurge/.env' });
  process.env.SPOT_CHECK_RATE = '0';
  process.env.FACT_DEDUP = 'false';

  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const emb = await import('../src/embeddings/index.js');
  await emb.initialize(config.modelPath);
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const { createCoreDispatch } = await import('../src/core/dispatch.js');
  const { normalizeSubject } = await import('../src/write/subject-cardinality.js');

  const probeDb = process.env.PROBE_DB || '/tmp/writeprofile.db';
  {
    const fs = await import('node:fs');
    for (const s of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(probeDb + s)) fs.unlinkSync(probeDb + s);
      } catch {}
    }
  }
  console.log('PROFILE DB:', probeDb);

  const repo = new SqliteMemoryRepository({ ...config, dbPath: probeDb });
  await repo.initialize();
  const dispatch: any = createCoreDispatch(repo, config);
  const userId = 'wp';
  const TARGET = parseInt(process.env.PROBE_TARGET || '8000', 10);
  const CPS = (process.env.PROBE_CHECKPOINTS || '2000,8000')
    .split(',')
    .map((x) => parseInt(x, 10))
    .filter((c) => c <= TARGET);
  const domains = ['cooking', 'sports', 'finance', 'travel', 'medicine', 'music', 'gardening', 'automotive'];

  function claimFor(i: number): { claim: string; subject: string } {
    // Modulo over a literal array is provably in range.
    const d = domains[i % domains.length]!;
    const v = (i * 31) % 999983;
    return {
      claim:
        'In ' +
        d +
        ' record ' +
        i +
        ' the value ' +
        v +
        ' was logged at site ' +
        ((i * 7) % 1000) +
        ' for case ' +
        v +
        '-' +
        i +
        '.',
      subject: d,
    };
  }

  async function addOne(i: number) {
    const f = claimFor(i);
    try {
      await dispatch.addMemory({
        claim: f.claim,
        subject: f.subject,
        source: 'user',
        confidence: 0.9,
        user_id: userId,
      });
    } catch {}
  }

  // S95: the stage timer has to time the scan the WRITE PATH runs, not a
  // different one that happens to share a name. dedup.ts branches on
  // DEMIURGE_DEDUP_SUBJECT_SCAN and calls findSimilarBySubject when a subject is
  // known, so a probe hardcoded to findSimilar reports the global scan under
  // both arms and makes a partitioned lookup look like it changed nothing.
  // Mirrors the dedup branch exactly, and prints which path it timed, because a
  // measurement that does not say what it measured is how two arms get compared
  // under one label.
  const subjectScoped = (process.env.DEMIURGE_DEDUP_SUBJECT_SCAN ?? '').toLowerCase() === 'true';
  const scanLabel = subjectScoped ? 'findSimilarBySubject (partitioned)' : 'findSimilar (global)';
  console.log('SCAN PATH: ' + scanLabel);

  async function sample(stored: number): Promise<number> {
    const N = 30;
    let tEnc = 0,
      tSim = 0,
      tAdd = 0;
    for (let k = 0; k < N; k++) {
      const i = stored + k;
      const f = claimFor(i);
      const s1 = performance.now();
      const e = await emb.encode(f.claim);
      tEnc += performance.now() - s1;
      const s2 = performance.now();
      if (subjectScoped) {
        await repo.findSimilarBySubject(e, 0.95, userId, normalizeSubject(f.subject));
      } else {
        await repo.findSimilar(e, 0.95, userId);
      }
      tSim += performance.now() - s2;
      const s3 = performance.now();
      await dispatch.addMemory({
        claim: f.claim,
        subject: f.subject,
        source: 'user',
        confidence: 0.9,
        user_id: userId,
      });
      tAdd += performance.now() - s3;
    }
    const enc = tEnc / N,
      sim = tSim / N,
      add = tAdd / N,
      // S95: `rest` used to be (tAdd - tEnc - tSim)/N, which is not a
      // decomposition. encode and findSimilar are timed as SEPARATE calls here,
      // not as sub-steps of addMemory, so subtracting them from the add is
      // subtracting work the add never did. It printed insertRest=-17.0ms and
      // -6.2ms in the S95 A/B, and a negative duration is the measurement
      // telling you the arithmetic is wrong. addMemory does its own encode and
      // its own dedup scan internally, so the honest residual is the add minus
      // one internal scan's worth, and even that is an estimate: it is reported
      // as such rather than as a stage.
      rest = (tAdd - tSim) / N;
    console.log(
      'PROFILE stored~' +
        stored +
        ': encode=' +
        enc.toFixed(1) +
        'ms findSimilar=' +
        sim.toFixed(1) +
        'ms addMinusScan~' +
        rest.toFixed(1) +
        'ms fullAdd=' +
        add.toFixed(1) +
        'ms (n=' +
        N +
        ', scan=' +
        (subjectScoped ? 'partitioned' : 'global') +
        ')',
    );
    return N;
  }

  let count = 0;
  for (const cp of CPS) {
    while (count < cp) {
      await addOne(count);
      count++;
      if (count % 2000 === 0) console.log('  build ' + count);
    }
    count += await sample(count);
  }
  console.log('DONE stored~' + count);
}
main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('PROBE_ERR', e && e.stack ? e.stack : e);
    process.exit(1);
  });
