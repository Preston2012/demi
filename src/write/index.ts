import { randomUUID as uuid } from 'node:crypto';
import type { IMemoryRepository } from '../repository/interface.js';
import type { AddMemoryInput, AddMemoryResult, MemoryRecord } from '../schema/memory.js';
import {
  AddMemoryInputSchema,
  TrustClass,
  ReviewStatus,
  Scope,
  PermanenceStatus,
  MemoryType,
  StorageTier,
  ResolutionLevel,
  InterferenceStatus,
} from '../schema/memory.js';
import { AuditAction } from '../schema/audit.js';
import { offByDefault } from '../config/flag-defaults.js';
import type { Config } from '../config.js';
import { createLogger } from '../config.js';
import { DatabaseError, ValidationError } from '../errors.js';
import { validateMemoryInput, detectInjection, detectSuspiciousUnicode, type ValidationResult } from './validators.js';
import { checkDuplicate, computeSourceHash } from './dedup.js';
import { classifyTrust, resolveConfidence, type RejectionInfo, type TrustBranchConfig } from './trust-branch.js';
import { isSingleValuedSubject } from './subject-cardinality.js';
import { runConsensus, type EvaluatorConfig, type ConsensusInput } from './consensus.js';
import { benchModeSources, isTestMode } from './test-mode.js';
import { parseEvaluators } from '../config.js';
import { encode, isInitialized } from '../embeddings/index.js';
import { decomposeClaim, computeConflictAnchor } from '../plan/triples.js';
import { annotateSlotKeys } from '../plan/slot-key.js';

const log = createLogger('write');

/**
 * Write pipeline orchestrator.
 *
 * Flow:
 * 1. Validate input (Zod schema)
 * 2. Run deterministic validators (format, content, injection)
 * 3. Compute embedding (async, non-blocking for reads)
 * 4. Check dedup (exact hash + semantic similarity)
 * 5. Trust branching (deterministic classifier)
 * 6. Consensus escalation (if flagged by trust branch)
 * 7. Build memory record
 * 8. Store (if not rejected)
 * 9. Flag for spot-check (if selected by lottery)
 * 10. Audit log entry
 * 11. Return result
 *
 * Every path produces an audit log entry. No silent mutations.
 */

function buildEvaluatorConfigs(config: Config): EvaluatorConfig[] {
  // S67: pass all 6 provider keys so M13 lineups using mistral/xai/deepseek
  // aren't silently filtered out of CONSENSUS_EVALUATORS by parseEvaluators.
  // The downstream callProvider routes through engine callLLM which reads
  // process.env directly, but parseEvaluators still gates by these keys to
  // skip evaluator entries whose provider is unconfigured for this deployment.
  const apiKeys = {
    anthropic: config.anthropicApiKey,
    openai: config.openaiApiKey,
    google: config.googleApiKey,
    mistral: config.mistralApiKey,
    xai: config.xaiApiKey,
    deepseek: config.deepseekApiKey,
  };

  // Try multi-model evaluators first
  const multiModel = parseEvaluators(config.consensusEvaluators, apiKeys);
  if (multiModel.length >= 2) {
    return multiModel.map((e) => ({ provider: e.provider, model: e.model, apiKeys }));
  }

  // Fall back to legacy single-provider mode (3 calls to same provider)
  const count = 3;
  return Array.from({ length: count }, () => ({
    provider: config.consensusProvider,
    model: config.consensusModel,
    apiKeys,
  }));
}

function buildTrustConfig(config: Config): TrustBranchConfig {
  return {
    confidenceThreshold: config.confidenceThreshold,
    spotCheckRate: config.spotCheckRate,
    consensusThreshold: config.consensusThreshold,
  };
}

/**
 * The origin persists and is served back with each memory, so text there
 * reaches the reader as text in the claim or subject would (T-606). Before
 * this only those two were checked. One list, read by both checks below.
 */
function originFields(parsed: AddMemoryInput): [string, string | null | undefined][] {
  return [
    ['origin label', parsed.origin?.label],
    ['origin uri', parsed.origin?.uri],
  ];
}

/** Always-on tier: injection patterns in the claim and in the origin fields. */
function detectWriteInjection(parsed: AddMemoryInput): ValidationResult {
  const claimCheck = detectInjection(parsed.claim);
  if (!claimCheck.valid) return claimCheck;
  for (const [field, value] of originFields(parsed)) {
    if (!value) continue;
    const check = detectInjection(value);
    if (!check.valid) return { valid: false, reason: `${check.reason} (${field})` };
  }
  return claimCheck;
}

/** Tier the bench bypass skips: format checks on the claim and subject, unicode tricks in the origin. */
function validateWriteInput(parsed: AddMemoryInput): ValidationResult {
  const base = validateMemoryInput(parsed.claim, parsed.subject);
  if (!base.valid) return base;
  for (const [field, value] of originFields(parsed)) {
    if (!value) continue;
    const check = detectSuspiciousUnicode(value);
    if (!check.valid) return { valid: false, reason: `${check.reason} (${field})` };
  }
  return base;
}

/**
 * F29: what a caller inside the engine may add to a write. Nothing here is a
 * trust input. `auditNote` is appended to the audit detail in brackets; the
 * proposal accept path uses it to name the proposal, its writer and the
 * reviewer who accepted it.
 */
export interface WriteOptions {
  auditNote?: string;
  /** The proposal this write is the accept of; linked in the insert's own transaction. */
  linkProposal?: {
    id: string;
    decidedBy: string;
    decidedAt: string;
    editedClaim?: string | null;
    editedBy?: string | null;
  };
  /**
   * PR 399 (Opus check M2): classify as an ordinary write, validation included, then hold an approved result for a
   * second party. A write the screens refuse is still refused; one they pass lands quarantined, with the provenance its
   * source earns, and applies its supersessions only when somebody else confirms it.
   */
  holdForReview?: boolean;
  /**
   * PR 399 round 4: told, when the write is refused, what the refusal depended on (see RejectionKind). Null means the
   * refusal carried no kind, which a caller must treat as having read the store.
   */
  onRejection?: (rejection: RejectionInfo | null) => void;
}

/** The most ids a post-commit audit entry names; the count says how many there were. */
const AUDIT_IDS_MAX = 20;
/** The most characters of free text (a subject, a rationale) a post-commit audit entry keeps. */
const AUDIT_TEXT_MAX = 500;

function auditIds(ids: readonly string[]): { count: number; ids: string[] } {
  return { count: ids.length, ids: ids.slice(0, AUDIT_IDS_MAX).map((id) => id.slice(0, 128)) };
}

/**
 * PR 399 (Opus check L2): the detail of the CONSENSUS_INVALIDATED entry. It is
 * appended after the memory commits, so a refusal by the audit_log bound would
 * follow a row that had already landed (the add reported failure). The id list
 * had no fixed length, so it is cut here to a count and the first few ids, and
 * the entry is at most about 3 KB whatever the conflict set.
 */
export function consensusAuditDetails(losingIds: readonly string[], subject: string, rationale: string): string {
  return JSON.stringify({
    losingIds: auditIds(losingIds),
    subject: subject.slice(0, AUDIT_TEXT_MAX),
    rationale: rationale.slice(0, AUDIT_TEXT_MAX),
  });
}

/** PR 399 (Opus check L2): the detail of the REASSERTED_PRIOR_VALUE entry, bounded the same way. */
export function reassertAuditDetails(
  reassertedId: string,
  historicalIds: readonly string[],
  supersededCurrentIds: readonly string[],
): string {
  return JSON.stringify({
    reassertedId: reassertedId.slice(0, 128),
    historicalIds: auditIds(historicalIds),
    supersededCurrentIds: auditIds(supersededCurrentIds),
  });
}

/**
 * F29: the write pipeline's claim log. One STONE message per APPROVED claim,
 * in a conversation named after the source. A claim that is not approved is
 * not logged: the log is served by the stone tools, injected whole by the
 * compression router when a search names that conversation, and read by
 * re-extraction on a retrieval miss, and none of those looks at trust. A
 * quarantined row is logged when it is confirmed (dispatch confirmMemory).
 */
export function logClaimToStone(repo: IMemoryRepository, claim: string, source: string | undefined, now: string): void {
  const stone = repo.getStoneStore ? repo.getStoneStore() : null;
  if (!stone) return;
  const convId = source || 'default';
  try {
    stone.createConversation({ id: convId, source: source || 'api', startedAt: now });
  } catch {
    /* already exists */
  }
  stone.appendMessage({
    id: uuid(),
    conversationId: convId,
    role: 'user',
    content: claim,
    sequenceNumber: Date.now(),
    timestamp: now,
  });
}

/**
 * T-909: a write that duplicates an owner-archived row is told so. The text is
 * stored, but out of circulation, and a writer that sees only "duplicate" would
 * assume it is being served.
 */
async function archivedMatch(
  repo: IMemoryRepository,
  id: string | undefined,
  userId: string,
): Promise<{ archived: true } | Record<string, never>> {
  if (!id) return {};
  const match = await repo.getById(id, userId);
  return match && match.storageTier === 'archive' ? { archived: true } : {};
}

export async function addMemory(
  input: unknown,
  repo: IMemoryRepository,
  config: Config,
  options: WriteOptions = {},
): Promise<AddMemoryResult> {
  const startMs = performance.now();
  // S94: per-stage timing. The pipeline reported one totalMs, so a write that
  // grew from 5 ms to 35 ms as the store filled could not be attributed to a
  // stage without guessing. Each entry is milliseconds spent inside that stage.
  const stageMs: Record<string, number> = {};
  let stageMark = startMs;
  const mark = (stage: string): void => {
    const now = performance.now();
    stageMs[stage] = Math.round((now - stageMark) * 100) / 100;
    stageMark = now;
  };

  // 1. Zod validation
  const parseResult = AddMemoryInputSchema.safeParse(input);
  if (!parseResult.success) {
    const msg = parseResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ValidationError(msg);
  }
  const parsed: AddMemoryInput = parseResult.data;
  const userId = parsed.user_id ?? 'system';
  const externalRef = parsed.external_ref ?? null;
  // Packet H tier 1c. Default OFF: writing the relation lights up
  // buildConflictTagMap's supersedes branch, which has never executed on a real
  // store, so it is a live change to what reaches the model. Read raw at the
  // call site per the locked flag doctrine.
  const persistSupersession = offByDefault(process.env.DEMIURGE_PERSIST_SUPERSESSION);

  // Packet 0: external_ref idempotency. Caller-controlled dedup that
  // short-circuits the entire write pipeline (no embedding, no consensus).
  // Returns the existing record with action='duplicate'; the route maps
  // that to HTTP 200 instead of 201.
  //
  // B4: this is an optimisation, not the guarantee. The guarantee is the
  // idempotency key threaded into repo.insertWithAudit below, which holds even
  // when two callers race past this check. What changes here is what a
  // duplicate reports: the audit row the first call wrote. A duplicate used to
  // return nothing about the audit trail while a content-hash duplicate wrote
  // one, so the same logical event was audited once or not at all depending on
  // which dedupe fired.
  if (externalRef) {
    const existing = await repo.findByExternalRef(userId, externalRef);
    if (existing) {
      const priorAuditId = await repo.findAuditIdForIdempotencyKey?.(userId, externalRef);
      return {
        id: existing.id,
        trustClass: existing.trustClass,
        action: 'duplicate',
        reason: 'external_ref idempotency hit',
        ...(priorAuditId ? { auditId: priorAuditId } : {}),
        ...(await archivedMatch(repo, existing.id, userId)),
      };
    }
  }

  // 2. Deterministic validators
  // A2 (S71): BENCH_MODE canonical, TEST_MODE deprecated alias. Either is accepted
  // and either is production-blocked. isBenchMode() returns true if either is set.
  // F1: BENCH_MODE replaces SKIP_WRITE_VALIDATION (legacy).
  if (
    (process.env.BENCH_MODE === 'true' || process.env.TEST_MODE === 'true') &&
    process.env.NODE_ENV === 'production'
  ) {
    const which = process.env.BENCH_MODE === 'true' ? 'BENCH_MODE' : 'TEST_MODE';
    throw new ValidationError(`${which} cannot be enabled in production. Aborting to prevent security bypass.`);
  }
  // S75 (brain #2594): BENCH_SKIP_DEDUP is REMOVED. Any process that sets it
  // is treated as a bug and aborts at boot, regardless of NODE_ENV. The
  // historical bench-only-bypass shape made bench scores lie for multiple
  // months (brain #2123 dedup truth table); the doctrine is now fail-loud.
  if (process.env.BENCH_SKIP_DEDUP === 'true') {
    throw new ValidationError(
      'BENCH_SKIP_DEDUP is REMOVED in S75. Dedup is unconditional on every bench. ' +
        'If a bench fixture collides at cosine 0.95, rebuild it with rejection sampling. ' +
        'See src/benchmark/cross-session-temporal/bake.ts for the canonical pattern.',
    );
  }
  const skipValidation = isTestMode() && process.env.NODE_ENV !== 'production';
  if (skipValidation) {
    const sources = benchModeSources().join('+') || 'unknown';
    log.warn({ sources }, `CRITICAL: Write validation bypassed via bench mode (${sources})`);
  }
  // S53: refusal-first. Injection detection ALWAYS runs even under TEST_MODE.
  // Adversarial claims (prompt-injection patterns, role-hijack markers,
  // tool-call tags, etc.) must never enter the retrieval pool regardless of
  // bench bypass flags. The other validators (format, content, gibberish,
  // unicode tricks) still skip under TEST_MODE for bench determinism.
  // T-606: the origin label and uri get the same two tiers as the claim and subject.
  const injectionCheck = detectWriteInjection(parsed);
  const validation = !injectionCheck.valid
    ? injectionCheck
    : skipValidation
      ? { valid: true, reason: '' }
      : validateWriteInput(parsed);

  // 3. Compute embedding (if model available).
  // C1 subject-prefix embedding killed S33 (-13 to -23pp LOCOMO, brain #1815).
  const textToEmbed = parsed.claim;

  let embedding: number[] | null = null;
  if (isInitialized()) {
    try {
      embedding = await encode(textToEmbed);
    } catch (err) {
      log.warn({ err }, 'Embedding failed, continuing without');
    }
  }

  // 4. Dedup check (per-user)
  // Packet H tier 1: the threshold is configuration, not a module constant this
  // call site declines to supply. `undefined` here meant the private default in
  // dedup.ts always won and no deployment could move the gate.
  // S93: the origin travels into the dedup gate. A duplicate is the same claim
  // from the same source; the same claim from a different named source is a
  // second observation and both gates now keep it.
  mark('preDedup');
  const dedup = await checkDuplicate(
    repo,
    parsed.claim,
    embedding,
    config.dedupSimilarityThreshold,
    userId,
    parsed.subject,
    parsed.origin?.label ?? null,
    parsed.validFrom ?? null,
  );

  // 5. Trust branching (per-user)
  mark('dedup');
  const branch = await classifyTrust(parsed, repo, buildTrustConfig(config), validation, dedup, userId);
  mark('trustBranch');

  // 6. Consensus escalation (if needed)
  // TEST_MODE skips consensus: each consensus call hits 3 LLM evaluators in
  // parallel (~1.5-2.5s each). On LOCOMO 296Q seeding, conflicts fire ~600
  // times → ~20min wall-clock just on consensus. Bench correctness does not
  // depend on consensus, trust-branch already populated conflictsWith for
  // telemetry. Production keeps the consensus path; benches skip it.
  // S59A: prior runs unintentionally fired consensus during seed because
  // the trust-branch conflicts path sets needsConsensus=true regardless of
  // TEST_MODE. This guard restores prior bench wall-time (~14min unrouted).
  // R29-WD-4: rows that consensus invalidated (the losing conflicts) so the
  // post-insert step can audit CONSENSUS_INVALIDATED with the rationale.
  let consensusInvalidated: string[] = [];
  let consensusRationale = '';
  const skipConsensusForBench = isTestMode();
  if (branch.needsConsensus && !skipConsensusForBench) {
    const evaluators = buildEvaluatorConfigs(config);

    // Fetch conflicting claims for context
    const conflictClaims: string[] = [];
    if (branch.conflictsWith.length > 0) {
      const conflictRecords = await repo.getByIds(branch.conflictsWith, userId);
      for (const r of conflictRecords) {
        conflictClaims.push(r.claim);
      }
    }

    const consensusInput: ConsensusInput = {
      claim: parsed.claim,
      subject: parsed.subject || 'unknown',
      confidence: parsed.confidence ?? 0.5,
      source: parsed.source ?? 'llm',
      existingConflicts: conflictClaims,
    };

    try {
      const result = await runConsensus(consensusInput, evaluators, config.consensusMinAgreement);

      // Override trust branch with consensus decision
      if (result.decision === 'store') {
        branch.action = 'stored';
        branch.trustClass = TrustClass.AUTO_APPROVED;
        branch.reviewStatus = ReviewStatus.APPROVED;
        branch.reason = `Consensus: store (${result.unanimous ? 'unanimous' : 'majority'})`;
        // R29-WD-4: consensus chose the new claim over its conflicts. Invalidate
        // the losing rows, but ONLY within safe bounds: the subject must
        // canonicalize single-valued, and the conflicts are already constrained
        // by findConflicts to the same subject + a related attribute. Outside
        // those bounds we leave the conflicts intact (refusal-first: never
        // destroy a fact on an additive/multi-valued subject). The losers are
        // folded into supersedes so insertWithAudit invalidates them atomically.
        if (branch.conflictsWith.length > 0 && isSingleValuedSubject(parsed.subject || 'unknown')) {
          consensusInvalidated = [...branch.conflictsWith];
          consensusRationale = `Consensus stored the new claim (${
            result.unanimous ? 'unanimous' : 'majority'
          }); single-valued subject "${parsed.subject || 'unknown'}", losing conflicts invalidated`;
          branch.supersedes = Array.from(new Set([...branch.supersedes, ...consensusInvalidated]));
        }
      } else if (result.decision === 'reject') {
        branch.action = 'rejected';
        branch.trustClass = TrustClass.REJECTED;
        branch.reviewStatus = ReviewStatus.REJECTED;
        branch.reason = `Consensus: reject (${result.unanimous ? 'unanimous' : 'majority'})`;
        branch.rejection = { kind: 'consensus', matchedIds: [...branch.conflictsWith] };
      }
      // else: stays quarantined (consensus couldn't agree)

      await repo.appendAuditLog(
        {
          memoryId: null,
          action: AuditAction.CONSENSUS_COMPLETED,
          details: JSON.stringify({
            decision: result.decision,
            unanimous: result.unanimous,
            latencyMs: result.totalLatencyMs,
          }),
        },
        userId,
      );
    } catch (err) {
      log.error({ err }, 'Consensus failed, keeping quarantine');
      // On consensus failure, stay quarantined (safe default)
    }
  }

  // F29: the write's final word on approval, after the trust branch and any
  // consensus override. Supersession, the supersedes column and the STONE
  // claim log all key on it: a write that is not approved changes nothing an
  // approved read can see.
  if (options.holdForReview === true && (branch.action === 'confirmed' || branch.action === 'stored')) {
    branch.action = 'quarantined';
    branch.trustClass = TrustClass.QUARANTINED;
    branch.reviewStatus = ReviewStatus.PENDING;
    branch.reason = `Held for a second reviewer: ${branch.reason}`;
  }
  const approved = branch.action === 'confirmed' || branch.action === 'stored';

  // 7. Build memory record
  const now = new Date().toISOString();
  // The ASSERTED time: when the fact is claimed to have become true, falling
  // back to the write clock when a caller states nothing. Ingest sets it from
  // asserted_at, which is how LOCOMO and every import seed history in order.
  const effectiveTimestamp = parsed.validFrom ?? now;
  const id = uuid();
  // S93: must match the hash the gate above tested, or a write that passed
  // dedup would be STORED under a different key than the one that was
  // checked, and the next identical write would slip through.
  const sourceHash = computeSourceHash(parsed.claim, parsed.origin?.label ?? null, parsed.validFrom ?? null);

  const record: MemoryRecord = {
    id,
    userId,
    externalRef,
    claim: parsed.claim,
    subject: parsed.subject || 'unknown',
    scope: parsed.scope ?? Scope.GLOBAL,
    validFrom: parsed.validFrom ?? null,
    validTo: parsed.validTo ?? null,
    provenance: branch.provenance,
    trustClass: branch.trustClass,
    // S2: Use same resolved confidence as trust branching
    confidence: resolveConfidence(parsed),
    sourceHash,
    // Packet H tier 1c. This was hardcoded `null` at HEAD, so the supersession
    // relation has never once been persisted in this engine's life: 0 rows with
    // a non-null supersedes across the whole dogfood store, and not a single
    // AuditAction.SUPERSEDED entry among 32,231 decisions. The invalidation
    // half has never fired either, which an earlier draft of this comment got
    // wrong by describing it as already working: invalid_at is null on all
    // 4,984 live rows of the dogfood store, measured S102 by
    // scripts/linkage-census.ts at 29a30f0. So is conflicts_with, and that is
    // the one that locates the cause, because conflictsWith one line below is
    // persisted unconditionally from the same branch object and is empty too.
    // Both are empty because findConflicts returns { supersedes: [],
    // conflicts: [] } at trust-branch.ts:97 for any subject outside
    // SINGLE_VALUED_SUBJECTS, and every subject in that store is a category
    // its writer supplied (UIK_BUILDING 274 rows, SESSION_LESSON 199) rather
    // than an attribute. Nothing was ever found to supersede, so on that store
    // this flag is a no-op and turning it on would prove nothing.
    //
    // Scope, because the distinction is the whole point: that is a statement
    // about the dogfood store, whose subjects come from the author's write wrapper. Bench
    // stores take their subjects from the extractor, so the conflict path does
    // fire there and the flag is a real change. Do not read one as the other.
    // getRecentCorrections carries an explicit workaround comment for
    // exactly this, and buildConflictTagMap's supersedes branch has never fired.
    //
    // Note the asymmetry this removes: conflictsWith one line down was always
    // persisted from the same branch object.
    //
    // The scalar takes the PRIMARY loser (newest anchor, ordered in
    // findConflicts); memory_supersedes carries every edge. Behind a flag
    // because turning it on activates buildConflictTagMap's first pass for the
    // first time, which is a live change to injected context, and this packet
    // does not get to make that change unmeasured.
    // F29: only an approved write supersedes, so only an approved write names
    // what it superseded. approveMemory sets the column when a quarantined row
    // is confirmed.
    supersedes: persistSupersession && approved && branch.supersedes.length > 0 ? (branch.supersedes[0] ?? null) : null,
    conflictsWith: branch.conflictsWith,
    reviewStatus: branch.reviewStatus,
    accessCount: 0,
    lastAccessed: effectiveTimestamp,
    // S107: createdAt takes the WALL CLOCK, always. It used to take
    // effectiveTimestamp, so a caller stating when a fact became true silently
    // destroyed when the row was written, and the two could never be told
    // apart. Proved on brain-5042: written 14:59:24Z with validFrom midnight,
    // stored createdAt midnight. That is also why every one of the 3,690
    // imported dogfood rows reads valid_from equal to created_at (F-0007). They
    // were never independently equal; setting one set the other. Supersession
    // has no reference point when its only clock is the clock it overwrote.
    //
    // updatedAt and validAt DELIBERATELY keep effectiveTimestamp. Freshness
    // reads updatedAt (scorer.ts computeFreshness) and the bi-temporal filter
    // reads validAt, so moving either would change every seeded retrieval. This
    // change is confined to the one column that was lying.
    createdAt: now,
    updatedAt: effectiveTimestamp,
    embedding,
    permanenceStatus: PermanenceStatus.PROVISIONAL,
    // Packet 1: Hub-and-spoke, versioning, decay
    hubId: null,
    hubScore: 0,
    resolution: ResolutionLevel.SPECIFIC,
    // S3: Respect input memoryType instead of hardcoding DECLARATIVE
    memoryType: parsed.memoryType ?? MemoryType.DECLARATIVE,
    versionNumber: 1,
    parentVersionId: null,
    frozenAt: null,
    decayScore: 1,
    storageTier: StorageTier.ACTIVE,
    // Packet 2a: Inhibitory, interference, causal
    isInhibitory: parsed.isInhibitory ?? false,
    inhibitionTarget: parsed.inhibitionTarget ?? null,
    interferenceStatus: InterferenceStatus.ACTIVE,
    correctionCount: 0,
    isFrozen: false,
    causedBy: parsed.causedBy ?? null,
    leadsTo: parsed.leadsTo ?? null,
    // S6: Validate canonicalFactId format if provided (prevent arbitrary family collapsing)
    canonicalFactId:
      parsed.canonicalFactId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parsed.canonicalFactId)
        ? parsed.canonicalFactId
        : null,
    isCanonical: parsed.isCanonical ?? true,
    // Packet A: bi-temporal, validAt defaults to validFrom or createdAt
    validAt: parsed.validFrom ?? effectiveTimestamp,
    invalidAt: null,
    // Packet C3 / Bug 3: persona flag. Explicit input only, auto-detect
    // was config-mirror-deleted S67 (brain #2173).
    persona: parsed.persona ?? false,
    // S59 / TEMPR: session and episode IDs from input (only writers with
    // session context provide these; otherwise NULL and the pre-rerank
    // filter degrades gracefully).
    sessionId: parsed.sessionId ?? null,
    episodeId: parsed.episodeId ?? null,
    // D1 + A7 (S72): temporal parse IR audit columns. Set only when the
    // write-time temporal resolver mutated the claim (see dispatch.ingest).
    rawClaim: parsed.rawClaim ?? null,
    normalization: parsed.normalization ?? null,
    // S93: WHERE this fact came from, when the caller knows. Null otherwise,
    // and null is the honest answer: the engine must not imply an origin it
    // was never told.
    origin: parsed.origin ?? null,
  };

  // 8. Store (if not rejected)
  //
  // S5: insert + bi-temporal supersession + audit-log append now run in a
  // single synchronous SQLite transaction via `repo.insertWithAudit`. Before
  // this, the three were separate async calls, a crash between them left
  // the DB in an inconsistent state (memory written without audit entry,
  // or superseded facts not invalidated).
  //
  // STONE / facets / spot-check stay outside the atomic block because they
  // are best-effort and each already has its own try/catch with log.warn.
  // Wedging them into the same transaction would force engine-wide rollback
  // for issues the engine is otherwise designed to tolerate.
  const auditAction =
    branch.action === 'confirmed'
      ? AuditAction.CONFIRMED
      : branch.action === 'stored'
        ? AuditAction.CREATED
        : branch.action === 'quarantined'
          ? AuditAction.QUARANTINED
          : AuditAction.REJECTED;

  if (branch.action !== 'rejected') {
    let inserted: Awaited<ReturnType<IMemoryRepository['insertWithAudit']>>;
    // F29 (H1 of the F28 review): a quarantined write used to invalidate the
    // approved rows in this list in the same transaction as its own insert, so
    // the approved fact left every read while the new row sat unapproved, and
    // rejecting the new row did not bring it back. The list is applied only
    // when this write is approved. Otherwise it is recorded as pending and
    // approveMemory applies it, or a reject drops it.
    const supersedeList = config.biTemporalEnabled && branch.supersedes.length > 0 ? branch.supersedes : undefined;
    const supersedeIds = approved ? supersedeList : undefined;
    const pendingSupersedeIds = approved ? undefined : supersedeList;
    // S107, G-047. `validFrom ?? createdAt` is a FALLBACK, and until now a
    // silent one. validFrom is when the fact became true; createdAt is when we
    // happened to hear it. Ordering a supersession by the second answers a
    // different question, and on a real store it is the only question being
    // answered: measured on the dogfood store (F-0007), valid_from is null on
    // every row written since 2026-06, 1,408 of 5,098, and on all of them
    // valid_at equals created_at exactly.
    //
    // The fallback is still correct behaviour, because refusing to supersede
    // when a caller omits validFrom would be worse. What was wrong is that
    // nothing recorded which of the two a decision used, so an audit trail
    // could not tell a dated supersession from an undated one. A control that
    // changes what an output means leaves a mark on the artefact it altered.
    const supersedeAt = supersedeList ? (record.validFrom ?? record.createdAt) : undefined;
    const supersedeAtSource = supersedeList ? (record.validFrom ? 'validFrom' : 'createdAt-fallback') : undefined;
    const supersedeMark = supersedeAtSource
      ? ` [supersedeAt=${supersedeAtSource}${pendingSupersedeIds ? ` pending=${pendingSupersedeIds.length}` : ''}]`
      : '';
    const auditDetails = `${branch.reason}${supersedeMark}${options.auditNote ? ` [${options.auditNote}]` : ''}`;

    try {
      mark('preInsert');
      // S94: the atomic block is insert + supersession + audit append. Timed as
      // one stage because it is one transaction; splitting it would report
      // boundaries that do not exist at runtime.
      inserted = await repo.insertWithAudit(
        record,
        { memoryId: id, action: auditAction, details: auditDetails },
        userId,
        // Packet H tier 1c: the edge rows and the SUPERSEDED audit entries land
        // inside the SAME transaction as the invalid_at updates. Both halves
        // together or neither: persisting the pointer without the audit row, or
        // the reverse, makes the measurement read zero for the wrong reason.
        // B4: external_ref is the caller's idempotency key, so the record, its
        // audit row and the ledger entry land in one transaction under it. Two
        // writes on one key give one record and one audit row even when both
        // get past the fast-path check above.
        {
          ...(supersedeIds ? { supersedeIds, supersedeAt, persistSupersedes: persistSupersession } : {}),
          ...(pendingSupersedeIds ? { pendingSupersedeIds, supersedeAt, supersedeAtSource } : {}),
          ...(externalRef ? { idempotencyKey: externalRef } : {}),
          ...(options.linkProposal ? { linkProposal: options.linkProposal } : {}),
        },
      );
      mark('insertWithAudit');
    } catch (err) {
      // Race-protection for external_ref idempotency: the partial unique
      // index on (user_id, external_ref) is the safety net. If two
      // concurrent inserts with the same external_ref hit, the second
      // throws SQLITE_CONSTRAINT_UNIQUE, recover by returning the
      // existing row.
      const isUniqueErr = err instanceof Error && /UNIQUE|external_ref/i.test(err.message);
      if (externalRef && isUniqueErr) {
        const existing = await repo.findByExternalRef(userId, externalRef);
        if (existing) {
          const priorAuditId = await repo.findAuditIdForIdempotencyKey?.(userId, externalRef);
          return {
            id: existing.id,
            trustClass: existing.trustClass,
            action: 'duplicate',
            reason: 'external_ref idempotency hit (race)',
            ...(priorAuditId ? { auditId: priorAuditId } : {}),
            ...(await archivedMatch(repo, existing.id, userId)),
          };
        }
      }
      throw err;
    }

    // Two concurrent adds on one key both pass the fast path; the loser's record
    // was never written, so it answers the first write's live memory and stops
    // before writing triples, STONE or facets for an id that does not exist.
    if (inserted.replayed) {
      const first = await repo.getById(inserted.memoryId, userId);
      if (!first) {
        throw new DatabaseError(`Idempotency ledger names memory ${inserted.memoryId}, which is not live.`);
      }
      return {
        id: first.id,
        trustClass: first.trustClass,
        action: 'duplicate',
        reason: 'external_ref idempotency hit (ledger)',
        auditId: inserted.audit.id,
        ...(await archivedMatch(repo, first.id, userId)),
      };
    }

    // R29-WD-4: record the consensus-driven invalidation of the losing rows
    // (the supersession itself already ran atomically inside insertWithAudit
    // via supersedeIds; this entry carries the losing ids + rationale).
    // Codex P2 on 0f612f8: a write held for review (or otherwise not approved) defers its
    // supersessions, so the losing rows are still current and no invalidation happened.
    if (approved && consensusInvalidated.length > 0) {
      await repo.appendAuditLog(
        {
          memoryId: id,
          action: AuditAction.CONSENSUS_INVALIDATED,
          details: consensusAuditDetails(consensusInvalidated, parsed.subject || 'unknown', consensusRationale),
        },
        userId,
      );
    }

    // R29-WD-3: if this write re-asserts a value that was previously superseded,
    // link the historical (already-invalid) row(s) and audit the recurrence. The
    // new row already supersedes the current opposing row via the normal
    // supersedes path; this makes the re-assertion observable instead of silent.
    try {
      const revived = await repo.findSupersededBySourceHash(sourceHash, userId);
      if (revived.length > 0) {
        await repo.appendAuditLog(
          {
            memoryId: id,
            action: AuditAction.REASSERTED_PRIOR_VALUE,
            details: reassertAuditDetails(id, revived, supersedeIds ?? []),
          },
          userId,
        );
      }
    } catch (reviveErr) {
      log.warn({ id, err: reviveErr }, 'Re-assertion audit failed (non-critical)');
    }

    // Wedge 2 (S74): write-time triple decomposition.
    // After the memory row commits, the hybrid decomposer in
    // src/plan/triples.ts emits one or more rows into assertion_triples.
    // On pattern match: (subject, predicate, object) with possible
    // valid_from override. On miss: a single fallback row with
    // object_literal = claim. Every assertion produces at least one row,
    // so plan-executor subject lookups always succeed.
    //
    // Non-fatal on failure: if insertTriples throws, log and continue -
    // the memory row is already committed and the backfill script
    // (scripts/migrate-assertion-triples.ts) can re-emit later. The
    // legacy retrieve path doesn't consume triples, so failure here is
    // graceful degradation, not a write-side regression.
    try {
      const anchor = computeConflictAnchor(record.id, branch.conflictsWith ?? []);
      const triples = decomposeClaim(record.claim, record.subject, {
        assertion_id: record.id,
        valid_from: record.validFrom,
        valid_to: record.validTo,
        confidence: record.confidence,
        conflict_set_id: anchor,
      });
      // Packet D: canonical grouping key, flag gated, read by nothing.
      // Raw env compare at the call site per the locked flag doctrine (see the
      // note at src/config.ts on why z.coerce.boolean() is banned for this).
      //
      // The inner try/catch is not optional. Annotation performs database I/O in
      // a block whose only other failure mode is insertTriples, so without it an
      // entity resolution bug would abort BEFORE the insert and turn a null key
      // bug into triple data loss. With it, the worst case is null keys, which
      // is byte identical to running with the flag off.
      if (process.env.SLOT_KEY_ENABLED === 'true') {
        try {
          await annotateSlotKeys(triples, { userId }, repo, { apply: true });
        } catch (slotErr) {
          log.warn({ err: slotErr, id: record.id }, 'slot_key annotation failed (non-critical; keys stay null)');
        }
      }
      await repo.insertTriples(record.id, triples);
    } catch (tripleErr) {
      log.warn({ err: tripleErr, id: record.id }, 'Triple decomposition failed (non-critical; backfill will recover)');
    }

    // Packet A / S49: bi-temporal supersession (Graphiti pattern) is handled
    // atomically inside repo.insertWithAudit above via { supersedeIds,
    // supersedeAt } (sqlite/index.ts:374), in the SAME transaction as the
    // memory + audit row. R29-N2: the former post-hoc UPDATE here was a second,
    // non-atomic channel writing invalid_at outside that transaction; it has
    // been removed so supersession has exactly one source of truth.

    // 8a. STONE: log raw claim to immutable store (tier 1)
    // A4 (S71): STONE writes are unconditional. Audit log integrity is structural;
    // gating it on env created reproducibility gaps when benches ran without it.
    // STONE_INGEST env flag is DEPRECATED and ignored. STONE_ENABLED retained
    // for retrieval-side expansion features (compression router, episode boost).
    // Cost is one cached singleton lookup + 2 SQL inserts per claim. Acceptable.
    // F29: approved claims only. See logClaimToStone.
    if (approved) {
      try {
        logClaimToStone(repo, parsed.claim, parsed.source, now);
      } catch (stoneErr) {
        log.warn({ id, err: stoneErr }, 'STONE logging failed (non-critical)');
      }
    }

    // 8b. Populate facets (R11: annotation layer for episodes/state packs)
    try {
      await repo.populateFacets(record);
    } catch (facetErr) {
      log.warn({ id, err: facetErr }, 'Facet population failed (non-critical)');
    }

    // 8c. State packs KILLED in R11 (-2.4 LOCOMO, -2.3 BEAM). Removed.

    // 8d. Bridge facts KILLED in R11 (-0.3). Removed.

    // 9. Spot-check flag
    if (branch.needsSpotCheck) {
      await repo.flagForSpotCheck(id);
    }
  } else {
    // Rejected branch: no memory row, but we still record an audit entry
    // so REJECT decisions show up in the chain.
    await repo.appendAuditLog(
      {
        memoryId: null,
        action: auditAction,
        details: branch.reason,
      },
      userId,
    );
  }

  mark('postInsert');
  const totalMs = Math.round(performance.now() - startMs);
  // S94: stageMs rides the line that was already emitted, so the breakdown needs
  // no flag to turn on. An unaccounted remainder is visible as the gap between
  // totalMs and the sum, which is deliberate: a stage nobody named is exactly
  // the thing this exists to expose.
  log.info({ id, action: branch.action, trustClass: branch.trustClass, totalMs, stageMs }, 'Write pipeline complete');

  if (branch.action === 'rejected') options.onRejection?.(branch.rejection ?? null);

  // 11. Return result
  const archivedDuplicate =
    branch.rejection?.kind === 'duplicate' ? await archivedMatch(repo, branch.rejection.matchedIds[0], userId) : {};
  return {
    id,
    trustClass: branch.trustClass,
    action: branch.action,
    reason: branch.reason,
    conflictsWith: branch.conflictsWith.length > 0 ? branch.conflictsWith : undefined,
    // S49: temporally-ordered supersedes, exposed so callers can observe
    // which prior facts this write replaced (write side already marked
    // them invalid_at when biTemporalEnabled).
    // F29: applied supersessions only. A write that is not approved reports
    // what was recorded for its approval under pendingSupersedes (recorded only
    // where supersession runs at all) and has invalidated nothing.
    supersedes: approved && branch.supersedes.length > 0 ? branch.supersedes : undefined,
    pendingSupersedes:
      !approved && config.biTemporalEnabled && branch.supersedes.length > 0 ? branch.supersedes : undefined,
    ...archivedDuplicate,
  };
}
