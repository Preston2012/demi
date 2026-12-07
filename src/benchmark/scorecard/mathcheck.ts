/**
 * S94: the math-check layer.
 *
 * Built after three wrong numeric claims in one session, all caught by Preston
 * rather than by anything mechanical. Each had the same shape, and none of them
 * was an arithmetic slip:
 *
 *  1. "Seeding is 6x faster." Compared a fresh-store batch (6.2 ms per write at
 *     3,227 rows) against a large-store batch (51.8 ms at 15,410). Different
 *     store size, so the ratio measured the size, not the fix. At matched size
 *     the real figure was 46.3 to 34.7, about 25 percent.
 *  2. "The perf test would have caught the regression." Reverted the query but
 *     not the index, so the test passed against code that still carried half the
 *     fix. The control was incomplete.
 *  3. "The knee is 0.933." An argmax read off a flat maximum, elbow score 0.536
 *     against a 0.533 runner-up, which moved 21 points of abstention between two
 *     runs with identical separation.
 *
 * And one more from the same day: a separation statistic computed over a sample
 * where 150 of 200 values were the identical default 0.8000.
 *
 * So the failure is never the arithmetic. It is comparing two numbers that were
 * not measured under the same conditions, or computing a statistic over a sample
 * whose shape cannot support it. These functions refuse both, and they refuse
 * loudly: a blocked comparison returns a reason, never a silent null (G-047).
 */

/** A measurement plus the conditions it was taken under. */
export interface Measurement {
  label: string;
  value: number;
  /**
   * Everything that was true when this number was produced. Two measurements
   * are comparable only when every covariate matches except the ones named as
   * the variable under test.
   */
  covariates: Record<string, string | number>;
}

export interface ComparisonRefusal {
  ok: false;
  reason: string;
  mismatched: string[];
}

export interface ComparisonResult {
  ok: true;
  ratio: number;
  delta: number;
  /** The covariate the comparison is allowed to vary. */
  varying: string[];
  /** Rendered one-line statement, safe to quote. */
  statement: string;
}

/**
 * Compare two measurements, refusing when a covariate that was not declared as
 * the variable under test differs between them.
 *
 * This is the guard for failure 1. A ratio between measurements taken at
 * different store sizes, on different hosts, or at different commits describes
 * the difference in conditions, not the difference in the thing being measured.
 */
export function compareMeasurements(
  a: Measurement,
  b: Measurement,
  varying: string[] = [],
): ComparisonResult | ComparisonRefusal {
  const keys = new Set([...Object.keys(a.covariates), ...Object.keys(b.covariates)]);
  const mismatched: string[] = [];
  for (const k of keys) {
    if (varying.includes(k)) continue;
    if (a.covariates[k] !== b.covariates[k]) mismatched.push(k);
  }

  if (mismatched.length > 0) {
    const detail = mismatched
      .map((k) => `${k}: ${String(a.covariates[k] ?? 'absent')} vs ${String(b.covariates[k] ?? 'absent')}`)
      .join(', ');
    return {
      ok: false,
      mismatched,
      reason:
        `refusing to compare ${a.label} with ${b.label}: ${detail}. ` +
        'A ratio across differing conditions measures the conditions. ' +
        `Declare it as varying if it is the variable under test, or match it and measure again.`,
    };
  }

  if (a.value === 0) {
    return { ok: false, mismatched: [], reason: `refusing to divide by a zero baseline (${a.label} is 0)` };
  }

  const ratio = b.value / a.value;
  const varyDesc = varying.length > 0 ? ` (varying: ${varying.join(', ')})` : ' (all conditions matched)';
  return {
    ok: true,
    ratio,
    delta: b.value - a.value,
    varying,
    statement: `${a.label} ${a.value} to ${b.label} ${b.value}: ${ratio.toFixed(2)}x${varyDesc}`,
  };
}

export interface SampleShape {
  n: number;
  distinct: number;
  min: number;
  max: number;
  median: number;
  mean: number;
  /** The most frequent value and how much of the sample it holds. */
  modeValue: number;
  modeShare: number;
  /**
   * Accuracy inside the mode minus accuracy outside it, when correctness was
   * supplied. Near zero means the mode carries no information and is a default.
   * Null means the test did not run.
   */
  modeDiscrimination: number | null;
  /** Reasons this sample cannot support a statistic. Empty means it can. */
  warnings: string[];
}

export interface SampleShapeOptions {
  /** Below this, a statistic over the sample is noise. */
  minN?: number;
  /** Above this share on one value, the mode is worth testing. Share alone does
   *  NOT decide: see `correct`. */
  maxModeShare?: number;
  /**
   * Correctness aligned with `values`, one per value.
   *
   * Without it a dominant mode can only be reported, not judged, because share
   * alone cannot separate a recorded default from a real ceiling. clonemem sits
   * at exactly 1.0 for 69 pct of its rows and is 100 pct accurate there, which
   * is a single-token multiple-choice answer the model is certain about. The
   * contaminated ece-brier run sits at exactly 0.8 for 75 pct of its rows and is
   * LESS accurate there than elsewhere, which is a penalty being recorded.
   */
  correct?: readonly boolean[];
  /**
   * How far in-mode accuracy must sit from out-of-mode accuracy for the mode to
   * count as carrying information. Stated, not implicit, because it is a
   * judgement: the two real cases measured 5.6 and 21.2 points apart.
   */
  minModeDiscrimination?: number;
}

/**
 * Describe a sample before any statistic is computed over it.
 *
 * This is the guard for the contaminated-separation failure. A mean over a
 * sample where one value holds three quarters of the mass is a description of
 * that default, and it reads exactly like a real measurement.
 */
export function describeSample(values: readonly number[], opts: SampleShapeOptions = {}): SampleShape {
  const minN = opts.minN ?? 20;
  const maxModeShare = opts.maxModeShare ?? 0.5;
  const warnings: string[] = [];

  if (values.length === 0) {
    return {
      n: 0,
      distinct: 0,
      min: 0,
      max: 0,
      median: 0,
      mean: 0,
      modeValue: 0,
      modeShare: 0,
      modeDiscrimination: null,
      warnings: ['empty sample: no statistic can be computed'],
    };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let modeValue = sorted[0]!;
  let modeCount = 0;
  for (const [v, c] of counts) {
    if (c > modeCount) {
      modeValue = v;
      modeCount = c;
    }
  }
  const modeShare = modeCount / values.length;

  if (values.length < minN) {
    warnings.push(`n=${values.length} is under ${minN}; a statistic here is noise, not a finding`);
  }

  // Does the mode carry information? A recorded default cannot: rows sitting on
  // it are no more accurate than rows elsewhere. A real ceiling can, and does.
  const minDiscrimination = opts.minModeDiscrimination ?? 0.1;
  let modeDiscrimination: number | null = null;
  const correct = opts.correct;
  if (correct !== undefined && correct.length === values.length) {
    const inMode: boolean[] = [];
    const outMode: boolean[] = [];
    values.forEach((v, i) => (v === modeValue ? inMode : outMode).push(correct[i] === true));
    if (inMode.length > 0 && outMode.length > 0) {
      const rate = (xs: boolean[]): number => xs.filter(Boolean).length / xs.length;
      modeDiscrimination = rate(inMode) - rate(outMode);
    }
  }

  if (modeShare > maxModeShare) {
    if (modeDiscrimination === null) {
      warnings.push(
        `one value (${modeValue}) holds ${(100 * modeShare).toFixed(0)} pct of the sample. ` +
          'Whether that is a recorded default or a real ceiling CANNOT BE DECIDED here: no correctness was supplied, ' +
          'and share alone does not separate the two',
      );
    } else if (Math.abs(modeDiscrimination) < minDiscrimination) {
      warnings.push(
        `one value (${modeValue}) holds ${(100 * modeShare).toFixed(0)} pct of the sample and carries no information ` +
          `(accuracy inside it differs from outside by ${(100 * modeDiscrimination).toFixed(1)} points, under the ` +
          `${(100 * minDiscrimination).toFixed(0)} needed): a dominant mode is a default being recorded, not a ` +
          'distribution being measured',
      );
    }
    // A dominant mode that DOES discriminate is a real ceiling, and saying
    // nothing about it is correct. clonemem is 100 pct accurate on its mode.
  }
  if (counts.size === 1) {
    warnings.push('every value is identical; there is nothing to describe');
  }

  return {
    n: values.length,
    distinct: counts.size,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    median: sorted[Math.floor(sorted.length / 2)]!,
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    modeValue,
    modeShare,
    modeDiscrimination,
    warnings,
  };
}

export interface ArgmaxStability<T> {
  winner: T;
  winnerScore: number;
  runnerUp: T | null;
  runnerUpScore: number | null;
  /** Winner score minus runner-up, as a fraction of the winner. */
  relativeGap: number | null;
  /** True when the top is flat enough that one observation could reorder it. */
  flat: boolean;
  warnings: string[];
}

/**
 * Pick a maximum and report how sharp it is.
 *
 * This is the guard for failure 3. An argmax with a near-tied runner-up is a
 * plateau, and reporting the top of a plateau as "the optimum" is how a
 * threshold gets deployed on noise. The runner-up is never optional output.
 */
export function argmaxStability<T>(
  items: readonly T[],
  score: (item: T) => number,
  flatThreshold = 0.05,
): ArgmaxStability<T> | null {
  if (items.length === 0) return null;
  const scored = items.map((item) => ({ item, s: score(item) })).sort((a, b) => b.s - a.s);
  const top = scored[0]!;
  const second = scored[1] ?? null;
  const relativeGap = second && top.s !== 0 ? (top.s - second.s) / Math.abs(top.s) : null;
  const flat = relativeGap !== null && relativeGap < flatThreshold;

  const warnings: string[] = [];
  if (second === null) {
    warnings.push('only one candidate; there is no maximum to be confident about');
  } else if (flat) {
    warnings.push(
      `the top is flat: winner ${top.s.toFixed(4)} against runner-up ${second.s.toFixed(4)}, ` +
        `a gap of ${(100 * (relativeGap ?? 0)).toFixed(1)} pct. Report the range, not the argmax`,
    );
  }

  return {
    winner: top.item,
    winnerScore: top.s,
    runnerUp: second ? second.item : null,
    runnerUpScore: second ? second.s : null,
    relativeGap,
    flat,
    warnings,
  };
}

/**
 * Is a difference larger than the run-to-run spread it sits inside?
 *
 * G-041 made mechanical. Two runs differing by less than the observed spread of
 * either is not a finding, and this returns that verdict rather than leaving it
 * to judgement at the moment of writing the report.
 */
export function exceedsNoise(
  baseline: readonly number[],
  treatment: readonly number[],
): { verdict: 'signal' | 'noise' | 'insufficient'; reason: string } {
  if (baseline.length < 2 || treatment.length < 2) {
    return {
      verdict: 'insufficient',
      reason: `need at least 2 repeats per arm, have ${baseline.length} and ${treatment.length}. A single run is not a finding`,
    };
  }
  const spread = (xs: readonly number[]): number => Math.max(...xs) - Math.min(...xs);
  const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
  const delta = Math.abs(mean(treatment) - mean(baseline));
  const noise = Math.max(spread(baseline), spread(treatment));
  if (delta <= noise) {
    return {
      verdict: 'noise',
      reason: `delta ${delta.toFixed(3)} is inside the observed run-to-run spread ${noise.toFixed(3)}`,
    };
  }
  return {
    verdict: 'signal',
    reason: `delta ${delta.toFixed(3)} exceeds the observed spread ${noise.toFixed(3)}`,
  };
}
