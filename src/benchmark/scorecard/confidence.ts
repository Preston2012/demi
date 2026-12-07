/**
 * S94: the confidence probe.
 *
 * `cellStats` tracks the joint rate. This module answers the prior question the
 * abstention thread actually turns on: does the confidence signal SEPARATE right
 * answers from wrong ones at all? A gate can only refuse what its signal
 * distinguishes, and ece-brier (Jun 15, 1000Q) reported confidence saturated
 * near 0.97 on every band including hard-negative, which is what a signal with
 * no separation looks like.
 *
 * Everything here is offline arithmetic over rows that already exist. No judge,
 * no engine, no spend. The gate simulation is the deliverable: for each cutoff,
 * how many wrong answers a refusal-at-that-cutoff would catch, and how many
 * correct ones it would destroy on the way.
 */

import type { NormalizedRecord } from './types.js';
import { argmaxStability, describeSample } from './mathcheck.js';

/** Cutoffs the probe sweeps by default. Chosen around the reported saturation. */
export const DEFAULT_THRESHOLDS: readonly number[] = [0.5, 0.7, 0.8, 0.9, 0.95, 0.99, 0.995, 0.999];

/** Bucket edges, tight at the top because that is where the mass sits. */
const BUCKET_EDGES: readonly number[] = [0, 0.5, 0.7, 0.8, 0.9, 0.95, 0.99, 1.0000001];

export interface ConfidenceBucket {
  lo: number;
  hi: number;
  n: number;
  correct: number;
  wrong: number;
  /**
   * n minus correct minus wrong. Answered gold-decline rows are neither: the
   * abstention drill owns them as over-answers. Rendered so the row adds up,
   * because a table that does not add up reads as a broken measurement.
   */
  other: number;
  /** correct / n within the bucket. null when the bucket is empty. NOTE the
   *  denominator includes `other`, so read `decidedAccuracy` for the signal. */
  accuracy: number | null;
  /**
   * correct / (correct + wrong): accuracy over rows the bench actually decided.
   *
   * This is the calibration read. `accuracy` above divides by n, and n carries
   * answered gold-decline rows, so a band that decided 67 of 70 correctly
   * rendered as 48.2 pct on the first real run and looked like noise when it was
   * the opposite. null when the band decided nothing.
   */
  decidedAccuracy: number | null;
  /** Mean confidence inside the bucket, so a saturated band is visible. */
  meanConfidence: number | null;
}

export interface GateSimulation {
  threshold: number;
  /** Answered rows carrying a confidence. The population the gate could act on. */
  population: number;
  /** Rows the gate would refuse (confidence below the cutoff). */
  refused: number;
  /** Of those, rows that were wrong. The catch. */
  refusedWrong: number;
  /** Of those, rows that were correct. The cost. */
  refusedCorrect: number;
  /** refusedWrong / refused. What share of refusals were worth making. */
  precision: number | null;
  /** refused / population. What the abstention rate would become. */
  abstentionRate: number | null;
  /** Wrong answers that clear the cutoff and still get published. */
  wrongAndConfident: number;
  /** Contradicting answers that clear the cutoff. Needs a classified file. */
  contradictedAndConfident: number;
  /** wrongAndConfident / survivors. The wrong rate the gate would leave behind. */
  wrongRateAfter: number | null;
  /** Accuracy among survivors. Reported so a gain is never read without its cost. */
  accuracyAfter: number | null;
}

export interface ConfidenceProfile {
  n: number;
  withConfidence: number;
  coverage: number;
  /** Rows a confidence gate could act on: carrying a confidence and answered. */
  answered: number;
  /** Rows carrying a confidence that the run had ALREADY declined. A gate does
   *  not get to decide these, so counting them would credit it with a refusal
   *  that had already happened. Printed so the population is never a mystery. */
  excludedAbstained: number;
  /** Rows per confidence source. A profile built on linguistic-fallback is a
   *  different claim than one built on logprobs. */
  bySource: Record<string, number>;
  meanCorrect: number | null;
  meanWrong: number | null;
  medianCorrect: number | null;
  medianWrong: number | null;
  /**
   * meanCorrect minus meanWrong. THE number. At or below zero the signal cannot
   * gate anything, and no threshold choice will rescue it. null when either side
   * has no rows.
   */
  separation: number | null;
  buckets: ConfidenceBucket[];
  gates: GateSimulation[];
  /**
   * S94: warnings from describeSample over the answered confidences. Empty means
   * the sample can support the statistics above. Non-empty means it cannot, and
   * the numbers are printed anyway so the reader sees both.
   */
  sampleWarnings: string[];
}

function mean(xs: readonly number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  if (s.length % 2 === 1) return s[mid]!;
  return (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Build the profile.
 *
 * Only answered rows count. A row the run already abstained on is not a decision
 * a confidence gate would get to make, so including it would credit the gate
 * with a refusal that had already happened.
 */
export function confidenceProfile(
  records: readonly NormalizedRecord[],
  thresholds: readonly number[] = DEFAULT_THRESHOLDS,
): ConfidenceProfile {
  const answeredWithConfidence = records.filter((r) => !r.abstained && r.confidence !== null);
  const withConfidence = records.filter((r) => r.confidence !== null).length;

  const bySource: Record<string, number> = {};
  for (const r of records) {
    if (r.confidence === null) continue;
    const key = r.confidence_source ?? 'unlabelled';
    bySource[key] = (bySource[key] ?? 0) + 1;
  }

  const correctConf = answeredWithConfidence.filter((r) => r.correct).map((r) => r.confidence!);
  const wrongConf = answeredWithConfidence.filter((r) => r.wrong).map((r) => r.confidence!);

  const buckets: ConfidenceBucket[] = [];
  for (let i = 0; i < BUCKET_EDGES.length - 1; i++) {
    const lo = BUCKET_EDGES[i]!;
    const hi = BUCKET_EDGES[i + 1]!;
    const inBucket = answeredWithConfidence.filter((r) => r.confidence! >= lo && r.confidence! < hi);
    const correct = inBucket.filter((r) => r.correct).length;
    const wrong = inBucket.filter((r) => r.wrong).length;
    buckets.push({
      lo,
      hi: Math.min(hi, 1),
      n: inBucket.length,
      correct,
      wrong,
      other: inBucket.length - correct - wrong,
      accuracy: inBucket.length === 0 ? null : correct / inBucket.length,
      decidedAccuracy: correct + wrong === 0 ? null : correct / (correct + wrong),
      meanConfidence: mean(inBucket.map((r) => r.confidence!)),
    });
  }

  const population = answeredWithConfidence.length;
  const gates: GateSimulation[] = thresholds.map((threshold) => {
    const refusedRows = answeredWithConfidence.filter((r) => r.confidence! < threshold);
    const survivors = answeredWithConfidence.filter((r) => r.confidence! >= threshold);
    const refusedWrong = refusedRows.filter((r) => r.wrong).length;
    const survivorsWrong = survivors.filter((r) => r.wrong).length;
    const survivorsCorrect = survivors.filter((r) => r.correct).length;
    return {
      threshold,
      population,
      refused: refusedRows.length,
      refusedWrong,
      refusedCorrect: refusedRows.filter((r) => r.correct).length,
      precision: refusedRows.length === 0 ? null : refusedWrong / refusedRows.length,
      abstentionRate: population === 0 ? null : refusedRows.length / population,
      wrongAndConfident: survivorsWrong,
      contradictedAndConfident: survivors.filter((r) => r.outcome === 'contradicted').length,
      wrongRateAfter: survivors.length === 0 ? null : survivorsWrong / survivors.length,
      accuracyAfter: survivors.length === 0 ? null : survivorsCorrect / survivors.length,
    };
  });

  const mc = mean(correctConf);
  const mw = mean(wrongConf);
  // S94: correctness travels with the values so the dominant-mode test can tell
  // a recorded default from a real ceiling. Without it the check can only report
  // the mode, not judge it, and it says so.
  const shape = describeSample(
    answeredWithConfidence.map((r) => r.confidence!),
    { correct: answeredWithConfidence.map((r) => r.correct) },
  );

  return {
    n: records.length,
    withConfidence,
    coverage: records.length === 0 ? 0 : withConfidence / records.length,
    answered: population,
    excludedAbstained: withConfidence - population,
    bySource,
    meanCorrect: mc,
    meanWrong: mw,
    medianCorrect: median(correctConf),
    medianWrong: median(wrongConf),
    separation: mc === null || mw === null ? null : mc - mw,
    buckets,
    gates,
    sampleWarnings: shape.warnings,
  };
}

function n2(x: number | null): string {
  return x === null ? '-' : x.toFixed(3);
}
function pc(x: number | null): string {
  return x === null ? 'n/a' : `${(100 * x).toFixed(1)}%`;
}

/** Markdown for a profile. Pure string output; the CLI owns stdout. */
export function renderConfidenceProfile(title: string, p: ConfidenceProfile): string {
  const out: string[] = [];
  out.push(`## ${title}`);
  out.push('');
  out.push(
    `rows ${p.n}  |  carrying a confidence ${p.withConfidence} (${pc(p.coverage)})  |  ` +
      `answered ${p.answered}  |  already declined by the run ${p.excludedAbstained}`,
  );
  const sources = Object.entries(p.bySource)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
  out.push(`sources: ${sources || 'none'}`);
  out.push('');

  if (p.withConfidence === 0) {
    out.push('> No row in this slice recorded a confidence, so nothing below can be computed.');
    out.push('> This is the honest reading of an unmeasured run, not a score of zero.');
    return out.join('\n');
  }

  out.push(
    `mean confidence: correct ${n2(p.meanCorrect)}  wrong ${n2(p.meanWrong)}  ` +
      `SEPARATION ${n2(p.separation)}  (median correct ${n2(p.medianCorrect)}, wrong ${n2(p.medianWrong)})`,
  );
  // S94: the shape of the sample, before anyone reads the statistic over it.
  // A run where one value holds most of the mass produced a separation that was
  // reported as a signal collapse and was a recorded default.
  for (const w of p.sampleWarnings) out.push(`> MATHCHECK: ${w}`);
  out.push('');
  out.push(
    '> SEPARATION is the whole question. At or below zero the signal cannot gate anything and no threshold choice rescues it.',
  );
  out.push('');
  out.push('### Confidence bands (answered rows only)');
  out.push('');
  out.push(
    '> `other` is answered gold-decline rows: neither correct nor wrong, owned by the abstention drill. n = correct + wrong + other.',
  );
  out.push('');
  out.push('| band | n | correct | wrong | other | acc (of n) | acc (decided) | mean conf |');
  out.push('|---|--:|--:|--:|--:|--:|--:|--:|');
  for (const b of p.buckets) {
    out.push(
      `| ${b.lo.toFixed(2)} to ${b.hi.toFixed(2)} | ${b.n} | ${b.correct} | ${b.wrong} | ${b.other} | ${pc(
        b.accuracy,
      )} | ${pc(b.decidedAccuracy)} | ${n2(b.meanConfidence)} |`,
    );
  }
  out.push('');
  out.push('### Gate simulation (refuse below the cutoff)');
  out.push('');
  out.push(
    '| cutoff | would abstain | catch (wrong) | cost (correct) | precision | wrong+conf left | wrong rate after | accuracy after |',
  );
  out.push('|--:|--:|--:|--:|--:|--:|--:|--:|');
  for (const g of p.gates) {
    out.push(
      `| ${g.threshold.toFixed(4)} | ${g.refused} (${pc(g.abstentionRate)}) | ${g.refusedWrong} | ${g.refusedCorrect} | ` +
        `${pc(g.precision)} | ${g.wrongAndConfident} | ${pc(g.wrongRateAfter)} | ${pc(g.accuracyAfter)} |`,
    );
  }
  return out.join('\n');
}

/** What counts as a defect a refusal would have been right to catch. */
export type DefectMode = 'wrong' | 'wrong-or-over-answer';

function defectPredicate(mode: DefectMode): (r: NormalizedRecord) => boolean {
  return mode === 'wrong' ? (r) => r.wrong : (r) => r.wrong || r.outcome === 'over_answer';
}

export interface FrontierPoint {
  /** The lowest confidence that survives. Refuse everything below it. */
  cutoff: number;
  refused: number;
  abstentionRate: number;
  /** Defects the refusal catches. */
  caught: number;
  /** Correct answers the refusal destroys. The price. */
  cost: number;
  /** Correct answers per defect caught, over the whole gate at this cutoff. */
  cumulativeCostPerCatch: number | null;
  /** Correct answers paid for the catches gained since the previous point. */
  marginalCostPerCatch: number | null;
  defectsLeft: number;
  defectRateAfter: number | null;
  correctKept: number;
}

/**
 * Every cutoff at which the catch count changes, in order. Cutoffs between
 * decision points are omitted: they refuse more answers and catch nothing extra,
 * so they are dominated by definition and listing them buries the curve.
 */
export function sweepFrontier(records: readonly NormalizedRecord[], mode: DefectMode = 'wrong'): FrontierPoint[] {
  const isDefect = defectPredicate(mode);
  const pool = records.filter((r) => !r.abstained && r.confidence !== null);
  if (pool.length === 0) return [];

  const cutoffs = [...new Set(pool.map((r) => r.confidence!))].sort((a, b) => a - b);
  const points: FrontierPoint[] = [];
  let previous: { caught: number; cost: number } | null = null;

  for (const cutoff of cutoffs) {
    const refused = pool.filter((r) => r.confidence! < cutoff);
    const survivors = pool.filter((r) => r.confidence! >= cutoff);
    const caught = refused.filter(isDefect).length;
    if (previous !== null && caught === previous.caught) continue;
    const cost = refused.filter((r) => r.correct).length;
    const defectsLeft = survivors.filter(isDefect).length;
    points.push({
      cutoff,
      refused: refused.length,
      abstentionRate: refused.length / pool.length,
      caught,
      cost,
      cumulativeCostPerCatch: caught === 0 ? null : cost / caught,
      marginalCostPerCatch:
        previous === null || caught === previous.caught ? null : (cost - previous.cost) / (caught - previous.caught),
      defectsLeft,
      defectRateAfter: survivors.length === 0 ? null : defectsLeft / survivors.length,
      correctKept: survivors.filter((r) => r.correct).length,
    });
    previous = { caught, cost };
  }
  return points;
}

export interface Knee {
  point: FrontierPoint;
  /** Distance above the chord from the first point to the last, normalised.
   *  Higher is a sharper elbow. Parameter-free, so no threshold is smuggled in. */
  elbowScore: number;
  /** The next best point and its score, so a near-tie is visible rather than
   *  hidden behind one confident-sounding recommendation. */
  runnerUp: { point: FrontierPoint; elbowScore: number } | null;
  /** S94: from the shared argmax guard. Non-empty means the pick is a plateau. */
  warnings: string[];
}

/**
 * The elbow of the catch-versus-cost curve.
 *
 * Deliberately parameter-free. Picking the cutoff with the best cumulative
 * exchange rate would select a point that catches one defect for one correct
 * answer and stops, which is a great ratio and a useless gate. The elbow is the
 * point furthest above the straight line from doing nothing to catching
 * everything, which is the point where the curve stops paying and starts
 * charging.
 */
export function findKnee(frontier: readonly FrontierPoint[], records?: readonly NormalizedRecord[]): Knee | null {
  const usable = frontier.filter((p) => p.caught > 0);
  if (usable.length === 0) return null;
  const last = usable[usable.length - 1]!;
  if (last.cost === 0 || last.caught === 0) {
    return { point: last, elbowScore: 0, runnerUp: null, warnings: ['every candidate is free: no cost to trade off'] };
  }

  // S94: the pick goes through the shared argmax guard so the flat-maximum
  // warning is produced by the same code everywhere, not re-implemented per
  // call site. The runner-up is carried out of it, never dropped.
  const elbow = (p: FrontierPoint): number => p.caught / last.caught - p.cost / last.cost;
  const stability = argmaxStability(usable, elbow);
  if (stability === null) return null;
  void records;
  return {
    point: stability.winner,
    elbowScore: stability.winnerScore,
    runnerUp:
      stability.runnerUp !== null && stability.runnerUpScore !== null
        ? { point: stability.runnerUp, elbowScore: stability.runnerUpScore }
        : null,
    warnings: stability.warnings,
  };
}

function n4(x: number): string {
  return x.toFixed(4);
}
function ratio(x: number | null): string {
  return x === null ? '-' : x.toFixed(1);
}

/** Markdown for the frontier plus the knee. Pure string output. */
export function renderFrontier(frontier: readonly FrontierPoint[], knee: Knee | null, mode: DefectMode): string {
  const out: string[] = [];
  out.push(`### Refusal frontier (defect = ${mode})`);
  out.push('');
  if (frontier.length === 0) {
    out.push('_(no answered row carries a confidence, so there is no curve)_');
    return out.join('\n');
  }
  out.push(
    '> Only cutoffs where the catch count changes. Everything between two rows refuses more answers and catches nothing extra.',
  );
  out.push('');
  out.push(
    '| cutoff | abstain | caught | correct lost | marginal | cumulative | defects left | defect rate after | correct kept |',
  );
  out.push('|--:|--:|--:|--:|--:|--:|--:|--:|--:|');
  for (const p of frontier) {
    out.push(
      `| ${n4(p.cutoff)} | ${p.refused} (${pc(p.abstentionRate)}) | ${p.caught} | ${p.cost} | ` +
        `${ratio(p.marginalCostPerCatch)} | ${ratio(p.cumulativeCostPerCatch)} | ${p.defectsLeft} | ` +
        `${pc(p.defectRateAfter)} | ${p.correctKept} |`,
    );
  }
  out.push('');
  if (knee === null) {
    out.push('> No cutoff catches anything. The signal does not separate on this slice.');
    return out.join('\n');
  }
  const k = knee.point;
  out.push(
    `**KNEE ${n4(k.cutoff)}**: refuse ${pc(k.abstentionRate)}, catch ${k.caught}, lose ${k.cost} correct, ` +
      `${ratio(k.cumulativeCostPerCatch)} correct per catch, ${k.defectsLeft} defect(s) left. ` +
      `Elbow score ${knee.elbowScore.toFixed(3)}.`,
  );
  if (knee.runnerUp) {
    const r = knee.runnerUp.point;
    out.push(
      `Runner-up ${n4(r.cutoff)}: refuse ${pc(r.abstentionRate)}, catch ${r.caught}, lose ${r.cost}, ` +
        `elbow score ${knee.runnerUp.elbowScore.toFixed(3)}. A close score means the choice is a judgement, not a peak.`,
    );
  }
  for (const w of knee.warnings) out.push(`> MATHCHECK: ${w}`);
  return out.join('\n');
}
