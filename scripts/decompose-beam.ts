#!/usr/bin/env tsx
/* eslint-disable -- S86 dev/analysis tooling, exempt from engine lint */
/**
 * BEAM FAILURE-STAGE DECOMPOSITION (S80) -- per-NUGGET sibling of the LME/LOCOMO
 * decomposers. BEAM scores each answer against a rubric of nuggets (key facts),
 * and the overlay stores nugget_scores[] aligned to rubric[]. So we decompose at
 * NUGGET granularity: for every MISSED nugget (scored false), was its supporting
 * fact EXTRACTION-missing (no fact matches it), RETRIEVAL-missing (in DB, not in
 * top-K), or ANSWER (fact present + retrieved, answer still omitted it)?
 *
 * The nugget text IS the gold fact statement, so it is the matcher evidence
 * directly (cleaner than question+answer). Matcher identical to the others:
 * encode the nugget, repo.searchVector over stored vectors, recover true cosine
 * cos = 1 - (1 - vectorScore)^2 / 2, calibrate T = 12th pctile of SCORED-TRUE
 * nugget best-match cosines (the scored-true nuggets are the "right" set: their
 * fact was present and the answer used it).
 *
 * ABILITY SEGMENTATION (critical): BEAM mixes fact-retrieval abilities
 * (information_extraction, multi_session_reasoning, knowledge_update,
 * temporal_reasoning, event_ordering, contradiction_resolution) with
 * answer-behavior abilities (abstention, instruction_following,
 * preference_following, summarization) whose nuggets are NOT retrievable facts.
 * Extraction/retrieval buckets are only meaningful for the fact-based group;
 * the behavioral group is answer-stage by nature. Report keeps them separate.
 *
 * Production fidelity: seeds by mirroring the bench chunk loop
 * (user_messages.json -> ~1500-char chunks -> dispatch.ingest, userId
 * beam-conv-{convId}), retrieves via dispatch.search at maxRules. No answer/judge
 * LLM (free). Post-seed hooks (episodes/summaries) are NOT run -- episodes were
 * flat across benches (#3329) and the signal here is atomic-fact presence; noted.
 *
 * Run (CAX21, NODE_ENV=development):
 *   node_modules/.bin/tsx scripts/decompose-beam.ts \
 *     --overlay benchmark-results/<beam-100k-mini-run>.json --max-rules 65 \
 *     --out ./out/decomp-beam.json
 */

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const FACT_ABILITIES = new Set([
  'information_extraction',
  'multi_session_reasoning',
  'knowledge_update',
  'temporal_reasoning',
  'event_ordering',
  'contradiction_resolution',
]);

// mirror benchmark-beam.parseBeamDate ("Month-DD-YYYY" -> spaces)
function parseBeamDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const ms = new Date(raw.replace(/-/g, ' ')).getTime();
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString();
}

type NugRec = {
  convId: string;
  ability: string;
  factBased: boolean;
  qIdx: number;
  nuggetIdx: number;
  nugget: string;
  scored: boolean; // overlay: did the answer contain this nugget
  maxCosDB: number;
  bestRetrievedCos: number;
  retrievedRankByCos: number;
  bestDbFact: string | null;
  factsStored: number;
  bucket?: 'GOT' | 'EXTRACTION' | 'RETRIEVAL' | 'ANSWER';
};

async function main() {
  const args = process.argv.slice(2);
  const get = (f: string, d?: string) => {
    const i = args.indexOf(f);
    return i !== -1 ? args[i + 1] : d;
  };
  const maxRules = parseInt(get('--max-rules', '65')!, 10);
  const overlayPath = get('--overlay');
  const outPath = get('--out', './out/decomp-beam.json')!;
  const beamRoot = get('--beam-root', '/root/beam-benchmark/chats/100K')!;
  if (!overlayPath) {
    console.error('FATAL: --overlay <beam result json> required');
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

  const ov = JSON.parse(readFileSync(resolve(__dirname, '..', overlayPath.replace(/^.*\/demiurge\//, '')), 'utf-8'));
  const results = (ov.results || []).filter((r: any) => Array.isArray(r.nugget_scores) && r.nugget_scores.length > 0);
  console.error(
    `Overlay: ${results.length} questions, ${results.reduce((s: number, r: any) => s + r.nugget_scores.length, 0)} nuggets (maxRules=${maxRules})`,
  );

  const byConv = new Map<string, any[]>();
  for (const r of results) {
    if (!byConv.has(r.conv_id)) byConv.set(r.conv_id, []);
    byConv.get(r.conv_id)!.push(r);
  }

  const toCos = (vs: number) => (vs <= -1 ? -1 : 1 - Math.pow(1 - vs, 2) / 2);
  const nugs: NugRec[] = [];
  let convDone = 0;

  for (const [convId, entries] of [...byConv.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const convDir = resolve(beamRoot, convId);
    const userMsgsPath = resolve(convDir, 'user_messages.json');
    const pqPath = resolve(convDir, 'probing_questions/probing_questions.json');
    if (!existsSync(userMsgsPath) || !existsSync(pqPath)) {
      console.error(`  conv ${convId}: missing files, skipping`);
      continue;
    }

    const repo = new SqliteMemoryRepository({ ...config, dbPath: ':memory:' });
    await repo.initialize();
    await repo.setMetadata('last_activity', new Date().toISOString());
    const dispatch = createCoreDispatch(repo, config);
    const userId = `beam-conv-${convId}`;

    // SEED: mirror the bench chunk loop exactly (user_messages.json, user role,
    // content>=10, ->-> suffix strip, 1800 cap, ~1500-char chunks).
    const batches = JSON.parse(readFileSync(userMsgsPath, 'utf-8')) as Array<{
      time_anchor: string;
      messages: Array<{ role: string; content: string }>;
    }>;
    const userMessages: { content: string; time_anchor?: string }[] = [];
    for (const batch of batches) {
      for (const msg of batch.messages) {
        if (msg.role === 'user' && msg.content && msg.content.length >= 10) {
          userMessages.push({ content: msg.content, time_anchor: batch.time_anchor });
        }
      }
    }
    let chunkIdx = 0;
    let chunk = '';
    let chunkAnchor = '';
    const ingestChunk = async (text: string, anchor: string, idx: number) => {
      if (text.trim().length < 10) return;
      try {
        await dispatch.ingest(text.trim(), {
          user_id: userId,
          conversation_id: `${userId}-chunk-${idx}`,
          asserted_at: parseBeamDate(anchor),
          source: 'imported',
          multiSpeaker: false,
          metadata: { bench: 'beam', conv_id: convId, chunk_idx: idx },
        });
      } catch {
        // continue
      }
    };
    for (const msg of userMessages) {
      const cleaned = msg.content.replace(/\s*->->\s*[\d,]+\s*$/, '').trim();
      if (cleaned.length < 10) continue;
      const capped = cleaned.substring(0, 1800);
      if (chunk.length + capped.length > 1500 && chunk.length > 0) {
        await ingestChunk(chunk, chunkAnchor, chunkIdx);
        chunkIdx++;
        chunk = '';
      }
      chunkAnchor = msg.time_anchor || chunkAnchor;
      chunk += capped + ' ';
    }
    if (chunk.trim().length > 10) await ingestChunk(chunk, chunkAnchor, chunkIdx);

    // convNowIso = latest anchor
    const anchorMs = userMessages
      .map((m) => parseBeamDate(m.time_anchor))
      .filter((s): s is string => Boolean(s))
      .map((s) => new Date(s).getTime())
      .filter((ms) => !Number.isNaN(ms));
    const convNowIso = anchorMs.length ? new Date(Math.max(...anchorMs)).toISOString() : undefined;

    const claims: string[] = [];
    for await (const rec of repo.exportAll(userId)) claims.push(rec.claim);
    const factsStored = claims.length;

    const pq = JSON.parse(readFileSync(pqPath, 'utf-8')) as Record<string, any[]>;

    for (const ent of entries) {
      const ability = ent.ability;
      const qArr = pq[ability] || [];
      const q = qArr.find((x) => x.question === ent.question);
      const rubric: string[] = (q && q.rubric) || [];
      if (rubric.length !== ent.nugget_scores.length) continue; // alignment guard

      const sr = await dispatch.search(ent.question, maxRules, undefined, userId, convNowIso);
      const retrieved: string[] = (sr.payload?.memories || []).map((m: any) => m.claim);

      for (let ni = 0; ni < rubric.length; ni++) {
        const nugget = String(rubric[ni] ?? '').slice(0, 1000);
        if (!nugget) continue;
        const nEmb = await emb.encode(nugget);
        const cands = await repo.searchVector(nEmb, Math.max(factsStored, 1), userId);
        const claimCos = new Map<string, number>();
        let maxCosDB = -1;
        let bestDbFact: string | null = null;
        for (const c of cands as any[]) {
          const cl = c.record?.claim ?? '';
          const v = typeof c.vectorScore === 'number' ? toCos(c.vectorScore) : -1;
          if (!claimCos.has(cl) || v > (claimCos.get(cl) as number)) claimCos.set(cl, v);
          if (v > maxCosDB) {
            maxCosDB = v;
            bestDbFact = cl;
          }
        }
        let bestRetrievedCos = -1;
        let rank = -1;
        for (let i = 0; i < retrieved.length; i++) {
          const cv = claimCos.has(retrieved[i]!) ? (claimCos.get(retrieved[i]!) as number) : -1;
          if (cv > bestRetrievedCos) {
            bestRetrievedCos = cv;
            rank = i;
          }
        }
        nugs.push({
          convId,
          ability,
          factBased: FACT_ABILITIES.has(ability),
          qIdx: ent.question_index ?? 0,
          nuggetIdx: ni,
          nugget,
          scored: !!ent.nugget_scores[ni],
          maxCosDB,
          bestRetrievedCos,
          retrievedRankByCos: rank,
          bestDbFact,
          factsStored,
        });
      }
    }
    await repo.close();
    convDone++;
    console.error(
      `  conv ${convId}: ${factsStored} facts, ${entries.length} questions, ${nugs.filter((n) => n.convId === convId).length} nuggets  (${convDone}/${byConv.size})`,
    );
  }

  // ---------- bucketing ----------
  const bucketAt = (n: NugRec, T: number): 'GOT' | 'EXTRACTION' | 'RETRIEVAL' | 'ANSWER' => {
    if (n.scored) return 'GOT';
    if (n.maxCosDB < T) return 'EXTRACTION';
    if (n.bestRetrievedCos < T) return 'RETRIEVAL';
    return 'ANSWER';
  };
  const fmt = (x: number, d = 1) => (isFinite(x) ? x.toFixed(d) : 'n/a');
  const pct = (a: number, b: number) => (b ? fmt((100 * a) / b) : 'n/a');

  // calibrate T on SCORED-TRUE nugget best-match cosines (the "right" set)
  const trueCos = nugs
    .filter((n) => n.scored && isFinite(n.maxCosDB))
    .map((n) => n.maxCosDB)
    .sort((a, b) => a - b);
  const percentile = (arr: number[], p: number) =>
    // S95: the index is clamped to both ends already, so it is provably in
    // range whenever the array is non-empty. The assertion states that, rather
    // than letting the return type leak `undefined` into every caller that does
    // arithmetic on it and quietly become NaN.
    arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.floor((p / 100) * arr.length)))]! : 0.6;
  let Tstar = Math.round(percentile(trueCos, 12) * 1000) / 1000;
  Tstar = Math.min(0.8, Math.max(0.45, Tstar));

  for (const n of nugs) n.bucket = bucketAt(n, Tstar);
  writeFileSync(outPath, JSON.stringify({ Tstar, maxRules, nugs }, null, 2));

  const missed = nugs.filter((n) => !n.scored);
  const got = nugs.filter((n) => n.scored);
  console.log('\n================ BEAM PER-NUGGET DECOMPOSITION ================');
  console.log(`maxRules=${maxRules}  nuggets=${nugs.length}  got(scored-true)=${got.length}  missed=${missed.length}`);
  console.log(`*** T* = ${Tstar.toFixed(3)} (12th pctile of ${trueCos.length} scored-true best-match cosines) ***`);
  if (trueCos.length)
    console.log(
      `    scored-true cos: min=${fmt(trueCos[0]!, 3)} p25=${fmt(percentile(trueCos, 25), 3)} med=${fmt(percentile(trueCos, 50), 3)} max=${fmt(trueCos[trueCos.length - 1]!, 3)}`,
    );

  type MissBucket = 'EXTRACTION' | 'RETRIEVAL' | 'ANSWER';
  const distMissed = (rows: NugRec[]) => {
    // S95: the three keys are fixed, so they belong in the type. As
    // Record<string, number> every read came back number|undefined under
    // noUncheckedIndexedAccess, which is why a dozen call sites downstream
    // needed assertions. Naming the keys removes the need for all of them.
    const c: Record<MissBucket, number> = { EXTRACTION: 0, RETRIEVAL: 0, ANSWER: 0 };
    for (const n of rows) if (!n.scored) c[bucketAt(n, Tstar) as 'EXTRACTION']!++;
    return c;
  };

  console.log('\n--- MISSED-NUGGET buckets: FACT-BASED abilities (extraction/retrieval meaningful) ---');
  const factMissed = missed.filter((n) => n.factBased);
  const dF = distMissed(factMissed);
  for (const k of ['EXTRACTION', 'RETRIEVAL', 'ANSWER'] as MissBucket[])
    console.log(`  ${k.padEnd(11)} ${String(dF[k]).padStart(3)}  (${pct(dF[k]!, factMissed.length)}%)`);
  console.log(`  (n=${factMissed.length} missed fact-based nuggets)`);

  console.log(
    '\n--- MISSED-NUGGET buckets: BEHAVIORAL abilities (nuggets not retrievable facts; answer-stage by nature) ---',
  );
  const behMissed = missed.filter((n) => !n.factBased);
  const dB = distMissed(behMissed);
  for (const k of ['EXTRACTION', 'RETRIEVAL', 'ANSWER'] as MissBucket[])
    console.log(`  ${k.padEnd(11)} ${String(dB[k]).padStart(3)}  (${pct(dB[k]!, behMissed.length)}%)`);
  console.log(
    `  (n=${behMissed.length}; EXTRACTION here = 'no fact matches the behavioral nugget', expected, not a real extraction failure)`,
  );

  console.log('\n--- MISSED-NUGGET buckets by ability @ T* ---');
  const byAb: Record<string, NugRec[]> = {};
  for (const n of missed) (byAb[n.ability] ||= []).push(n);
  for (const ab of Object.keys(byAb).sort()) {
    const rows = byAb[ab]!;
    const d = distMissed(rows);
    const tag = FACT_ABILITIES.has(ab) ? 'fact ' : 'behav';
    console.log(
      `  [${tag}] ${ab.padEnd(26)} n=${String(rows.length).padStart(3)}  E=${d.EXTRACTION} R=${d.RETRIEVAL} A=${d.ANSWER}`,
    );
  }

  console.log('\n--- RETRIEVAL RANK of fact-based nuggets that ARE retrieved-above-T (MR25 / #3359) ---');
  const factRetr = nugs.filter((n) => n.factBased && n.bestRetrievedCos >= Tstar);
  const b0 = factRetr.filter((n) => n.retrievedRankByCos >= 0 && n.retrievedRankByCos < 25).length;
  const b25 = factRetr.filter((n) => n.retrievedRankByCos >= 25 && n.retrievedRankByCos < 65).length;
  console.log(
    `  fact-based nuggets retrieved-above-T=${factRetr.length}  [rank 0-24=${b0}  rank 25-64=${b25}  (${pct(b25, factRetr.length)}%)]`,
  );
  const factInDbNotRetr = nugs.filter((n) => n.factBased && n.maxCosDB >= Tstar && n.bestRetrievedCos < Tstar).length;
  console.log(`  fact-based nuggets in-DB-not-in-top${maxRules}=${factInDbNotRetr}`);

  // ---------- SPOTCHECK ----------
  console.log('\n================ SPOTCHECK @ T* (missed fact-based nuggets) ================');
  const printOne = (n: NugRec) => {
    console.log(`\n[${n.bucket}] (${n.ability}) conv=${n.convId}`);
    console.log(`  NUGGET: ${n.nugget.slice(0, 130)}`);
    console.log(
      `  maxCosDB=${fmt(n.maxCosDB, 3)} bestRetrievedCos=${fmt(n.bestRetrievedCos, 3)} rank=${n.retrievedRankByCos} factsStored=${n.factsStored}`,
    );
    if (n.bestDbFact) console.log(`  BEST DB FACT: ${n.bestDbFact.slice(0, 130)}`);
  };
  for (const b of ['EXTRACTION', 'RETRIEVAL', 'ANSWER'] as const) {
    const pool = factMissed.filter((n) => n.bucket === b);
    console.log(`\n##### FACT-BASED MISSED / ${b} (${pool.length}) -- up to 4 #####`);
    pool.slice(0, 4).forEach(printOne);
  }

  console.error(`\nWrote ${nugs.length} nugget records (T*=${Tstar.toFixed(3)}) to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
