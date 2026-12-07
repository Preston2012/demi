#!/usr/bin/env tsx
/* eslint-disable -- S86 dev/analysis tooling, exempt from engine lint */
/**
 * LME FAILURE-STAGE DECOMPOSITION INSTRUMENT (S80, v2 semantic)
 *
 * v1 used literal token matching to ask "is the gold answer's supporting fact
 * in the DB / in top-K". The RIGHT-answer validation proved that unreliable:
 * literal matching false-negatives on tokenization (45-minute != 45), synonym
 * (triple vs three times), and world-knowledge inference (Target from Cartwheel),
 * inflating the EXTRACTION bucket. v2 matches in the engine's OWN BGE embedding
 * space via repo.searchVector over the stored vectors, so "supporting fact
 * present" is measured the way retrieval actually sees similarity.
 *
 * Per question (NO answer LLM):
 *   - seed via dispatch.ingest (cached extraction), enumerate full DB.
 *   - retrieve via dispatch.search at maxRules (production-identical).
 *   - evidence = `${question} ${answer}`; encode once.
 *   - dbCands = repo.searchVector(evidenceEmb, allFacts, userId)  // extraction view
 *       maxCosDB        = best cosine over ALL stored facts (is it extracted?)
 *       retrievedCos[i] = cosine of the i-th production-retrieved claim to evidence
 *       bestRetrievedCos= best cosine among the top-K retrieved (is it retrieved?)
 *
 * Bucketing is done in the REPORT at a threshold T, so T is calibrated post-hoc:
 *   non-aggregation:  !inDB(maxCosDB>=T) -> EXTRACTION
 *                     inDB & !retrieved(bestRetrievedCos>=T) -> RETRIEVAL (deep miss >K)
 *                     else -> ANSWER (reachable in top-K, model still wrong)
 *   aggregation (nGold>1): gold-session date coverage (covDB<1 EXTRACTION;
 *                     covTop<1 RETRIEVAL; else ANSWER) -- the count lives in no
 *                     single fact, so completeness is the right signal.
 *
 * CALIBRATION: for a RIGHT answer the supporting fact was reachable, so it must
 * land in ANSWER. The T sweep prints RIGHT vs WRONG distributions; T* is chosen
 * where RIGHT answers are mostly ANSWER. Whatever RIGHT-EXTRACTION remains at T*
 * is the instrument's irreducible false-negative floor (inference/paraphrase the
 * embedding cannot bridge); the WRONG-EXTRACTION rate is reported floor-adjusted.
 *
 * Cross-check (from brain #3359): MR25 ~= MR65 on LME, so the rank 25-64 recovery
 * band must come back ~empty. If it does not, the instrument is misreading.
 *
 * Run (CAX21, NODE_ENV=development):
 *   node_modules/.bin/tsx scripts/decompose-lme.ts --limit 100 --max-rules 65 \
 *     --overlay benchmark-results/<lme-mr65-run>.json --out ./out/decomp-lme.json
 */

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------- text helpers (noise metrics + literal cross-check only) ----------
const STOP = new Set(
  'a an the of to in on at for from with by and or but is are was were be been being do did does have has had i you he she it we they my your his her our their this that these those what which who whom how many much when where why not no yes as if then than over about into out up down off so just only also more most some any all each both few other such own same too very can will would should could may might must shall there here'.split(
    /\s+/,
  ),
);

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

// ---------- LME date parsing (mirror launcher parseLmeDate) ----------
function parseLmeDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const m = raw.match(/(\d{4})\/(\d{2})\/(\d{2})/);
  if (!m) return undefined;
  const time = raw.match(/(\d{2}):(\d{2})/);
  const hh = time ? time[1] : '00';
  const mm = time ? time[2] : '00';
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${hh}:${mm}:00Z`).toISOString();
}
function dayKey(iso: string | undefined | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

// A true aggregation needs synthesis across MULTIPLE gold sessions (the count is
// in no single fact). A single-gold "how many X do I have" is a factoid lookup.
function isAggregation(nGold: number): boolean {
  return nGold > 1;
}

type Rec = {
  qid: string;
  qtype: string;
  question: string;
  answer: string;
  nGold: number;
  aggregation: boolean;
  factsWritten: number;
  factsStored: number;
  // semantic signals (engine BGE space, raw so threshold is sweepable post-hoc)
  maxCosDB: number; // best cosine of evidence vs ANY stored fact
  bestRetrievedCos: number; // best cosine among the top-K production-retrieved claims
  retrievedRankByCos: number; // index of the most-evidence-similar retrieved claim (0-based), -1 if none retrieved
  // coverage (aggregation path)
  covDB: number;
  covTop: number;
  correct: boolean | null;
  // noise
  redundantFrac: number;
  specificFrac: number;
  avgClaimToks: number;
  // spotcheck
  bestDbFact: string | null;
  goldDays: string[];
  coveredDaysDB: string[];
  top5: string[];
  // bucket assigned in report at chosen T
  bucket?: 'EXTRACTION' | 'RETRIEVAL' | 'ANSWER';
};

async function main() {
  const args = process.argv.slice(2);
  const get = (f: string, d?: string) => {
    const i = args.indexOf(f);
    return i !== -1 ? args[i + 1] : d;
  };
  const limit = parseInt(get('--limit', '100')!, 10);
  const maxRules = parseInt(get('--max-rules', '65')!, 10);
  const overlayPath = get('--overlay');
  const outPath = get('--out', './out/decomp-lme.json')!;

  process.env.DEMIURGE_API_KEY = process.env.DEMIURGE_API_KEY || 'benchmark-' + 'a'.repeat(24);
  process.env.DB_PATH = ':memory:';
  process.env.LOG_LEVEL = 'error';

  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const emb = await import('../src/embeddings/index.js');
  await emb.initialize(config.modelPath);

  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const { createCoreDispatch } = await import('../src/core/dispatch.js');

  const datasetPath = resolve(__dirname, '../fixtures/benchmark/longmemeval/longmemeval_s_cleaned.json');
  const idxPath = resolve(__dirname, '../fixtures/benchmark/longmemeval/longmemeval-mini-indices.json');
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf-8'));
  const miniIdx: number[] = JSON.parse(readFileSync(idxPath, 'utf-8'));
  const entries = miniIdx
    .slice(0, limit)
    .map((i) => dataset[i])
    .filter(Boolean);
  console.error(`Loaded ${entries.length} LME mini questions (maxRules=${maxRules})`);

  const correctById: Record<string, boolean> = {};
  if (overlayPath) {
    const ov = JSON.parse(readFileSync(resolve(__dirname, '..', overlayPath.replace(/^.*\/demiurge\//, '')), 'utf-8'));
    for (const r of ov.results || []) correctById[r.question_id] = !!r.correct;
    console.error(`Overlay: ${Object.keys(correctById).length} correctness labels`);
  }

  const recs: Rec[] = [];

  for (let qi = 0; qi < entries.length; qi++) {
    const e = entries[qi];
    const qid = e.question_id;
    const qtype = e.question_type;
    const question = e.question;
    const answer = Array.isArray(e.answer) ? e.answer.join('; ') : String(e.answer ?? '');
    const goldIds: string[] = e.answer_session_ids || [];
    const hsIds: string[] = e.haystack_session_ids || [];
    const hsDates: string[] = e.haystack_dates || [];
    const sessions: any[] = e.haystack_sessions || [];
    const nGold = goldIds.length;

    // gold-session dates (by matching haystack_session_ids index -> haystack_dates)
    const goldDays: string[] = [];
    for (const gid of goldIds) {
      const k = hsIds.indexOf(gid);
      if (k !== -1) {
        const dk = dayKey(parseLmeDate(hsDates[k]));
        if (dk) goldDays.push(dk);
      }
    }

    const repo = new SqliteMemoryRepository({ ...config, dbPath: ':memory:' });
    await repo.initialize();
    await repo.setMetadata('last_activity', new Date().toISOString());
    const dispatch = createCoreDispatch(repo, config);
    const userId = `lme-q-${qid}`;

    // SEED (mirror launcher exactly)
    let written = 0;
    const sessionDays: (string | null)[] = [];
    for (let si = 0; si < sessions.length; si++) {
      const session = sessions[si];
      const msgs = Array.isArray(session) ? session : session.messages || session.conversation || [];
      const formatted = msgs
        .filter((m: any) => (m.role === 'user' || m.role === 'assistant') && m.content && m.content.length >= 10)
        .map((m: any) => `${m.role}: ${m.content}`)
        .join('\n');
      const dk = dayKey(parseLmeDate(hsDates[si]));
      sessionDays.push(dk);
      if (formatted.length < 50) continue;
      const sessionAsserted = parseLmeDate(hsDates[si]);
      try {
        const r = await dispatch.ingest(formatted, {
          user_id: userId,
          conversation_id: `${userId}-session-${si}`,
          asserted_at: sessionAsserted,
          source: 'imported',
          multiSpeaker: true,
          metadata: { bench: 'lme', question_id: qid, session_index: si },
        });
        written += r.written.filter((w: any) => w.action !== 'rejected').length;
      } catch {
        // continue
      }
    }

    // FULL DB FACTS (extraction output)
    const claims: { claim: string; day: string | null; toks: string[] }[] = [];
    for await (const rec of repo.exportAll(userId)) {
      const day = dayKey((rec as any).validAt ?? (rec as any).validFrom ?? null);
      claims.push({ claim: rec.claim, day, toks: tokens(rec.claim) });
    }
    const factsStored = claims.length;

    // convNowIso = latest session date
    const allDates = hsDates.map((d) => parseLmeDate(d)).filter(Boolean) as string[];
    const convNowIso = allDates.length
      ? new Date(Math.max(...allDates.map((d) => new Date(d).getTime()))).toISOString()
      : undefined;

    // RETRIEVAL (production-identical: dispatch.search raw query)
    const sr = await dispatch.search(question, maxRules, undefined, userId, convNowIso);
    const retrieved: { claim: string; day: string | null }[] = (sr.payload?.memories || []).map((m: any) => ({
      claim: m.claim,
      day: dayKey(m.validAt ?? m.validFrom ?? null),
    }));
    const top5 = retrieved.slice(0, 5).map((r) => r.claim);

    // SEMANTIC presence: cosine of evidence vs every stored fact, in the engine's space.
    // searchVector returns vectorScore = 1 - L2distance; embeddings are unit-normalized,
    // so recover true cosine via cos = 1 - (1 - vectorScore)^2 / 2.
    const toCos = (vs: number) => (vs <= -1 ? -1 : 1 - Math.pow(1 - vs, 2) / 2);
    const evidence = `${question} ${answer}`.slice(0, 1000);
    const evEmb = await emb.encode(evidence);
    // no nowIso -> include superseded facts (extraction view); single-user :memory: repo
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
    // cosine of each production-retrieved claim to the evidence (via stored-vector map)
    const retrievedCos = retrieved.map((r) => (claimCos.has(r.claim) ? (claimCos.get(r.claim) as number) : -1));
    let bestRetrievedCos = -1;
    let retrievedRankByCos = -1;
    for (let i = 0; i < retrievedCos.length; i++) {
      if (retrievedCos[i]! > bestRetrievedCos) {
        bestRetrievedCos = retrievedCos[i]!;
        retrievedRankByCos = i;
      }
    }

    // GOLD-SESSION coverage by day-provenance (aggregation path)
    const dbDays = new Set(claims.map((c) => c.day).filter(Boolean) as string[]);
    const topDays = new Set(retrieved.map((c) => c.day).filter(Boolean) as string[]);
    const uniqGoldDays = [...new Set(goldDays)];
    const coveredDaysDB = uniqGoldDays.filter((d) => dbDays.has(d));
    const coveredDaysTop = uniqGoldDays.filter((d) => topDays.has(d));
    const covDB = uniqGoldDays.length ? coveredDaysDB.length / uniqGoldDays.length : -1;
    const covTop = uniqGoldDays.length ? coveredDaysTop.length / uniqGoldDays.length : -1;

    // NOISE (within this question's fact set)
    let redundantPairsFacts = new Set<number>();
    for (let i = 0; i < claims.length; i++) {
      const a = new Set(claims[i]!.toks.filter((t) => t.length >= 3 && !STOP.has(t)));
      if (a.size === 0) continue;
      for (let j = i + 1; j < claims.length; j++) {
        const b = new Set(claims[j]!.toks.filter((t) => t.length >= 3 && !STOP.has(t)));
        if (b.size === 0) continue;
        let inter = 0;
        for (const t of a) if (b.has(t)) inter++;
        const jac = inter / (a.size + b.size - inter);
        if (jac > 0.6) {
          redundantPairsFacts.add(i);
          redundantPairsFacts.add(j);
        }
      }
    }
    const redundantFrac = factsStored ? redundantPairsFacts.size / factsStored : 0;
    let specific = 0;
    let toksum = 0;
    for (const c of claims) {
      toksum += c.toks.length;
      const hasNum = c.toks.some((t) => /[0-9]/.test(t));
      const hasEntity = c.toks.some((t) => t.length >= 4 && !STOP.has(t));
      if (hasNum || hasEntity) specific++;
    }
    const specificFrac = factsStored ? specific / factsStored : 0;
    const avgClaimToks = factsStored ? toksum / factsStored : 0;

    recs.push({
      qid,
      qtype,
      question,
      answer,
      nGold,
      aggregation: isAggregation(nGold),
      factsWritten: written,
      factsStored,
      maxCosDB,
      bestRetrievedCos,
      retrievedRankByCos,
      covDB,
      covTop,
      correct: correctById[qid] ?? null,
      redundantFrac,
      specificFrac,
      avgClaimToks,
      bestDbFact,
      goldDays: uniqGoldDays,
      coveredDaysDB,
      top5,
    });

    await repo.close();
    if ((qi + 1) % 10 === 0) console.error(`  ...${qi + 1}/${entries.length}`);
  }

  // ---------- bucketing (threshold-parametrized) ----------
  const bucketAt = (r: Rec, T: number): 'EXTRACTION' | 'RETRIEVAL' | 'ANSWER' => {
    if (r.aggregation && r.goldDays.length > 0) {
      if (r.covDB < 1) return 'EXTRACTION';
      if (r.covTop < 1) return 'RETRIEVAL';
      return 'ANSWER';
    }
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

  console.log('\n================ LME FAILURE DECOMPOSITION (v2 semantic) ================');
  console.log(`maxRules=${maxRules}  questions=${recs.length}  overlay=${overlayPath ? 'yes' : 'no'}`);
  if (overlayPath) console.log(`correctness: ${right.length} right, ${wrong.length} wrong`);

  // ---------- threshold sweep + calibration ----------
  // Matches sit at true cosine ~0.65-0.72; genuine inference/world-knowledge misses ~0.55.
  // Sweep the live band and read the DIFFERENTIAL (WRONG-EXT minus RIGHT-EXT), which is
  // threshold-stable: if extraction differentially fails on wrongs, WRONG-EXT >> RIGHT-EXT.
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
      `  ${T.toFixed(3)}  ${String(dr.EXTRACTION).padStart(2)}/${String(dr.RETRIEVAL).padStart(2)}/${String(dr.ANSWER).padStart(2)}  ${pct(dr.EXTRACTION, right.length).padStart(5)}%      ${String(dw.EXTRACTION).padStart(2)}/${String(dw.RETRIEVAL).padStart(2)}/${String(dw.ANSWER).padStart(2)}  ${pct(dw.EXTRACTION, wrong.length).padStart(5)}%      ${(wExt - rExt >= 0 ? '+' : '') + (wExt - rExt).toFixed(1)}pp`,
    );
  }
  // calibrate T* = low percentile of RIGHT non-aggregation best-match cosine. The genuine
  // inference cases (no supporting fact) are the low tail and pull the percentile to the
  // inference-vs-real boundary, which is exactly where we want the extraction cut.
  const rightCos = right
    .filter((r) => !r.aggregation && isFinite(r.maxCosDB))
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
  console.log(
    `\n*** CHOSEN T* = ${Tstar.toFixed(3)} (12th pctile of ${rightCos.length} RIGHT non-agg best-match cosines) ***`,
  );
  if (rightCos.length)
    console.log(
      `    RIGHT cos quartiles: min=${fmt(rightCos[0]!, 3)} p25=${fmt(percentile(rightCos, 25), 3)} med=${fmt(percentile(rightCos, 50), 3)} p75=${fmt(percentile(rightCos, 75), 3)} max=${fmt(rightCos[rightCos.length - 1]!, 3)}`,
    );

  // assign buckets at T*
  for (const r of recs) r.bucket = bucketAt(r, Tstar);
  writeFileSync(outPath, JSON.stringify({ Tstar, maxRules, recs }, null, 2));

  // ---------- distributions at T* ----------
  const dW = distAt(wrong, Tstar);
  const dR = distAt(right, Tstar);
  console.log('\n--- STAGE BUCKETS @ T* (WRONG answers) ---');
  for (const k of ['EXTRACTION', 'RETRIEVAL', 'ANSWER'] as MissBucket[])
    console.log(`  ${k.padEnd(11)} ${String(dW[k]).padStart(3)}  (${pct(dW[k], wrong.length)}%)`);

  console.log('\n--- STAGE BUCKETS @ T* (RIGHT answers = instrument false-negative floor) ---');
  for (const k of ['EXTRACTION', 'RETRIEVAL', 'ANSWER'] as MissBucket[])
    console.log(`  ${k.padEnd(11)} ${String(dR[k]).padStart(3)}  (${pct(dR[k], right.length)}%)`);
  const floorExt = right.length ? dR.EXTRACTION / right.length : 0;
  const floorRet = right.length ? dR.RETRIEVAL / right.length : 0;
  console.log(
    `  floor: EXTRACTION ${pct(dR.EXTRACTION, right.length)}%  RETRIEVAL ${pct(dR.RETRIEVAL, right.length)}%  (inference/paraphrase the matcher cannot bridge)`,
  );

  console.log('\n--- WRONG buckets @ T*, floor-adjusted ---');
  const adjExt = Math.max(0, dW.EXTRACTION / Math.max(wrong.length, 1) - floorExt);
  const adjRet = Math.max(0, dW.RETRIEVAL / Math.max(wrong.length, 1) - floorRet);
  console.log(`  EXTRACTION raw ${pct(dW.EXTRACTION, wrong.length)}%  ->  floor-adjusted ~${fmt(100 * adjExt)}%`);
  console.log(`  RETRIEVAL  raw ${pct(dW.RETRIEVAL, wrong.length)}%  ->  floor-adjusted ~${fmt(100 * adjRet)}%`);
  console.log(`  ANSWER     raw ${pct(dW.ANSWER, wrong.length)}%`);

  console.log('\n--- WRONG buckets by question_type @ T* ---');
  const byType: Record<string, Rec[]> = {};
  for (const r of wrong) (byType[r.qtype] ||= []).push(r);
  for (const [t, rows] of Object.entries(byType).sort((a, b) => b[1].length - a[1].length)) {
    const d = distAt(rows, Tstar);
    console.log(
      `  ${t.padEnd(26)} n=${String(rows.length).padStart(2)}  E=${d.EXTRACTION} R=${d.RETRIEVAL} A=${d.ANSWER}`,
    );
  }

  console.log(
    '\n--- RETRIEVAL CROSS-CHECK: where do retrieved gold facts rank? (non-agg wrongs, in DB & retrieved) ---',
  );
  const ndWrongRetrieved = wrong.filter((r) => !r.aggregation && r.maxCosDB >= Tstar && r.bestRetrievedCos >= Tstar);
  const r0_24 = ndWrongRetrieved.filter((r) => r.retrievedRankByCos >= 0 && r.retrievedRankByCos < 25).length;
  const r25_64 = ndWrongRetrieved.filter((r) => r.retrievedRankByCos >= 25 && r.retrievedRankByCos < 65).length;
  const deepMiss = wrong.filter((r) => !r.aggregation && r.maxCosDB >= Tstar && r.bestRetrievedCos < Tstar).length;
  console.log(`  in DB & retrieved (these are ANSWER bucket): ${ndWrongRetrieved.length}`);
  console.log(`    rank 0-24:   ${r0_24}`);
  console.log(`    rank 25-64:  ${r25_64}   <-- MUST be ~0 if MR25==MR65 (brain #3359 cross-check)`);
  console.log(`  in DB but NOT in top-${maxRules} (deep rank miss, the real RETRIEVAL failures): ${deepMiss}`);

  console.log('\n--- AGGREGATION coverage (wrong aggregation Qs) ---');
  const aggWrong = wrong.filter((r) => r.aggregation && r.goldDays.length > 0);
  if (aggWrong.length) {
    const avgCovDB = aggWrong.reduce((s, r) => s + r.covDB, 0) / aggWrong.length;
    const avgCovTop = aggWrong.reduce((s, r) => s + r.covTop, 0) / aggWrong.length;
    const fullDB = aggWrong.filter((r) => r.covDB >= 1).length;
    const fullTop = aggWrong.filter((r) => r.covTop >= 1).length;
    console.log(
      `  n=${aggWrong.length}  avg gold-session coverage: DB=${fmt(100 * avgCovDB)}%  top${maxRules}=${fmt(100 * avgCovTop)}%`,
    );
    console.log(`  all gold sessions in DB:     ${fullDB}/${aggWrong.length}`);
    console.log(`  all gold sessions in top${maxRules}:  ${fullTop}/${aggWrong.length}`);
  } else {
    console.log('  (none)');
  }

  console.log('\n--- EXTRACTION NOISE (all questions) ---');
  const avg = (f: (r: Rec) => number) => recs.reduce((s, r) => s + f(r), 0) / Math.max(recs.length, 1);
  console.log(`  facts written per Q (ingest):     ${fmt(avg((r) => r.factsWritten))}`);
  console.log(`  facts stored per Q (after dedup):  ${fmt(avg((r) => r.factsStored))}`);
  console.log(`  redundant-fact fraction (jac>0.6): ${fmt(100 * avg((r) => r.redundantFrac))}%`);
  console.log(`  specific-fact fraction:            ${fmt(100 * avg((r) => r.specificFrac))}%`);
  console.log(`  avg claim length (tokens):         ${fmt(avg((r) => r.avgClaimToks))}`);

  // ---------- SPOTCHECK ----------
  console.log('\n================ SPOTCHECK @ T* (audit the bucketing) ================');
  const printOne = (r: Rec) => {
    console.log(`\n[${r.bucket}] (${r.qtype}${r.aggregation ? ',agg' : ''}) qid=${r.qid} correct=${r.correct}`);
    console.log(`  Q: ${r.question.slice(0, 130)}`);
    console.log(`  GOLD: ${r.answer.slice(0, 140)}`);
    console.log(
      `  factsStored=${r.factsStored} maxCosDB=${fmt(r.maxCosDB, 3)} bestRetrievedCos=${fmt(r.bestRetrievedCos, 3)} rankByCos=${r.retrievedRankByCos} covDB=${fmt(r.covDB * 100)}% covTop=${fmt(r.covTop * 100)}%`,
    );
    if (r.bestDbFact) console.log(`  BEST DB FACT (by evidence cos): ${r.bestDbFact.slice(0, 140)}`);
    if (r.goldDays.length)
      console.log(`  goldDays=${r.goldDays.join(',')} coveredDB=${r.coveredDaysDB.join(',') || '(none)'}`);
    console.log(`  TOP5 retrieved:`);
    r.top5.forEach((c, i) => console.log(`    ${i}. ${c.slice(0, 120)}`));
  };
  for (const b of ['EXTRACTION', 'RETRIEVAL', 'ANSWER'] as const) {
    const pool = wrong.filter((r) => r.bucket === b);
    console.log(`\n##### WRONG / ${b} (${pool.length}) -- up to 4 #####`);
    pool.slice(0, 4).forEach(printOne);
  }
  // audit the floor: RIGHT answers the matcher put in EXTRACTION (should be inference/paraphrase)
  const rightExt = right.filter((r) => r.bucket === 'EXTRACTION');
  console.log(`\n##### RIGHT / EXTRACTION = false-negative floor (${rightExt.length}) -- up to 4 #####`);
  rightExt.slice(0, 4).forEach(printOne);

  console.error(`\nWrote ${recs.length} records (T*=${Tstar.toFixed(2)}) to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
