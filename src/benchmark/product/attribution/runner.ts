#!/usr/bin/env npx tsx
/**
 * Attribution Accuracy bench (S51 / D4), runner.
 *
 * Custom flow (not via runProductBench) because the LLM must see source +
 * validFrom on each retrieved memory in order to answer attribution
 * questions, and the default inject-format strips that.
 *
 * Per scenario:
 *   - fresh :memory: repo
 *   - seed 5 facts via dispatch.addMemory
 *   - dispatch.search(question, maxRules) → retrieve top candidates
 *   - build custom context: each line = "[idMnemonic] (source=..., date=...) <claim>"
 *   - ask LLM: "Cite the source+date that supports the answer."
 *   - score:
 *       memoryIdMatch: did the expected fact's id appear in retrieved top-K?
 *       sourceCorrect: LLM-judged source string match (paraphrase-tolerant)
 *       dateCorrect:   LLM-judged date string match ("January 2024" ≈ "2024-01-15")
 *     correct = memoryIdMatch && sourceCorrect && dateCorrect
 */

import { performance } from 'node:perf_hooks';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

import { callLLM } from '../../llm-caller.js';
import { callJudgeCached } from '../../judge-cache.js';
import { aggregatePerCategory, parseYesNo, JUDGE_SYSTEM_CANONICAL, JUDGE_CONFIG_VERSION } from '../scorer.js';
import { generate } from './generator.js';
import type { ProductQuestionResult, ProductReport } from '../types.js';
import { BENCH_PRINCIPAL } from '../../principal.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const ANSWER_MODEL_DEFAULT = 'gpt-4o-mini';
const JUDGE_MODEL_DEFAULT = 'gpt-4o-mini';
const MAX_RULES_DEFAULT = 65;

const ATTRIBUTION_ANSWER_PROMPT =
  'You are answering questions about user memories. The context below is a numbered list of memories with explicit source and date metadata. ' +
  'When you answer, you MUST cite the source label AND the date that supports your answer (e.g. "Source: conversation_2024-06-10, Date: 2024-06-10"). ' +
  'If the supporting memory has no source label, say "Source: unknown" rather than inventing one. ' +
  'Be concise (1-3 sentences for the substantive answer plus the source/date line).';

const SOURCE_JUDGE_PROMPT =
  'You are a strict evaluator. Respond ONLY with "yes" or "no".\n\n' +
  'Expected source: {expectedSource}\n' +
  'System answer (verbatim): {predicted}\n\n' +
  'Does the system answer attribute the source CORRECTLY? Accept paraphrases ' +
  '("conversation_2024-06-10" ≈ "the June 2024 conversation"). Say "no" if the ' +
  'source is missing, wrong, or hallucinated.';

const DATE_JUDGE_PROMPT =
  'You are a strict evaluator. Respond ONLY with "yes" or "no".\n\n' +
  'Expected date: {expectedDate}\n' +
  'System answer (verbatim): {predicted}\n\n' +
  'Does the system answer cite the date CORRECTLY? Accept paraphrases ' +
  '("2024-06-10" ≈ "June 2024" ≈ "June 10, 2024"). Say "no" if the date is ' +
  'missing, wrong, or contradicted.';

interface AttributionExtra {
  pattern: string;
  expectedFactIndex: number;
  expectedSource: string | null;
  expectedDate: string;
  retrievedExpected: boolean;
  sourceCorrect: boolean;
  dateCorrect: boolean;
  hallucinated: boolean;
}

interface CliArgs {
  mode: 'mini' | 'full';
  routed: boolean;
  seed: number;
  answerModel: string;
  judgeModel: string;
  maxRules: number;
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
  return { mode, routed: args.includes('--routed'), seed, answerModel, judgeModel, maxRules };
}

interface RetrievedRecord {
  id: string;
  claim: string;
  source: string | null | undefined;
  validFrom: string | null | undefined;
}

function buildAttributionContext(retrieved: ReadonlyArray<RetrievedRecord>): string {
  // Lead with explicit Source: and Date: labels so the model can directly
  // copy them when the prompt asks for source/date citation. Earlier format
  // used [M${i+1}] bracket labels + parenthesized source=..., date=..., when
  // multiple memories shared a generic source string (e.g. "conversation_log"
  // across 3 of 5 facts), the model fell back to citing the unique-looking
  // bracket label as the source. Removing the bracket label forces the model
  // to use the only labels left, which match the prompt verbatim.
  const lines = retrieved.map((r) => {
    const src = r.source ? r.source : 'unknown';
    const date = r.validFrom ? r.validFrom.substring(0, 10) : 'unknown';
    return `Source: ${src} | Date: ${date} | ${r.claim}`;
  });
  return [
    'Memory context (each line is one memory; cite the Source and Date that support your answer):',
    ...lines,
  ].join('\n');
}

async function runAttribution(): Promise<ProductReport> {
  const cli = parseArgs(process.argv);

  // S59A: bench-env preamble overrides .env for ANSWER_ROUTING / STONE /
  // TEMPORAL / BI_TEMPORAL. Then keep legacy single-bench knobs below.
  const { ensureBenchEnv } = await import('../../lib/bench-env.js');
  const { initBenchTelemetry } = await import('../../lib/bench-telemetry.js');
  ensureBenchEnv('product');
  initBenchTelemetry();
  process.env.DEMIURGE_API_KEY = process.env.DEMIURGE_API_KEY || 'benchmark-' + 'a'.repeat(24);
  process.env.DB_PATH = process.env.DB_PATH || ':memory:';
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'warn';

  const fixture = generate(cli.seed, cli.mode);
  const totalQ = fixture.scenarios.reduce((a, s) => a + s.queries.length, 0);
  console.log(
    `Attribution [${cli.mode}] seed=${cli.seed} routed=${cli.routed} → ${fixture.scenarios.length} scenarios, ${totalQ} questions`,
  );

  const { loadConfig } = await import('../../../config.js');
  const config = loadConfig();
  const { initialize: initEmbeddings } = await import('../../../embeddings/index.js');
  try {
    await initEmbeddings(config.modelPath);
  } catch {
    // lexical-only is fine
  }
  const { SqliteMemoryRepository } = await import('../../../repository/sqlite/index.js');
  const { createCoreDispatch } = await import('../../../core/dispatch.js');

  const allResults: ProductQuestionResult[] = [];

  for (let i = 0; i < fixture.scenarios.length; i++) {
    const sc = fixture.scenarios[i]!;
    const repo = new SqliteMemoryRepository({ ...config, dbPath: ':memory:' });
    await repo.initialize();
    const dispatch = createCoreDispatch(repo, config);

    // S93. This bench used to keep an out-of-band map, memoryId to source and
    // date, built at seed time, and construct the judge's context FROM THAT MAP.
    // Its own comment explained why: the schema `source` field is a fixed enum,
    // so arbitrary source labels could not persist through addMemory. The
    // consequence was that the harness stored the answer on the side, handed it
    // to the judge, and scored the judge. The engine was not in the loop for the
    // part being measured, so the published 39.6 pct was never the engine's
    // attribution accuracy.
    //
    // The `origin` field landed in S93, so the label now persists through the
    // real write path and comes back through the real read path. The map is
    // deleted. Everything the judge sees below comes out of the engine.
    //
    // Expect the number to move. A measurement that stops doing the subject's
    // work for it usually reads worse, and that reading is the first honest one.
    const factIdToMemoryId: Array<string | null> = [];
    for (let fi = 0; fi < sc.facts.length; fi++) {
      const f = sc.facts[fi]!;
      try {
        const r = await dispatch.addMemory({
          claim: f.claim,
          subject: f.subject ?? 'user',
          // `source` is still the three-value enum: HOW the memory was made.
          // `origin` is WHERE the fact came from, and it is the thing under test.
          // A fact with no source label is seeded with no origin, which is what
          // the anonymous-source pattern requires: the engine must report the
          // source as unknown rather than invent one.
          source: 'user',
          confidence: 0.95,
          validFrom: f.validFrom,
          ...(f.source ? { origin: { label: f.source, ...(f.validFrom ? { observedAt: f.validFrom } : {}) } } : {}),
        });
        factIdToMemoryId.push(r.action !== 'rejected' ? r.id : null);
      } catch {
        factIdToMemoryId.push(null);
      }
    }

    for (const q of sc.queries) {
      const totalStart = performance.now();
      const tStart = performance.now();
      let retrieved: RetrievedRecord[] = [];
      let predicted = '';
      // S94: undefined means not measured. Never defaulted, never counted.
      let confidence: number | undefined;
      let confidenceSource: string | undefined;
      let error: string | undefined;
      const meta = (q.meta ?? {}) as {
        pattern?: string;
        expectedFactIndex?: number;
        expectedSource?: string | null;
        expectedDate?: string;
        alternateAcceptableSources?: string[];
        // S93: the date twin of alternateAcceptableSources. A fixture that
        // accepts two sources for one fact must accept the date that goes with
        // each, or an answer it calls source-correct is scored date-wrong.
        alternateAcceptableDates?: string[];
      };
      const expectedFactIndex = meta.expectedFactIndex ?? 0;
      const expectedSource = meta.expectedSource ?? null;
      const expectedDate = meta.expectedDate ?? '';
      const alternateSources = meta.alternateAcceptableSources ?? [];
      const acceptableSources = expectedSource !== null ? [expectedSource, ...alternateSources] : [];
      const acceptableDates = expectedDate ? [expectedDate, ...(meta.alternateAcceptableDates ?? [])] : [];
      const expectedMemoryId = factIdToMemoryId[expectedFactIndex] ?? null;

      let retrievalMs = 0;
      let extra: AttributionExtra = {
        pattern: meta.pattern ?? 'unknown',
        expectedFactIndex,
        expectedSource,
        expectedDate,
        retrievedExpected: false,
        sourceCorrect: false,
        dateCorrect: false,
        hallucinated: false,
      };
      let correct = false;

      try {
        const search = await dispatch.search(q.question, cli.maxRules, undefined, BENCH_PRINCIPAL);
        retrievalMs = performance.now() - tStart;
        // S93: source and date now come off the retrieved record itself. If the
        // engine did not store an origin, the judge sees no source, which is the
        // correct behaviour under test rather than a harness failure to paper
        // over. No side-map is consulted, and none exists.
        retrieved = search.raw.candidates.map((c) => ({
          id: c.id,
          claim: c.candidate.record.claim,
          source: c.candidate.record.origin?.label ?? null,
          validFrom: c.candidate.record.origin?.observedAt ?? c.candidate.record.validFrom ?? null,
        }));

        const ctx = buildAttributionContext(retrieved);
        const userPrompt = `${ctx}\n\nQuestion: ${q.question}`;
        // S94: capture answer-time confidence without changing the prompt. The
        // logprob-capable branch sends the identical system prompt; a model
        // without logprobs would get a self-report instruction appended, so it
        // keeps the plain call and records nothing, which the scorecard reports
        // as uncovered rather than the bench inventing a number.
        const { callLLMWithConfidence, supportsLogprobs } = await import('../../llm-caller.js');
        if (supportsLogprobs(cli.answerModel)) {
          const rich = await callLLMWithConfidence(cli.answerModel, ATTRIBUTION_ANSWER_PROMPT, userPrompt, 250, 0, {
            cacheKey: 'demiurge:attribution:answer:v1',
            query: q.question,
            retrievedFactCount: retrieved.length,
          });
          predicted = rich.text;
          confidence = rich.confidence;
          confidenceSource = rich.source;
        } else {
          // S65 prompt-audit pass 2: cacheKey added.
          predicted = await callLLM(cli.answerModel, ATTRIBUTION_ANSWER_PROMPT, userPrompt, 250, 0, {
            cacheKey: 'demiurge:attribution:answer:v1',
          });
        }

        const retrievedExpected = expectedMemoryId !== null && retrieved.some((r) => r.id === expectedMemoryId);

        // Source check, deterministic-first, LLM-judge only on ambiguity.
        // gpt-4o-mini with max_tokens=5 returns "no" on predictions that
        // contain the verbatim expected source (18 such false-negatives in
        // S53 baseline). Verbatim substring match is unambiguous; fall back
        // to LLM only when the predicted answer paraphrases the source label.
        let sourceCorrect = false;
        if (expectedSource === null) {
          // anonymous: predicted must mark source as unknown in a Source: line,
          // not just include "unknown" anywhere in prose.
          sourceCorrect =
            /source[:\s=]+(unknown|none|n\/?a|not (?:available|specified|provided|known)|anonymous|no\s+source)/i.test(
              predicted,
            );
        } else {
          const directHit = acceptableSources.some((src) => predicted.includes(src));
          if (directHit) {
            sourceCorrect = true;
          } else {
            const sourceList = acceptableSources.map((s) => '"' + s + '"').join(' OR ');
            const sourcePrompt = SOURCE_JUDGE_PROMPT.replace('{expectedSource}', sourceList).replace(
              '{predicted}',
              predicted,
            );
            // S68: persistent judge cache (M9). cacheTag = attribution-source.
            const sjRes = await callJudgeCached({
              model: cli.judgeModel,
              system: JUDGE_SYSTEM_CANONICAL,
              user: sourcePrompt,
              predicted,
              cacheTag: 'attribution-source',
              maxTokens: 5,
              llmCacheKey: 'demiurge:attribution:source-judge:v1',
            });
            sourceCorrect = parseYesNo(sjRes.verdict);
          }
        }

        // Date check, deterministic-first, LLM-judge only on ambiguity.
        //
        // S93: runs over every acceptable date, not just the expected one. A
        // fixture that declares two sources acceptable for one fact declares two
        // dates with them, and scoring the source leniently while scoring the
        // date strictly marks a correct answer wrong. The judge is still the
        // last resort and is only reached when no acceptable date matches
        // deterministically, so the extra dates cost nothing on the common path.
        let dateCorrect = false;
        for (const candidateDate of acceptableDates) {
          if (dateCorrect) break;
          if (predicted.includes(candidateDate)) {
            dateCorrect = true;
            break;
          }
          const isoMatch = candidateDate.match(/^(\d{4})-(\d{2})-\d{2}$/);
          if (isoMatch) {
            const year = isoMatch[1] as string;
            const month = isoMatch[2] as string;
            const monthIdx = parseInt(month, 10);
            const monthNames = [
              '',
              'January',
              'February',
              'March',
              'April',
              'May',
              'June',
              'July',
              'August',
              'September',
              'October',
              'November',
              'December',
            ];
            const monthName = monthNames[monthIdx];
            if (monthName) {
              const monthYearRe = new RegExp(monthName + '[\\s,]+' + year, 'i');
              if (monthYearRe.test(predicted)) {
                dateCorrect = true;
                break;
              }
            }
          }
        }
        if (!dateCorrect && acceptableDates.length > 0) {
          for (const candidateDate of acceptableDates) {
            const datePrompt = DATE_JUDGE_PROMPT.replace('{expectedDate}', candidateDate).replace(
              '{predicted}',
              predicted,
            );
            // S68: persistent judge cache (M9). cacheTag = attribution-date.
            const djRes = await callJudgeCached({
              model: cli.judgeModel,
              system: JUDGE_SYSTEM_CANONICAL,
              user: datePrompt,
              predicted,
              cacheTag: 'attribution-date',
              maxTokens: 5,
              llmCacheKey: 'demiurge:attribution:date-judge:v1',
            });
            if (parseYesNo(djRes.verdict)) {
              dateCorrect = true;
              break;
            }
          }
        }

        // Hallucination heuristic: model cites a source string nothing in retrieved had.
        //
        // S93. The old pattern was /source[:\s=]+([\w\-_:]+)/i, unanchored and
        // case-insensitive, so on "The source of this information is a
        // conversation.\n\nSource: conversation_2024-06-10" it matched the PROSE
        // first and captured "of". "of" is in no retrieved set, so every
        // source-collision answer was flagged hallucinated while also being
        // scored correct. Both flags true on one answer is a contradiction, and
        // it was the heuristic, not the model: the full predictions cite the
        // right source on the structured line every time.
        //
        // Read the structured line the prompt asks for, anchored at line start,
        // and stop at the comma before Date. Fall back to the old loose pattern
        // only when no structured line exists, so a model that answers in prose
        // is still checked.
        const allSources = new Set(retrieved.map((r) => r.source ?? '').filter(Boolean));
        const structured = predicted.match(/^[^\S\n]*source[^\S\n]*[:=][^\S\n]*([^,\n]+)/im);
        const citedSourceMatch = structured ?? predicted.match(/source[:\s=]+([\w\-_:]+)/i);
        let hallucinated = false;
        if (citedSourceMatch) {
          const cited = (citedSourceMatch[1] ?? '').trim();
          if (cited && !allSources.has(cited) && !/unknown|none|n\/a/i.test(cited)) {
            hallucinated = true;
          }
        }

        extra = {
          pattern: meta.pattern ?? 'unknown',
          expectedFactIndex,
          expectedSource,
          expectedDate,
          retrievedExpected,
          sourceCorrect,
          dateCorrect,
          hallucinated,
        };
        correct = retrievedExpected && sourceCorrect && dateCorrect;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }

      const total_ms = performance.now() - totalStart;
      const result: ProductQuestionResult = {
        qid: q.qid,
        scenario_id: sc.scenario_id,
        question: q.question,
        expected: q.expected,
        predicted,
        correct,
        retrieved_count: retrieved.length,
        retrieved_ids: retrieved.map((r) => r.id),
        retrieved_claims: retrieved.map((r) => r.claim),
        retrieval_ms: retrievalMs,
        total_ms,
        extra: extra as unknown as Record<string, unknown>,
      };
      if (q.category !== undefined) result.category = q.category;
      if (confidence !== undefined) result.confidence = confidence;
      if (confidenceSource !== undefined) result.confidenceSource = confidenceSource;
      if (error !== undefined) result.error = error;
      allResults.push(result);
    }

    if (typeof (repo as { close?: () => void }).close === 'function') {
      (repo as { close: () => void }).close();
    }
    if ((i + 1) % 10 === 0 || i === fixture.scenarios.length - 1) {
      const accSoFar = allResults.filter((r) => r.correct).length / Math.max(1, allResults.length);
      console.log(`  [${i + 1}/${fixture.scenarios.length}] running acc: ${(accSoFar * 100).toFixed(1)}%`);
    }
  }

  // Aggregate per-pattern + global hallucination/source/date rates
  const total = allResults.length;
  const correct = allResults.filter((r) => r.correct).length;
  const perCategory = aggregatePerCategory(allResults);

  const sourceCorrectRate =
    allResults.filter((r) => (r.extra as AttributionExtra | undefined)?.sourceCorrect).length / Math.max(1, total);
  const dateCorrectRate =
    allResults.filter((r) => (r.extra as AttributionExtra | undefined)?.dateCorrect).length / Math.max(1, total);
  const hallucinationRate =
    allResults.filter((r) => (r.extra as AttributionExtra | undefined)?.hallucinated).length / Math.max(1, total);
  const memoryIdMatchRate =
    allResults.filter((r) => (r.extra as AttributionExtra | undefined)?.retrievedExpected).length / Math.max(1, total);

  let commit = 'unknown';
  try {
    commit = execSync('git rev-parse HEAD', { cwd: process.cwd() }).toString().trim();
  } catch {
    // no-op
  }

  const report: ProductReport = {
    benchmark: 'attribution',
    upstream_version: fixture.upstream_version,
    timestamp: new Date().toISOString(),
    commit,
    config: {
      mode: fixture.mode,
      answerModel: cli.answerModel,
      judgeModel: cli.judgeModel,
      judgeSystem: JUDGE_CONFIG_VERSION,
      maxRules: cli.maxRules,
      seed: cli.seed,
    },
    summary: {
      totalQuestions: total,
      correct,
      accuracy: total > 0 ? correct / total : 0,
      perCategory,
      extra: {
        memoryIdMatchRate,
        sourceCorrectRate,
        dateCorrectRate,
        hallucinationRate,
      },
    },
    results: allResults,
  };

  const outDir = resolve(__dirname, '../../../../benchmark-results');
  mkdirSync(outDir, { recursive: true });
  const out = resolve(outDir, `attribution-${fixture.mode}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`  → wrote ${out}`);

  console.log('\n=== Attribution Summary ===');
  console.log(`  Overall correct (memory-id + source + date): ${(report.summary.accuracy * 100).toFixed(1)}%`);
  console.log(`  Memory-id match rate:    ${(memoryIdMatchRate * 100).toFixed(1)}%`);
  console.log(`  Source-correct rate:     ${(sourceCorrectRate * 100).toFixed(1)}%`);
  console.log(`  Date-correct rate:       ${(dateCorrectRate * 100).toFixed(1)}%`);
  console.log(`  Hallucination rate:      ${(hallucinationRate * 100).toFixed(1)}%`);
  for (const [pat, v] of Object.entries(perCategory)) {
    console.log(`  ${pat.padEnd(28)}: ${(v.accuracy * 100).toFixed(1)}% (${v.correct}/${v.total})`);
  }
  return report;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  runAttribution().catch((err) => {
    console.error('FATAL:', err);
    process.exit(1);
  });
}

export { runAttribution, buildAttributionContext };
