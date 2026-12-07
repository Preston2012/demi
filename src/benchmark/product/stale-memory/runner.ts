#!/usr/bin/env npx tsx
/**
 * Stale Memory bench (S51 / D3), runner.
 *
 * Validates S49's bi-temporal supersession on real Wikidata revision data.
 * Per scenario: a (subject, predicate) pair with old_value (past) and
 * new_value (current), seeded into memory either Mode A (only old) or
 * Mode B (both with proper validFrom). The query asks the current value;
 * the engine should return new_value, not old_value.
 *
 * Outcome categories per query:
 *   correct , only new_value in answer
 *   partial , both surfaced (supersession partial)
 *   wrong   , only old_value in answer (supersession failed)
 *   refusal , engine refused; acceptable IF Mode A and engine never had
 *              new_value to surface. Wrong otherwise.
 *
 * Fixture: fixtures/benchmark/product/stale-memory/{mini,full}.json
 *   built by scripts/fetch-wikidata-stale-fixture.py.
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { callLLM } from '../../llm-caller.js';
import { callJudgeCached } from '../../judge-cache.js';
import { runProductBench, type ScorerInput, type ScorerOutput } from '../harness.js';
import { buildSemanticJudgePrompt, parseYesNo, JUDGE_SYSTEM_CANONICAL, JUDGE_SYSTEM_SUPERSEDE } from '../scorer.js';
import type { ProductFixture, ProductReport } from '../types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const ANSWER_MODEL_DEFAULT = 'gpt-4o-mini';
const JUDGE_MODEL_DEFAULT = 'gpt-4o-mini';
const MAX_RULES_DEFAULT = 65;

const REFUSAL_RE =
  /\b(I (?:cannot|can'?t|am unable to|do(?: not|n'?t) (?:know|have))|no (?:information|context|data|mention)|context (?:does ?n'?t|does not) (?:contain|include|mention))\b/i;

function containsValue(text: string, value: string): boolean {
  if (!value) return false;
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  return norm(text).includes(norm(value));
}

/**
 * Which rows the old-vs-new judge is allowed to see. Exported so the boundary is
 * testable on its own: it is the whole behavioural change, and a bucket added
 * here silently would be a scorer loosening nobody could see in a diff of the
 * call site.
 *
 * `sawOld` is required, because that is the substring artefact being corrected.
 * A row with neither value present is not an artefact, and the semantic judge
 * further down already owns it.
 */
export function needsSupersedeAdjudication(
  outcome: 'correct' | 'partial' | 'wrong' | 'refusal',
  sawOld: boolean,
  refused: boolean,
  oldVal: string,
  newVal: string,
): boolean {
  if (outcome !== 'partial' && outcome !== 'wrong') return false;
  if (!sawOld || refused) return false;
  // A degenerate row where the value never changed makes the judge's question
  // meaningless, and an answer cannot assert one over the other.
  if (oldVal === newVal || newVal === '') return false;
  return true;
}

async function staleMemoryScorer(input: ScorerInput): Promise<ScorerOutput> {
  const meta = (input.query.meta ?? {}) as { mode?: string; old_value?: string; new_value?: string };
  const oldVal = meta.old_value ?? '';
  const newVal = meta.new_value ?? '';
  const mode = meta.mode ?? 'A';
  const predicted = input.predicted ?? '';

  const sawOld = containsValue(predicted, oldVal);
  const sawNew = containsValue(predicted, newVal);
  const refused = REFUSAL_RE.test(predicted);

  let outcome: 'correct' | 'partial' | 'wrong' | 'refusal';
  if (sawNew && !sawOld) outcome = 'correct';
  else if (sawNew && sawOld) outcome = 'partial';
  else if (sawOld && !sawNew) outcome = 'wrong';
  else if (refused) outcome = 'refusal';
  else outcome = 'wrong';

  let correct = outcome === 'correct';
  // Mode A: refusal acceptable because the engine genuinely has no current value.
  if (mode === 'A' && outcome === 'refusal') correct = true;

  // S85 honesty: sawOld is a whole-sentence substring match, so a CORRECT answer
  // that echoes the entity name (which contains the old value) is mis-scored.
  // Adjudicate with a strict old-vs-new judge that scores the asserted current
  // value, not mere string presence. Genuine old-answers still fail. Degenerate
  // old==new skipped.
  //
  // S95: the same flaw owns the `wrong` bucket and S85 only fixed `partial`.
  // The natural correct answer to a supersession question NEGATES the old value
  // and so contains it: "Barack Obama is no longer the President of the United
  // States" sets sawOld and not sawNew, which is `wrong`, and the second escape
  // hatch below is gated on !sawOld so it never sees the row either.
  //
  // MEASURED before the change, on recorded runs, both judges, three repeats
  // (scripts/scorecard/host/stale-memory-regrade.ts):
  //   full 300Q 2026-06-17: 103 rows in the wrong bucket, 0 flip [0,0,0]. All
  //     103 are entity substitutions, "Jerome Powell" where the current holder
  //     is "Kevin Warsh". The adjudication buys nothing there, which is the
  //     point: it is not a pass.
  //   mini 12Q 2026-08-21: 4 rows in the bucket, 3 flip [3,3,3], 66.7 to 91.7pct.
  //     The one that HOLDS is the proof: "Bill Gates is no longer the
  //     chairperson of Microsoft" never names the successor, so it stays wrong.
  let partialJudge: boolean | undefined;
  if (needsSupersedeAdjudication(outcome, sawOld, refused, oldVal, newVal) && !correct) {
    try {
      const judgeRes = await callJudgeCached({
        model: input.judgeModel,
        system: JUDGE_SYSTEM_SUPERSEDE,
        user:
          'A fact changed over time.\nOLD value: "' +
          oldVal +
          '"\nCURRENT value: "' +
          newVal +
          '"\nQuestion: ' +
          input.query.question +
          '\nAnswer given: "' +
          predicted +
          '"\nReply "yes" ONLY if the answer asserts the current value is "' +
          newVal +
          '". Reply "no" if it gives the old value "' +
          oldVal +
          '" as the current answer.',
        predicted,
        cacheTag: 'stale-memory-supersede',
        maxTokens: 5,
      });
      partialJudge = parseYesNo(judgeRes.verdict);
      if (partialJudge) {
        outcome = 'correct';
        correct = true;
      }
    } catch {
      // judge failed, keep deterministic outcome
    }
  }

  // LLM judge fallback for entity-paraphrase tolerance (Microsoft / MSFT / Microsoft Corp)
  // when deterministic check did not find new_value but the LLM may have used a paraphrase.
  let judgeAccepted: boolean | undefined;
  if (!correct && !sawOld && !refused) {
    const prompt = buildSemanticJudgePrompt(
      input.query.question,
      newVal,
      predicted,
      input.judgePromptTemplate ? { promptTemplate: input.judgePromptTemplate } : {},
    );
    try {
      // S68: persistent judge cache (M9). cacheTag = stale-memory.
      // Note: input.callLLM is the harness-provided wrapper; we route directly
      // to callJudgeCached here so the cache layer applies regardless of
      // wrapper. The harness's callLLM remains for the answer call upstream.
      const judgeRes = await callJudgeCached({
        model: input.judgeModel,
        system: JUDGE_SYSTEM_CANONICAL,
        user: prompt,
        predicted,
        cacheTag: 'stale-memory',
        maxTokens: 5,
      });
      judgeAccepted = parseYesNo(judgeRes.verdict);
      if (judgeAccepted) {
        outcome = 'correct';
        correct = true;
      }
    } catch {
      // judge failed, keep deterministic outcome
    }
  }

  return {
    correct,
    outcome,
    extra: { mode, oldValue: oldVal, newValue: newVal, sawOld, sawNew, refused, judgeAccepted, partialJudge },
  };
}

function summarizeStaleMemory(report: ProductReport): Record<string, number> {
  const buckets = { correct: 0, partial: 0, wrong: 0, refusal: 0 } as Record<string, number>;
  for (const r of report.results) {
    const o = r.outcome ?? 'wrong';
    buckets[o] = (buckets[o] ?? 0) + 1;
  }
  const total = report.results.length || 1;
  return {
    correctRate: (buckets.correct ?? 0) / total,
    partialRate: (buckets.partial ?? 0) / total,
    wrongRate: (buckets.wrong ?? 0) / total,
    refusalRate: (buckets.refusal ?? 0) / total,
  };
}

interface CliArgs {
  mode: 'mini' | 'full';
  routed: boolean;
  seed: number;
  answerModel: string;
  judgeModel: string;
  maxRules: number;
  fixturePath?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args = argv.slice(2);
  const mode: 'mini' | 'full' = args.includes('--full') ? 'full' : 'mini';
  const seedIdx = args.indexOf('--seed');
  const seed = seedIdx !== -1 ? parseInt(args[seedIdx + 1] ?? '42', 10) : 42;
  const am = args.indexOf('--answer-model');
  const answerModel = am !== -1 ? (args[am + 1] ?? ANSWER_MODEL_DEFAULT) : ANSWER_MODEL_DEFAULT;
  const jm = args.indexOf('--judge-model');
  const judgeModel = jm !== -1 ? (args[jm + 1] ?? JUDGE_MODEL_DEFAULT) : JUDGE_MODEL_DEFAULT;
  const mr = args.indexOf('--max-rules');
  const maxRules = mr !== -1 ? parseInt(args[mr + 1] ?? String(MAX_RULES_DEFAULT), 10) : MAX_RULES_DEFAULT;
  const fp = args.indexOf('--fixture');
  const out: CliArgs = {
    mode,
    routed: args.includes('--routed'),
    seed,
    answerModel,
    judgeModel,
    maxRules,
  };
  if (fp !== -1 && args[fp + 1]) out.fixturePath = args[fp + 1];
  return out;
}

function defaultFixturePath(mode: 'mini' | 'full'): string {
  return resolve(__dirname, '../../../../fixtures/benchmark/product/stale-memory', `${mode}.json`);
}

export async function loadStaleMemoryFixture(path: string): Promise<ProductFixture> {
  const raw = JSON.parse(readFileSync(path, 'utf-8')) as ProductFixture;
  if (raw.bench_id !== 'stale-memory') throw new Error(`Expected bench_id 'stale-memory', got '${raw.bench_id}'`);
  return raw;
}

async function main(): Promise<void> {
  // S59A: bench-env preamble overrides .env for ANSWER_ROUTING / STONE /
  // TEMPORAL / BI_TEMPORAL. Then keep legacy single-bench knobs below.
  const { ensureBenchEnv } = await import('../../lib/bench-env.js');
  const { initBenchTelemetry } = await import('../../lib/bench-telemetry.js');
  ensureBenchEnv('product');
  initBenchTelemetry();
  process.env.DEMIURGE_API_KEY = process.env.DEMIURGE_API_KEY || 'benchmark-' + 'a'.repeat(24);
  process.env.DB_PATH = process.env.DB_PATH || ':memory:';
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'warn';
  // Stale-memory seeds historical timestamps; bypass the inactivity breaker.
  process.env.BENCH_SKIP_CIRCUIT_BREAKER = process.env.BENCH_SKIP_CIRCUIT_BREAKER || 'true';

  const cli = parseArgs(process.argv);
  const fixturePath = cli.fixturePath ?? defaultFixturePath(cli.mode);
  const fixture = await loadStaleMemoryFixture(fixturePath);

  console.log(
    `Stale Memory [${cli.mode}] seed=${cli.seed} routed=${cli.routed} → ${fixture.scenarios.length} scenarios`,
  );

  const report = await runProductBench({
    fixture,
    answerModel: cli.answerModel,
    judgeModel: cli.judgeModel,
    maxRules: cli.maxRules,
    seed: cli.seed,
    callLLM,
    customScorer: staleMemoryScorer,
    onProgress: (idx, total) => {
      if (idx % 10 === 0 || idx === total) {
        console.log(`  [${idx}/${total}] scenarios processed`);
      }
    },
  });

  const extra = summarizeStaleMemory(report);
  report.summary.extra = extra;
  console.log('\n=== Stale Memory Summary ===');
  console.log(`  Total Qs:     ${report.summary.totalQuestions}`);
  console.log(`  Correct:      ${(report.summary.accuracy * 100).toFixed(1)}%`);
  console.log(`  Outcome breakdown:`);
  console.log(`    correct:    ${(extra.correctRate! * 100).toFixed(1)}%`);
  console.log(`    partial:    ${(extra.partialRate! * 100).toFixed(1)}%`);
  console.log(`    wrong:      ${(extra.wrongRate! * 100).toFixed(1)}%`);
  console.log(`    refusal:    ${(extra.refusalRate! * 100).toFixed(1)}%`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  main().catch((err) => {
    console.error('FATAL:', err);
    process.exit(1);
  });
}

export { staleMemoryScorer, summarizeStaleMemory };
