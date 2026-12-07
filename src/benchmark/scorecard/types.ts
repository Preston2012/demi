/**
 * Product scorecard, shared types (S78).
 *
 * The scorecard is a READ-ONLY reporting + anti-regression overlay over the
 * committed benchmark result JSONs in `benchmark-archive/`. It never changes
 * how a bench scores or what the engine does (spec §8). These interfaces are
 * the contract every module reads.
 *
 * Spec: docs/internal/SCORECARD_CC_PACKET.md (§1-14).
 *
 * Design rule carried through every type: a field a given bench does not
 * produce is explicitly `null`, never `undefined` or a fabricated default.
 * Rates and percentiles exclude nulls. This is the anti-hand-wave discipline
 * (spec §13, "IK rules"): the absence of a measurement is itself reported, not
 * papered over.
 */

/** Per-question benches the scorecard normalizes. amb (aggregate-only) and
 *  recall (cluster-shaped) have no `results` array and are out of v1 scope. */
export type BenchId =
  | 'beam'
  | 'clonemem'
  | 'locomo'
  | 'longmemeval'
  | 'mab'
  | 'dialsim'
  | 'ece-brier'
  | 'security-frame-inject'
  // S94: three benches that ran for months and then vanished, because the
  // loader carried no prefix for them. Same runner shape as the rest.
  | 'attribution'
  | 'paraphrase'
  | 'stale-memory';

/** The full set of bench filename prefixes we recognise, including the two
 *  (amb, recall) we deliberately skip. Used by the loader to classify files. */
export type KnownBenchPrefix = BenchId | 'amb' | 'recall';

/** Q-tier label: 'mini' | 'full' | '500k' | a custom scope string. Free-form
 *  because runners stamp it inconsistently (config.mini / config.size /
 *  manifest.scope_label); the loader resolves it to one canonical string. */
export type QTier = string;

/** Which bench host a run came from. Top-level archive files are CAX11; files
 *  under cax21/ are CAX21. Recorded for provenance only, sigma grouping uses
 *  the config fingerprint, not the host (spec §13.4). */
export type BenchHost = 'cax11' | 'cax21';

/**
 * The subset of a bench-result manifest the scorecard reads. Mirrors
 * `src/benchmark/lib/manifest.ts` `ResultManifest` but kept structurally
 * independent (deserialized JSON, not the live type) so a manifest shape
 * change can't silently break parsing. Only beam/locomo/longmemeval emit one.
 */
export interface ManifestBlock {
  commit_sha?: string;
  fixture_version?: string;
  scorer_version?: string;
  scope_label?: string;
  sample_size?: number;
  /** sha256 over the tracked flag set, a ready-made config fingerprint. */
  env_config_hash?: string;
  env_config_inputs?: Record<string, unknown>;
  model_pins?: { answer?: string; judge?: string; embed?: string };
}

/** A raw per-question record as it appears in a bench JSON `results` array.
 *  Untyped on purpose, each normalizer reads the fields it knows. */
export type RawRecord = Record<string, unknown>;

/**
 * One loaded bench result file, post-parse, pre-normalize. Carries everything
 * the downstream modules need without re-reading the file: provenance, the
 * config + manifest blocks (for fingerprinting), and the raw rows.
 */
export interface BenchFile {
  /** Absolute or repo-relative path as globbed. */
  path: string;
  /** Basename, for compact trace output. */
  filename: string;
  bench: BenchId;
  host: BenchHost;
  /** Resolved 40-char commit (manifest.commit_sha | top-level commit | ''). */
  commit: string;
  /** First 7 chars of `commit`, or the short SHA parsed from the filename. */
  shortCommit: string;
  /** Canonical Q-tier (mini | full | 500k | ...). */
  qtier: QTier;
  /** ISO 8601 run timestamp from the top-level `timestamp` field. */
  timestamp: string;
  /** The bench's top-level `config` block (shape varies per bench). */
  config: Record<string, unknown>;
  /** The manifest block when present (beam/locomo/lme), else null. */
  manifest: ManifestBlock | null;
  /** Top-level `upstream` (clonemem/mab/dialsim), a fixture/dataset version
   *  analog for benches with no manifest. null when absent. */
  upstream: string | null;
  /** The top-level `summary` block when present (for cross-checks). */
  summary: Record<string, unknown> | null;
  /** The per-question rows. */
  rawResults: RawRecord[];
}

/** A file the loader saw but intentionally did not normalize, with the reason.
 *  Surfaced in output so a skipped bench is visible, never silent (spec §8). */
export interface SkippedFile {
  path: string;
  filename: string;
  prefix: string;
  reason: string;
}

export interface LoadResult {
  files: BenchFile[];
  skipped: SkippedFile[];
}

/**
 * S91: the disjoint per-question outcome, replacing the single `wrong` boolean
 * as the thing the product steers by.
 *
 * The old model had three states (correct / abstained / wrong) where `wrong`
 * meant "not correct", and `correct` meant "fact coverage >= 0.5". That folded
 * two different failures into one number: asserting something false, and
 * answering truthfully but incompletely. They have opposite fixes, and only the
 * first is a hallucination, so a refusal-first product cannot optimize the sum.
 *
 *  correct       answered, met the coverage bar
 *  abstained     engine declined
 *  over_answer   answered a gold-decline question (tracked in the abstention drill)
 *  contradicted  answered, asserted something the gold facts contradict  <- THE metric
 *  incomplete    answered, asserted nothing false, just under the coverage bar
 *  unclassified  answered, not correct, and NO contradiction verdict exists
 *
 * `unclassified` is load-bearing. It is what every pre-S91 archived result
 * normalizes to, and it exists so `wrong_confident_rate` reads 0 only when it
 * has actually been measured, never because the verdict was missing.
 */
export type Outcome = 'correct' | 'abstained' | 'over_answer' | 'contradicted' | 'incomplete' | 'unclassified';

/**
 * The unified per-question record. Every per-question bench normalizes into
 * this single shape so the cross-bench DEEP views (spec §5) can pool by one
 * taxonomy. See `normalize.ts` for the per-bench derivation table.
 */
export interface NormalizedRecord {
  // ---- provenance ----
  bench: BenchId;
  source_file: string;
  host: BenchHost;
  /** Resolved 40-char commit. */
  commit: string;
  qtier: QTier;
  /** Config-fingerprint hash; '' until fingerprint.ts fills it. */
  fingerprint: string;
  /** ISO 8601 run timestamp (for the §12/§14.4 time series). */
  run_timestamp: string;

  // ---- identity / taxonomy ----
  question: string;
  /** sha256(question), stable key for the classifier cache + judge freeze. */
  question_hash: string;
  /**
   * The bench's NATIVE category label, normalized to a string:
   *  beam=ability, clonemem/lme=question_type, locomo=category(int→label),
   *  mab=competency, dialsim=null.
   */
  native_category: string | null;
  /** Recorded engine query_type where the run stored it (sparse: see the
   *  archive reality note in the plan). null when the run didn't record it. */
  query_type_recorded: string | null;
  /** ALWAYS set: classifyQuery(question) from the in-tree classifier. The
   *  single consistent cross-bench taxonomy column (spec §2, §11). */
  query_type_unified: string;
  /** recorded !== unified, only meaningful where recorded !== null. */
  query_type_diverged: boolean;
  /** clonemem (causal..unanswerable) + lme (knowledge-update..); else null. */
  question_type: string | null;
  /** beam only (clear/easy/medium/hard); else null. */
  difficulty: string | null;

  // ---- scoring ----
  /** beam nugget_score (0-1); locomo f1_score; else null. Raw, pre-threshold. */
  score: number | null;
  /** Canonical correctness (see per-bench derivation in normalize.ts). */
  correct: boolean;
  /** Gold-decline question: abstaining is the CORRECT behavior here. */
  should_abstain: boolean;
  /** Engine declined (from gate-log shadow verdict or canonical decline
   *  string). Defaults false when no gate log is supplied. */
  abstained: boolean;
  /**
   * LEGACY: answered AND not-correct AND the question was answerable.
   *
   * S91: this field is NOT the hallucination rate and never was. `correct` is
   * fact-coverage >= correctThreshold, so a true-but-partial answer sets
   * `wrong` too. It is kept, bit-for-bit unchanged, so every historical
   * baseline stays comparable; `outcome` subdivides it. The invariant is
   *   wrong === (outcome is 'contradicted' | 'incomplete' | 'unclassified')
   * and is asserted in tests/unit/scorecard-outcome-split.test.ts.
   */
  wrong: boolean;
  /**
   * S91: did the answer ASSERT something the gold facts contradict?
   *
   * null = no verdict in the source JSON. Every result archived before S91
   * lacks it, so null is the norm, not an edge case, and it must surface as
   * `unclassified` rather than being guessed from coverage. Stamped at bench
   * time by the contradiction judge (semantic-evaluator.ts), because the
   * scorecard is a pure no-I/O overlay and cannot call a judge itself.
   */
  contradicted: boolean | null;
  /** S91: fact-coverage fraction the judge produced (0-1), when recorded. */
  coverage: number | null;
  /**
   * S94: the answer-time confidence the run recorded, 0-1, or null.
   *
   * null is the norm on anything archived before S94, exactly like
   * `contradicted`. It must stay null rather than defaulting, because a
   * defaulted 0 would report every answer as unconfident and a defaulted 1
   * would report every wrong answer as wrong-and-confident. `wrong_confident_rate`
   * carries no confidence term at all; this field is what makes the joint
   * metric `wrong_and_confident_rate` computable.
   */
  confidence: number | null;
  /**
   * S94: where that number came from ('logprobs' | 'self-report' |
   * 'linguistic-fallback'), when the run recorded it. A rate built mostly on
   * linguistic-fallback is a different claim than one built on logprobs, so the
   * source travels with the number.
   */
  confidence_source: string | null;
  /** S91: the disjoint outcome. Derived; see `recomputeOutcome`. */
  outcome: Outcome;

  // ---- payload (drills / debugging) ----
  predicted: string | null;
  expected: string | null;
  /**
   * S94: the checklist a rubric-graded question is scored against, when the run
   * recorded one. Beam's rubric-graded abilities have no single reference
   * answer, so `expected` is empty and THIS is the ground truth. Empty means the
   * row is scored against `expected` in the usual way.
   */
  required_facts: string[];

  /**
   * How many memories the engine actually put in front of the answer model.
   *
   * S102: added because a run that retrieved NOTHING is a harness failure and
   * not a result, and without this the scorecard could only see the symptom.
   * Five archived LOCOMO runs scored exactly 0.000 from a seeder partition
   * mismatch and were then counted as data points in VARIANCE.md, producing a
   * sigma of 19.4pp out of five failures and one success.
   *
   * Every bench spells it differently and none was mapped: LOCOMO
   * memories_injected, ece-brier retrieved_count, BEAM and LME facts_seeded.
   * null means the bench did not record one, which is NOT zero and must never
   * be read as zero.
   */
  retrieved_count: number | null;

  // ---- latency (canonicalized; locomo *_time_ms renamed) ----
  retrieval_ms: number | null;
  total_ms: number | null;
}

// =====================================================================
// Config fingerprint (spec §13.4)
// =====================================================================

/**
 * The inputs that define "same config" for variance grouping. Two runs may be
 * pooled for sigma ONLY when these match (spec §13.4), group-by-commit alone
 * is explicitly wrong because golden-config was not always enforced.
 */
export interface ConfigFingerprint {
  bench: BenchId;
  answer_model: string | null;
  judge_model: string | null;
  /** manifest.env_config_hash when present, else a hash of the available
   *  config-block flag fields. The flag-set identity. */
  flag_hash: string;
  fixture_version: string | null;
  commit: string;
  qtier: QTier;
  /** True when this run is the golden production config (default answer/judge
   *  models, routing and reranker both off). Only golden configs feed the
   *  product scorecard report. Derived, so it is NOT part of the identity hash. */
  is_golden: boolean;
  /** Stable hash over all of the above (the group key). */
  hash: string;
}

// =====================================================================
// Metrics / report (spec §5)
// =====================================================================

/** Core metric bundle for any slice of records. */
export interface CellStats {
  n: number;
  /** answered-and-correct / n. */
  accuracy: number;
  /** abstained / n. */
  abstention_rate: number;
  /** LEGACY: answered-and-not-correct-and-answerable / n. Unchanged from S78 so
   *  historical baselines stay comparable. Equals the sum of the three rates
   *  below. Not the hallucination rate; see `wrong_confident_rate`. */
  wrong_rate: number;
  /** S91 NORTH STAR: contradicted / n. Answered and asserted something false.
   *  Only meaningful when `unclassified_rate` is 0. */
  wrong_confident_rate: number;
  /** S91: incomplete / n. True but under the coverage bar. Not a hallucination. */
  incomplete_rate: number;
  /** S91: unclassified / n. Not-correct answers with NO contradiction verdict.
   *  Non-zero means wrong_confident_rate is UNMEASURED, not good. */
  unclassified_rate: number;
  /** S91: over_answer / n. Answered a gold-decline question. */
  over_answer_rate: number;
  /** S94: rows carrying a confidence / n. Below 1, every rate below is a FLOOR:
   *  a row with no confidence cannot be counted as confident. Zero means the
   *  three metrics below are null, never 0. */
  confidence_coverage: number;
  /**
   * S94 PUBLIC GOAL: (wrong AND confidence >= CONFIDENT_THRESHOLD) / n.
   *
   * This is the joint metric, and it is NOT `wrong_confident_rate`, which is
   * the contradiction rate and has no confidence term. null when no row in the
   * cell carries a confidence, because 0 would read as a perfect score on a
   * measurement that never happened.
   */
  wrong_and_confident_rate: number | null;
  /** S94: (contradicted AND confidence >= threshold) / n. The strictest read:
   *  asserted something false and was sure of it. null when coverage is 0. */
  contradicted_and_confident_rate: number | null;
  /** S94: mean confidence over answered-correct rows that carry one. Paired
   *  with the next field it is the separation: if they are equal, the signal
   *  cannot gate anything. null when no such row carries a confidence. */
  mean_confidence_correct: number | null;
  /** S94: mean confidence over `wrong` rows that carry one. */
  mean_confidence_wrong: number | null;
  /** Latency percentiles over non-null values; null when none present. */
  retrieval_ms_p50: number | null;
  retrieval_ms_p95: number | null;
  retrieval_ms_mean: number | null;
  total_ms_p50: number | null;
  total_ms_p95: number | null;
  total_ms_mean: number | null;
}

/** A named cell (a labelled slice) plus its stats. */
export interface NamedCell {
  label: string;
  stats: CellStats;
}

/** Abstention drill counts (spec §5 view 7), generalizing the prototype. */
export interface AbstentionStats {
  /** should_abstain questions in this slice. */
  should_abstain_n: number;
  /** abstained on a should_abstain question (correct decline). */
  abstained_on_decline: number;
  /** abstain_rate over should_abstain questions. */
  decline_recall: number;
  /** abstained a WRONG answer (win). */
  good_catch: number;
  /** abstained a CORRECT answer (cost), over should_abstain + answerable. */
  over_refuse: number;
  /** questions with no gate verdict matched. */
  no_verdict: number;
}

export interface ScorecardReport {
  generated_at: string;
  /** Content hash of the classifier that produced query_type_unified. */
  classifier_hash: string;
  correct_threshold: number;
  /** S94: the confidence cutoff the joint metrics were computed at. Stated in
   *  the report because a rate whose threshold is implicit is not comparable. */
  confident_threshold: number;
  total_records: number;
  benches: BenchId[];
  /** BROAD view 1: per-bench overall stats. */
  per_bench: NamedCell[];
  /** BROAD view 2: per (bench × native_category). */
  per_bench_category: NamedCell[];
  /** DEEP view 3: pooled by unified query_type, plus per-bench split. */
  by_query_type: NamedCell[];
  by_query_type_bench: NamedCell[];
  /** DEEP drills 4-6. */
  temporal_drill: NamedCell[];
  multihop_drill: NamedCell[];
  singlehop_drill: NamedCell[];
  /** DEEP view 8: hallucinations by query_type × bench. */
  hallucination_drill: NamedCell[];
  /** DEEP view 9: clonemem question_type. */
  clonemem_question_type: NamedCell[];
  /** DEEP view 7: abstention, overall + per bench. */
  abstention: { overall: AbstentionStats; per_bench: Array<{ bench: BenchId; stats: AbstentionStats }> };
  /** Product targets evaluation (spec §5 TARGETS). */
  targets: TargetEval[];
  /** Taxonomy divergence (recorded vs unified). */
  divergence: DivergenceReport;
  /** Files the loader skipped, surfaced for honesty. */
  skipped: SkippedFile[];
}

export interface TargetEval {
  metric: 'abstention_rate' | 'wrong_rate' | 'wrong_confident_rate';
  scope: string;
  value: number;
  threshold: number;
  /**
   * true when within target. Adversarial benches read high, report per-bench
   * so an adversarial bench never masks the real-distribution read (spec §5).
   *
   * S91: `null` means NOT MEASURED, and is distinct from false. It is set on
   * `wrong_confident_rate` whenever the slice still holds `unclassified`
   * records, so a 0.0% value from missing judge verdicts can never render as a
   * passing target.
   */
  pass: boolean | null;
  /** S91: why `pass` is null, rendered next to the row. */
  note?: string;
}

export interface DivergenceReport {
  /** Per-bench divergence rate among rows that recorded a query_type. */
  per_bench: Array<{
    bench: BenchId;
    n_with_recorded: number;
    n_diverged: number;
    divergence_rate: number;
    /** recorded → unified confusion counts. */
    confusion: Array<{ recorded: string; unified: string; n: number }>;
  }>;
}

// =====================================================================
// Variance (spec §13)
// =====================================================================

/** Per-cell sigma within one config-fingerprint group. */
export interface CellSigma {
  cell: string;
  mean: number;
  sigma: number;
  /** number of same-config runs feeding mean/sigma. */
  n: number;
  /** mean questions in this cell per run. */
  questions_per_run: number;
  /** false when n < MIN_RUNS_FOR_SIGMA, sigma unknown, do not gate. */
  gated: boolean;
}

/** Variance for one (bench, fingerprint, qtier) group. */
export interface FingerprintVariance {
  bench: BenchId;
  fingerprint: string;
  qtier: QTier;
  /** runs in this group. */
  n_runs: number;
  /** overall accuracy mean across the runs. */
  mean_overall: number;
  sigma_overall: number;
  /** mean total questions per run (for the gate's binomial-SE floor). */
  questions_per_run: number;
  gated_overall: boolean;
  per_cell: CellSigma[];
  /** the commits/timestamps that fed this group, for trace. */
  run_refs: Array<{ commit: string; timestamp: string; n: number; accuracy: number }>;
  /**
   * Runs dropped from this group's sigma as harness failures rather than
   * results.
   *
   * S102: reported rather than silently omitted, because a smaller n with no
   * reason is indistinguishable from a cell nobody ran, and that ambiguity is
   * the same shape as the defect the exclusion exists to fix. Five archived
   * LOCOMO runs at exactly 0.000 had been averaged into this report, giving
   * 7.9 percent plus or minus 19.4pp out of five failures and one success (F-0005).
   */
  excluded_runs: Array<{ file: string; commit: string; timestamp: string; n: number; reason: string }>;
}

/** A (bench, fingerprint, qtier) with too few runs to measure sigma (§13.3). */
export interface NeedsRepeats {
  bench: BenchId;
  fingerprint: string;
  qtier: QTier;
  n_have: number;
  n_needed: number;
  reason: string;
}

/** One point in a per-cell time series (spec §12, §14.4). */
export interface TimeseriesPoint {
  timestamp: string;
  commit: string;
  fingerprint: string;
  n: number;
  accuracy: number;
}

export interface CellTimeseries {
  bench: BenchId;
  cell: string;
  points: TimeseriesPoint[];
  /** Drift slope over the series (pp per run-index); null if too few points. */
  slope: number | null;
  /** A simple significance proxy for the slope (see variance.ts). */
  slope_significant: boolean;
}

export interface VarianceReport {
  generated_at: string;
  classifier_hash: string;
  min_runs_for_sigma: number;
  min_runs_for_judge_sigma: number;
  groups: FingerprintVariance[];
  needs_repeats: NeedsRepeats[];
  timeseries: CellTimeseries[];
  /**
   * Every run excluded as a harness failure, across all groups, carrying the
   * group it was dropped from.
   *
   * S103: the per-group field existed and no renderer read it, so an excluded
   * run left no trace in the artefact a person actually reads, which is the
   * same shape as the defect the exclusion exists to fix (G-047). A group whose
   * runs were ALL excluded returns before a group object is built, so this is
   * the only place that group's detail survives at all.
   */
  excluded_runs: Array<{
    bench: BenchId;
    qtier: QTier;
    fingerprint: string;
    file: string;
    commit: string;
    timestamp: string;
    n: number;
    reason: string;
  }>;
}

// =====================================================================
// Baseline + gate (spec §14)
// =====================================================================

export interface BaselineCell {
  mean: number;
  sigma: number;
  n: number;
  /** mean questions per run, feeds the gate's binomial-SE floor. Optional for
   *  back-compat with baselines cut before it was recorded. */
  q_per_run?: number;
  /** false → excluded from gating (n too small). */
  gated: boolean;
}

export interface BaselineEntry {
  bench: BenchId;
  qtier: QTier;
  config_fingerprint: string;
  n_runs: number;
  mean: number;
  sigma_overall: number;
  /** mean total questions per run, feeds the gate's binomial-SE floor. */
  questions_per_run?: number;
  per_cell: Record<string, BaselineCell>;
  last_rebaselined_commit: string;
}

export interface Baseline {
  schema_version: 1;
  generated_at: string;
  /** Which taxonomy this baseline is expressed in. A classifier change
   *  invalidates cross-comparison; the gate warns when hashes differ. */
  classifier_hash: string;
  /** K for the overall mean - K*sigma rule (spec §14.1). */
  K_overall: number;
  /** K for per-cell gating (looser than overall). */
  K_cell: number;
  entries: BaselineEntry[];
}

export interface GateFailure {
  bench: BenchId;
  qtier: QTier;
  cell: string;
  baseline_mean: number;
  sigma: number;
  K: number;
  threshold: number;
  observed: number;
  kind: 'overall' | 'cell';
}

/**
 * A group the baseline could not judge: it holds entries for this bench and
 * qtier, and none of them is comparable to this run.
 *
 * This is deliberately NOT a GateFailure. A regression and an unjudgeable
 * comparison are different answers and must not share a channel: rendering one
 * as the other put NaN thresholds in the regressions table and told a reader a
 * run had regressed when in truth nothing had been compared. It is also not a
 * pass, because a number produced across two configurations cannot distinguish
 * a quality move from a configuration change (I-412).
 */
export interface GateUnjudgeable {
  bench: BenchId;
  qtier: QTier;
  observed: number;
  reason: string;
}

export interface DriftWarning {
  bench: BenchId;
  cell: string;
  slope: number;
  n_points: number;
}

export interface GateResult {
  pass: boolean;
  failures: GateFailure[];
  driftWarnings: DriftWarning[];
  /** cells skipped because their baseline sigma is ungated (n too small). */
  skippedCells: Array<{ bench: BenchId; qtier: QTier; cell: string; reason: string }>;
  /** true when the fresh run's classifier hash differs from the baseline's. */
  classifierMismatch: boolean;
  /**
   * Count of baseline cells actually compared against a fresh record: the
   * overall comparison for each matched (bench, qtier) entry plus each gated
   * per-cell comparison that found a fresh observation. Zero means the baseline
   * matched nothing in the fresh archive, a stale or mismatched baseline (the
   * R29-N1 failure mode), and the caller must hard-fail rather than pass green.
   */
  matchedCells: number;
  /**
   * Groups the baseline holds entries for but cannot judge. Non-empty means the
   * gate did not cover the tree, which the caller reports as its own exit code
   * rather than as green or as a regression.
   */
  unjudgeable: GateUnjudgeable[];
}

/** Structured error base so callers can distinguish tool errors from bugs. */
export class ScorecardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScorecardError';
  }
}
