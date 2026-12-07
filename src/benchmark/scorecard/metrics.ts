/**
 * Product scorecard, metrics + views (S78, spec §5).
 *
 * Pure aggregation: NormalizedRecord[] → CellStats and the BROAD + DEEP views.
 * No I/O. The two product targets (abstention_rate <= 20%, wrong_rate < 1%) are
 * evaluated per-bench AND overall so an adversarial bench (BEAM) can never mask
 * the real-distribution read (spec §5 TARGETS).
 */

import type {
  AbstentionStats,
  BenchId,
  CellStats,
  DivergenceReport,
  NamedCell,
  NormalizedRecord,
  ScorecardReport,
  SkippedFile,
  TargetEval,
} from './types.js';
import { isMultiHop, isSingleHop, isTemporal, temporalSub, buildDivergenceReport } from './taxonomy.js';

export const ABSTENTION_TARGET = 0.2;
export const WRONG_TARGET = 0.01;
/** S91: the refusal-first product target moves onto the metric that actually
 *  means "hallucinated". Same numeric bar as the legacy wrong_rate target; the
 *  difference is that this one counts only answers that assert something false,
 *  not answers that are merely incomplete. */
export const WRONG_CONFIDENT_TARGET = 0.01;

/** Linear-interpolation percentile over a value list (0 <= p <= 1). */
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 1) return s[0]!;
  const idx = p * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return s[lo]! + (s[hi]! - s[lo]!) * frac;
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/**
 * S94: the confidence cutoff for the joint metrics, fixed and exported.
 *
 * Fixed rather than configurable on purpose. A rate whose threshold moves per
 * run is not comparable across runs, and this number is meant to be tracked.
 * The sweep across other cutoffs belongs in the confidence probe, which is a
 * diagnostic, not a tracked metric. 0.90 is the value the codification note
 * named (brain memory on the uncomputable joint metric, 2026-08-15).
 */
export const CONFIDENT_THRESHOLD = 0.9;

/** Core metric bundle for a slice of records. */
export function cellStats(records: NormalizedRecord[]): CellStats {
  const n = records.length;
  let answeredCorrect = 0;
  let abstained = 0;
  let wrong = 0;
  let contradicted = 0;
  let incomplete = 0;
  let unclassified = 0;
  let overAnswer = 0;
  // S94 confidence accumulators. `withConfidence` is the denominator that says
  // whether any of the three joint numbers mean anything.
  let withConfidence = 0;
  let wrongAndConfident = 0;
  let contradictedAndConfident = 0;
  const confCorrect: number[] = [];
  const confWrong: number[] = [];
  const ret: number[] = [];
  const tot: number[] = [];
  for (const r of records) {
    if (r.abstained) abstained++;
    else if (r.correct) answeredCorrect++;
    if (r.wrong) wrong++;
    // S91: the outcome split. These three partition `wrong` exactly, so
    // wrong_rate stays the sum and no historical comparison shifts.
    if (r.outcome === 'contradicted') contradicted++;
    else if (r.outcome === 'incomplete') incomplete++;
    else if (r.outcome === 'unclassified') unclassified++;
    else if (r.outcome === 'over_answer') overAnswer++;
    if (r.confidence !== null) {
      withConfidence++;
      const isConfident = r.confidence >= CONFIDENT_THRESHOLD;
      if (r.wrong) {
        confWrong.push(r.confidence);
        if (isConfident) wrongAndConfident++;
      } else if (r.correct && !r.abstained) {
        confCorrect.push(r.confidence);
      }
      if (r.outcome === 'contradicted' && isConfident) contradictedAndConfident++;
    }
    if (r.retrieval_ms !== null) ret.push(r.retrieval_ms);
    if (r.total_ms !== null) tot.push(r.total_ms);
  }
  return {
    n,
    accuracy: n ? answeredCorrect / n : 0,
    abstention_rate: n ? abstained / n : 0,
    wrong_rate: n ? wrong / n : 0,
    wrong_confident_rate: n ? contradicted / n : 0,
    incomplete_rate: n ? incomplete / n : 0,
    unclassified_rate: n ? unclassified / n : 0,
    over_answer_rate: n ? overAnswer / n : 0,
    confidence_coverage: n ? withConfidence / n : 0,
    // Null, not zero, when nothing was measured. A zero here would read as the
    // public target being met by a run that never recorded a confidence.
    wrong_and_confident_rate: withConfidence === 0 || n === 0 ? null : wrongAndConfident / n,
    contradicted_and_confident_rate: withConfidence === 0 || n === 0 ? null : contradictedAndConfident / n,
    mean_confidence_correct: mean(confCorrect),
    mean_confidence_wrong: mean(confWrong),
    retrieval_ms_p50: percentile(ret, 0.5),
    retrieval_ms_p95: percentile(ret, 0.95),
    retrieval_ms_mean: mean(ret),
    total_ms_p50: percentile(tot, 0.5),
    total_ms_p95: percentile(tot, 0.95),
    total_ms_mean: mean(tot),
  };
}

/** Group records by a string key (skips records whose key is null). */
function groupBy(
  records: NormalizedRecord[],
  keyFn: (r: NormalizedRecord) => string | null,
): Map<string, NormalizedRecord[]> {
  const m = new Map<string, NormalizedRecord[]>();
  for (const r of records) {
    const k = keyFn(r);
    if (k === null) continue;
    const arr = m.get(k);
    if (arr) arr.push(r);
    else m.set(k, [r]);
  }
  return m;
}

/** Turn a group map into sorted NamedCells. */
function toCells(groups: Map<string, NormalizedRecord[]>, sortBy: 'label' | 'n' = 'label'): NamedCell[] {
  const cells = [...groups.entries()].map(([label, recs]) => ({ label, stats: cellStats(recs) }));
  if (sortBy === 'n') cells.sort((a, b) => b.stats.n - a.stats.n);
  else cells.sort((a, b) => a.label.localeCompare(b.label));
  return cells;
}

/** Abstention drill counts for a slice (spec §5 view 7). */
export function abstentionStats(records: NormalizedRecord[], noVerdict = 0): AbstentionStats {
  let shouldAbstainN = 0;
  let abstainedOnDecline = 0;
  let goodCatch = 0;
  let overRefuse = 0;
  for (const r of records) {
    if (r.should_abstain) shouldAbstainN++;
    if (r.abstained) {
      if (r.should_abstain) abstainedOnDecline++;
      // good_catch: declined an answer that was WRONG; over_refuse: declined a
      // CORRECT answer. On a should_abstain question, declining is the right
      // call, so a declined should_abstain question counts as a good_catch.
      if (r.correct && !r.should_abstain) overRefuse++;
      else goodCatch++;
    }
  }
  return {
    should_abstain_n: shouldAbstainN,
    abstained_on_decline: abstainedOnDecline,
    decline_recall: shouldAbstainN ? abstainedOnDecline / shouldAbstainN : 0,
    good_catch: goodCatch,
    over_refuse: overRefuse,
    no_verdict: noVerdict,
  };
}

export interface ComputeReportOptions {
  correctThreshold: number;
  classifierHash: string;
  /** gate-log no-verdict count, for the abstention section header. */
  noVerdict?: number;
  skipped?: SkippedFile[];
  divergence?: DivergenceReport;
}

/** Evaluate the product targets for a labelled slice. */
function targetEvals(scope: string, stats: CellStats): TargetEval[] {
  // S91: wrong_confident_rate is only a claim when every not-correct answer in
  // the slice carries a judge verdict. With unclassified records present the
  // count is a floor, not a rate, so `pass` is null (NOT MEASURED) rather than
  // a green tick earned by a missing field. This is the guard that stops the
  // split from manufacturing a 0% hallucination rate on the pre-S91 archive.
  const measured = stats.unclassified_rate === 0;
  const wrongConfident: TargetEval = {
    metric: 'wrong_confident_rate',
    scope,
    value: stats.wrong_confident_rate,
    threshold: WRONG_CONFIDENT_TARGET,
    pass: measured ? stats.wrong_confident_rate < WRONG_CONFIDENT_TARGET : null,
  };
  if (!measured) {
    wrongConfident.note = `NOT MEASURED: ${pct(stats.unclassified_rate)} of records carry no contradiction verdict`;
  }
  return [
    {
      metric: 'abstention_rate',
      scope,
      value: stats.abstention_rate,
      threshold: ABSTENTION_TARGET,
      pass: stats.abstention_rate <= ABSTENTION_TARGET,
    },
    {
      metric: 'wrong_rate',
      scope,
      value: stats.wrong_rate,
      threshold: WRONG_TARGET,
      pass: stats.wrong_rate < WRONG_TARGET,
    },
    wrongConfident,
  ];
}

/** Percent for the not-measured note. Rendering lives in render-markdown; this
 *  is the one place metrics.ts needs a human-readable number. */
function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

/** Build the full scorecard report from classified, abstention-resolved records. */
export function computeReport(records: NormalizedRecord[], opts: ComputeReportOptions): ScorecardReport {
  const benches = [...new Set(records.map((r) => r.bench))].sort() as BenchId[];

  // BROAD 1: per bench
  const perBench = toCells(groupBy(records, (r) => r.bench));
  // BROAD 2: per (bench × native_category)
  const perBenchCategory = toCells(
    groupBy(records, (r) => (r.native_category ? `${r.bench} / ${r.native_category}` : null)),
  );

  // DEEP 3: pooled by unified query_type, plus per-bench split
  const byQueryType = toCells(groupBy(records, (r) => r.query_type_unified));
  const byQueryTypeBench = toCells(groupBy(records, (r) => `${r.query_type_unified} / ${r.bench}`));

  // DEEP 4: temporal drill (temporal + temporal-multi-hop), split by bench and sub
  const temporalRecs = records.filter((r) => isTemporal(r.query_type_unified));
  const temporalDrill = toCells(groupBy(temporalRecs, (r) => `${temporalSub(r.query_type_unified)} / ${r.bench}`));

  // DEEP 5: multi-hop drill (multi-hop + temporal-multi-hop), split temporal-vs-not
  const multihopRecs = records.filter((r) => isMultiHop(r.query_type_unified));
  const multihopDrill = toCells(
    groupBy(multihopRecs, (r) => `${isTemporal(r.query_type_unified) ? 'temporal-multi' : 'plain-multi'} / ${r.bench}`),
  );

  // DEEP 6: single-hop drill
  const singlehopRecs = records.filter((r) => isSingleHop(r.query_type_unified));
  const singlehopDrill = toCells(groupBy(singlehopRecs, (r) => r.bench));

  // DEEP 8: hallucination drill, where answered-and-wrong concentrates
  const hallucinationDrill = toCells(
    groupBy(records, (r) => `${r.query_type_unified} / ${r.bench}`),
    'n',
  )
    .filter((c) => c.stats.wrong_rate > 0)
    .sort((a, b) => b.stats.wrong_rate * b.stats.n - a.stats.wrong_rate * a.stats.n);

  // DEEP 9: clonemem question_type drill (counterfactual is the tracked cell)
  const clonememRecs = records.filter((r) => r.bench === 'clonemem');
  const clonememQuestionType = toCells(groupBy(clonememRecs, (r) => r.question_type));

  // Abstention: overall + per bench
  const abstentionOverall = abstentionStats(records, opts.noVerdict ?? 0);
  const abstentionPerBench = benches.map((bench) => ({
    bench,
    stats: abstentionStats(records.filter((r) => r.bench === bench)),
  }));

  // Targets: overall + per bench
  const overallStats = cellStats(records);
  const targets: TargetEval[] = [...targetEvals('OVERALL', overallStats)];
  for (const cell of perBench) targets.push(...targetEvals(cell.label, cell.stats));

  return {
    generated_at: new Date().toISOString(),
    classifier_hash: opts.classifierHash,
    correct_threshold: opts.correctThreshold,
    confident_threshold: CONFIDENT_THRESHOLD,
    total_records: records.length,
    benches,
    per_bench: perBench,
    per_bench_category: perBenchCategory,
    by_query_type: byQueryType,
    by_query_type_bench: byQueryTypeBench,
    temporal_drill: temporalDrill,
    multihop_drill: multihopDrill,
    singlehop_drill: singlehopDrill,
    hallucination_drill: hallucinationDrill,
    clonemem_question_type: clonememQuestionType,
    abstention: { overall: abstentionOverall, per_bench: abstentionPerBench },
    targets,
    divergence: opts.divergence ?? buildDivergenceReport(records),
    skipped: opts.skipped ?? [],
  };
}
