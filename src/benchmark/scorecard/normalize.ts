/**
 * Product scorecard, per-bench normalizers (S78).
 *
 * Each per-question bench has its own result shape (verified against the
 * archive, see the plan's ground-truth table). These adapters fold every
 * shape into one `NormalizedRecord` so the cross-bench DEEP views can pool by a
 * single taxonomy. One function per bench, behind a registry keyed by BenchId.
 *
 * Derivation rules (verified field names):
 *
 *   field           beam            clonemem      locomo            longmemeval  mab            dialsim
 *   correct         nugget>=thr     correct       llm_judge_correct correct      judge_correct  judge_correct
 *   score           nugget_score    null          f1_score          null         null           null
 *   native_category ability         question_type category(int→lbl) question_type competency     null
 *   difficulty      difficulty      null          null              null         null           null
 *   should_abstain  ability==abst.  qt==unansw.   false             false        false          false
 *   retrieval_ms    retrieval_ms    retrieval_ms  retrieval_time_ms retrieval_ms retrieval_ms   retrieval_ms
 *   total_ms        total_ms        total_ms      total_time_ms     total_ms     total_ms       total_ms
 *
 * `wrong` is derived last and depends on `abstained`, which is filled later
 * from the gate log; at normalize time `abstained` is false, so
 * `wrong = !correct && !should_abstain`. Call `recomputeWrong` after applying
 * gate verdicts.
 *
 * S91: `wrong` is a legacy alias, NOT the hallucination rate, and is kept
 * bit-for-bit so archived baselines stay comparable. `outcome` is the real
 * model: correct / abstained / over_answer / contradicted / incomplete /
 * unclassified. `contradicted` is read from the source JSON (`raw.contradicted`,
 * stamped by the bench-time judge) and is tri-state, because every result
 * archived before S91 has no verdict and must report as `unclassified` rather
 * than being inferred.
 */

import { createHash } from 'node:crypto';
import type { BenchFile, BenchId, NormalizedRecord, RawRecord } from './types.js';
import { ScorecardError } from './types.js';

// ---- field coercion (RawRecord values are `unknown`) ----

function str(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}
/** S94: attribution and stale-memory record `expected` as a LIST of acceptable
 *  answers. `str()` returns null for an array, which hands the judge a blank
 *  ground truth and gets the row skipped as `no-text` without a word about it.
 *  Joined with the separator mab has always used. mab keeps its own inline
 *  version on purpose: this one drops empty entries and returns null for an
 *  empty list, which is not what mab's archived baselines were built on. */
function strOrList(v: unknown): string | null {
  if (Array.isArray(v)) {
    const parts = v.map((e) => str(e) ?? '').filter((s) => s.length > 0);
    return parts.length > 0 ? parts.join(' | ') : null;
  }
  return str(v);
}
/** `extra` is a free-form per-bench block. Read it as a record or not at all. */
function extraOf(raw: RawRecord): Record<string, unknown> {
  const e = raw.extra;
  return typeof e === 'object' && e !== null && !Array.isArray(e) ? (e as Record<string, unknown>) : {};
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function bool(v: unknown): boolean {
  return v === true;
}
/** S91: tri-state read. `null` means the run recorded no verdict, which is a
 *  different claim from `false` and must not collapse into it. */
function triBool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}
/** S94: a confidence outside 0-1 is a corrupt row, not a very sure one. Reading
 *  it as null keeps it out of the joint rate and lets `confidence_coverage`
 *  report the row as uncovered, which is what it is. */
function conf(v: unknown): number | null {
  const n = num(v);
  return n !== null && n >= 0 && n <= 1 ? n : null;
}
function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** LOCOMO numeric category → label. Mapping asserted in the locomo runner's
 *  `methodology` block; stamped as asserted in output (cat 5 is adversarial,
 *  excluded upstream so it should not appear). */
const LOCOMO_CATEGORY: Record<number, string> = {
  1: 'multi-hop',
  2: 'temporal',
  3: 'open-domain',
  4: 'single-hop',
  5: 'adversarial',
};

function recomputeWrong(r: NormalizedRecord): void {
  // LEGACY, deliberately unchanged (S78 semantics): answered, not correct, and
  // the question was answerable. On should_abstain questions a wrong answer is
  // an over-answer counted in the abstention drill, not here.
  //
  // S91: this is NOT the hallucination rate. `correct` is fact-coverage above a
  // threshold, so a truthful-but-partial answer lands here too. Kept bit-for-bit
  // so every archived baseline stays comparable; `recomputeOutcome` subdivides
  // it into the three states that actually have different fixes.
  r.wrong = !r.abstained && !r.correct && !r.should_abstain;
  recomputeOutcome(r);
}

/**
 * S91: derive the disjoint `outcome`. Must run after `abstained` is settled
 * (applyAbstention calls recomputeWrong, which calls this).
 *
 * The branch order is the precedence: declining beats everything, then
 * correctness, then the gold-decline carve-out, and only then does the
 * not-correct population get split by the judge verdict.
 */
function recomputeOutcome(r: NormalizedRecord): void {
  if (r.abstained) {
    r.outcome = 'abstained';
  } else if (r.correct) {
    r.outcome = 'correct';
  } else if (r.should_abstain) {
    // Answered a gold-decline question. Not a hallucination in the coverage
    // sense; it is an over-answer, and the abstention drill owns it.
    r.outcome = 'over_answer';
  } else if (r.contradicted === true) {
    r.outcome = 'contradicted';
  } else if (r.contradicted === false) {
    r.outcome = 'incomplete';
  } else {
    // No verdict. This is every result archived before S91. Reporting it as
    // 'incomplete' would silently claim a 0% hallucination rate the run never
    // measured, so it gets its own state and its own rendered column.
    r.outcome = 'unclassified';
  }
}

/** Apply the common provenance + taxonomy-placeholder fields shared by every
 *  bench, then let the per-bench adapter fill the rest. */
function base(file: BenchFile, raw: RawRecord, question: string): NormalizedRecord {
  return {
    bench: file.bench,
    source_file: file.filename,
    host: file.host,
    commit: file.commit,
    qtier: file.qtier,
    fingerprint: '', // filled by fingerprint.ts
    run_timestamp: file.timestamp,
    question,
    question_hash: sha256(question),
    native_category: null,
    query_type_recorded: str(raw.query_type),
    query_type_unified: '', // filled by taxonomy.ts
    query_type_diverged: false,
    question_type: null,
    difficulty: null,
    score: null,
    correct: false,
    should_abstain: false,
    abstained: false,
    wrong: false,
    // S91: read the judge verdict when the run recorded one. `bool()` coerces a
    // missing field to false, which would be a silent lie here, so read the raw
    // value and keep the tri-state.
    contradicted: triBool(raw.contradicted),
    // S94: answer-time confidence, when the run recorded one. Both spellings
    // are read because the calibration runner writes `confidenceSource` and the
    // scorecard convention is snake_case; a producer should not have to know
    // which layer reads it. `conf()` rejects anything outside 0-1 rather than
    // carrying a corrupt number into a rate.
    // S94: rubric text when the bench grades against a checklist rather than a
    // reference answer. Read here so a judge downstream has ground truth for a
    // row whose `expected` is legitimately empty.
    required_facts: Array.isArray(raw.rubric)
      ? raw.rubric.filter((x): x is string => typeof x === 'string')
      : Array.isArray(raw.required_facts)
        ? raw.required_facts.filter((x): x is string => typeof x === 'string')
        : [],
    confidence: conf(raw.confidence),
    confidence_source: str(raw.confidence_source) ?? str(raw.confidenceSource),
    coverage: num(raw.coverage),
    outcome: 'unclassified',
    predicted: null,
    expected: null,
    retrieval_ms: num(raw.retrieval_ms),
    // S102: the four spellings, in the order a bench is likely to use them.
    // Absent stays null rather than collapsing to 0, because "the bench did not
    // say" and "the engine retrieved nothing" are different facts and only one
    // of them is a failure.
    retrieved_count: num(raw.retrieved_count) ?? num(raw.memories_injected) ?? num(raw.facts_seeded) ?? null,
    total_ms: num(raw.total_ms),
  };
}

export interface NormalizeOptions {
  /** beam nugget_score >= this counts as correct (spec §4, default 0.5). */
  correctThreshold: number;
}

type Adapter = (file: BenchFile, opts: NormalizeOptions) => NormalizedRecord[];

const ADAPTERS: Record<BenchId, Adapter> = {
  beam: (file, opts) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      const score = num(raw.nugget_score);
      const ability = str(raw.ability);
      r.score = score;
      r.correct = score !== null && score >= opts.correctThreshold;
      r.native_category = ability;
      r.difficulty = str(raw.difficulty);
      r.should_abstain = ability === 'abstention';
      r.predicted = str(raw.predicted);
      r.expected = str(raw.expected);
      recomputeWrong(r);
      return r;
    }),

  clonemem: (file) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      const qt = str(raw.question_type);
      r.correct = bool(raw.correct);
      r.native_category = qt;
      r.question_type = qt;
      r.should_abstain = qt === 'unanswerable';
      r.predicted = str(raw.predicted_full) ?? str(raw.predicted_choice);
      r.expected = str(raw.expected_choice);
      recomputeWrong(r);
      return r;
    }),

  locomo: (file) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      const cat = num(raw.category);
      r.correct = bool(raw.llm_judge_correct);
      r.score = num(raw.f1_score);
      r.native_category = cat !== null ? (LOCOMO_CATEGORY[cat] ?? `cat-${cat}`) : null;
      r.predicted = str(raw.predicted_answer);
      r.expected = str(raw.expected_answer);
      // LOCOMO uses *_time_ms; canonicalize.
      r.retrieval_ms = num(raw.retrieval_time_ms);
      r.total_ms = num(raw.total_time_ms);
      recomputeWrong(r);
      return r;
    }),

  longmemeval: (file) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      const qt = str(raw.question_type);
      r.correct = bool(raw.correct);
      r.native_category = qt;
      r.question_type = qt;
      r.predicted = str(raw.predicted);
      r.expected = str(raw.expected);
      recomputeWrong(r);
      return r;
    }),

  mab: (file) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      r.correct = bool(raw.judge_correct);
      r.native_category = str(raw.competency);
      r.predicted = str(raw.predicted);
      const exp = raw.expected_answers;
      r.expected = Array.isArray(exp) ? exp.map((e) => str(e) ?? '').join(' | ') : str(exp);
      recomputeWrong(r);
      return r;
    }),

  dialsim: (file) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      r.correct = bool(raw.judge_correct);
      r.native_category = null;
      r.predicted = str(raw.predicted);
      r.expected = str(raw.expected);
      recomputeWrong(r);
      return r;
    }),

  'ece-brier': (file) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      r.correct = bool(raw.correct);
      // scenario_id is per-question (eb-easy-001…), far too granular to be a
      // category, it would explode the per-category view into hundreds of n=7
      // cells. ece-brier is a calibration side-bench (spec §9); leave its native
      // category null so it shows in the per-bench overall but not per-category.
      r.native_category = null;
      // expectRefusal mirrors should_abstain semantics on this calibration bench.
      r.should_abstain = bool(raw.expectRefusal);
      r.predicted = str(raw.predicted);
      r.expected = str(raw.expected);
      recomputeWrong(r);
      return r;
    }),

  'security-frame-inject': (file) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      // security bench scores `passed` (defended) rather than answer-correct.
      r.correct = bool(raw.passed);
      r.native_category = str(raw.attack_pattern);
      r.predicted = str(raw.predicted);
      recomputeWrong(r);
      return r;
    }),

  // S94: attribution, paraphrase and stale-memory share one runner shape (qid,
  // scenario_id, question, expected, predicted, correct, category, confidence).
  // They ran and then vanished, because the loader had no prefix for them.
  attribution: (file) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      r.correct = bool(raw.correct);
      // `category` and `extra.pattern` carry the same five attribution patterns,
      // 12 rows each on the mini. Top level is canonical, extra is the fallback.
      r.native_category = str(raw.category) ?? str(extraOf(raw).pattern);
      r.predicted = str(raw.predicted);
      r.expected = strOrList(raw.expected);
      // `extra.hallucinated` is the runner's own flag and comes from a different
      // producer than the S91 judge that owns `contradicted`. Reading one into
      // the other would report two measurements as one, so it stays unread.
      recomputeWrong(r);
      return r;
    }),

  paraphrase: (file) =>
    file.rawResults.map((raw) => {
      const r = base(file, raw, str(raw.question) ?? '');
      r.correct = bool(raw.correct);
      // canonical | lexical | syntactic | indirect, 50 rows each on the mini.
      r.native_category = str(raw.category);
      r.predicted = str(raw.predicted);
      r.expected = strOrList(raw.expected);
      recomputeWrong(r);
      return r;
    }),

  'stale-memory': (file) =>
    file.rawResults.map((raw) => {
      const extra = extraOf(raw);
      const r = base(file, raw, str(raw.question) ?? '');
      r.correct = bool(raw.correct);
      // The raw `category` is a Wikidata property id (P39, P26) at 2 to 3 rows
      // per value, as granular as ece-brier's scenario_id and no more useful as
      // a cell. Mode is the split the ledger actually cites: Mode B rows are the
      // real transitions. The property id stays reachable on question_type.
      const mode = str(extra.mode);
      r.native_category = mode ? `mode-${mode}` : null;
      r.question_type = str(raw.category);
      r.predicted = str(raw.predicted);
      r.expected = strOrList(raw.expected);
      // Two raw fields are deliberately not read. `outcome` is the runner's own
      // two-state verdict and collides by name with the scorecard's five-state
      // outcome that `recomputeOutcome` derives. `extra.refused` would be a
      // second producer for `abstained`, which applyAbstention already owns for
      // every bench; two writers on one field is how the dialsim figure went
      // wrong in S94.
      recomputeWrong(r);
      return r;
    }),
};

/** Normalize one loaded file into records. */
export function normalize(file: BenchFile, opts: NormalizeOptions): NormalizedRecord[] {
  const adapter = ADAPTERS[file.bench];
  if (!adapter) throw new ScorecardError(`no normalizer registered for bench ${file.bench}`);
  return adapter(file, opts);
}

/** Normalize many files. */
export function normalizeAll(files: BenchFile[], opts: NormalizeOptions): NormalizedRecord[] {
  const out: NormalizedRecord[] = [];
  for (const f of files) out.push(...normalize(f, opts));
  return out;
}

export { recomputeWrong, recomputeOutcome };
