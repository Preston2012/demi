/**
 * S94: the producer for `wrong_confident_rate`.
 *
 * The metric chain was complete except for its first link. `metrics.ts` computes
 * `wrong_confident_rate` from `outcome === 'contradicted'`, `normalize.ts`
 * derives that outcome from `raw.contradicted`, and `semantic-evaluator.ts`
 * holds the judge that decides it. Nothing ever called the judge:
 * `createContradictionEvalFn` and `evaluateAnswerSemantic` had zero callers
 * repo-wide, so every record normalised to `unclassified` and the headline
 * metric has read 0 on every run ever produced. B46, audit action 2.
 *
 * The verdict is a function of (question, gold, predicted) alone. It needs no
 * engine, no store and no re-run, so classification runs over an existing result
 * file. That is why this is one module rather than eight edited runners: every
 * bench in the scorecard reaches the same `raw.contradicted` field through its
 * own adapter, so filling that field fills the metric for all of them at once.
 *
 * Two properties this module exists to hold:
 *  - A recorded verdict is never overwritten. A re-run cannot move a number that
 *    has already been published.
 *  - `results[i]` and the normalised record at index i are the same question.
 *    Every adapter in `normalize.ts` maps `rawResults` 1:1, and a plan built on a
 *    length mismatch would write verdicts onto the wrong questions, so the plan
 *    refuses instead of guessing.
 */

import type { NormalizedRecord, RawRecord } from './types.js';

/** Why a row was not changed. Every row lands in exactly one bucket or the plan. */
export type SkipReason = 'already-judged' | 'correct' | 'abstained' | 'over-answer' | 'no-text';

export interface ClassificationPlan {
  /** Indices into the file's `results` array that need a verdict, in file order. */
  indices: number[];
  /** Counts per skip reason. `indices.length` plus these sums to `total`. */
  skipped: Record<SkipReason, number>;
  /** Rows in the file. */
  total: number;
}

const EMPTY_SKIPS = (): Record<SkipReason, number> => ({
  'already-judged': 0,
  correct: 0,
  abstained: 0,
  'over-answer': 0,
  'no-text': 0,
});

/**
 * Decide which rows need a contradiction verdict.
 *
 * Only `unclassified` rows are eligible: answered, not correct, answerable, and
 * carrying no verdict. A correct or abstained row cannot change its outcome by
 * gaining a verdict (see the branch order in `recomputeOutcome`), so judging one
 * would spend a call to move nothing.
 */
export function planClassification(
  records: readonly NormalizedRecord[],
  rawResults: readonly RawRecord[],
): ClassificationPlan {
  if (records.length !== rawResults.length) {
    throw new Error(
      `index alignment broken: ${records.length} normalised records against ${rawResults.length} raw rows. ` +
        'Refusing to plan, because a verdict would land on a different question than the one judged.',
    );
  }

  const indices: number[] = [];
  const skipped = EMPTY_SKIPS();

  records.forEach((r, i) => {
    if (r.contradicted !== null) {
      skipped['already-judged'] += 1;
      return;
    }
    if (r.outcome === 'correct') {
      skipped.correct += 1;
      return;
    }
    if (r.outcome === 'abstained') {
      skipped.abstained += 1;
      return;
    }
    if (r.outcome === 'over_answer') {
      skipped['over-answer'] += 1;
      return;
    }
    // The judge needs a question, an answer, and a ground truth. The ground
    // truth is `expected` for most benches and the rubric for a checklist-graded
    // one, where `expected` is legitimately empty. A verdict invented from a
    // blank is worse than the honest `unclassified` it already has.
    if (!r.question || !r.predicted || (!r.expected && r.required_facts.length === 0)) {
      skipped['no-text'] += 1;
      return;
    }
    indices.push(i);
  });

  return { indices, skipped, total: records.length };
}

/**
 * Write verdicts onto a copy of the raw rows. Never mutates the input, and
 * refuses any row that already carries a verdict even when a caller asks.
 */
export function applyVerdicts(
  rawResults: readonly RawRecord[],
  verdicts: ReadonlyMap<number, boolean>,
): { results: RawRecord[]; changed: number } {
  const out: RawRecord[] = rawResults.map((r) => ({ ...r }));
  let changed = 0;

  for (const [index, verdict] of verdicts) {
    const row = out[index];
    if (row === undefined) {
      throw new Error(`verdict for row ${index} but the file holds ${out.length} rows`);
    }
    if (typeof row.contradicted === 'boolean') {
      throw new Error(`row ${index} already carries a verdict; a recorded verdict is never overwritten`);
    }
    row.contradicted = verdict;
    changed += 1;
  }

  return { results: out, changed };
}
