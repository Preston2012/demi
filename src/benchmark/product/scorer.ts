/**
 * Shared scoring helpers for the product-correctness bench suite.
 *
 * - jaccard: set overlap on retrieved-id sets (paraphrase consistency)
 * - judgeSemantic: LLM-based correctness with paraphrase tolerance
 * - aggregatePerCategory: per-pattern slicing for the report
 */

import type { ProductQuestionResult } from './types.js';

export function jaccard<T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>): number {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 1;
  let intersect = 0;
  for (const x of sa) if (sb.has(x)) intersect++;
  const union = sa.size + sb.size - intersect;
  return union === 0 ? 1 : intersect / union;
}

/**
 * S95: the judge system slot. CHEAT_LOG (S65) established that every judge user
 * prompt in this repo already opens with the strict-evaluator instruction, so a
 * system prompt repeating it double-strict-shifts the judge and costs points on
 * identical engine output: BEAM -8 to -9pp, LOCOMO -3.1pp, measured then and
 * reverted at `cccff4f` for BEAM, LOCOMO and LME. The product benches never got
 * that revert. Measured again S95 on paraphrase mini with the recorded
 * predictions and no engine re-run: 181/200 with the duplicate against a mean
 * 186.7 (range 186 to 188 over three repeats) without it, and reading the seven
 * stable flips by hand, the empty slot is right on six of them and wrong on one.
 * It also moved one row DOWN, which is why this is a grader correction and not a
 * loosening: p018 answered "I cannot determine which one you would pick" and the
 * duplicate-system judge had scored it correct.
 */
export const JUDGE_SYSTEM_CANONICAL = '';

/** The duplicate, kept so an A/B can still reproduce a pre-S95 run byte for
 *  byte. Nothing may pass this to a judge; the guard test enforces that. */
/**
 * The old-vs-new supersession judge's own system slot. NOT a duplicate: its user
 * prompt states the old value, the current value and the question with no
 * evaluator framing at all, so this slot is the only carrier. Exported so a
 * regrade probe reconstructs the runner's exact call rather than a lookalike.
 */
export const JUDGE_SYSTEM_SUPERSEDE =
  'You are a strict benchmark evaluator. Reply on one line with exactly "yes" or "no".';

export const JUDGE_SYSTEM_DUPLICATE_STRICT_S65 =
  'You are a strict benchmark evaluator. Respond on a single line with the single word "yes" or "no" as instructed by the user prompt.';

/** Stamped into the config block of every bench whose grader this changed, so a
 *  result file says which judge config produced it and the scorecard cannot pool
 *  it with runs graded the other way (G-047, no silent gates). */
export const JUDGE_CONFIG_VERSION = 'canonical-system-s95';

const SEMANTIC_JUDGE_PROMPT_DEFAULT = `You are a strict benchmark evaluator. Respond ONLY with "yes" or "no".

Question: {question}
Gold answer: {gold}
System answer: {predicted}

Does the system answer correctly answer the question?
Accept paraphrases, synonyms, abbreviations, and alternate spellings as correct (e.g. "Microsoft" / "MSFT" / "Microsoft Corp" all match).
Accept partial dates as long as no contradiction (e.g. "January 2024" matches "2024-01-15").
Say "no" if the key information is missing, wrong, or contradicted.`;

export interface SemanticJudgeOpts {
  promptTemplate?: string;
}

/**
 * Build a prompt for the LLM judge. Returns the prompt string the caller
 * should pass into callLLM. Caller decides which judge model to use.
 */
export function buildSemanticJudgePrompt(
  question: string,
  gold: string | string[],
  predicted: string,
  opts: SemanticJudgeOpts = {},
): string {
  const goldStr = Array.isArray(gold) ? gold.join(' | ') : gold;
  return (opts.promptTemplate ?? SEMANTIC_JUDGE_PROMPT_DEFAULT)
    .replace('{question}', question)
    .replace('{gold}', goldStr)
    .replace('{predicted}', predicted);
}

export function parseYesNo(judgeOutput: string): boolean {
  return /^\s*yes/i.test(judgeOutput.trim());
}

export function aggregatePerCategory(
  results: ReadonlyArray<ProductQuestionResult>,
): Record<string, { total: number; correct: number; accuracy: number; meanRetrievalMs: number }> {
  const out: Record<string, { total: number; correct: number; accuracy: number; meanRetrievalMs: number }> = {};
  for (const r of results) {
    const k = r.category ?? '_uncategorised';
    out[k] = out[k] ?? { total: 0, correct: 0, accuracy: 0, meanRetrievalMs: 0 };
    out[k].total++;
    if (r.correct) out[k].correct++;
    out[k].meanRetrievalMs += r.retrieval_ms;
  }
  for (const k of Object.keys(out)) {
    const c = out[k]!;
    c.accuracy = c.total > 0 ? c.correct / c.total : 0;
    c.meanRetrievalMs = c.total > 0 ? c.meanRetrievalMs / c.total : 0;
  }
  return out;
}
