import { createHash } from 'node:crypto';
import type { IMemoryRepository } from '../repository/interface.js';
import type { ScoredCandidate } from '../schema/memory.js';
import { normalizeForComparison } from './validators.js';
import { offByDefault } from '../config/flag-defaults.js';
import { normalizeSubject } from './subject-cardinality.js';
import { recordDecision } from '../telemetry/index.js';

/**
 * Two-layer deduplication.
 *
 * Layer 1: Exact match via source hash.
 *   Hash the normalized claim text. If a stored memory has the
 *   same hash, it's an exact duplicate. Fast, zero LLM cost.
 *
 * Layer 2: Semantic similarity via embedding cosine distance.
 *   If no exact match, check if any stored memory is semantically
 *   near-identical (above similarity threshold). Catches paraphrases.
 *
 * Both layers are deterministic. No LLM calls.
 */

/**
 * Fallback only. The production caller now passes config.dedupSimilarityThreshold
 * (env DEDUP_SIMILARITY_THRESHOLD); this default exists for the direct callers
 * in tests and scripts that construct no config. Kept numerically equal to the
 * config default so the two cannot silently disagree.
 */
/**
 * S92: 0.97, derived rather than assumed. The nearest prior-write
 * neighbour was computed for all 4,766 memories in the dogfood store and checked
 * three ways that agreed to six decimals (raw vec0 decode, sqlite-vec KNN, and
 * the engine's own findSimilar re-encoding from text). At the old gate's real
 * position of cos 0.99875 the catch count was 0 of 4,764. At 0.97 it is 38, all
 * inspected. At 0.95 it is 57, and the extra 19 include state updates that must
 * not be rejected as duplicates: "PR #28 merged" against "PR #28 opened" scores
 * 0.9515. Highest observed update case is 0.9647, so 0.97 clears them.
 */
const DEFAULT_SIMILARITY_THRESHOLD = 0.97;

/**
 * Packet H T0.3: the threshold the semantic layer QUERIES at, as opposed to the
 * one it DECIDES at. Below every possible score, so the repository filters
 * nothing and the real threshold is applied in this module where the near-miss
 * can be recorded. Not a tuning knob; changing it changes no decision.
 */
const DEDUP_OBSERVE_FLOOR = -1;

export interface DedupResult {
  isDuplicate: boolean;
  matchType: 'exact' | 'semantic' | null;
  existingId: string | null;
  similarity: number | null;
  /**
   * Packet H T0.3: the best similarity the semantic layer SAW, whether or not
   * it cleared the threshold. `similarity` is null on every non-duplicate, so
   * before this the gate's position was unobservable from its own logs: 6,405
   * production writes produced 2 catches and nothing recorded how close the
   * other 6,403 came. Null when no semantic comparison ran (exact-hash hit, or
   * no embedding available).
   */
  bestSimilarity: number | null;
  /**
   * F29: the matched row is quarantined: stored, waiting for review, served by
   * no read.
   * A write that would itself be approved is not refused as a copy of a row
   * nobody approved: before this, an import of a sentence pre-empted the
   * user's own later statement of it, and the fact stayed unapproved.
   */
  existingUnapproved?: boolean;
}

/**
 * Packet H T0.3: what scale `similarity` is on.
 *
 * `l2_derived` is `1 - vec_distance_l2(...)` over unit vectors, which is NOT a
 * cosine even though the threshold is documented as one. Recording the scale on
 * every row means decisions written before and after the metric correction stay
 * comparable instead of silently changing meaning mid-table.
 */
export type DedupMetric = 'l2_derived' | 'cosine';

export const DEDUP_METRIC: DedupMetric = 'l2_derived';

/**
 * Compute source hash from normalized claim text.
 * Used for exact-match dedup and stored on every memory record.
 */
export function computeSourceHash(claim: string, originLabel?: string | null, validFrom?: string | null): string {
  const normalized = normalizeForComparison(claim);
  // S93. A duplicate is the same claim from the SAME source. The same claim
  // from a DIFFERENT source is a second observation and the store has to keep
  // both, or cross-source attribution is impossible by construction. Measured
  // before the change: seeding one claim under two origins left ONE row, the
  // second write rejected as an exact duplicate before origin was ever read.
  //
  // Backward compatible on purpose. With no origin label the digest is
  // byte-identical to the pre-S93 hash, so every historical row and every
  // unattributed write dedups exactly as it did. Only an attributed write
  // takes the new branch. The separator is NUL because it cannot occur in a
  // normalized claim, so "ab" + "c" and "a" + "bc" cannot collide.
  //
  // S93 follow-up. Origin was one axis; time is the other. date-confusion seeds
  // "X had a major review" three times from the SAME source at 2023-03-12,
  // 2024-03-18 and 2025-03-07. Same claim, same origin, so the first fix did
  // not separate them and two of the three were still rejected. That is why
  // retrievedExpected read 0 of 48 while source and date read 48 of 48: the
  // engine answered correctly about the only occurrence it had kept.
  //
  // Two observations of the same claim from the same source at different times
  // are different observations. `validFrom` is exactly "when this became true",
  // so it is the right discriminator, not a proxy for one.
  //
  // The encoding stays strictly additive so no already-written hash moves:
  //   no origin, no time  -> sha256(claim)                    pre-S93, unchanged
  //   origin, no time     -> sha256(claim NUL origin)         as built, unchanged
  //   time                -> sha256(claim NUL origin NUL t=..) new third form
  // NUL cannot occur in normalized text, so the number of separators alone
  // tells the three forms apart and no boundary shift can make them collide.
  if (!originLabel && !validFrom) return createHash('sha256').update(normalized).digest('hex');
  const normalizedOrigin = originLabel ? normalizeForComparison(originLabel) : '';
  if (!validFrom) {
    return createHash('sha256').update(`${normalized}\u0000${normalizedOrigin}`).digest('hex');
  }
  return createHash('sha256').update(`${normalized}\u0000${normalizedOrigin}\u0000t=${validFrom}`).digest('hex');
}

/**
 * Check for exact duplicate by source hash.
 */
async function checkExactDuplicate(repo: IMemoryRepository, sourceHash: string, userId: string): Promise<DedupResult> {
  const existing = await repo.findBySourceHash(sourceHash, userId);
  if (existing) {
    return {
      isDuplicate: true,
      matchType: 'exact',
      existingId: existing.id,
      similarity: 1.0,
      bestSimilarity: null,
      existingUnapproved: existing.trustClass === 'quarantined',
    };
  }
  return {
    isDuplicate: false,
    matchType: null,
    existingId: null,
    similarity: null,
    bestSimilarity: null,
  };
}

/**
 * Check for semantic near-duplicate via embedding similarity.
 * Only called if exact match fails.
 *
 * @param embedding Pre-computed embedding for the new claim
 * @param threshold Cosine similarity threshold (0-1). Above = duplicate.
 */
async function checkSemanticDuplicate(
  repo: IMemoryRepository,
  embedding: number[],
  threshold: number,
  userId: string,
  canonicalSubject?: string,
  originLabel?: string | null,
  validFrom?: string | null,
): Promise<DedupResult> {
  // S86 (F-D2-2): with the dedup-scaling flag ON, anchor semantic dedup on
  // CURRENT rows only by passing the current time through to the bi-temporal
  // vector filter. A superseded value can then be re-asserted (it no longer
  // hash/cosine-collides with its own dead row); current duplicates are still
  // caught. Flag OFF preserves the prior behavior (no nowIso) as the baseline.
  const nowIso = offByDefault(process.env.DEMIURGE_DEDUP_SCALING) ? new Date().toISOString() : undefined;
  // S86 scaling: when DEMIURGE_DEDUP_SUBJECT_SCAN is on and a subject is known,
  // bound the dedup scan to rows sharing the canonical subject (per-subject
  // cardinality) instead of the global O(N) vector scan. Default off. No subject
  // falls back to the global findSimilar so recall is unchanged in that case.
  const subjectScoped = offByDefault(process.env.DEMIURGE_DEDUP_SUBJECT_SCAN);
  // Packet H T0.3: query at the OBSERVATION FLOOR and apply the real threshold
  // here, so the best score the layer saw is known even when nothing clears the
  // gate. Before this, both repo methods filtered internally and returned an
  // empty list, so a write that missed by 0.001 and one that missed by 0.9 were
  // recorded identically -- which is exactly why the gate's position could only
  // be established by a host probe. The duplicate DECISION is unchanged: the
  // same `>= threshold` test runs, just one layer out.
  //
  // Cost: `findSimilar` routes through searchVector, which fetches and hydrates
  // its top 10 regardless of threshold, so the floor is free on the production
  // path. `findSimilarBySubject` (DEMIURGE_DEDUP_SUBJECT_SCAN, default off) now
  // hydrates up to 10 rows it previously short-circuited past.
  const observed =
    subjectScoped && canonicalSubject
      ? await repo.findSimilarBySubject(embedding, DEDUP_OBSERVE_FLOOR, userId, canonicalSubject, nowIso)
      : await repo.findSimilar(embedding, DEDUP_OBSERVE_FLOOR, userId, nowIso);

  // S93. Fixing the hash alone would have changed nothing: identical text
  // embeds to cosine 1.0, so the semantic gate rejected the second source at
  // the very next layer. A candidate from a DIFFERENT named origin is not a
  // duplicate of this write no matter how close the vectors are.
  //
  // Deliberately narrow. The exclusion needs BOTH sides to carry a label and
  // needs them to differ. An incoming write with no origin, or a stored row
  // with no origin, is compared exactly as it was before, so the only writes
  // whose behaviour moves are the ones that name a source the store can tell
  // apart. Anything looser would turn the dedup gate off by accident for rows
  // that simply predate the column.
  const incomingOrigin = originLabel ? normalizeForComparison(originLabel) : null;
  const differentNamedOrigin = (c: ScoredCandidate): boolean => {
    if (!incomingOrigin) return false;
    const stored = c.record?.origin?.label;
    if (!stored) return false;
    return normalizeForComparison(stored) !== incomingOrigin;
  };
  // Same narrowness as the origin rule, on the time axis. Both sides must carry
  // a validFrom and they must differ. A write with no validFrom, or a stored row
  // with none, compares exactly as it did before, so rows that predate any of
  // this are untouched.
  const differentObservationTime = (c: ScoredCandidate): boolean => {
    if (!validFrom) return false;
    const stored = c.record?.validFrom;
    if (!stored) return false;
    return stored !== validFrom;
  };

  const ranked = observed.slice().sort((a, b) => b.vectorScore - a.vectorScore);
  // bestSimilarity stays the honest observation of the closest row, including
  // the cross-origin ones the gate now declines to treat as duplicates. The
  // telemetry has to keep reporting what was actually nearest, or the metric
  // stops describing the corpus.
  const bestSimilarity = ranked.length > 0 ? ranked[0]!.vectorScore : null;
  const similar = ranked.filter(
    (c) => c.vectorScore >= threshold && !differentNamedOrigin(c) && !differentObservationTime(c),
  );

  if (similar.length > 0) {
    // Take the most similar, but an approved row first: a quarantined row is a copy nobody approved, and one that scores
    // higher must not hide an approved row that is also over the threshold (Codex, PR 399, head 228e43c).
    const best = similar.find((c) => c.record?.trustClass !== 'quarantined') ?? similar[0]!;

    return {
      isDuplicate: true,
      matchType: 'semantic',
      existingId: best.id,
      similarity: best.vectorScore,
      bestSimilarity,
      existingUnapproved: best.record?.trustClass === 'quarantined',
    };
  }

  return {
    isDuplicate: false,
    matchType: null,
    existingId: null,
    similarity: null,
    bestSimilarity,
  };
}

/**
 * Packet H T0.3: the telemetry payload for one dedup decision.
 *
 * The gate is a comparison, so a log that records neither side of it cannot
 * report where the gate sits. `threshold` and `metric` say what was compared
 * against what scale; `best_similarity` says how close the closest stored
 * memory actually was, including on the writes that were let through.
 */
function dedupInputs(result: DedupResult, threshold: number, layer: 'exact_hash' | 'semantic' | 'no_embedding') {
  return {
    layer,
    threshold,
    metric: DEDUP_METRIC,
    similarity: result.similarity,
    best_similarity: result.bestSimilarity,
    match_type: result.matchType,
  };
}

/**
 * Run full dedup check: exact first, then semantic.
 *
 * @param repo Memory repository
 * @param claim Raw claim text
 * @param embedding Pre-computed embedding (null skips semantic check)
 * @param threshold Similarity threshold (default DEFAULT_SIMILARITY_THRESHOLD)
 */
export async function checkDuplicate(
  repo: IMemoryRepository,
  claim: string,
  embedding: number[] | null,
  threshold: number = DEFAULT_SIMILARITY_THRESHOLD,
  userId: string = 'system',
  subject?: string,
  originLabel?: string | null,
  validFrom?: string | null,
): Promise<DedupResult> {
  // Layer 1: exact match (per-user; identical claims across users are not duplicates)
  const sourceHash = computeSourceHash(claim, originLabel, validFrom);
  const exactResult = await checkExactDuplicate(repo, sourceHash, userId);
  if (exactResult.isDuplicate) {
    // An exact copy nobody approved must not hide an approved near-duplicate: the write would otherwise be told to
    // ignore dedup entirely and add a second approved copy. Look for an approved semantic match; only without one is the
    // unapproved copy the answer.
    if (exactResult.existingUnapproved && embedding) {
      const canonicalSubject = subject ? normalizeSubject(subject) : undefined;
      const semantic = await checkSemanticDuplicate(
        repo,
        embedding,
        threshold,
        userId,
        canonicalSubject,
        originLabel,
        validFrom,
      );
      if (semantic.isDuplicate && !semantic.existingUnapproved) {
        recordDecision({
          decision_type: 'dedup_check',
          branch_taken: 'duplicate',
          outcome: semantic.matchType ?? 'unique',
          confidence: semantic.similarity ?? undefined,
          inputs: dedupInputs(semantic, threshold, 'semantic'),
        });
        return semantic;
      }
    }
    recordDecision({
      decision_type: 'dedup_check',
      branch_taken: 'duplicate',
      outcome: 'exact',
      confidence: exactResult.similarity ?? undefined,
      inputs: dedupInputs(exactResult, threshold, 'exact_hash'),
    });
    return exactResult;
  }

  // Layer 2: semantic similarity (if embedding available)
  if (embedding) {
    const canonicalSubject = subject ? normalizeSubject(subject) : undefined;
    const semantic = await checkSemanticDuplicate(
      repo,
      embedding,
      threshold,
      userId,
      canonicalSubject,
      originLabel,
      validFrom,
    );
    recordDecision({
      decision_type: 'dedup_check',
      branch_taken: semantic.isDuplicate ? 'duplicate' : 'unique',
      outcome: semantic.matchType ?? 'unique',
      confidence: semantic.similarity ?? undefined,
      inputs: dedupInputs(semantic, threshold, 'semantic'),
    });
    return semantic;
  }

  const noEmbedding: DedupResult = {
    isDuplicate: false,
    matchType: null,
    existingId: null,
    similarity: null,
    bestSimilarity: null,
  };
  recordDecision({
    decision_type: 'dedup_check',
    branch_taken: 'unique',
    outcome: 'unique',
    inputs: dedupInputs(noEmbedding, threshold, 'no_embedding'),
  });
  return noEmbedding;
}
