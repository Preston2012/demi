/**
 * weights-replay.ts: does turning the three zeroed scoring weights back on
 * change what retrieval returns?
 *
 * WHY. S104 found the bench host, the source of every benchmark number on
 * record, running PROVENANCE_WEIGHT=0, FRESHNESS_WEIGHT=0 and CONFIRMED_BONUS=0
 * while prod and dogfood run 0.15 / 0.1 / 0.15. Turning them on is the obviously
 * correct end state and it is exactly what must not be done casually: if the
 * retrieved set moves, every archived number was produced under a retrieval the
 * production does not run, and no future run is comparable to the archive.
 *
 * That question is answerable without spending anything. Retrieval is a pure
 * read over a seeded store. Only the ANSWER step costs money, and this never
 * reaches it.
 *
 * METHOD. Seed each conversation ONCE, then run the same questions through two
 * dispatches over that one store, differing only in the three weights. Seeding
 * variance is removed by construction rather than averaged away, and the arms
 * see byte-identical data.
 *
 * NULL CONTROL (G-050). A third arm is identical to arm A. Whatever delta it
 * reports against A is the harness floor, and no result smaller than the floor
 * is a result. Retrieval should be deterministic here, so the floor should be
 * exactly zero, which is worth PROVING rather than assuming: a non-zero floor
 * would mean this tool cannot answer the question it was built for.
 *
 * PRE-REGISTERED READING, printed before any number, so the conclusion is not
 * fitted to the result:
 *   identical injected sets on every question  -> the archive is comparable and
 *       the weights can be turned on without invalidating it
 *   sets move on a small tail                  -> the archive is comparable in
 *       aggregate; name the tail and rule on it
 *   sets move broadly                          -> the archive was produced under
 *       a retrieval production does not run, and a re-baseline is required before
 *       any run at golden weights is compared to it
 *
 * WHAT THIS DOES NOT MEASURE (G-062). It measures the RETRIEVED SET, not the
 * answer. An unchanged set implies an unchanged answer only insofar as
 * everything downstream is deterministic given the same context, and a changed
 * set does not by itself mean a changed answer. It also says nothing about
 * whether golden weights are BETTER, only whether they are DIFFERENT.
 *
 * Usage:
 *   npx tsx scripts/weights-replay.ts --out <jsonl> [--convs 0,1] [--limit N]
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { parseLocomoTimestampMs } from '../src/benchmark/locomo-official-seeder.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// G-063: no provider key is readable from this process. A cache miss must raise
// rather than quietly buy a completion, so the zero-spend claim is enforced by
// the environment and not by intent.
const PROVIDER_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'TOGETHER_API_KEY',
];
const keysRemoved: string[] = [];
for (const k of PROVIDER_KEYS) {
  if (process.env[k]) keysRemoved.push(k);
  delete process.env[k];
}

/** The bench host's values, and production's. Stated once, used for both arms. */
const ZEROED = { provenanceWeight: 0, freshnessWeight: 0, confirmedBonus: 0 };
const GOLDEN = { provenanceWeight: 0.15, freshnessWeight: 0.1, confirmedBonus: 0.15 };
/**
 * POSITIVE CONTROL ON THE CONTROL (G-056). The first smoke run returned identical
 * sets on every question with zero rank displacement, which has two explanations
 * and only one of them is a finding: the weights genuinely do not move this
 * retrieval, or the weights never reach the scorer and this tool measures
 * nothing. An absurd arm separates them. If EXTREME moves the set, the knob is
 * connected and a null result at golden is real. If EXTREME moves nothing, the
 * knob is disconnected and every number in this run is void.
 */
const EXTREME = { provenanceWeight: 1, freshnessWeight: 1, confirmedBonus: 1 };

interface ArmResult {
  ids: string[];
}

function overlap(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const sb = new Set(b);
  let hit = 0;
  for (const id of a) if (sb.has(id)) hit++;
  return hit / Math.max(a.length, b.length);
}

function identicalOrder(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Mean |rankA - rankB| over ids present in both. Zero when order is preserved. */
function meanDisplacement(a: string[], b: string[]): number {
  const rb = new Map(b.map((id, i) => [id, i]));
  let sum = 0;
  let n = 0;
  a.forEach((id, i) => {
    const j = rb.get(id);
    if (j !== undefined) {
      sum += Math.abs(i - j);
      n++;
    }
  });
  return n === 0 ? 0 : sum / n;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const argVal = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : undefined;
  };
  const outPath = argVal('--out') ?? resolve(__dirname, '../benchmark-results/weights-replay.jsonl');
  const convArg = argVal('--convs');
  const convFilter = convArg ? new Set(convArg.split(',').map((s) => parseInt(s, 10))) : null;
  const limit = argVal('--limit') ? parseInt(argVal('--limit')!, 10) : Infinity;

  console.log('=== PRE-REGISTERED READING, stated before any number is produced ===');
  console.log('  identical sets everywhere -> archive comparable, weights safe to turn on');
  console.log('  sets move on a small tail -> comparable in aggregate, name the tail and rule');
  console.log('  sets move broadly         -> archive not comparable, re-baseline first');
  console.log('  This measures the RETRIEVED SET, not the answer, and not which arm is better.');
  console.log(
    `  provider keys removed from this process: ${keysRemoved.length ? keysRemoved.join(', ') : 'none were set'}`,
  );
  console.log('');

  const { ensureBenchEnv } = await import('../src/benchmark/lib/bench-env.js');
  ensureBenchEnv('locomo');
  process.env.DEMIURGE_API_KEY = process.env.DEMIURGE_API_KEY || 'benchmark-' + 'a'.repeat(24);
  process.env.DB_PATH = ':memory:';
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'error';

  const { loadConfig } = await import('../src/config.js');
  const base = loadConfig();

  // Report the live values rather than assuming the host carries the zeroed set.
  // The arms are constructed here regardless, so the measurement does not depend
  // on which host it runs from, but a reader should see what the box was doing.
  console.log(
    `[host] live weights: provenance ${base.provenanceWeight}, freshness ${base.freshnessWeight}, confirmedBonus ${base.confirmedBonus}`,
  );
  console.log(`[arms] A = zeroed ${JSON.stringify(ZEROED)}`);
  console.log(`[arms] B = golden ${JSON.stringify(GOLDEN)}`);
  console.log(`[arms] A' = null control, identical to A`);

  const configA = { ...base, ...ZEROED };
  const configB = { ...base, ...GOLDEN };
  const configNull = { ...base, ...ZEROED };
  const configExtreme = { ...base, ...EXTREME };
  const maxRules = base.maxInjectedRules;

  const { initialize: initEmbeddings } = await import('../src/embeddings/index.js');
  await initEmbeddings(base.modelPath);

  const datasetPath = resolve(__dirname, '../fixtures/benchmark/locomo-official/locomo10.json');
  const miniPath = resolve(__dirname, '../fixtures/benchmark/locomo-official/locomo-mini-indices.json');
  if (!existsSync(datasetPath) || !existsSync(miniPath)) throw new Error('dataset or mini indices missing');
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf-8')) as Array<{
    qa: Array<{ question: string; category: number }>;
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
  let identical = 0;
  let sameSet = 0;
  let top1Changed = 0;
  let overlapSum = 0;
  let displacementSum = 0;
  let nullIdentical = 0;
  let extremeMoved = 0;
  const movers: Array<{ ci: number; qi: number; ov: number }> = [];

  for (let ci = 0; ci < dataset.length && rows < limit; ci++) {
    if (convFilter && !convFilter.has(ci)) continue;
    const qset = mini.get(ci);
    if (!qset) continue;

    const t0 = performance.now();
    const repo = new SqliteMemoryRepository({ ...base, dbPath: ':memory:' });
    await repo.initialize();
    await repo.setMetadata('last_activity', new Date().toISOString());
    const stone = maybeStoneForMaterializer(repo);

    // One store, three readers. The arms cannot differ by seeding because there
    // is only one seeding.
    const dispatchA = createCoreDispatch(repo, configA, stone);
    const dispatchB = createCoreDispatch(repo, configB, stone);
    const dispatchNull = createCoreDispatch(repo, configNull, stone);
    const dispatchExtreme = createCoreDispatch(repo, configExtreme, stone);

    const rawConv = (dataset[ci] as unknown as { conversation: Parameters<typeof seedConversationViaIngest>[1] })
      .conversation;
    const summary = await withTrace(
      { entry: 'bench', user_id: `locomo-conv-${ci}`, tags: { bench: 'locomo', op: 'seed', conversation_index: ci } },
      () => seedConversationViaIngest(dispatchA, rawConv, ci),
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
      `[conv ${ci}] seeded ${summary.total_written} memories in ${((performance.now() - t0) / 1000).toFixed(1)}s`,
    );

    for (let qi = 0; qi < dataset[ci]!.qa.length && rows < limit; qi++) {
      if (!qset.has(qi)) continue;
      const qa = dataset[ci]!.qa[qi]!;
      if (qa.category === 5) continue;

      const run = async (d: ReturnType<typeof createCoreDispatch>, op: string): Promise<ArmResult> => {
        const res = await withTrace(
          {
            entry: 'bench',
            user_id: `locomo-conv-${ci}`,
            tags: { bench: 'locomo', op, conversation_index: ci, question_index: qi },
          },
          () => d.search(qa.question, maxRules, undefined, `locomo-conv-${ci}`, convNowIso),
        );
        return { ids: res.payload.memories.map((m) => String(m.id)) };
      };

      const a = await run(dispatchA, 'weights_a');
      const b = await run(dispatchB, 'weights_b');
      const nul = await run(dispatchNull, 'weights_null');
      const ext = await run(dispatchExtreme, 'weights_extreme');

      const ov = overlap(a.ids, b.ids);
      const same = identicalOrder(a.ids, b.ids);
      const setSame = overlap(a.ids, b.ids) === 1 && a.ids.length === b.ids.length;
      const disp = meanDisplacement(a.ids, b.ids);
      const nullSame = identicalOrder(a.ids, nul.ids);
      const extremeSame = identicalOrder(a.ids, ext.ids);

      rows++;
      if (same) identical++;
      if (setSame) sameSet++;
      if (a.ids[0] !== b.ids[0]) top1Changed++;
      if (nullSame) nullIdentical++;
      if (!extremeSame) extremeMoved++;
      overlapSum += ov;
      displacementSum += disp;
      if (ov < 1) movers.push({ ci, qi, ov });

      appendFileSync(
        outPath,
        JSON.stringify({
          conversation_index: ci,
          question_index: qi,
          n_a: a.ids.length,
          n_b: b.ids.length,
          overlap: ov,
          identical_order: same,
          same_set: setSame,
          top1_changed: a.ids[0] !== b.ids[0],
          mean_rank_displacement: disp,
          null_control_identical: nullSame,
          extreme_control_identical: extremeSame,
        }) + '\n',
      );
    }
    repo.close?.();
  }

  const pct = (n: number): string => `${((100 * n) / Math.max(rows, 1)).toFixed(1)}%`;
  console.log('');
  console.log('=== NULL CONTROL FIRST, because it sets the floor ===');
  console.log(`  arm A against an identical arm A': identical on ${nullIdentical} of ${rows} (${pct(nullIdentical)})`);
  if (nullIdentical !== rows) {
    console.log('  THE FLOOR IS NOT ZERO. Retrieval is not deterministic under this harness, so any');
    console.log('  A-vs-B difference at or below this rate is the harness and not the weights.');
  } else {
    console.log('  Floor is exactly zero: retrieval is deterministic here, so every A-vs-B difference');
    console.log('  below is attributable to the weights and to nothing else.');
  }
  console.log('');
  console.log('=== POSITIVE CONTROL ON THE KNOB, because a null result needs one ===');
  console.log(
    `  arm A against EXTREME weights (1/1/1): set moved on ${extremeMoved} of ${rows} (${pct(extremeMoved)})`,
  );
  if (extremeMoved === 0) {
    console.log('  THE KNOB IS DISCONNECTED. Absurd weights changed nothing, so these weights do not');
    console.log('  reach the scorer through this path and EVERY NUMBER BELOW IS VOID. Do not read the');
    console.log('  A-vs-B result as evidence that golden weights are safe; it is evidence of nothing.');
  } else {
    console.log('  The knob is connected: absurd weights do move the retrieved set, so a null result');
    console.log('  at golden weights below is a real measurement and not a disconnected control.');
  }
  console.log('');
  console.log('=== ZEROED (A) against GOLDEN (B) ===');
  console.log(`  questions:                      ${rows}`);
  console.log(`  identical injected list, in order: ${identical} (${pct(identical)})`);
  console.log(`  same set, any order:              ${sameSet} (${pct(sameSet)})`);
  console.log(`  top-1 changed:                    ${top1Changed} (${pct(top1Changed)})`);
  console.log(`  mean overlap:                     ${(overlapSum / Math.max(rows, 1)).toFixed(4)}`);
  console.log(`  mean rank displacement:           ${(displacementSum / Math.max(rows, 1)).toFixed(3)}`);
  console.log(`  questions whose set moved at all: ${movers.length} (${pct(movers.length)})`);
  if (movers.length > 0) {
    const worst = [...movers].sort((x, y) => x.ov - y.ov).slice(0, 10);
    console.log('  ten lowest-overlap questions (conv/q: overlap):');
    for (const m of worst) console.log(`      ${m.ci}/${m.qi}: ${m.ov.toFixed(3)}`);
  }
  console.log('');
  console.log('  what this does not mean: it measures the retrieved SET, not the answer, and says');
  console.log('      nothing about which arm is better. An unchanged set implies an unchanged answer');
  console.log('      only insofar as everything downstream is deterministic given the same context.');
  console.log(`  rows written to ${outPath}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
