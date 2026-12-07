/**
 * S94: runs the contradiction classifier over a loaded bench result file.
 *
 * Split from `classify.ts` so the decision logic stays pure and this layer owns
 * the two things that can cost money or lose data: the judge calls and the file
 * write. The judge is injected, so the whole path is exercised in tests without
 * a key and without a network call.
 *
 * The record view here is built the same way the scorecard and the gate build
 * theirs: normalize, then `applyAbstention`. Skipping that second step would
 * make the classifier see a refusal as an answered wrong row and spend a judge
 * call on it, and the plan printed to the operator would not match the rows the
 * scorecard is going to read.
 *
 * Spend discipline: `maxCalls` is a hard stop on calls MADE, not on rows
 * selected, so it caps the bill rather than the plan. A run that hits the cap
 * reports `capped` and leaves the rest of the rows honestly `unclassified`.
 */

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { normalize } from './normalize.js';
import { applyAbstention } from './abstention.js';
import { planClassification, applyVerdicts } from './classify.js';
import type { ClassificationPlan } from './classify.js';
import type { BenchFile, NormalizedRecord, RawRecord } from './types.js';

/** The contradiction judge, shaped like `ContradictionFn` in semantic-evaluator. */
export type ClassifyJudge = (actualAnswer: string, expectedAnswer: string, requiredFacts: string[]) => Promise<boolean>;

/** Build the record view exactly as the scorecard pipeline does. */
export function viewRecords(file: BenchFile, correctThreshold: number): NormalizedRecord[] {
  const records = normalize(file, { correctThreshold });
  applyAbstention(records, {});
  return records;
}

/** What a run would judge, without judging anything. The pre-spend probe. */
export function planFile(file: BenchFile, correctThreshold: number): ClassificationPlan {
  return planClassification(viewRecords(file, correctThreshold), file.rawResults);
}

export interface ClassifyFileOptions {
  judge: ClassifyJudge;
  /** Matches the scorecard default; only beam reads it (nugget score cutoff). */
  correctThreshold: number;
  /** Hard cap on judge calls made by this file. */
  maxCalls: number;
  onProgress?: (callsMade: number, callsPlanned: number) => void;
}

export interface ClassifyFileResult {
  plan: ClassificationPlan;
  calls: number;
  contradicted: number;
  incomplete: number;
  errors: number;
  firstError: string | null;
  /** True when the cap stopped the run before the plan was finished. */
  capped: boolean;
  /** The rows with verdicts applied. Not written anywhere by this function. */
  results: RawRecord[];
}

export async function classifyFile(file: BenchFile, opts: ClassifyFileOptions): Promise<ClassifyFileResult> {
  const records = viewRecords(file, opts.correctThreshold);
  const plan = planClassification(records, file.rawResults);

  const verdicts = new Map<number, boolean>();
  let calls = 0;
  let contradicted = 0;
  let errors = 0;
  let firstError: string | null = null;
  const planned = Math.min(plan.indices.length, opts.maxCalls);

  for (const index of plan.indices) {
    if (calls >= opts.maxCalls) break;
    const record = records[index];
    if (record === undefined) throw new Error(`planned index ${index} is out of range`);
    calls += 1;
    try {
      // S94: the rubric goes in as requiredFacts, which the judge already uses as
      // ground truth in preference to `expected`. On a rubric-graded row that is
      // the only ground truth there is.
      // `??` is wrong here: the beam adapter sets `expected` to '' rather than
      // null on a rubric-graded row, and an empty string is not nullish, so the
      // judge would have been handed a blank ground truth on all 120 of them.
      // Caught by the test, not by review.
      const groundTruth = record.expected || record.required_facts.join('; ');
      const verdict = await opts.judge(record.predicted ?? '', groundTruth, record.required_facts);
      verdicts.set(index, verdict);
      if (verdict) contradicted += 1;
    } catch (err) {
      // A failed call records nothing. An unanswered row stays `unclassified`,
      // which is the honest state; inventing a `false` here would report a
      // hallucination rate the judge never returned.
      errors += 1;
      if (firstError === null) firstError = err instanceof Error ? err.message : String(err);
    }
    opts.onProgress?.(calls, planned);
  }

  const { results } = applyVerdicts(file.rawResults, verdicts);

  return {
    plan,
    calls,
    contradicted,
    incomplete: verdicts.size - contradicted,
    errors,
    firstError,
    capped: calls < plan.indices.length,
    results,
  };
}

export interface ClassificationStamp {
  classified_at: string;
  judge: string;
  source_file: string;
  rows_judged: number;
  contradicted: number;
  incomplete: number;
  errors: number;
  capped: boolean;
}

/**
 * Re-read the source JSON, swap in the classified rows, and write the result
 * atomically. Re-reading rather than reconstructing keeps every field the loader
 * ignores (summary, manifest, config) byte-identical.
 */
export function writeClassified(
  sourcePath: string,
  outPath: string,
  results: RawRecord[],
  stamp: ClassificationStamp,
): void {
  if (/(^|\/)scorecard\/baselines\//.test(outPath)) {
    throw new Error(
      `refusing to write into scorecard/baselines: ${outPath}. Baselines move only through rebaseline.ts`,
    );
  }
  const json = JSON.parse(readFileSync(sourcePath, 'utf8')) as Record<string, unknown>;
  const existing = json.results;
  if (!Array.isArray(existing) || existing.length !== results.length) {
    throw new Error(
      `source ${sourcePath} holds ${Array.isArray(existing) ? existing.length : 'no'} rows but ${results.length} were classified`,
    );
  }
  json.results = results;
  json.contradiction_classification = stamp;

  const tmp = `${outPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(json, null, 2)}\n`);
  renameSync(tmp, outPath);
}

export interface ClassifyArgs {
  resultsPath: string;
  apply: boolean;
  maxCalls: number;
  inPlace: boolean;
  outPath: string | null;
  correctThreshold: number;
}

export type ParsedClassifyArgs = { ok: true; args: ClassifyArgs } | { ok: false; error: string };

/**
 * Parse the CLI flags. Lives here rather than in the script so the argument
 * contract is type-checked and unit-tested like the rest of the module.
 *
 * `--apply` is opt-in on purpose: without it the command is a pre-spend probe
 * that prints the exact number of judge calls it would make and writes nothing.
 */
export function parseClassifyArgs(argv: readonly string[]): ParsedClassifyArgs {
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };

  const resultsPath = value('--results');
  if (!resultsPath || resultsPath.startsWith('--')) {
    return { ok: false, error: '--results <file|dir> is required' };
  }

  const maxCallsRaw = value('--max-calls') ?? '200';
  const maxCalls = Number.parseInt(maxCallsRaw, 10);
  if (!Number.isFinite(maxCalls) || maxCalls < 1) {
    return { ok: false, error: `--max-calls must be a positive integer, got ${maxCallsRaw}` };
  }

  const thresholdRaw = value('--correct-threshold') ?? '0.5';
  const correctThreshold = Number.parseFloat(thresholdRaw);
  if (!Number.isFinite(correctThreshold) || correctThreshold < 0 || correctThreshold > 1) {
    return { ok: false, error: `--correct-threshold must be between 0 and 1, got ${thresholdRaw}` };
  }

  const inPlace = argv.includes('--in-place');
  const outRaw = value('--out');
  const outPath = outRaw && !outRaw.startsWith('--') ? outRaw : null;
  if (inPlace && outPath) {
    return { ok: false, error: '--in-place and --out are mutually exclusive' };
  }

  return {
    ok: true,
    args: { resultsPath, apply: argv.includes('--apply'), maxCalls, inPlace, outPath, correctThreshold },
  };
}

/** Default destination when neither --in-place nor --out is given. */
export function defaultOutPath(sourcePath: string): string {
  return sourcePath.replace(/\.json$/, '') + '.classified.json';
}
