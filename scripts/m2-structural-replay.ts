#!/usr/bin/env npx tsx
/**
 * M2 phase one, step 1: measure the STRUCTURAL facts behind every archived
 * LOCOMO answer, at zero spend.
 *
 * The M2 mechanism replaces "how confident am I" with "do I have the pieces":
 * a per-question checklist over what the engine actually retrieved. None of
 * those facts are in the archived rows. A LOCOMO result row carries
 * memories_injected (a count), confidence, query_type and the judge verdict,
 * and nothing about whether the cited memories carried timestamps, covered the
 * question's entities, or contradicted each other. So the checklist cannot be
 * fitted on the archive as it stands.
 *
 * This replays RETRIEVAL ONLY against the same seeded store, at the same
 * commit, for the same questions, and writes the structural facts per question.
 * The labels come from the archived run, so no answer model and no judge is
 * called and nothing is re-scored.
 *
 * ZERO SPEND IS ENFORCED, NOT PREDICTED. The provider keys are removed from the
 * environment inside this process before the engine is imported, so a cache
 * miss on extraction raises rather than quietly buying a completion. A run that
 * finishes is a run that spent nothing, and the count of ingest calls that
 * reached a provider is reported as zero by construction.
 *
 * Usage:
 *   OPENAI_API_KEY= ANTHROPIC_API_KEY= npx tsx scripts/m2-structural-replay.ts \
 *     --out /root/demiurge/benchmark-results/m2-structural-<tag>.jsonl [--convs 0,1]
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { parseLocomoTimestampMs } from '../src/benchmark/locomo-official-seeder.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Zero-spend gate. Before any engine import, so no module caches a key.
// ---------------------------------------------------------------------------
const PROVIDER_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'GOOGLE_API_KEY',
];
const keysSeen: string[] = [];
for (const k of PROVIDER_KEYS) {
  if (process.env[k]) keysSeen.push(k);
  delete process.env[k];
}
console.log(
  `[zero-spend] removed ${keysSeen.length} provider key(s) from this process: ${keysSeen.join(', ') || 'none were set'}`,
);

/** Capitalised tokens that are not sentence-initial and not a stop word. */
const STOP = new Set([
  'What',
  'When',
  'Where',
  'Who',
  'Why',
  'How',
  'Did',
  'Does',
  'Is',
  'Was',
  'The',
  'A',
  'An',
  'In',
  'On',
  'At',
]);
function questionEntities(q: string): string[] {
  const words = q
    .replace(/[?.,!;:]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const out = new Set<string>();
  words.forEach((w, i) => {
    if (i === 0) return; // sentence-initial capital says nothing
    if (!/^[A-Z][a-z]{2,}$/.test(w)) return;
    if (STOP.has(w)) return;
    out.add(w);
  });
  return [...out];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx !== -1 ? args[outIdx + 1]! : resolve(__dirname, '../benchmark-results/m2-structural.jsonl');
  const convIdx = args.indexOf('--convs');
  const convFilter = convIdx !== -1 ? new Set(args[convIdx + 1]!.split(',').map((s) => parseInt(s, 10))) : null;
  const againstIdx = args.indexOf('--against');
  if (againstIdx === -1)
    throw new Error('--against <archived run json> is required: the replay is only evidence about that run');
  const againstPath = args[againstIdx + 1]!;

  const { ensureBenchEnv } = await import('../src/benchmark/lib/bench-env.js');
  ensureBenchEnv('locomo');
  process.env.DEMIURGE_API_KEY = process.env.DEMIURGE_API_KEY || 'benchmark-' + 'a'.repeat(24);
  process.env.DB_PATH = ':memory:';
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'error';

  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();

  // The archived run states the retrieval configuration it ran under. Compare
  // by VALUE and refuse on any difference: a replay under a different
  // configuration is a different retrieval, and the S102 fingerprint collision
  // is what a mismatch looks like when nobody checks (I-414).
  const archived = JSON.parse(readFileSync(againstPath, 'utf-8')) as {
    config: Record<string, unknown>;
    results: Array<{ conversation_index: number; question_index: number }>;
  };
  const live: Record<string, unknown> = {
    maxRules: config.maxInjectedRules,
    lexicalWeight: config.lexicalWeight,
    vectorWeight: config.vectorWeight,
    freshnessHalfLifeDays: config.freshnessHalfLifeDays,
    candidateOverfetchMultiplier: config.candidateOverfetchMultiplier,
    hybridFusionMode: config.hybridFusionMode,
  };
  const mismatches: string[] = [];
  for (const [k, v] of Object.entries(live)) {
    const want = archived.config[k];
    if (want === undefined) {
      mismatches.push(`${k}: archived run does not state it, so equality cannot be established`);
    } else if (String(want) !== String(v)) {
      mismatches.push(`${k}: archived ${String(want)} vs live ${String(v)}`);
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`retrieval config differs from the archived run, refusing:\n  ${mismatches.join('\n  ')}`);
  }
  console.log(`[config] matches ${againstPath} on ${Object.keys(live).length} field(s): ${JSON.stringify(live)}`);
  const maxRules = config.maxInjectedRules;

  const { initialize: initEmbeddings } = await import('../src/embeddings/index.js');
  await initEmbeddings(config.modelPath);

  const datasetPath = resolve(__dirname, '../fixtures/benchmark/locomo-official/locomo10.json');
  const miniPath = resolve(__dirname, '../fixtures/benchmark/locomo-official/locomo-mini-indices.json');
  if (!existsSync(datasetPath) || !existsSync(miniPath)) throw new Error('dataset or mini indices missing');
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf-8')) as Array<{
    qa: Array<{ question: string; answer?: string; category: number }>;
  }>;
  const miniData = JSON.parse(readFileSync(miniPath, 'utf-8')) as {
    conversations: Array<{ conversation_index: number; question_indices: number[] }>;
  };
  const mini = new Map<number, Set<number>>();
  for (const c of miniData.conversations) mini.set(c.conversation_index, new Set(c.question_indices));

  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const { createCoreDispatch } = await import('../src/core/dispatch.js');
  const { seedConversationViaIngest } = await import('../src/benchmark/locomo-official-seeder.js');
  const { withTrace } = await import('../src/telemetry/index.js');
  const { maybeStoneForMaterializer } = await import('../src/benchmark/lib/stone-wiring.js');

  writeFileSync(outPath, '');
  let rows = 0;

  for (let ci = 0; ci < dataset.length; ci++) {
    if (convFilter && !convFilter.has(ci)) continue;
    const qset = mini.get(ci);
    if (!qset) continue;

    const t0 = performance.now();
    const repo = new SqliteMemoryRepository({ ...config, dbPath: ':memory:' });
    await repo.initialize();
    await repo.setMetadata('last_activity', new Date().toISOString());
    const stone = maybeStoneForMaterializer(repo);
    const dispatch = createCoreDispatch(repo, config, stone);

    const rawConv = (dataset[ci] as unknown as { conversation: Parameters<typeof seedConversationViaIngest>[1] })
      .conversation;
    const summary = await withTrace(
      { entry: 'bench', user_id: `locomo-conv-${ci}`, tags: { bench: 'locomo', op: 'seed', conversation_index: ci } },
      () => seedConversationViaIngest(dispatch, rawConv, ci),
    );

    const convDict = (dataset[ci] as unknown as { conversation: Record<string, unknown> }).conversation;
    const sessionTimes: number[] = [];
    for (const key of Object.keys(convDict)) {
      if (!key.endsWith('_date_time')) continue;
      const raw = convDict[key];
      if (typeof raw !== 'string') continue;
      const ms = parseLocomoTimestampMs(raw);
      if (ms !== null) sessionTimes.push(ms);
    }
    const convNowIso = sessionTimes.length > 0 ? new Date(Math.max(...sessionTimes)).toISOString() : undefined;

    console.log(
      `[conv ${ci}] seeded ${summary.total_written} memories in ${((performance.now() - t0) / 1000).toFixed(1)}s, nowIso ${convNowIso ?? '(unset)'}`,
    );

    for (let qi = 0; qi < dataset[ci]!.qa.length; qi++) {
      if (!qset.has(qi)) continue;
      const qa = dataset[ci]!.qa[qi]!;
      if (qa.category === 5) continue;

      const res = await withTrace(
        {
          entry: 'bench',
          user_id: `locomo-conv-${ci}`,
          tags: { bench: 'locomo', op: 'm2_replay', conversation_index: ci, question_index: qi },
        },
        () => dispatch.search(qa.question, maxRules, undefined, `locomo-conv-${ci}`, convNowIso),
      );

      const mems = res.payload.memories;
      const dated = mems.filter((m) => m.validFrom != null).length;
      const tags = res.payload.conflictTags ?? {};
      const injectedIds = new Set(mems.map((m) => m.id));
      const tagCounts: Record<string, number> = {};
      for (const [id, tag] of Object.entries(tags)) {
        if (!injectedIds.has(id)) continue;
        tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
      }

      const ents = questionEntities(qa.question);
      const blob = mems
        .map((m) => `${m.subject} ${m.claim}`)
        .join(' \u0000 ')
        .toLowerCase();
      const covered = ents.filter((e) => blob.includes(e.toLowerCase()));

      const ranked = res.rankedCandidates ?? [];
      const margin = ranked.length >= 2 ? ranked[0]!.score - ranked[1]!.score : null;

      appendFileSync(
        outPath,
        JSON.stringify({
          conversation_index: ci,
          question_index: qi,
          category: qa.category,
          query_type: res.raw.metadata.queryType,
          n_injected: mems.length,
          candidates_evaluated: res.raw.metadata.candidatesGenerated,
          dated_count: dated,
          dated_fraction: mems.length ? dated / mems.length : 0,
          entities: ents.length,
          entities_covered: covered.length,
          all_entities_covered: ents.length === 0 ? null : covered.length === ents.length,
          conflict_tags: tagCounts,
          conflicts_notices: res.payload.conflicts.length,
          rank_margin: margin,
          mean_final_score: res.raw.candidates.length
            ? res.raw.candidates.reduce((a, c) => a + c.finalScore, 0) / res.raw.candidates.length
            : 0,
          top_final_score: res.raw.candidates.length ? res.raw.candidates[0]!.finalScore : 0,
        }) + '\n',
      );
      rows += 1;
    }
    await repo.close();
  }

  // Coverage against the run being explained. A structural row for a question
  // the run never scored is not evidence, and a scored question with no
  // structural row is a silent gap in the fit set (G-032).
  const scored = archived.results.filter((r) => r.question_index !== undefined).length;
  console.log(`[done] wrote ${rows} structural rows to ${outPath}`);
  console.log(
    `[coverage] archived run holds ${scored} row(s); this replay produced ${rows}. Any difference is listed by the fit step, not hidden here.`,
  );
  console.log('[zero-spend] no provider key was present in this process, so no completion could be purchased.');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? e.stack : String(e));
  process.exit(1);
});
