#!/usr/bin/env tsx
/* eslint-disable -- S86 dev/analysis tooling, exempt from engine lint */
/**
 * LOCOMO FAILURE-STAGE DECOMPOSITION (S80) -- sibling of decompose-lme.ts.
 *
 * Same question as LME: of the wrong answers, how many are EXTRACTION (gold
 * fact never became a findable fact), RETRIEVAL (in DB, not in top-K), or
 * ANSWER (in top-K, model still wrong). LOCOMO is structurally simpler than
 * LME: each conversation seeds once and carries many QAs over the SAME fact
 * set, and gold evidence is turn-level (dia_ids that facts do not carry), so
 * there is NO session-coverage path -- everything goes through the validated
 * semantic matcher + retrieval-rank.
 *
 * Production fidelity: seeds via the EXACT production seeder
 * (seedConversationViaIngest) and retrieves via dispatch.search at maxRules,
 * userId=locomo-conv-{ci}, nowIso=max session date. No answer/judge LLM (free).
 *
 * Matcher (identical to decompose-lme.ts v2.1): evidence = `${q} ${a}`, encode
 * once, repo.searchVector over stored vectors. searchVector returns
 * vectorScore = 1 - L2distance; embeddings are unit-normalized so recover true
 * cosine via cos = 1 - (1 - vectorScore)^2 / 2. T* = 12th pctile of RIGHT
 * best-match cosines (self-tuning to the inference-vs-real boundary).
 *
 * Primary output for the MR25 question (brain #3359): the retrieval-rank
 * distribution. If LOCOMO gold facts sit in the rank 25-64 band (unlike LME,
 * which is top-25-only), that explains why MR40 was -3.0 cross-bench.
 *
 * Run (CAX21, NODE_ENV=development):
 *   node_modules/.bin/tsx scripts/decompose-locomo.ts \
 *     --overlay benchmark-results/<locomo-mini-run>.json --max-rules 65 \
 *     --out ./out/decomp-locomo.json
 */

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseLocomoTimestampIso as parseLocomoTs } from '../src/benchmark/locomo-official-seeder.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function norm(s: string): string {
  return String(s || '').toLowerCase();
}
function tokens(s: string): string[] {
  return norm(s)
    .replace(/[^a-z0-9%$.\s-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[.\-]+|[.\-]+$/g, ''))
    .filter(Boolean);
}

type Rec = {
  ci: number;
  qi: number;
  category: number;
  question: string;
  answer: string;
  factsStored: number;
  maxCosDB: number;
  bestRetrievedCos: number;
  retrievedRankByCos: number;
  correct: boolean | null;
  bestDbFact: string | null;
  top5: string[];
  bucket?: 'EXTRACTION' | 'RETRIEVAL' | 'ANSWER';
};

const CAT_NAME: Record<number, string> = {
  1: 'cat1-multi-hop',
  2: 'cat2-temporal',
  3: 'cat3-open-domain',
  4: 'cat4-single-hop',
  5: 'cat5-adversarial',
};

async function main() {
  const args = process.argv.slice(2);
  const get = (f: string, d?: string) => {
    const i = args.indexOf(f);
    return i !== -1 ? args[i + 1] : d;
  };
  const maxRules = parseInt(get('--max-rules', '65')!, 10);
  const overlayPath = get('--overlay');
  const outPath = get('--out', './out/decomp-locomo.json')!;
  if (!overlayPath) {
    console.error('FATAL: --overlay <locomo result json> is required (drives the question set + correctness)');
    process.exit(1);
  }

  process.env.DEMIURGE_API_KEY = process.env.DEMIURGE_API_KEY || 'benchmark-' + 'a'.repeat(24);
  process.env.DB_PATH = ':memory:';
  process.env.LOG_LEVEL = 'error';

  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const emb = await import('../src/embeddings/index.js');
  await emb.initialize(config.modelPath);
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const { createCoreDispatch } = await import('../src/core/dispatch.js');
  const { seedConversationViaIngest } = await import('../src/benchmark/locomo-official-seeder.js');

  const datasetPath = resolve(__dirname, '../fixtures/benchmark/locomo-official/locomo10.json');
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf-8'));

  const ov = JSON.parse(readFileSync(resolve(__dirname, '..', overlayPath.replace(/^.*\/demiurge\//, '')), 'utf-8'));
  const scored = (ov.results || []).filter(
    (r: any) =>
      r.category !== 5 && r.expected_answer !== '(adversarial - excluded)' && r.predicted_answer !== '(skipped)',
  );
  console.error(`Overlay: ${scored.length} scored questions across conversations (maxRules=${maxRules})`);

  // group questions by conversation_index
  const byConv = new Map<number, any[]>();
  for (const r of scored) {
    if (!byConv.has(r.conversation_index)) byConv.set(r.conversation_index, []);
    byConv.get(r.conversation_index)!.push(r);
  }

  const toCos = (vs: number) => (vs <= -1 ? -1 : 1 - Math.pow(1 - vs, 2) / 2);
  const recs: Rec[] = [];
  const convFacts: Record<number, number> = {};
  let convDone = 0;

  for (const [ci, entries] of [...byConv.entries()].sort((a, b) => a[0] - b[0])) {
    const repo = new SqliteMemoryRepository({ ...config, dbPath: ':memory:' });
    await repo.initialize();
    await repo.setMetadata('last_activity', new Date().toISOString());
    const dispatch = createCoreDispatch(repo, config);
    const userId = `locomo-conv-${ci}`;
    const rawConv = (dataset[ci] as any).conversation;

    // SEED via the production seeder (identical to the bench)
    await seedConversationViaIngest(dispatch, rawConv, ci);

    // convNowIso = latest session date
    const sessionTimes: number[] = [];
    for (const key of Object.keys(rawConv)) {
      if (!key.endsWith('_date_time')) continue;
      const iso = parseLocomoTs(typeof rawConv[key] === 'string' ? rawConv[key] : undefined);
      if (iso) sessionTimes.push(new Date(iso).getTime());
    }
    const convNowIso = sessionTimes.length ? new Date(Math.max(...sessionTimes)).toISOString() : undefined;

    // full fact set for this conversation
    const claims: { claim: string; toks: string[] }[] = [];
    for await (const rec of repo.exportAll(userId)) claims.push({ claim: rec.claim, toks: tokens(rec.claim) });
    const factsStored = claims.length;
    convFacts[ci] = factsStored;

    for (const ent of entries) {
      const question = ent.question;
      const answer = String(ent.expected_answer ?? '');
      const sr = await dispatch.search(question, maxRules, undefined, userId, convNowIso);
      const retrieved: string[] = (sr.payload?.memories || []).map((m: any) => m.claim);
      const top5 = retrieved.slice(0, 5);

      const evEmb = await emb.encode(`${question} ${answer}`.slice(0, 1000));
      const dbCands = await repo.searchVector(evEmb, Math.max(factsStored, 1), userId);
      const claimCos = new Map<string, number>();
      let maxCosDB = -1;
      let bestDbFact: string | null = null;
      for (const c of dbCands as any[]) {
        const cl = c.record?.claim ?? '';
        const v = typeof c.vectorScore === 'number' ? toCos(c.vectorScore) : -1;
        if (!claimCos.has(cl) || v > (claimCos.get(cl) as number)) claimCos.set(cl, v);
        if (v > maxCosDB) {
          maxCosDB = v;
          bestDbFact = cl;
        }
      }
      const retrievedCos = retrieved.map((cl) => (claimCos.has(cl) ? (claimCos.get(cl) as number) : -1));
      let bestRetrievedCos = -1;
      let retrievedRankByCos = -1;
      for (let i = 0; i < retrievedCos.length; i++) {
        if (retrievedCos[i]! > bestRetrievedCos) {
          bestRetrievedCos = retrievedCos[i]!;
          retrievedRankByCos = i;
        }
      }

      recs.push({
        ci,
        qi: ent.question_index,
        category: ent.category,
        question,
        answer,
        factsStored,
        maxCosDB,
        bestRetrievedCos,
        retrievedRankByCos,
        correct: typeof ent.llm_judge_correct === 'boolean' ? ent.llm_judge_correct : null,
        bestDbFact,
        top5,
      });
    }
    await repo.close();
    convDone++;
    console.error(`  conv ${ci}: ${factsStored} facts, ${entries.length} questions  (${convDone}/${byConv.size})`);
  }

  // ---------- bucketing (pure semantic, no coverage path) ----------
  const bucketAt = (r: Rec, T: number): 'EXTRACTION' | 'RETRIEVAL' | 'ANSWER' => {
    if (r.maxCosDB < T) return 'EXTRACTION';
    if (r.bestRetrievedCos < T) return 'RETRIEVAL';
    return 'ANSWER';
  };
  type MissBucket = 'EXTRACTION' | 'RETRIEVAL' | 'ANSWER';
  const distAt = (rows: Rec[], T: number) => {
    // S95: the three keys are fixed, so they belong in the type. As
    // Record<string, number> every read came back number|undefined under
    // noUncheckedIndexedAccess, which is why a dozen call sites downstream
    // needed assertions. Naming the keys removes the need for all of them.
    const c: Record<MissBucket, number> = { EXTRACTION: 0, RETRIEVAL: 0, ANSWER: 0 };
    for (const r of rows) c[bucketAt(r, T)]!++;
    return c;
  };

  const wrong = recs.filter((r) => r.correct === false);
  const right = recs.filter((r) => r.correct === true);
  const fmt = (n: number, d = 1) => (isFinite(n) ? n.toFixed(d) : 'n/a');
  const pct = (a: number, b: number) => (b ? fmt((100 * a) / b) : 'n/a');

  console.log('\n================ LOCOMO FAILURE DECOMPOSITION (semantic) ================');
  console.log(`maxRules=${maxRules}  questions=${recs.length}  right=${right.length}  wrong=${wrong.length}`);

  console.log('\n--- THRESHOLD SWEEP (cosine; RIGHT-EXT is the floor, WRONG-EXT minus floor is the signal) ---');
  console.log('   T      RIGHT(E/R/A  %E)        WRONG(E/R/A  %E)    WRONG-EXT minus RIGHT-EXT');
  const Ts: number[] = [];
  for (let t = 0.45; t <= 0.801; t += 0.025) Ts.push(Math.round(t * 1000) / 1000);
  for (const T of Ts) {
    const dr = distAt(right, T);
    const dw = distAt(wrong, T);
    const rExt = right.length ? (100 * dr.EXTRACTION) / right.length : 0;
    const wExt = wrong.length ? (100 * dw.EXTRACTION) / wrong.length : 0;
    console.log(
      `  ${T.toFixed(3)}  ${String(dr.EXTRACTION).padStart(3)}/${String(dr.RETRIEVAL).padStart(2)}/${String(dr.ANSWER).padStart(3)}  ${pct(dr.EXTRACTION, right.length).padStart(5)}%      ${String(dw.EXTRACTION).padStart(3)}/${String(dw.RETRIEVAL).padStart(2)}/${String(dw.ANSWER).padStart(3)}  ${pct(dw.EXTRACTION, wrong.length).padStart(5)}%      ${(wExt - rExt >= 0 ? '+' : '') + (wExt - rExt).toFixed(1)}pp`,
    );
  }
  const rightCos = right
    .filter((r) => isFinite(r.maxCosDB))
    .map((r) => r.maxCosDB)
    .sort((a, b) => a - b);
  const percentile = (arr: number[], p: number) =>
    // S95: the index is clamped to both ends already, so it is provably in
    // range whenever the array is non-empty. The assertion states that, rather
    // than letting the return type leak `undefined` into every caller that does
    // arithmetic on it and quietly become NaN.
    arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.floor((p / 100) * arr.length)))]! : 0.6;
  let Tstar = Math.round(percentile(rightCos, 12) * 1000) / 1000;
  Tstar = Math.min(0.8, Math.max(0.45, Tstar));
  console.log(`\n*** CHOSEN T* = ${Tstar.toFixed(3)} (12th pctile of ${rightCos.length} RIGHT best-match cosines) ***`);
  if (rightCos.length)
    console.log(
      `    RIGHT cos quartiles: min=${fmt(rightCos[0]!, 3)} p25=${fmt(percentile(rightCos, 25), 3)} med=${fmt(percentile(rightCos, 50), 3)} p75=${fmt(percentile(rightCos, 75), 3)} max=${fmt(rightCos[rightCos.length - 1]!, 3)}`,
    );

  for (const r of recs) r.bucket = bucketAt(r, Tstar);
  writeFileSync(outPath, JSON.stringify({ Tstar, maxRules, recs }, null, 2));

  const dW = distAt(wrong, Tstar);
  const dR = distAt(right, Tstar);
  console.log('\n--- STAGE BUCKETS @ T* (WRONG) ---');
  for (const k of ['EXTRACTION', 'RETRIEVAL', 'ANSWER'] as MissBucket[])
    console.log(`  ${k.padEnd(11)} ${String(dW[k]).padStart(3)}  (${pct(dW[k], wrong.length)}%)`);
  console.log('\n--- STAGE BUCKETS @ T* (RIGHT = false-negative floor) ---');
  for (const k of ['EXTRACTION', 'RETRIEVAL', 'ANSWER'] as MissBucket[])
    console.log(`  ${k.padEnd(11)} ${String(dR[k]).padStart(3)}  (${pct(dR[k], right.length)}%)`);
  const floorExt = right.length ? dR.EXTRACTION / right.length : 0;
  console.log('\n--- WRONG buckets @ T*, floor-adjusted ---');
  console.log(
    `  EXTRACTION raw ${pct(dW.EXTRACTION, wrong.length)}%  ->  floor-adjusted ~${fmt(100 * Math.max(0, dW.EXTRACTION / Math.max(wrong.length, 1) - floorExt))}%`,
  );
  console.log(`  RETRIEVAL  ${pct(dW.RETRIEVAL, wrong.length)}%   ANSWER ${pct(dW.ANSWER, wrong.length)}%`);

  console.log('\n--- WRONG buckets by category @ T* ---');
  const byCat: Record<number, Rec[]> = {};
  for (const r of wrong) (byCat[r.category] ||= []).push(r);
  for (const cat of Object.keys(byCat).map(Number).sort()) {
    const rows = byCat[cat]!;
    const d = distAt(rows, Tstar);
    console.log(
      `  ${(CAT_NAME[cat] || 'cat' + cat).padEnd(20)} n=${String(rows.length).padStart(3)}  E=${d.EXTRACTION} R=${d.RETRIEVAL} A=${d.ANSWER}`,
    );
  }

  // ---------- THE MR25 QUESTION: retrieval-rank distribution ----------
  console.log('\n--- RETRIEVAL RANK of the answer-similar fact (the MR25 / #3359 question) ---');
  const rankBand = (rows: Rec[], label: string) => {
    const inTop = rows.filter((r) => r.bestRetrievedCos >= Tstar);
    const b0 = inTop.filter((r) => r.retrievedRankByCos >= 0 && r.retrievedRankByCos < 25).length;
    const b25 = inTop.filter((r) => r.retrievedRankByCos >= 25 && r.retrievedRankByCos < 65).length;
    const inDbNotRet = rows.filter((r) => r.maxCosDB >= Tstar && r.bestRetrievedCos < Tstar).length;
    console.log(
      `  ${label}: retrieved-above-T=${inTop.length}  [rank 0-24=${b0}  rank 25-64=${b25}]   in-DB-not-in-top${maxRules}=${inDbNotRet}`,
    );
    return { b0, b25, inDbNotRet };
  };
  rankBand(right, 'RIGHT');
  rankBand(wrong, 'WRONG');
  const allInTop = recs.filter((r) => r.bestRetrievedCos >= Tstar);
  const all25_64 = allInTop.filter((r) => r.retrievedRankByCos >= 25 && r.retrievedRankByCos < 65).length;
  console.log(
    `  ALL questions in rank 25-64 band: ${all25_64} of ${allInTop.length} retrieved-above-T  (${pct(all25_64, allInTop.length)}%)`,
  );
  console.log(`  >>> if this is materially >0, LOCOMO uses the 25-64 band and MR25<MR65 (unlike LME). <<<`);

  console.log('\n--- facts per conversation ---');
  const fvals = Object.values(convFacts);
  console.log(
    `  ${Object.entries(convFacts)
      .map(([k, v]) => `c${k}=${v}`)
      .join('  ')}`,
  );
  console.log(`  mean=${fmt(fvals.reduce((a, b) => a + b, 0) / Math.max(fvals.length, 1))}`);

  // ---------- SPOTCHECK ----------
  console.log('\n================ SPOTCHECK @ T* ================');
  const printOne = (r: Rec) => {
    console.log(
      `\n[${r.bucket}] (${CAT_NAME[r.category] || 'cat' + r.category}) ci=${r.ci} qi=${r.qi} correct=${r.correct}`,
    );
    console.log(`  Q: ${r.question.slice(0, 130)}`);
    console.log(`  GOLD: ${r.answer.slice(0, 120)}`);
    console.log(
      `  factsStored=${r.factsStored} maxCosDB=${fmt(r.maxCosDB, 3)} bestRetrievedCos=${fmt(r.bestRetrievedCos, 3)} rankByCos=${r.retrievedRankByCos}`,
    );
    if (r.bestDbFact) console.log(`  BEST DB FACT: ${r.bestDbFact.slice(0, 130)}`);
    console.log(`  TOP5:`);
    r.top5.forEach((c, i) => console.log(`    ${i}. ${c.slice(0, 110)}`));
  };
  for (const b of ['EXTRACTION', 'RETRIEVAL', 'ANSWER'] as const) {
    const pool = wrong.filter((r) => r.bucket === b);
    console.log(`\n##### WRONG / ${b} (${pool.length}) -- up to 4 #####`);
    pool.slice(0, 4).forEach(printOne);
  }
  const rightExt = right.filter((r) => r.bucket === 'EXTRACTION');
  console.log(`\n##### RIGHT / EXTRACTION = floor (${rightExt.length}) -- up to 3 #####`);
  rightExt.slice(0, 3).forEach(printOne);

  console.error(`\nWrote ${recs.length} records (T*=${Tstar.toFixed(3)}) to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
