/**
 * Risk-coverage curve for the abstention gate.
 *
 * The gate's operating point is a choice, not a target. Picking it needs the
 * whole trade visible at once, and the trade spans two populations that pull
 * in opposite directions:
 *
 *   - Answerable questions. Refusing here is a COST when the answer was right.
 *   - Hard negatives. Refusing here is a GAIN, because asserting was the bug.
 *
 * Reading either population alone gives the wrong threshold. On the 2026-06-15
 * full run, the answerable side alone argues for 0.93 (best trade ratio) while
 * the combined view puts the minimum confident-error rate near 0.98, because
 * 105 of 375 hard negatives were asserted and the gate catches almost all of
 * them between 0.96 and 0.97.
 *
 * `confidentErrors` is the product-facing number: answers delivered above the
 * threshold that were wrong, on either population. An abstention is not an
 * error here; it is the outcome the gate exists to produce.
 *
 * Pure over `CalibrationResult[]`, so it runs on archived reports as well as
 * live ones. No engine dependency, no I/O.
 */

import type { CalibrationResult } from './types.js';

/** Dense near the top because measured confidence distributions floor around 0.80. */
export const DEFAULT_THRESHOLDS: readonly number[] = [
  0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 0.92, 0.94, 0.95, 0.96, 0.97, 0.98, 0.99,
];

export interface RiskCoveragePoint {
  threshold: number;
  /** Answerable questions the gate refuses, over all answerable questions. */
  abstainRate: number;
  /** Wrong answers still asserted at or above the threshold, answerable only. */
  confidentErrorsAnswerable: number;
  /** Hard negatives still asserted at or above the threshold. Should have refused. */
  confidentErrorsHardNegative: number;
  /** Both populations. The number to minimise. */
  confidentErrors: number;
  /** `confidentErrors` over every scored row. */
  confidentErrorRate: number;
  /** Correct answers the gate refuses. The coverage cost. */
  correctAnswersLost: number;
  /** Hard negatives the gate turns from a wrong assertion into a refusal. */
  hardNegativesRescued: number;
  /**
   * Wrong answerable answers the gate refuses, over all wrong answerable answers.
   * The share of errors caught. More informative than abstainRate, which counts
   * refusals without asking whether they were the right refusals.
   */
  errorCaughtRate: number;
  /** Asserted hard negatives the gate refuses, over all asserted hard negatives. */
  hardNegativeRescueRate: number;
  /**
   * Correct answers sacrificed per error caught, across both populations. Lower
   * is better; the value rises as the threshold climbs, which is what makes the
   * operating point a judgement rather than a maximisation. Infinity when the
   * threshold catches nothing, which is the signature of a pure-loss setting.
   */
  costPerErrorCaught: number;
  /** Rows scoring correct once the gate is applied. */
  overallCorrect: number;
  overallAccuracy: number;
}

export interface RiskCoverageCurve {
  totals: {
    scored: number;
    answerable: number;
    answerableRight: number;
    answerableWrong: number;
    hardNegative: number;
    /** Hard negatives the engine asserted on instead of refusing, before any gate. */
    hardNegativeAsserted: number;
  };
  points: RiskCoveragePoint[];
  /**
   * Threshold with the fewest confident errors. Ties break toward the lower
   * abstain rate, so the cheapest of equally-safe points wins. This is a
   * summary of the curve, not a recommendation: the operating point depends on
   * what an abstention is worth relative to a confident error, which is a
   * product judgement and is not in this data.
   */
  minErrorThreshold: number;
}

/**
 * A row counts as refused by the gate when its confidence is at or below the
 * threshold. This mirrors the gate in src/answer/answer.ts exactly. If the two
 * ever diverge the curve stops predicting the gate at boundary cases, and a
 * curve that disagrees with the thing it measures is worse than no curve.
 */
function refused(row: CalibrationResult, threshold: number): boolean {
  return row.confidence <= threshold;
}

export function riskCoverageCurve(
  results: readonly CalibrationResult[],
  thresholds: readonly number[] = DEFAULT_THRESHOLDS,
): RiskCoverageCurve {
  const answerable = results.filter((r) => !r.expectRefusal);
  const hardNegative = results.filter((r) => r.expectRefusal);
  const right = answerable.filter((r) => r.correct);
  const wrong = answerable.filter((r) => !r.correct);
  /** Hard negatives the engine got wrong, meaning it answered when it should have refused. */
  const asserted = hardNegative.filter((r) => !r.correct);
  /** Hard negatives already correct stay correct at every threshold. */
  const alreadyRefused = hardNegative.length - asserted.length;

  const totals = {
    scored: results.length,
    answerable: answerable.length,
    answerableRight: right.length,
    answerableWrong: wrong.length,
    hardNegative: hardNegative.length,
    hardNegativeAsserted: asserted.length,
  };

  const points: RiskCoveragePoint[] = [...thresholds]
    .sort((a, b) => a - b)
    .map((threshold) => {
      const correctAnswersLost = right.filter((r) => refused(r, threshold)).length;
      const hardNegativesRescued = asserted.filter((r) => refused(r, threshold)).length;
      const confidentErrorsAnswerable = wrong.length - wrong.filter((r) => refused(r, threshold)).length;
      const confidentErrorsHardNegative = asserted.length - hardNegativesRescued;
      const confidentErrors = confidentErrorsAnswerable + confidentErrorsHardNegative;
      const overallCorrect = right.length - correctAnswersLost + alreadyRefused + hardNegativesRescued;
      const abstained = answerable.filter((r) => refused(r, threshold)).length;

      return {
        threshold,
        abstainRate: answerable.length === 0 ? 0 : abstained / answerable.length,
        confidentErrorsAnswerable,
        confidentErrorsHardNegative,
        confidentErrors,
        confidentErrorRate: results.length === 0 ? 0 : confidentErrors / results.length,
        correctAnswersLost,
        hardNegativesRescued,
        errorCaughtRate: wrong.length === 0 ? 0 : (wrong.length - confidentErrorsAnswerable) / wrong.length,
        hardNegativeRescueRate: asserted.length === 0 ? 0 : hardNegativesRescued / asserted.length,
        costPerErrorCaught:
          wrong.length - confidentErrorsAnswerable + hardNegativesRescued === 0
            ? Infinity
            : correctAnswersLost / (wrong.length - confidentErrorsAnswerable + hardNegativesRescued),
        overallCorrect,
        overallAccuracy: results.length === 0 ? 0 : overallCorrect / results.length,
      };
    });

  let best = points[0];
  for (const p of points) {
    if (!best) break;
    if (
      p.confidentErrors < best.confidentErrors ||
      (p.confidentErrors === best.confidentErrors && p.abstainRate < best.abstainRate)
    ) {
      best = p;
    }
  }

  return { totals, points, minErrorThreshold: best ? best.threshold : 0 };
}
