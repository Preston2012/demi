import { guardRepository, readOnlyScope } from './read-only-scope.js';
import { runAutopsy as executeAutopsy } from '../autopsy/index.js';
import { offByDefault, onByDefault } from '../config/flag-defaults.js';
import { loggableContent, loggableTerms } from '../config/content-capture.js';
import type { IMemoryRepository, MemoryProposal } from '../repository/interface.js';
import { isTrustedMemoryReadEligible } from '../repository/read-eligibility.js';
import { StoneStore, type Conversation, type ConversationMessage } from '../stone/index.js';
import { createReextractCallLLM } from '../stone/reextract-llm.js';
import type { TemporalStore, TemporalEvent } from '../temporal/index.js';
import type { Config } from '../config.js';
import type {
  MemoryRecord,
  AddMemoryResult,
  InjectionPayload,
  SystemStats,
  PartialInjectionConfig,
} from '../schema/memory.js';
import type { RetrievalResult } from '../retrieval/index.js';
import { AuditAction } from '../schema/audit.js';
import {
  AddMemoryInputSchema,
  TrustClass,
  ReviewStatus,
  isValidTransition,
  STUBBED_STAT_COUNTERS,
  StorageTier,
  InterferenceStatus,
} from '../schema/memory.js';
import { MemoryNotFoundError, CircuitBreakerActiveError, GlobalPauseActiveError, ValidationError } from '../errors.js';
import { createLogger } from '../config.js';
import { searchViaPlanOrLegacy } from '../retrieval/plan-shim.js';
import { addMemory as writeMemory, logClaimToStone, type WriteOptions } from '../write/index.js';
import {
  detectInjection,
  detectSuspiciousUnicode,
  EDIT_MIN_SIMILARITY,
  editSimilarity,
  validateMemoryInput,
} from '../write/validators.js';
import { REJECTION_READS_STORE, type RejectionInfo } from '../write/trust-branch.js';
import { isBenchMode, isTestMode } from '../write/test-mode.js';
import { UnqualifiedMemorySqlError } from '../repository/sqlite/tenant-qualified.js';
import { PROPOSAL_COLUMN_BYTES, PROPOSAL_REASON_MAX_CHARS } from '../repository/sqlite/proposal-bounds.js';
import { buildInjectionPayload, formatForContext } from '../inject/index.js';
import {
  resolveInjectionConfig,
  getDeploymentInjectionConfig,
  fetchInteractionPrefs,
  fetchContinuity,
} from '../inject/steering.js';
import { applyL3Defense } from '../security/read-defense/l3-scanner.js';
import { l2Drops } from '../security/read-defense/l2-scanner.js';
import { encode } from '../embeddings/index.js';
import { getInjectionMode } from '../retrieval/query-classifier.js';
import { engineNow } from '../retrieval/engine-now.js';
import { formatEpisodesForInjection } from '../inject/episodes.js';
import { createReviewQueue } from '../learn/review-queue.js';
import { createDecayTracker } from '../learn/decay.js';
import { createCircuitBreaker } from '../learn/circuit-breaker.js';
import { runSelfPlay as executeSelfPlay } from '../learn/self-play.js';
import { warnShelvedFlagsEnabled } from '../shelved-features.js';
import { runInterferenceBatch as executeInterferenceBatch } from '../learn/interference-batch.js';
import { identifyHubCandidates, promoteToHub as executePromoteToHub } from '../learn/hub-computation.js';
import { flushShadowLog } from '../retrieval/thompson.js';
import { answerQuery, type AnswerResult, type AnswerOpts } from '../answer/answer.js';
import { extractClaims, defaultExtractionModel } from '../extract/index.js';
import { resolveTemporal, buildNormalization } from '../inject/temporal-parse-ir.js';
import { span } from '../telemetry/index.js';
import { getStorage } from '../telemetry/storage.js';
import { purgeSnapshotsForUser } from '../repository/audit-log.js';
import { erasureSnapshotTargets } from '../repository/audit-snapshot-targets.js';
import { erasureDataDir, recordErasure } from '../security/erasure-ledger.js';
import { recordMemoryDeletion } from '../security/memory-tombstone.js';
import { materialize } from '../materializer/index.js';
import { calibratedTeacherAdjudicator } from '../materializer/adjudicators/calibrated-teacher.js';
import type { MaterializeOpts } from '../materializer/types.js';
import {
  loadWarmingConfig,
  warmIngestedWindow,
  startPeriodicWarming,
  type WindowCandidate,
  type WarmingDeps,
} from '../materializer/warming-policy.js';
import type { ExtractedClaim } from '../extract/index.js';
import { createHash, randomUUID } from 'node:crypto';

export type { AnswerResult, AnswerOpts } from '../answer/answer.js';

const log = createLogger('dispatch');

/**
 * Core dispatch layer.
 *
 * Wires all 5 layers: Capture → Store → Retrieve → Inject → Learn.
 * Every MCP tool and REST endpoint calls through this interface.
 * Enforces cross-cutting concerns: circuit breaker, decay tracking, audit.
 */

export interface SearchResult {
  payload: InjectionPayload;
  contextText: string;
  raw: RetrievalResult;
  /**
   * S51: Per-candidate rank score in `[0,1]`. Min-max normalization over
   * `raw.candidates[].finalScore` so the top hit is 1.0 and the bottom is 0.0
   * (or all 1.0 if scores are tied). Preserves rank order AND gap information.
   * Independent of `payload.memories[].score`, which remains the unbounded
   * `finalScore` for back-compat with existing inject/budget consumers.
   */
  rankedCandidates: Array<{ id: string; claim: string; score: number }>;
}

/**
 * S65 Phase 1B: options for `dispatch.ingest()`.
 *
 * `asserted_at` is the timestamp the content was generated. Required for
 * historical bench data (LOCOMO timestamps). Production users get `now()`
 * by default. `BENCH_SKIP_CIRCUIT_BREAKER=true` is required when ingesting
 * historical data to bypass the circuit-breaker freshness check.
 */
export interface IngestOpts {
  user_id?: string;
  conversation_id?: string;
  asserted_at?: string;
  speaker?: string;
  source?: 'user' | 'assistant' | 'system' | 'imported';
  extractionModel?: string;
  /**
   * S65 Phase 1B: use the multi-speaker extraction prompt for dialogues
   * between named human participants (e.g. LOCOMO Caroline ↔ Melanie). When
   * true, the extracted claim.subject becomes the speaker's name so claims
   * about each speaker cluster on retrieval. Default: false (single-user
   * prompt, suitable for assistant-style chat).
   */
  multiSpeaker?: boolean;
  metadata?: Record<string, unknown>;
}

/**
 * S65 Phase 1B: result from `dispatch.ingest()`.
 *
 * Per-claim outcomes are surfaced in `written[]` so callers can audit
 * which claims passed the trust pipeline. `errors[]` captures per-stage
 * failures (STONE write, extraction LLM, individual memory write) so
 * partial-success cases are observable. ingest() never throws on these
 * failures, empty IngestResult is the failure shape.
 */
export interface IngestResult {
  conversation_id: string;
  stone_message_id?: string;
  extracted_count: number;
  /** D1 (S72): how many extracted claims had relative temporal phrases mutated to canonical form. */
  temporal_resolved_count?: number;
  written: AddMemoryResult[];
  rejected_count: number;
  duration_ms: {
    stone_write: number;
    extraction: number;
    memory_writes: number;
    total: number;
    /** W3: time spent in materialize() (cache + extract + adjudicate). Present only when MATERIALIZER_ENABLED. */
    materialize?: number;
  };
  errors: Array<{
    stage: 'stone' | 'extraction' | 'write' | 'adjudication';
    error: string;
    claim_index?: number;
  }>;
}

/** F29: the reviewer's decision on a proposal. */
export interface ProposalDecisionInput {
  /** The hash proposal_list returned. The decision applies only to that text. */
  claimHash: string;
  action: 'accept' | 'decline';
  reason?: string;
  /** Accept only: write this text and not the proposal's own. */
  editedClaim?: string;
}

/**
 * PR 399 round 3: what a reviewer credential is told of a write it caused. The reviewer cannot search, and the full
 * result names the memory a duplicate matched, the match type, and the memories a write conflicts with or supersedes.
 * So the reviewer gets one fixed shape per outcome class: the id is the proposal's, the reason is a fixed word, and no
 * memory id, match type or count appears. Validation failures keep their reason, which depends on the text alone.
 */
function reviewerView(
  proposalId: string,
  status: ProposalDecision['proposal']['status'],
  write: AddMemoryResult,
  rejection: RejectionInfo | null,
): ProposalDecision {
  const fixedReason: Record<AddMemoryResult['action'], string> = {
    confirmed: 'Stored',
    stored: 'Stored',
    quarantined: 'Held for review',
    proposed: 'Held for review',
    duplicate: 'Stored',
    rejected: 'Not stored',
  };
  // Only a refusal the write path typed as depending on the text alone keeps its reason.
  const validation = write.action === 'rejected' && rejection !== null && !REJECTION_READS_STORE[rejection.kind];
  return {
    proposal: { id: proposalId, status },
    write: {
      id: write.action === 'rejected' ? proposalId : write.id,
      trustClass: write.trustClass,
      action: write.action,
      reason: validation ? write.reason : fixedReason[write.action],
    },
  };
}

export interface ProposalDecision {
  proposal: { id: string; status: 'pending' | 'accepted' | 'declined' };
  /** Accept only: what the write pipeline did with the claim. */
  write?: AddMemoryResult;
}

/**
 * F29: a brain holds at most this many proposals that are neither declined nor tied to a memory (pending, or
 * accepted with the write not yet landed). Past it a proposal is refused.
 */
export const PROPOSALS_MAX_PENDING = 500;

/** The longest decision reason, re-exported for the transports that state it in their own schemas. */
export { PROPOSAL_REASON_MAX_CHARS };

/** F29: the hash a reviewer's decision is bound to. Subject and claim, exactly as stored. */
export function proposalClaimHash(subject: string, claim: string): string {
  return createHash('sha256').update(`${subject}\u0000${claim}`).digest('hex');
}

/**
 * F29: an actor label inside an audit detail. The label comes from the
 * credential (a role, and a name config.ts restricts), never from arguments,
 * but dispatch is also called from code that config never saw, so the label is
 * reduced to the characters a role and a name can hold before it is written.
 */
function actorTag(label: string): string {
  return label.replace(/[^A-Za-z0-9._:@-]/g, '_').slice(0, 80);
}

/**
 * The tag leads the detail. The reason after it is the caller's free text: put
 * last, the tag could be cut off by the 2000 character cap on a detail, and a
 * reason could carry a bracketed tag of its own that read as the real one.
 */
function withReviewer(reason: string | undefined, by: string | undefined): string | null {
  if (!by) return reason ?? null;
  return `[reviewer=${actorTag(by)}]${reason ? ` ${reason}` : ''}`;
}

/** The longest search query, in characters. REST's schema states the same number. */
export const SEARCH_QUERY_MAX_CHARS = 10000;
/** The most results one search returns. REST's schema states the same number. */
export const SEARCH_LIMIT_MAX = 50;

/** A limit outside 1..50, or one that is not a finite number, is read as the nearest bound (or as unset). */
function clampSearchLimit(limit: number | undefined): number | undefined {
  if (limit === undefined || limit === null) return undefined;
  if (typeof limit !== 'number' || Number.isNaN(limit)) return undefined;
  return Math.min(SEARCH_LIMIT_MAX, Math.max(1, Math.floor(limit)));
}

/**
 * PR 399 (Codex, reason length): the one check every operation that takes a
 * reason runs first, so REST and MCP share it. A reason is kept in the audit
 * log, in a version row or on a proposal for as long as its tenant lives, so it
 * is bounded like every other retained text. Counted in UTF-16 units, so a
 * reason that passes is at most three bytes a unit and fits its column.
 */
function checkedReason(reason: unknown): void {
  if (reason === undefined || reason === null) return;
  if (typeof reason !== 'string' || reason.length > PROPOSAL_REASON_MAX_CHARS) {
    throw new ValidationError(`reason: a string of at most ${PROPOSAL_REASON_MAX_CHARS} characters`, 'reason');
  }
}

/**
 * F29: who is deciding, as the caller gate states it. `pendingOnly` is set for
 * the reviewer role: that credential is held by a model that reads the text it
 * reviews, so it decides rows that are waiting for a decision and cannot touch
 * a row that is already approved.
 */
export interface ReviewActor {
  by?: string;
  pendingOnly?: boolean;
}

export interface CoreDispatch {
  /**
   * Packet J (F2/F8): every method that touches per-user memory data takes a
   * REQUIRED `userId`. There is no default.
   *
   * Packet 0 gave these an optional principal defaulting to `'system'` so that
   * benchmarks and MCP callers could keep their call shape. That default is the
   * cooperative `user_id` channel one layer up, which packet I ruled against in
   * its Change 3: an optional principal lets the CALLER decide the tenant by
   * saying nothing, and saying nothing is indistinguishable from meaning the
   * system partition. A bench that wants the system partition now writes
   * `'system'`, which is a declaration rather than a silence.
   *
   * Where a parameter ahead of the principal used to be optional it is now
   * `T | undefined`, so the slot must be passed rather than skipped. That is
   * the point: the compiler asks every caller who it is acting for.
   */

  /**
   * Search memories and build injection context. Primary read path.
   *
   * S63 (B19-D): optional `nowIso` overrides the engine's "now" anchor for
   * bi-temporal filtering, RRF reference time, query-expansion's relative-date
   * normalization, freshness scoring, and reranker recency math. Used by
   * bench runners to set per-conversation wall-clock when seeding historical
   * transcripts; production callers (MCP / REST) leave it undefined to keep
   * server wall-clock behavior. Brain #2044.
   */
  search(
    query: string,
    limit: number | undefined,
    conversationId: string | undefined,
    userId: string,
    nowIso?: string,
    injectionOverride?: PartialInjectionConfig,
    /**
     * F29: `stone: false` runs the search with no STONE store: no compression
     * router and no re-extraction. STONE holds raw text that no trust predicate
     * covers, so the caller gate sets this for an agent credential.
     */
    access?: { stone?: boolean },
  ): Promise<SearchResult>;

  /**
   * S51: First-class answer surface. Searches, calls the answer LLM, and
   * extracts a calibrated `confidence` in `[0,1]`. Returns the search result
   * alongside so callers can inspect retrieval. Used by calibration benches.
   */
  answer(query: string, opts?: AnswerOpts): Promise<AnswerResult>;

  /** Write a new memory through trust branching pipeline. user_id flows from input.user_id. */
  /**
   * F29: `options` carries nothing that decides trust. A transport never calls
   * this for an agent credential: the caller gate (src/core/caller.ts) turns an
   * agent's write into proposeMemory.
   */
  addMemory(input: unknown, options?: WriteOptions): Promise<AddMemoryResult>;

  /**
   * F29: what an agent credential's write is. Appends a pending proposal and
   * nothing else: no memory row, vector, triple, facet, tag, STONE message,
   * dedup lookup, supersession or consensus call. Only `claim` and `subject`
   * are read from the input; every other field is dropped, not stored.
   */
  proposeMemory(input: unknown, userId: string, writer: string): Promise<AddMemoryResult>;
  listProposals(limit: number | undefined, userId: string): Promise<MemoryProposal[]>;
  /**
   * F29: decide a pending proposal. The row moves only if it is still pending
   * and its hash is the one the reviewer read. Accept then runs the ordinary
   * write for the claim as a `user` write in the reviewer's name and returns
   * that write's own result; a write the pipeline refuses puts the proposal
   * back in pending.
   */
  decideProposal(
    id: string,
    decision: ProposalDecisionInput,
    userId: string,
    by: string,
    review?: ReviewActor,
  ): Promise<ProposalDecision>;
  setPreference(dimension: string, value: string, userId: string): Promise<AddMemoryResult>;

  /**
   * S65 Phase 1B: end-to-end ingest. Accepts raw text (a chat session, a
   * message, an article), runs the engine's own extraction pipeline to
   * produce structured claims, and writes each claim through the same
   * trust pipeline `addMemory` uses. This is the public surface a real
   * user (e.g. a consumer chat app) goes through; benches now use it instead
   * of seeding pre-extracted facts directly.
   */
  ingest(rawText: string, opts?: IngestOpts): Promise<IngestResult>;

  /** Get a single memory by ID. */
  getMemory(id: string, userId: string): Promise<MemoryRecord>;

  /**
   * Confirm a memory (override to confirmed trust class). F29: `review.by`
   * names the reviewer (role and name) in the audit detail.
   */
  confirmMemory(id: string, reason: string | undefined, userId: string, review?: ReviewActor): Promise<void>;

  /** Reject a memory (user override to rejected). */
  rejectMemory(id: string, reason: string | undefined, userId: string, review?: ReviewActor): Promise<void>;

  /**
   * Purge one memory for good, audited with AuditAction.DELETED. A soft delete
   * left the claim in every table, so the row and its copies are removed.
   */
  deleteMemory(id: string, reason: string, userId: string): Promise<void>;

  /** Get pending review queue. */
  getPendingReviews(limit: number | undefined, userId: string): Promise<MemoryRecord[]>;

  /** System stats. Per-user counts. */
  getStats(userId: string): Promise<SystemStats>;

  /** Full brain export (all memories as async iterable). */
  exportBrain(userId: string): Promise<AsyncIterable<MemoryRecord>>;

  /**
   * Cascade-delete all data for a single user.
   *
   * The memory store (memories, audit, episodes, state packs, summaries and
   * every child in MEMORY_ERASURE_MAP), plus F-007: the separate telemetry
   * database, which holds the user's questions and the claim text retrieved
   * for them, and the signed audit snapshots on disk that carry their rows,
   * in every directory and under every key a snapshot writer uses (B6).
   *
   * `snapshots.unverified` names files left in place because their signature
   * did not verify. A non-empty list means the erasure is incomplete and says
   * exactly where. docs/erasure-reach.md maps what is still out of reach.
   */
  deleteUser(userId: string): Promise<{
    memories: number;
    audit: number;
    episodes: number;
    statePacks: number;
    summaries: number;
    telemetry: { table: string; rows: number }[];
    snapshots: { removed: string[]; unverified: string[]; examined: number };
    /**
     * S291: the erasure was written to the ledger that survives a restore.
     * `erasedAt` is the time recorded; the tenant itself is stored as a salted
     * hash, so this says the record exists without repeating who it is about.
     */
    erasure: { recorded: boolean; erasedAt: string | null };
  }>;

  /** Graceful shutdown. Flush buffers. */
  shutdown(): Promise<void>;

  // --- Novel features ---

  /** Freeze a memory (skip decay, user-preserved). */
  freezeMemory(id: string, userId: string): Promise<void>;

  /** Unfreeze a memory. */
  unfreezeMemory(id: string, userId: string): Promise<void>;

  /** Get/set global pause state. */
  getGlobalPause(): Promise<boolean>;
  setGlobalPause(paused: boolean): Promise<void>;

  /** Memory version history. */
  getVersionHistory(memoryId: string, userId: string): Promise<unknown[]>;

  /** Tags CRUD. */
  getMemoryTags(memoryId: string, userId: string): Promise<string[]>;
  setMemoryTags(memoryId: string, tags: string[], userId: string): Promise<void>;
  searchByTag(tag: string, limit: number | undefined, userId: string): Promise<unknown[]>;

  /** Hubs. */
  getHubs(limit: number | undefined, userId: string): Promise<unknown[]>;
  getHubMembers(hubId: string, limit: number | undefined, userId: string): Promise<unknown[]>;

  /** Cold storage. */
  getColdStorage(limit: number | undefined, userId: string): Promise<unknown[]>;
  /** `resurrected: false` means the row was not in cold storage: nothing changed and nothing was audited. */
  resurrectMemory(id: string, userId: string): Promise<{ resurrected: boolean }>;

  /**
   * T-909: the owner archive and its inverse. Reversible, works on confirmed
   * rows, and is a state of its own: the interference batch never selects or
   * restores an archived row and resurrectMemory refuses one.
   */
  archiveMemory(id: string, reason: string | undefined, userId: string): Promise<void>;
  unarchiveMemory(id: string, reason: string | undefined, userId: string): Promise<void>;

  /** Meta-memory stats. */
  getMetaMemoryStats(userId: string): Promise<unknown>;

  /** Self-play. */
  runSelfPlay(): Promise<unknown>;
  getLatestSelfPlayRun(): Promise<unknown>;

  /** Interference batch. */
  runInterferenceBatch(): Promise<unknown>;

  /** Hub candidates. */
  getHubCandidates(): Promise<unknown[]>;
  promoteToHub(memoryId: string, hubType?: string): Promise<unknown>;

  /** Increment correction count on a memory. */
  correctMemory(id: string, newClaim: string, reason: string, userId: string): Promise<void>;

  // --- Temporal Events ---

  /** Search temporal events by text. */
  temporalSearch(query: string, limit: number | undefined, userId: string): Promise<TemporalEvent[]>;

  /** Get events in a datetime range. */
  temporalRange(
    startDatetime: string,
    endDatetime: string,
    limit: number | undefined,
    userId: string,
  ): Promise<TemporalEvent[]>;

  /** Get events for a subject. */
  temporalBySubject(subject: string, limit: number | undefined, userId: string): Promise<TemporalEvent[]>;

  /** Get full timeline. */
  temporalTimeline(limit: number | undefined, userId: string): Promise<TemporalEvent[]>;

  /** Add temporal events (from extraction). */
  /**
   * S291 / F-007: add temporal events, each anchored to a memory the caller owns.
   *
   * `temporal_events` has no tenant column, and an erasure reaches it only
   * through `source_memory_id`. An event with no source memory has nothing to
   * scope it by, so it survives every erasure permanently and the residue
   * check cannot see it either, because that check uses the same predicate as
   * the delete. The column does not exist to add a delete path over, so the
   * write end is what closes: an event that cannot be reached by an erasure is
   * refused rather than written. docs/erasure-reach.md carries what the
   * migration would be for the rows that predate this.
   */
  temporalAddEvents(events: TemporalEvent[], userId: string): Promise<number>;

  /** Get event count. */
  temporalEventCount(userId: string): Promise<number>;

  // --- STONE (raw conversation store) ---

  /**
   * Search raw conversation turns via FTS5.
   *
   * Packet J: the legacy no-principal overload is gone. It declared a call
   * shape that always threw at runtime, so the type invited exactly the call
   * the implementation refuses. The runtime guard stays for callers that
   * reach this through `any`.
   */
  stoneSearchTurns(
    query: string,
    limit: number | undefined,
    userId: string,
  ): Promise<Array<ConversationMessage & { rank: number }>>;

  /** Get a conversation with its messages. */
  stoneGetConversation(
    conversationId: string,
    userId: string,
  ): Promise<{ conversation: Conversation | null; messages: ConversationMessage[] }>;

  /** List all conversations. */
  stoneListConversations(
    limit: number | undefined,
    userId: string,
  ): Promise<Array<Conversation & { messageCount: number; totalTokens: number }>>;

  /** Get neighbor messages around a turn (episode context). */
  stoneGetNeighbors(
    conversationId: string,
    sequenceNumber: number,
    window: number | undefined,
    userId: string,
  ): Promise<ConversationMessage[]>;

  runAutopsy(
    query: string,
    expected: string,
    predicted: string,
    searchTerms: string[],
    userId: string,
  ): Promise<unknown>;
}

/**
 * Every dispatch operation that writes, and so is refused while global_pause is
 * set: memory writes (direct, preference, ingest, proposal), the review
 * decisions that approve or reject (decide, confirm, reject), edits and
 * deletes (correct, delete, erase a tenant), and the row-state writes
 * (freeze, tags, resurrect, hub promotion, temporal events), and the learning
 * jobs that change what a brain serves (interference moves memories to cold
 * storage across tenants) or write their runs (self-play). A new write
 * operation belongs here; the pause test fails until every operation of
 * CoreDispatch is named either here or in its list of reads.
 */
export const PAUSE_REFUSES = [
  'addMemory',
  'setPreference',
  'ingest',
  'proposeMemory',
  'decideProposal',
  'confirmMemory',
  'rejectMemory',
  'correctMemory',
  'deleteMemory',
  'deleteUser',
  'freezeMemory',
  'unfreezeMemory',
  'setMemoryTags',
  'resurrectMemory',
  'archiveMemory',
  'unarchiveMemory',
  'promoteToHub',
  'temporalAddEvents',
  'runSelfPlay',
  'runInterferenceBatch',
] as const satisfies readonly (keyof CoreDispatch)[];

export function createCoreDispatch(
  rawRepo: IMemoryRepository,
  config: Config,
  stone?: StoneStore | null,
  temporal?: TemporalStore | null,
): CoreDispatch {
  // S74 shelf guard: log ERROR if a shelved feature flag was enabled
  // without DEMIURGE_ALLOW_SHELVED_FEATURES=true override. Does not
  // throw: benches legitimately toggle these for measurement.
  warnShelvedFlagsEnabled();

  // PR 399 (Codex P2 on fa6b2d4): every repository call dispatch and the modules
  // it builds make goes through this handle. Inside a read-only scope (a read
  // run under global_pause) its mutating methods do nothing, so no read can
  // change the store while the operator's stand-down is on.
  const repo = guardRepository(rawRepo);

  const reviewQueue = createReviewQueue(repo);
  const decayTracker = createDecayTracker(repo, {
    halfLifeDays: config.freshnessHalfLifeDays,
  });
  const circuitBreaker = createCircuitBreaker(repo, {
    lockAfterDays: config.inactivityLockDays,
  });

  // P1.1: build reextract callLLM once per dispatch (not per-request).
  // Returns null if OPENAI_API_KEY is unset; reextract then no-ops cleanly.
  const reextractCallLLM = createReextractCallLLM();

  // W4 Track D: cache-warming policy state. A bounded in-memory buffer of the
  // most-recently-touched materializer windows. Ingest populates it; the
  // periodic warming cycle ranks it (recency/frequency) and re-warms the top
  // windows. Kept in-memory on purpose: a warming heuristic does not need to
  // survive restarts, and this avoids reconstructing MaterializeOpts from the
  // lossy truncated cache_events key. The decay tracker exposes no window-level
  // access query, so this buffer is the cheap, accurate recency signal.
  const RECENT_WINDOWS_MAX = 100;
  const recentWindows = new Map<string, WindowCandidate>();
  function touchWindow(opts: MaterializeOpts, recentMiss = false): void {
    const key = `${opts.conversationId}:${opts.stoneWindow.seqStart}:${opts.stoneWindow.seqEnd}`;
    const now = Date.now();
    const existing = recentWindows.get(key);
    if (existing) {
      existing.lastTouchTs = now;
      existing.touchCount += 1;
      existing.opts = opts;
      if (recentMiss) existing.recentMiss = true;
      return;
    }
    recentWindows.set(key, { opts, lastTouchTs: now, touchCount: 1, ...(recentMiss ? { recentMiss: true } : {}) });
    // Bound the buffer: evict the least-recently-touched window when over cap.
    if (recentWindows.size > RECENT_WINDOWS_MAX) {
      let oldestKey: string | undefined;
      let oldestTs = Infinity;
      for (const [k, v] of recentWindows) {
        if (v.lastTouchTs < oldestTs) {
          oldestTs = v.lastTouchTs;
          oldestKey = k;
        }
      }
      if (oldestKey) recentWindows.delete(oldestKey);
    }
  }
  const warmingDeps: WarmingDeps = { gatherCandidates: () => [...recentWindows.values()] };
  let warmingTimer: ReturnType<typeof setInterval> | null = null;

  // S51: assign to a local so dispatch.answer() can pass the object back into
  // answerQuery() (which needs a SearchCapableDispatch). Keeps the existing
  // factory shape, no other consumer of `dispatch` notices.
  const dispatch: CoreDispatch = {
    async search(
      query: string,
      limit: number | undefined,
      conversationId: string | undefined,
      userId: string,
      nowIso?: string,
      injectionOverride?: PartialInjectionConfig,
      access?: { stone?: boolean },
    ): Promise<SearchResult> {
      // PR 399 (Opus check H1): one choke point for REST and MCP. REST capped the
      // query at 10,000 characters and MCP did not, and a 900,000 character query
      // held the event loop for tens of seconds (superlinear; [unmeasured: figure from the Opus check probe, not re-run here]), so one agent token at the
      // write limit could stall every tenant. The limit is clamped here too.
      if (typeof query !== 'string' || query.length > SEARCH_QUERY_MAX_CHARS) {
        throw new ValidationError(`query: a string of at most ${SEARCH_QUERY_MAX_CHARS} characters`, 'query');
      }
      limit = clampSearchLimit(limit);
      // F29: a caller that may not read STONE gets a search that has none.
      const stoneForCall = access?.stone === false ? null : stone;
      // Deployment surface: resolve the effective injection config once
      // (deployment default merged with any per-request override). Used by both
      // the compression-router path and the main path below.
      const effectiveInjection = resolveInjectionConfig(getDeploymentInjectionConfig(), injectionOverride);
      // Circuit breaker gates the read path
      // --- S23: Compression router, skip retrieval for small conversations ---
      if (stoneForCall && conversationId && process.env.COMPRESSION_ROUTER_ENABLED === 'true') {
        try {
          const { routeByBudget } = await import('../retrieval/compression-router.js');
          const routeResult = StoneStore.runAsUser(userId, () => routeByBudget(stoneForCall, conversationId));
          // The direct context is model-bound text that never passed the L2
          // memory scan. A poisoned one is not served; the search falls
          // through to standard retrieval as if the router had declined.
          if (
            routeResult.skipRetrieval &&
            routeResult.directContext &&
            !(
              process.env.READ_INJECTION_DEFENSE_ENABLED === 'true' &&
              l2Drops(routeResult.directContext, 'direct-context-scan', { conversationId })
            )
          ) {
            log.info({ conversationId, reason: routeResult.reason }, 'Compression router: skipping retrieval');
            const emptyResult: RetrievalResult = {
              candidates: [],
              metadata: {
                query,
                queryType: 'single-hop' as any,
                queryEmbedding: null,
                candidatesGenerated: 0,
                candidatesAfterFilter: 0,
                candidatesReturned: 0,
                timings: { lexicalMs: 0, vectorMs: 0, mergeAndScoreMs: 0, totalMs: 0 },
              },
            };
            let directPayload = buildInjectionPayload(
              emptyResult,
              config.maxInjectedRules,
              nowIso,
              effectiveInjection,
              [],
              {},
              limit,
            );
            // W4 Track B L3: also hook the compression-router direct path. The
            // payload is empty here so applyL3Defense early-returns (no LLM
            // call); wired for completeness and parity with the main path.
            if (process.env.READ_INJECTION_DEFENSE_ENABLED === 'true') {
              directPayload = await applyL3Defense(directPayload);
            }
            return {
              payload: directPayload,
              contextText: routeResult.directContext,
              raw: emptyResult,
              rankedCandidates: [],
            };
          }
        } catch (err) {
          log.warn({ err }, 'Compression router failed, falling back to standard retrieval');
        }
      }

      // S50/S51: BENCH_SKIP_CIRCUIT_BREAKER bypass. Mirrors the BENCH_SKIP_DEDUP
      // guard in src/write/index.ts, production-blocked, dev-only. Required
      // both for security benches that hammer many adversarial seeds in tight
      // loops and for product/calibration benches that seed historical
      // timestamps (e.g. Wikidata stale-memory), either of which would
      // otherwise trip the inactivity lock mid-run.
      if (process.env.BENCH_SKIP_CIRCUIT_BREAKER === 'true' && process.env.NODE_ENV === 'production') {
        throw new ValidationError(
          'BENCH_SKIP_CIRCUIT_BREAKER cannot be enabled in production. Aborting to prevent security bypass.',
        );
      }
      const skipBreaker = process.env.BENCH_SKIP_CIRCUIT_BREAKER === 'true' && process.env.NODE_ENV !== 'production';
      if (!skipBreaker) {
        const locked = await circuitBreaker.isLocked(userId);
        if (locked) {
          const lastActivity = await repo.getLastActivityTimestamp(userId);
          throw new CircuitBreakerActiveError(lastActivity ?? 'unknown');
        }
      } else if (process.env.BENCH_SKIP_CIRCUIT_BREAKER === 'true') {
        log.warn({}, 'CRITICAL: Circuit breaker bypassed via BENCH_SKIP_CIRCUIT_BREAKER');
      }

      // Wedge 1.5 Phase 2: span wraps the retrieval + injection pipeline.
      return span(
        'dispatch.search',
        async () => {
          const effectiveLimit = limit;

          // Packet H T0.6: the injection cap.
          //
          // `config.maxInjectedRules` was passed here unconditionally, so the
          // caller's `limit` reached retrieval and then died at the injection
          // boundary: MAX_INJECTED_RULES=15 on the deployed hosts answered a
          // requested 100 with 15, silently. Honouring the caller's limit is a
          // live behaviour change that invalidates the locked MR sweep (65 beats
          // 100 was measured against slot counts that do not map to injected
          // counts above the cap), so it lands behind a flag and default OFF.
          //
          // The truncation NOTICE is not gated: buildInjectionPayload reports
          // the shortfall either way, which is the half of this the packet
          // requires. Flipping the flag is a separate, measured decision.
          const honourCallerLimit = offByDefault(process.env.DEMIURGE_MCP_HONOUR_LIMIT);
          const injectionCap = honourCallerLimit
            ? (effectiveLimit ?? config.maxInjectedRules)
            : config.maxInjectedRules;

          // Retrieve candidates.
          // Wedge 2 (S74): route through the plan-executor shim. When
          // `planExecutorEnabled` is off, the shim calls retrieve() directly
          //, no behavioral change. When on, the shim plans the query and
          // executes the plan; queries the planner declines fall back to
          // retrieve(). The shim returns a RetrievalResult so the downstream
          // injection / episode / score-normalization pipeline runs unchanged.
          // P1.1: STONE store + reextractCallLLM are still passed through; the
          // legacy retrieve() consumes them. If stone is null or
          // reextractCallLLM is null (no OPENAI_API_KEY), the feature no-ops.
          const result = await StoneStore.runAsUser(userId, () =>
            searchViaPlanOrLegacy(repo, query, config, effectiveLimit, {
              stoneStore: stoneForCall ?? undefined,
              callLLM: stoneForCall ? (reextractCallLLM ?? undefined) : undefined,
              userId,
              nowIso,
              // Packet H T0.7: the retrieval telemetry row has always had a
              // conversation_id column and this call has always had the value;
              // it simply was not passed, so every production row was null and
              // the weight tuner discarded all of them.
              conversationId,
            }),
          );

          // Record access for decay tracking (fire-and-forget).
          // S291: this omitted userId, so every retrieval's access-count update
          // was written to the system partition while the search that earned it
          // ran as the real tenant. Their accessCount and lastAccessed never
          // advanced, which is what freshness scoring and the interference
          // sweep's staleness test both read. The principal was required and in
          // scope on this method the whole time.
          const ids = result.candidates.map((c) => c.id);
          if (ids.length > 0) {
            decayTracker.recordAccessBatch(ids, userId).catch((err) => log.error({ err }, 'Decay batch update failed'));
          }

          // Build injection payload.
          // Packet A H3: forward the per-question `nowIso` into the payload so
          // metadata.nowIso is the question's reference date (the LME runner's
          // convNowIso = max session date), not the engineNow() global pin /
          // wall-clock. formatForContext sources the CURRENT DATE header from it.
          // L3 steering: fetch the user's current interaction preferences and
          // continuity (recent focus and corrections) and pass them into the
          // payload. They do not match the query, so they are fetched
          // separately, gated by the default injection profile.
          const interactionPrefs = effectiveInjection.steering.interactionPrefs
            ? await fetchInteractionPrefs(repo, userId)
            : [];
          const continuity = effectiveInjection.steering.continuity ? await fetchContinuity(repo, userId) : {};
          let payload = buildInjectionPayload(
            result,
            injectionCap,
            nowIso,
            effectiveInjection,
            interactionPrefs,
            continuity,
            effectiveLimit,
          );
          // W4 Track B L3: payload-level injection scan (async). Flag off =>
          // never called: zero added latency, zero LLM cost. Fails open.
          if (process.env.READ_INJECTION_DEFENSE_ENABLED === 'true') {
            // S86: READ_INJECTION_L3_MODE sync|async|off. Default sync keeps
            // prior behavior byte-identical. async runs the scan post-hoc:
            // its telemetry decision and logs still land, but the current
            // response is not filtered and search latency drops back to core
            // retrieval. off skips L3 while keeping L1/L2 under the outer
            // flag. The compression-router direct path stays sync: its
            // payload is empty there and applyL3Defense early-returns without
            // an LLM call, so it has no latency to shed.
            const l3Mode = process.env.READ_INJECTION_L3_MODE || 'sync';
            if (l3Mode === 'async') {
              void applyL3Defense(payload).catch((err) => log.warn({ err }, 'async L3 scan failed'));
            } else if (l3Mode !== 'off') {
              payload = await applyL3Defense(payload);
            }
          }
          let contextText = formatForContext(payload, effectiveInjection.format);

          // R11: Episode injection (injection-only, no retrieval interference)
          // Episodes are searched and formatted here in dispatch, NOT in retrieval.
          // This ensures zero impact on the fact candidate pool.
          if (onByDefault(process.env.EPISODES_ENABLED) && result.metadata.queryEmbedding) {
            const injectionMode = getInjectionMode(result.metadata.queryType);
            if (injectionMode.episodes) {
              try {
                // S91 A36: `score` below is now a TRUE cosine (it was
                // `1 - distance / 2`, which is not one). The default moves 0.6
                // -> 0.68 so the gate does not move with it: the old test was
                // `1 - d/2 >= 0.6`, i.e. `d <= 0.8`, and `1 - d^2/2 >= 0.68`
                // is `d <= sqrt(2 - 2*0.68)` = `d <= 0.8`. Exactly the same
                // episodes pass. An operator who has set EPISODE_COSINE_THRESHOLD
                // explicitly now gets the cosine they asked for rather than a
                // number 0.08 stricter than it looked.
                const threshold = parseFloat(process.env.EPISODE_COSINE_THRESHOLD || '0.68');
                const maxEpisodes = parseInt(process.env.MAX_INJECTED_EPISODES || '3', 10);
                const episodeNowIso = nowIso ?? engineNow();
                const epVecResults = await repo.searchEpisodeVec(result.metadata.queryEmbedding, 10, userId);
                const episodes: Array<{
                  id: string;
                  subject: string;
                  title: string;
                  summary: string;
                  timeframe_start: string | null;
                  timeframe_end: string | null;
                  fact_claims: string[];
                  cosine_score: number;
                }> = [];
                for (const epResult of epVecResults) {
                  // searchEpisodeVec now returns a cosine DISTANCE from
                  // vec_distance_cosine, independent of the table's metric.
                  const score = 1 - epResult.distance;
                  if (score < threshold) continue;
                  const ep = await repo.getEpisodeById(epResult.id, userId);
                  if (!ep) continue;
                  // Episode text is appended after L2 ran over memories, and
                  // titles and summaries are model output nobody scanned. A
                  // dropped episode is skipped before it can use the cap.
                  const scanOn = process.env.READ_INJECTION_DEFENSE_ENABLED === 'true';
                  if (scanOn) {
                    if (
                      l2Drops(ep.title, 'episode-scan', { episodeId: epResult.id, field: 'title' }) ||
                      l2Drops(ep.summary, 'episode-scan', { episodeId: epResult.id, field: 'summary' })
                    ) {
                      continue;
                    }
                  }
                  let claims = await repo.getEpisodeFactClaims(epResult.id, userId, episodeNowIso);
                  if (scanOn) {
                    claims = claims.filter(
                      (cl) => !l2Drops(cl, 'episode-scan', { episodeId: epResult.id, field: 'claim' }),
                    );
                  }
                  // F-006: an episode that yields no claim this tenant owns is
                  // not an empty episode, it is somebody else's. Pushing it
                  // anyway put its title and summary into the prompt, because
                  // formatEpisodesForInjection renders both before it gates on
                  // fact_claims.length. The two reads above are scoped now and
                  // this cannot happen through them, so the check is the belt
                  // that survives a future unscoped read landing upstream.
                  if (claims.length === 0) continue;
                  episodes.push({ ...ep, fact_claims: claims, cosine_score: score });
                  if (episodes.length >= maxEpisodes) break;
                }
                if (episodes.length > 0) {
                  const episodeText = formatEpisodesForInjection(episodes);
                  const insertPoint = '--- Memory Context';
                  const idx = contextText.indexOf(insertPoint);
                  if (idx > 0) {
                    contextText = contextText.slice(0, idx) + episodeText + '\n' + contextText.slice(idx);
                  }
                }
              } catch (epErr) {
                log.warn({ err: epErr }, 'Episode injection failed (non-critical)');
              }
            }
          }

          // R11: Summaries KILLED (prune). Was -1.0 LOCOMO.

          // R11: State packs KILLED (prune). Was -2.4 LOCOMO, -2.3 BEAM.

          // --- S23: Temporal event injection for temporal queries ---
          if (
            temporal &&
            (result.metadata.queryType === 'temporal' || result.metadata.queryType === 'temporal-multi-hop')
          ) {
            try {
              // F29: the caller's events only, and only those anchored to a
              // memory of theirs that is approved (see src/temporal/index.ts).
              const temporalEvents = temporal.searchEvents(query, 10, userId);
              if (temporalEvents.length > 0) {
                const timelineText = temporalEvents
                  .filter((e) => e.eventDatetime)
                  .sort((a, b) => (a.eventDatetime || '').localeCompare(b.eventDatetime || ''))
                  .map((e) => `[${e.eventDatetime}] ${e.subject} ${e.verb}${e.object ? ' ' + e.object : ''}`)
                  // Scan the rendered line, not the fields, so a pattern split
                  // across subject, verb and object is still seen.
                  .filter(
                    (line) => process.env.READ_INJECTION_DEFENSE_ENABLED !== 'true' || !l2Drops(line, 'temporal-scan'),
                  )
                  .join('\n');
                if (timelineText) {
                  contextText = `TEMPORAL EVENTS (structured timeline):\n${timelineText}\n\n${contextText}`;
                }
              }
            } catch (err) {
              log.warn({ err }, 'Temporal event injection failed (non-critical)');
            }
          }

          // STONE_NEIGHBOR_EXPANSION killed S24 (brain #1499).

          // S27 specialist pipeline removed S65, never validated, 2,435 LOC of
          // dead code. Tried multiple times, gave up. SPECIALIST_ROUTING env var
          // ignored; src/specialist/ directory deleted.

          // S51: min-max normalize finalScore over the candidate set so the top
          // hit is 1.0 and the bottom is 0.0 (or all 1.0 on ties). Preserves rank
          // AND gap information. Independent of payload.memories[].score, which
          // remains the unbounded finalScore for back-compat with inject/budget.
          const rankedCandidates: Array<{ id: string; claim: string; score: number }> = (() => {
            const cands = result.candidates;
            if (cands.length === 0) return [];
            let min = Infinity;
            let max = -Infinity;
            for (const c of cands) {
              if (c.finalScore < min) min = c.finalScore;
              if (c.finalScore > max) max = c.finalScore;
            }
            const range = max - min;
            return cands.map((c) => ({
              id: c.id,
              claim: c.candidate.record.claim,
              score: range === 0 ? 1.0 : (c.finalScore - min) / range,
            }));
          })();

          return { payload, contextText, raw: result, rankedCandidates };
        },
        { query_len: query.length },
      );
    },

    async answer(query: string, opts?: AnswerOpts): Promise<AnswerResult> {
      // S51: implementation lives in src/answer/answer.ts so it can be called
      // by the calibration benches directly (without going through dispatch).
      // We pass the captured `dispatch` reference so the orchestrator can
      // re-enter dispatch.search() with the same circuit-breaker / decay /
      // payload-build pipeline the rest of the read path uses.
      return span('dispatch.answer', async () => answerQuery(dispatch, query, opts), {
        query_len: query.length,
      });
    },

    async addMemory(input: unknown, options?: WriteOptions): Promise<AddMemoryResult> {
      // Delegate entirely to write pipeline (which handles its own audit logging)
      const userId = (input as { user_id?: string } | null | undefined)?.user_id ?? 'system';
      const result = await StoneStore.runAsUser(userId, () => writeMemory(input, repo, config, options));

      // S86: persist caller-supplied tags. AddMemoryInputSchema has always
      // accepted `tags`, but no write path stored them, so memory_tags
      // stayed empty in production. Skip rejected (no row) and duplicate
      // (would silently mutate an existing memory the caller did not
      // create). Fail-open: a tag write must never fail the memory write.
      if (result.action !== 'rejected' && result.action !== 'duplicate') {
        const rawTags = (input as { tags?: unknown } | null | undefined)?.tags;
        if (Array.isArray(rawTags)) {
          const cleanTags = rawTags
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .map((t) => t.trim());
          if (cleanTags.length > 0) {
            try {
              await repo.setMemoryTags(result.id, cleanTags, userId);
            } catch (err) {
              log.warn({ err, memoryId: result.id }, 'tag persistence failed');
            }
          }
        }
      }

      return result;
    },

    async setPreference(dimension: string, value: string, userId: string): Promise<AddMemoryResult> {
      // L3 explicit capture (S80). Store an interaction preference as a memory:
      // subject is the dimension (verbosity, tone, ...), claim is the terse
      // value. The cardinality gate treats these dimensions as single-valued
      // and validFrom anchors the new value as newer, so it supersedes the old
      // one rather than landing as an unresolved conflict. Keep values terse
      // (1-2 words) so the claim-similarity leniency links old and new. The
      // steering layer (P3) reads these back via getBySubject.
      // Packet J: userId is required on this method now, so the old
      // `?? 'system'` here was unreachable. A dead fallback that reads like a
      // live default is worth deleting: the next reader cannot tell which.
      const tenantId = userId;
      return StoneStore.runAsUser(tenantId, () =>
        writeMemory(
          {
            subject: dimension,
            claim: value,
            scope: 'global',
            source: 'user',
            validFrom: new Date().toISOString(),
            user_id: userId,
          },
          repo,
          config,
        ),
      );
    },

    async ingest(rawText: string, opts: IngestOpts = {}): Promise<IngestResult> {
      return span(
        'dispatch.ingest',
        async () => {
          const t0 = Date.now();
          const errors: IngestResult['errors'] = [];
          const conversation_id = opts.conversation_id ?? `ingest-${randomUUID()}`;
          const asserted_at = opts.asserted_at ?? new Date().toISOString();
          const stoneUserId = opts.user_id ?? 'system';
          const role: 'user' | 'assistant' | 'system' =
            opts.source === 'assistant' ? 'assistant' : opts.source === 'system' ? 'system' : 'user';

          // [1] STONE write, best-effort. Skipped silently if STONE not wired.
          let stone_message_id: string | undefined;
          let stone_seq: number | undefined;
          const stoneStart = Date.now();
          if (stone) {
            try {
              // Ensure conversation exists (idempotent)
              if (!stone.getConversation(conversation_id, stoneUserId)) {
                const conv: Conversation = {
                  id: conversation_id,
                  source: (opts.metadata?.bench_source as string | undefined) ?? 'ingest',
                  startedAt: asserted_at,
                  participantId: opts.user_id,
                  metadata: opts.metadata,
                };
                stone.createConversation(conv, stoneUserId);
              }
              const seq = stone.getMessageCount(conversation_id, stoneUserId) + 1;
              const msg: ConversationMessage = {
                id: randomUUID(),
                conversationId: conversation_id,
                role,
                content: rawText,
                sequenceNumber: seq,
                timestamp: asserted_at,
                metadata: opts.speaker ? { speaker: opts.speaker } : undefined,
              };
              stone.appendMessage(msg, stoneUserId);
              stone_message_id = msg.id;
              stone_seq = seq;
            } catch (err) {
              errors.push({ stage: 'stone', error: err instanceof Error ? err.message : String(err) });
            }
          }
          const stone_write_ms = Date.now() - stoneStart;

          // [2] Extraction (or Materialization, behind MATERIALIZER_ENABLED).
          //
          // Flag-OFF path: direct extractClaims(), unchanged from S65 Phase 1B.
          // Flag-ON path: route through materialize() which caches the projection
          // keyed by (stone_window, policy_id, asof_minute). Requires the STONE
          // write above to have produced a sequence number; if STONE wasn't
          // wired we silently fall back to the legacy path so the flag doesn't
          // break degraded-mode ingest.
          const extractStart = Date.now();
          const extractionModel = opts.extractionModel ?? defaultExtractionModel();
          let claims: ExtractedClaim[] = [];
          let materialize_ms: number | undefined;
          // W4 Track D: the just-ingested window to warm (set only on the
          // materializer path with the warming policy on); consumed after the
          // ingest result is ready, fire-and-forget.
          let warmTarget: MaterializeOpts | undefined;
          const useMaterializer = process.env.MATERIALIZER_ENABLED === 'true' && stone_seq !== undefined;
          if (useMaterializer) {
            const matStart = Date.now();
            try {
              const policyId = opts.multiSpeaker ? 'default-multispeaker' : 'default';
              // W4 Track A: select calibrated teacher when the flag is on,
              // otherwise fall through to the W3 detectInjection default
              // bound inside materialize(). Same hook contract; pure swap.
              const useCalibrated = process.env.CALIBRATED_ADJUDICATOR_ENABLED === 'true';
              const materializeOpts: MaterializeOpts = {
                asOf: asserted_at,
                conversationId: conversation_id,
                stoneWindow: { seqStart: stone_seq as number, seqEnd: stone_seq as number },
                policyId,
                userId: opts.user_id,
                ...(useCalibrated ? { pre_adjudicate: calibratedTeacherAdjudicator } : {}),
              };
              // W4 Track D: register the window with the warming policy (recency
              // buffer for the periodic cycle + warm target for the on-ingest
              // hook). Gated by WARMING_POLICY_ENABLED so it is a strict no-op
              // when warming is off.
              if (process.env.WARMING_POLICY_ENABLED === 'true') {
                touchWindow(materializeOpts);
                warmTarget = materializeOpts;
              }
              const projection = await StoneStore.runAsUser(stoneUserId, () => materialize(materializeOpts));
              materialize_ms = Date.now() - matStart;
              if (projection.adjudication.decision === 'reject') {
                errors.push({
                  stage: 'adjudication',
                  error: projection.adjudication.reason_codes.join(',') || 'rejected',
                });
                claims = [];
              } else {
                claims = projection.assertions;
              }
            } catch (err) {
              errors.push({ stage: 'extraction', error: err instanceof Error ? err.message : String(err) });
              materialize_ms = Date.now() - matStart;
            }
          } else {
            try {
              claims = await extractClaims(rawText, {
                // Pin the extraction model ONLY when explicitly requested: programmatic
                // opts.extractionModel, or the EXTRACTION_MODEL bench env. The default
                // product path passes no model, so extractClaims uses the failover chain
                // (head gpt-4.1-nano) instead of one pinned model with no failover. This
                // prevents silent fact loss when the primary provider is down, while bench
                // pinning (EXTRACTION_MODEL set) stays single-model for sweep validity.
                ...(opts.extractionModel || process.env.EXTRACTION_MODEL ? { model: extractionModel } : {}),
                multiSpeaker: opts.multiSpeaker,
                assertedAt: asserted_at,
              });
            } catch (err) {
              errors.push({ stage: 'extraction', error: err instanceof Error ? err.message : String(err) });
            }
          }
          const extraction_ms = Date.now() - extractStart;

          // [3] Per-claim memory write
          // D1 + A7 (S72): run temporal resolver on each claim before write.
          // High-confidence relative phrases (yesterday, last week, etc.) get
          // canonicalized against asserted_at; the original text is preserved in
          // raw_claim and the audit JSON in normalization. Low-confidence matches
          // log telemetry only (calibrator pickup is Wedge 4).
          const writesStart = Date.now();
          const written: AddMemoryResult[] = [];
          const touchedSubjects = new Set<string>();
          let rejected_count = 0;
          let temporal_resolved_count = 0;
          for (let i = 0; i < claims.length; i++) {
            const c = claims[i];
            if (!c) continue;
            const resolution = resolveTemporal(c.claim, asserted_at);
            let writeClaim = c.claim;
            let writeRawClaim: string | undefined;
            let writeNormalization: string | undefined;
            if (resolution.ok && resolution.atom) {
              writeClaim = resolution.claim;
              writeRawClaim = resolution.rawClaim;
              writeNormalization = buildNormalization(resolution.atom);
              temporal_resolved_count++;
            } else if (resolution.unresolved.length > 0) {
              log.info(
                {
                  conversation_id,
                  claim_index: i,
                  // B6: the phrases are fragments of the claim; a count says
                  // what the calibrator needs.
                  ...loggableTerms(resolution.unresolved),
                  reason: resolution.reason,
                },
                'temporal-parse-ir: unresolved phrases',
              );
            }
            try {
              const result = await dispatch.addMemory({
                user_id: opts.user_id,
                claim: writeClaim,
                subject: c.subject,
                // S65 council reconciliation: extracted-from-imported-text claims
                // are NOT user-asserted. They go through the LLM-source trust path
                // (consensus on conflict, quarantine on low confidence) instead of
                // being auto-confirmed at USER trust. Bench seeds and product writes
                // alike route through this path.
                source: opts.source === 'imported' ? 'llm' : (opts.source ?? 'llm'),
                confidence: 0.7,
                validFrom: asserted_at,
                rawClaim: writeRawClaim,
                normalization: writeNormalization,
                // S93: every extracted claim came from a specific conversation and
                // the engine used to throw that away, which is why it could never
                // attribute one. `source` above says the claim was llm-extracted;
                // `origin` says which conversation it was extracted FROM.
                //
                // observedAt is asserted_at, when the text was uttered, which is
                // distinct from validFrom, when the fact it states became true.
                // They coincide here only because ingest has no better signal for
                // validFrom, and conflating them elsewhere is exactly the
                // date-confusion pattern the attribution bench scores 0 of 48 on.
                origin: {
                  label: opts.speaker ? `${opts.speaker}, ${conversation_id}` : conversation_id,
                  observedAt: asserted_at,
                },
              });
              written.push(result);
              if (result.action === 'rejected') rejected_count++;
              else touchedSubjects.add(c.subject);
            } catch (err) {
              errors.push({
                stage: 'write',
                error: err instanceof Error ? err.message : String(err),
                claim_index: i,
              });
            }
          }
          const memory_writes_ms = Date.now() - writesStart;

          const total_ms = Date.now() - t0;

          log.info(
            {
              conversation_id,
              extracted_count: claims.length,
              written_count: written.length,
              rejected_count,
              errors_count: errors.length,
              extractionModel,
              total_ms,
            },
            'Ingest complete',
          );

          // W4 Track D: warm the just-ingested window. Fire-and-forget (no
          // await) so ingest returns immediately; mirrors the fire-and-forget
          // decayTracker.recordAccessBatch pattern. warmIngestedWindow
          // self-gates (double-gate + trigger), so this is inert when warming
          // is off or in periodic-only mode.
          if (warmTarget) {
            StoneStore.runAsUser(stoneUserId, () => warmIngestedWindow(warmTarget!)).catch((err) =>
              log.error({ err }, 'Warming (on-ingest) failed'),
            );
          }

          // S79 fix #2: materialize episodes for the subjects this ingest
          // touched, over all their facts. Synchronous (awaited) so callers and
          // the bench observe the episodes before querying. Self-gates on
          // EPISODES_ENABLED. apiKey matches what the benches pass to
          // runPostSeedHooks so prod and bench build episodes identically.
          if (touchedSubjects.size > 0) {
            try {
              await repo.buildEpisodesForSubjects(
                [...touchedSubjects],
                process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || undefined,
                opts.user_id ?? 'system',
              );
            } catch (err) {
              // S310: the boundary's refusal is a defect in code, never a
              // transient, and swallowing it here hid five days of ingests
              // that built no episodes. In test and bench mode it is thrown so
              // the run goes red. In production the facts above are already
              // committed, so failing the response would invite a retry that
              // duplicates them; it stays an error line there.
              if (err instanceof UnqualifiedMemorySqlError && isBenchMode()) throw err;
              log.error({ err }, 'Episode build (on-ingest) failed');
            }
          }

          return {
            conversation_id,
            stone_message_id,
            extracted_count: claims.length,
            temporal_resolved_count,
            written,
            rejected_count,
            duration_ms: {
              stone_write: stone_write_ms,
              extraction: extraction_ms,
              memory_writes: memory_writes_ms,
              total: total_ms,
              ...(materialize_ms !== undefined ? { materialize: materialize_ms } : {}),
            },
            errors,
          };
        },
        { text_len: rawText.length },
      );
    },

    async getMemory(id: string, userId: string): Promise<MemoryRecord> {
      const record = await repo.getById(id, userId);
      if (!record) throw new MemoryNotFoundError(id);
      return record;
    },

    async confirmMemory(id: string, reason: string | undefined, userId: string, review?: ReviewActor): Promise<void> {
      checkedReason(reason);
      // PR 399 (Opus check M1, M3): the reviewer credential that edited this row's text
      // does not approve it. The editor is a column on the proposal, written in the
      // same UPDATE as the edited text, so it names who edited and not who wrote
      // the memory, and no audit text can forge or trip it.
      if (review?.pendingOnly === true && review.by) {
        const editor = await repo.getProposalEditorForMemory(id, userId);
        if (editor !== null && editor === actorTag(review.by)) {
          throw new ValidationError(
            'This credential edited the text of this row, so another reviewer, the tenant or the operator must confirm it',
          );
        }
        // L13, fail closed: an edit with no recorded editor cannot be told from the reviewer's own, so a reviewer role
        // does not confirm it. The operator and the tenant paths carry no reviewer role and are unchanged.
        if (editor === null && (await repo.proposalEditorUnknownForMemory(id, userId))) {
          throw new ValidationError(
            'The text of this row was edited and its editor is not recorded, so the tenant or the operator must confirm it',
          );
        }
      }
      const approved = await repo.approveMemory(id, userId, withReviewer(reason, review?.by), {
        persistSupersedes: offByDefault(process.env.DEMIURGE_PERSIST_SUPERSESSION),
        requireQuarantined: review?.pendingOnly === true,
      });

      // F29: the claim log takes approved claims only, so a row that was
      // quarantined at write is logged here, as its claim stands now. A row
      // that was auto-approved at write was logged then.
      if (approved.priorTrustClass === TrustClass.QUARANTINED) {
        try {
          const source =
            approved.provenance === 'user-confirmed' ? 'user' : approved.provenance === 'imported' ? 'import' : 'llm';
          StoneStore.runAsUser(userId, () => logClaimToStone(repo, approved.claim, source, new Date().toISOString()));
        } catch (stoneErr) {
          log.warn({ id, err: stoneErr }, 'STONE logging on approval failed (non-critical)');
        }
      }

      log.info({ id, superseded: approved.supersededIds.length }, 'Memory confirmed');
    },

    async rejectMemory(id: string, reason: string | undefined, userId: string, review?: ReviewActor): Promise<void> {
      checkedReason(reason);
      const memory = await repo.getById(id, userId);
      if (!memory) throw new MemoryNotFoundError(id);

      if (review?.pendingOnly === true && memory.trustClass !== TrustClass.QUARANTINED) {
        throw new ValidationError('This credential decides rows that are pending review, and this row is not');
      }

      if (!isValidTransition(memory.trustClass, TrustClass.REJECTED)) {
        throw new ValidationError(`Cannot transition from ${memory.trustClass} to rejected`);
      }

      // F29: the UPDATE carries the trust class read above, so a confirm that
      // landed in between is not overwritten. The same transaction drops the
      // supersessions this row was holding; nothing they named was touched.
      await repo.update(
        id,
        {
          trustClass: TrustClass.REJECTED,
          reviewStatus: ReviewStatus.REJECTED,
          updatedAt: new Date().toISOString(),
        },
        userId,
        { expectTrustClass: memory.trustClass },
      );

      // L9: a memory that came from a proposal and is now rejected closes that proposal as a decline does.
      await repo.declineProposalForMemory(id, userId);

      await repo.appendAuditLog(
        {
          memoryId: id,
          action: AuditAction.REJECTED,
          details: withReviewer(reason, review?.by),
        },
        userId,
      );

      // B6: the reason is free text from the caller, so it is a hashed field
      // rather than part of the message string, where no redaction reaches.
      log.info({ id, ...(reason ? loggableContent('reason', reason) : {}) }, 'Memory rejected');
    },

    /**
     * S92: soft-delete one memory, audited.
     *
     * The engine had no per-memory delete on any surface: MCP offered
     * memory_delete_user, which wipes a whole tenant, and reject refuses a
     * confirmed row outright ("Cannot transition from confirmed to rejected"),
     * which is the correct guard but leaves no way to remove a row that was
     * never a real memory. Twelve synthetic rate-limit probe rows sat live in
     * the dogfood store with no path out.
     *
     * repo.softDelete already existed and wrote no audit entry, which would
     * have made this the one mutating path that leaves no trace on a store
     * whose integrity model is a hash chain. AuditAction.DELETED was defined
     * and had no producer. This appends it, mirroring rejectMemory.
     *
     * Soft, not hard: the row keeps its history and hardDelete stays reserved
     * for the right-to-erasure cascade it was built for.
     */
    async deleteMemory(id: string, reason: string, userId: string): Promise<void> {
      checkedReason(reason);
      const memory = await repo.getById(id, userId);
      if (!memory) throw new MemoryNotFoundError(id);

      // Beside the store, so a restore of an older bundle is caught and the
      // memory purged again at the next open. It is written before the purge
      // commits, and a failure refuses the delete with nothing purged: written
      // after, a failed write acknowledged a delete that a restore from an
      // older bundle undoes for good (Codex P1 on PR 387). An entry whose
      // purge then fails names a memory this caller owns and asked to delete
      // (checked above), and purgeAtOpen purges it: honoured late, not undone.
      const dir = erasureDataDir(config.dbPath);
      if (dir !== null) recordMemoryDeletion(dir, id);

      const counts = await repo.hardDelete(id, userId, reason);
      if (counts.memory === 0) throw new MemoryNotFoundError(id);

      log.info({ id, ...loggableContent('reason', reason) }, 'Memory deleted');
    },

    // --- F29: proposals ---

    async proposeMemory(input: unknown, userId: string, writer: string): Promise<AddMemoryResult> {
      if (!userId) throw new ValidationError('Proposal tenant principal required');
      const raw = (input ?? {}) as { claim?: unknown; subject?: unknown };
      const maxClaim = AddMemoryInputSchema.shape.claim.maxLength ?? 2000;
      if (typeof raw.claim !== 'string' || raw.claim.length === 0 || raw.claim.length > maxClaim) {
        throw new ValidationError(`claim: a string of 1 to ${maxClaim} characters is required`, 'claim');
      }
      if (raw.subject !== undefined && (typeof raw.subject !== 'string' || raw.subject.length > 500)) {
        throw new ValidationError('subject: a string of at most 500 characters', 'subject');
      }
      const claim = raw.claim;
      const subject = typeof raw.subject === 'string' && raw.subject.length > 0 ? raw.subject : 'unknown';
      // A tenant id is bounded in a proposal row like every other column. The request schema caps one at 128
      // characters, but a credential's configured id has no length rule, so the bound is checked here for a sentence
      // and not left to the store's refusal.
      if (Buffer.byteLength(userId, 'utf8') > (PROPOSAL_COLUMN_BYTES.user_id ?? 0)) {
        throw new ValidationError('Proposal refused: the tenant id is longer than the review queue can hold');
      }

      // The same screen an add's claim meets. The refusal is one fixed
      // sentence: which rule fired is not said, because the writer here is the
      // party the screen is aimed at, and a reason that names the rule is a
      // way to tune text past it.
      // Both screens, always: the unicode one is what sees a pattern split by
      // zero-width characters, which the first does not normalize. The
      // content-quality heuristics are not run: they exist to keep junk out of
      // a store, and a proposal is read by a reviewer before it is anything.
      if (
        !detectInjection(claim).valid ||
        !detectInjection(subject).valid ||
        !detectSuspiciousUnicode(claim).valid ||
        !detectSuspiciousUnicode(subject).valid
      ) {
        throw new ValidationError('Proposal refused');
      }

      const id = randomUUID();
      const stored = await repo.insertProposal(
        {
          id,
          userId,
          claim,
          subject,
          claimHash: proposalClaimHash(subject, claim),
          writer: actorTag(writer),
          createdAt: new Date().toISOString(),
        },
        PROPOSALS_MAX_PENDING,
      );
      if (stored.outcome === 'full') {
        throw new ValidationError('Proposal refused: the review queue for this brain is full');
      }
      if (stored.outcome === 'created') {
        await repo.appendAuditLog(
          {
            memoryId: null,
            action: AuditAction.QUARANTINED,
            details: `[proposal=${stored.id} writer=${actorTag(writer)}]`,
          },
          userId,
        );
      }
      // Nothing about any memory: no conflicts, no supersession, no duplicate id.
      return { id: stored.id, trustClass: TrustClass.QUARANTINED, action: 'proposed', reason: 'Held for review' };
    },

    async listProposals(limit: number | undefined, userId: string): Promise<MemoryProposal[]> {
      if (!userId) throw new ValidationError('Proposal tenant principal required');
      const capped = Math.max(1, Math.min(limit ?? 50, 200));
      return repo.listProposals(capped, userId);
    },

    async decideProposal(
      id: string,
      decision: ProposalDecisionInput,
      userId: string,
      by: string,
      review?: ReviewActor,
    ): Promise<ProposalDecision> {
      if (!userId) throw new ValidationError('Proposal tenant principal required');
      if (!by) throw new ValidationError('A proposal decision needs a named reviewer');
      if (decision.action !== 'accept' && decision.action !== 'decline') {
        throw new ValidationError('action must be "accept" or "decline"', 'action');
      }
      if (typeof decision.claimHash !== 'string' || decision.claimHash.length === 0) {
        throw new ValidationError('claimHash is required: the hash proposal_list returned', 'claimHash');
      }
      const maxClaim = AddMemoryInputSchema.shape.claim.maxLength ?? 2000;
      if (
        decision.editedClaim !== undefined &&
        (typeof decision.editedClaim !== 'string' ||
          decision.editedClaim.length === 0 ||
          decision.editedClaim.length > maxClaim)
      ) {
        throw new ValidationError(`editedClaim: a string of 1 to ${maxClaim} characters`, 'editedClaim');
      }
      // The reason is kept with the row for as long as the row lives, so it is bounded like every other column
      // (src/repository/sqlite/proposal-bounds.ts). Checked here for a sentence a person can read; the store refuses
      // the same value on its own.
      // Length is counted as the other limits here are, in UTF-16 units, so a reason that passes is at most three
      // bytes a unit and always fits the column.
      checkedReason(decision.reason);
      const reviewer = actorTag(by);

      // One guarded UPDATE: still pending, and the text the reviewer read. A
      // missing id, a row somebody already decided and a hash that does not
      // match all get the same answer.
      // An accept may also be repeated on a row that is accepted with no
      // memory: that is an accept the process died in the middle of. The write
      // below carries the proposal id as its idempotency key, so a repeat
      // lands on the first one's memory and never writes a second.
      // PR 399 round 3: an edit refines the proposal's own text. A reviewer cannot search, and an edit it may write
      // freely is a guess at what the store holds, so for the reviewer role the edit has to stay close to the claim it
      // was shown. Refused before anything moves, with one fixed sentence that says nothing about any memory.
      if (decision.action === 'accept' && decision.editedClaim !== undefined && review?.pendingOnly === true) {
        const current = await repo.getProposalByHash(id, userId, decision.claimHash);
        if (
          current !== null &&
          current.claim !== '' &&
          editSimilarity(current.claim, decision.editedClaim) < EDIT_MIN_SIMILARITY
        ) {
          throw new ValidationError('editedClaim must stay close to the proposed claim', 'editedClaim');
        }
      }
      const attemptToken = randomUUID();
      const row = await repo.decideProposal(id, userId, decision.claimHash, {
        status: decision.action === 'accept' ? 'accepted' : 'declined',
        decidedBy: reviewer,
        reason: decision.reason ?? null,
        decidedAt: new Date().toISOString(),
        // D399-3: stored with the decision, so a retry writes this text.
        editedClaim: decision.action === 'accept' ? (decision.editedClaim ?? null) : null,
        // M3: a reviewer repeating an accept never writes text another credential edited.
        editorGuard: decision.action === 'accept' ? reviewer : null,
        // D399-2: this call's own attempt. Only the attempt that holds the
        // decision may put the row back to pending.
        attemptToken,
      });
      if (!row) throw new ValidationError('Proposal is not pending under that claim hash');

      if (decision.action === 'decline') {
        await repo.appendAuditLog(
          {
            memoryId: null,
            action: AuditAction.REJECTED,
            details: `[proposal=${id} declined writer=${row.writer} reviewer=${reviewer}]`,
          },
          userId,
        );
        return { proposal: { id, status: 'declined' } };
      }

      // Accept: the ordinary write, as if the reviewer had stated the claim.
      // Conflicts, dedup, supersession and every side store are computed now,
      // from the text that is being approved.
      // D399-3: the text the first decision approved, whoever repeats the accept.
      const approvedText = row.editedClaim ?? row.claim;
      const edited = approvedText !== row.claim;
      // PR 399 (Opus check M1, two parties): text a reviewer credential wrote
      // is not approved by that credential. An edited accept from the reviewer
      // role is written held, as an import is, and confirmMemory refuses that
      // same credential's confirm of it. Another reviewer, the tenant or the
      // operator confirms it. The tenant and the operator keep editing as before.
      const heldEdit = edited && review?.pendingOnly === true;
      let write: AddMemoryResult;
      // PR 399 round 4: what a refusal depended on, as the write path typed it. Never parsed from the reason text.
      let rejection: RejectionInfo | null = null;
      try {
        write = await dispatch.addMemory(
          {
            claim: approvedText,
            subject: row.subject,
            source: 'user',
            user_id: userId,
            external_ref: `proposal:${id}`,
          },
          {
            auditNote: `proposal=${id} writer=${row.writer} reviewer=${reviewer}${edited ? ' edited' : ''}`,
            // The link is written inside the memory's own transaction. The
            // setProposalMemory call below stays for a repeat that lands on a
            // memory an earlier attempt wrote (a duplicate inserts nothing).
            // CX4: the editor recorded is the author of the text that commits, whatever a recovery cleared meanwhile.
            linkProposal: {
              id,
              decidedBy: reviewer,
              decidedAt: new Date().toISOString(),
              editedClaim: edited ? approvedText : null,
              editedBy: edited ? row.editedBy : null,
            },
            // M2: an ordinary user-source write, so validation and the injection screen run exactly as for a
            // tenant's edit, and the result is held for a second party.
            ...(heldEdit ? { holdForReview: true } : {}),
            onRejection: (r) => {
              rejection = r;
            },
          },
        );
      } catch (err) {
        await repo.reopenProposal(id, userId, attemptToken);
        throw err;
      }
      if (write.action === 'rejected') {
        // PR 399 round 4: a refusal that depended on stored memories (a duplicate, a consensus reject, anything that
        // read the store) is the proposal's one decision. It is closed, not reopened, so the proposal cannot carry
        // another guess. A refusal that depended on the submitted text alone reopens it, because it says nothing
        // about the store. A refusal with no kind is treated as having read the store.
        const rejectionNow = rejection as RejectionInfo | null;
        const readsStore = rejectionNow === null || REJECTION_READS_STORE[rejectionNow.kind];
        if (readsStore) {
          const reasonClass = rejectionNow?.kind ?? 'unclassified';
          const closed = await repo.closeProposalRefused(id, userId, attemptToken, reasonClass);
          if (closed) {
            const matched =
              rejectionNow !== null && rejectionNow.matchedIds.length > 0 ? rejectionNow.matchedIds.join(',') : 'none';
            await repo.appendAuditLog(
              {
                memoryId: null,
                action: AuditAction.REJECTED,
                details: `[proposal=${id} declined as ${reasonClass} matched=${matched} writer=${row.writer} reviewer=${reviewer}]`,
              },
              userId,
            );
          }
          const closedStatus = closed ? 'declined' : 'accepted';
          if (review?.pendingOnly === true) return reviewerView(id, closedStatus, write, rejectionNow);
          return { proposal: { id, status: closedStatus }, write };
        }
        // A repeat that does not hold the attempt leaves the row as it is: another accept may still be writing.
        const reopened = await repo.reopenProposal(id, userId, attemptToken);
        const status = reopened ? 'pending' : 'accepted';
        if (review?.pendingOnly === true) return reviewerView(id, status, write, rejection);
        return { proposal: { id, status }, write };
      }
      // The link is made whatever state a concurrent accept left the row in (see setProposalMemory). A link that cannot
      // be made is an error and not a success: a memory with no link keeps the proposal's text past its deletion.
      const linked = await repo.setProposalMemory(id, userId, write.id, {
        decidedBy: reviewer,
        decidedAt: new Date().toISOString(),
        editedClaim: edited ? approvedText : null,
        editedBy: edited ? row.editedBy : null,
      });
      if (linked === 'conflict') throw new Error(`Proposal ${id} could not be linked to the memory it became`);
      if (review?.pendingOnly === true) return reviewerView(id, 'accepted', write, null);
      return { proposal: { id, status: 'accepted' }, write };
    },

    async getPendingReviews(limit: number | undefined, userId: string): Promise<MemoryRecord[]> {
      return reviewQueue.getPending(limit, userId);
    },

    async getStats(userId: string): Promise<SystemStats> {
      const repoStats = await repo.getStats(userId);
      const locked = await circuitBreaker.isLocked(userId);
      const lastActivity = await repo.getLastActivityTimestamp(userId);
      // C8: three of the thirteen placeholders were already being counted, by
      // prepared statements on this same repository, for this same tenant.
      // They were not missing data, they were an unwired call.
      // The operator view counts every row, unapproved included, beside the
      // per-trust-class breakdown (D398-1).
      const meta = await repo.getMetaMemoryStats(userId, { wholeStore: true });

      return {
        ...repoStats,
        circuitBreakerActive: locked,
        lastActivityAt: lastActivity,
        uptimeSeconds: Math.floor(process.uptime()),
        thompsonShadowEnabled: config.thompsonShadowEnabled,

        // Measured, tenant-scoped, from getMetaMemoryStats.
        hubCount: meta.hubCount,
        coldStorageCount: meta.coldStorageCount,
        frozenCount: meta.frozenCount,

        // Still placeholders, and named as such in stubbedCounters below.
        //
        // inhibitionEdgeCount is deliberately NOT wired to meta.inhibitoryCount
        // even though the names invite it: inhibitoryCount counts inhibitory
        // MEMORIES and this field counts rows in inhibition_edges. Wiring one
        // to the other would replace a placeholder nobody trusts with a wrong
        // number that looks measured, which is the worse of the two.
        spokeCount: 0,
        crossDomainLinkCount: 0,
        inhibitionEdgeCount: 0,
        procedureCount: 0,
        archivedCount: meta.archivedCount,
        decayPaused: false,
        lastSelfPlayScore: null,
        lastSelfPlayDate: null,
        memoryHealthGrade: null,
        stubbedCounters: [...STUBBED_STAT_COUNTERS],
      };
    },

    async exportBrain(userId: string): Promise<AsyncIterable<MemoryRecord>> {
      await repo.appendAuditLog(
        {
          memoryId: null,
          action: AuditAction.EXPORT,
          details: null,
        },
        userId,
      );

      return repo.exportAll(userId);
    },

    async deleteUser(userId: string) {
      // Account-deletion cascade. The route layer enforces 403 for 'system';
      // this is a defense-in-depth check.
      if (userId === 'system') {
        throw new ValidationError('Cannot delete system user');
      }
      const counts = await repo.deleteUserCascade(userId);

      // F-007: the cascade above covers the memory store. Two more places hold
      // this tenant's content and it never reached either. docs/erasure-reach.md
      // is the full map, including what still cannot be reached and why.
      //
      // The telemetry database is a separate file the cascade never opens, and
      // it holds the claim text of everything retrieved for them
      // (candidates_json), request bodies (bodies.body_json), and, where
      // diagnostics capture was armed or the row predates PROD-02 and has not
      // been swept yet, the user's questions verbatim (retrievals.query).
      const telemetry = (await getStorage()?.deleteUserTelemetry(userId)) ?? [];

      // The audit snapshots on disk hold every user's audit rows, sealed under
      // the store key since B6 (plaintext before it, until the migration has
      // run), written by the engine timer and by the hourly cron, each to its
      // own target. They are removed rather than edited, because a snapshot is
      // signed over its whole body and editing one tenant out breaks the
      // signature it exists to carry. The targets come from the resolver both
      // writers use, so a file either writer produced is a file this examines.
      const snapshotTargets = erasureSnapshotTargets(config);
      const snapshots =
        snapshotTargets.keys.length > 0
          ? purgeSnapshotsForUser(snapshotTargets.dirs, userId, snapshotTargets.keys)
          : { removed: [], unverified: [], examined: 0 };

      // Named rather than swallowed. A snapshot whose signature does not verify
      // is left in place, so the erasure is incomplete and the operator has to
      // know which file is holding it up.
      if (snapshots.unverified.length > 0) {
        log.error(
          { userId, unverified: snapshots.unverified },
          'erasure left audit snapshots in place: signature did not verify, so they were not removed',
        );
      }

      const residualTelemetry = getStorage()?.countUserTelemetry(userId) ?? 0;
      if (residualTelemetry > 0) {
        log.error({ userId, residualTelemetry }, 'erasure left telemetry rows behind for this tenant');
      }

      // S291 / F-007: a restore replaces the data directory wholesale, so a
      // bundle written before this moment carries the tenant's memories back
      // over the erasure. Record it in the ledger the restore reads, the way
      // the vault already does for a deleted secret. Written AFTER the cascade
      // commits, because an erasure that rolled back is not one to carry
      // across. The entry is sha256(salt || userId), never the id: a readable
      // list of everyone who asked to be forgotten is its own record about
      // them.
      const erasure: { recorded: boolean; erasedAt: string | null } = { recorded: false, erasedAt: null };
      const erasureDir = erasureDataDir(config.dbPath);
      try {
        // An in-memory store has no data directory and cannot be in a bundle,
        // so there is no restore for a ledger to survive and nowhere to put
        // one. Writing it to the process's working directory instead is how
        // three of these turned up in the repository root.
        if (erasureDir !== null) {
          const entry = recordErasure(erasureDir, userId);
          erasure.recorded = true;
          erasure.erasedAt = entry.erasedAt;
        }
      } catch (err) {
        // Loud rather than fatal. The rows are already gone, which is what the
        // caller asked for; what is lost is the ability to re-apply this
        // erasure after a restore, and the operator has to be told that rather
        // than reading a clean result.
        log.error(
          { userId, err },
          'erasure was not recorded in the ledger: a restore from an older bundle would bring this tenant back',
        );
      }

      log.info({ userId, ...counts, telemetry, snapshots, erasure }, 'User cascade-deleted');
      return { ...counts, telemetry, snapshots, erasure };
    },

    async shutdown(): Promise<void> {
      log.info('Dispatch shutdown initiated');
      // W4 Track D: stop the periodic warming timer (no leaked handle).
      if (warmingTimer) {
        clearInterval(warmingTimer);
        warmingTimer = null;
      }
      await flushShadowLog(config.backupPath);
      log.info('Dispatch shutdown complete');
    },

    // --- Novel features ---

    async freezeMemory(id: string, userId: string): Promise<void> {
      const memory = await repo.getById(id, userId);
      if (!memory) throw new MemoryNotFoundError(id);
      await repo.freezeMemory(id, userId);
      await repo.appendAuditLog({ memoryId: id, action: AuditAction.FROZEN, details: null }, userId);
      log.info(`Memory frozen: ${id}`);
    },

    async unfreezeMemory(id: string, userId: string): Promise<void> {
      const memory = await repo.getById(id, userId);
      if (!memory) throw new MemoryNotFoundError(id);
      await repo.unfreezeMemory(id, userId);
      await repo.appendAuditLog({ memoryId: id, action: AuditAction.UNFROZEN, details: null }, userId);
      log.info(`Memory unfrozen: ${id}`);
    },

    async getGlobalPause(): Promise<boolean> {
      const val = await repo.getMetadata('global_pause');
      return val === 'true';
    },

    async setGlobalPause(paused: boolean): Promise<void> {
      await repo.setMetadata('global_pause', String(paused));
      log.info(`Global pause ${paused ? 'enabled' : 'disabled'}`);
    },

    async getVersionHistory(memoryId: string, userId: string) {
      return repo.getVersionHistory(memoryId, userId);
    },

    async getMemoryTags(memoryId: string, userId: string) {
      return repo.getMemoryTags(memoryId, userId);
    },

    async setMemoryTags(memoryId: string, tags: string[], userId: string) {
      await repo.setMemoryTags(memoryId, tags, userId);
    },

    async searchByTag(tag: string, limit: number | undefined, userId: string) {
      // The limit default moved out of the signature so the principal could
      // become required after it. Same value, same behaviour, stated here.
      return repo.searchByTag(tag, limit ?? 15, userId);
    },

    async getHubs(limit: number | undefined, userId: string) {
      return repo.getHubs(limit ?? 20, userId);
    },

    async getHubMembers(hubId: string, limit: number | undefined, userId: string) {
      return repo.getHubMembers(hubId, limit ?? 20, userId);
    },

    async getColdStorage(limit: number | undefined, userId: string) {
      return repo.getColdStorageMemories(limit ?? 50, userId);
    },

    async resurrectMemory(id: string, userId: string) {
      const memory = await repo.getById(id, userId);
      if (!memory) throw new MemoryNotFoundError(id);
      // T-909: resurrect undoes automatic forgetting. An owner archive is a
      // different state with its own inverse, and undoing it here would turn a
      // deliberate act into a side effect of a generic call.
      if (memory.storageTier === StorageTier.ARCHIVE || memory.interferenceStatus === InterferenceStatus.ARCHIVED) {
        throw new ValidationError('This memory is owner-archived. Use unarchive to restore it.');
      }
      // The statement moves only a cold row. A row that was not cold changed
      // nothing, so it is not audited as resurrected and the caller is told.
      // The audit row is written by the same transaction as the state change.
      if (!(await repo.resurrectFromColdStorage(id, userId))) return { resurrected: false };
      log.info(`Memory resurrected: ${id}`);
      return { resurrected: true };
    },

    async archiveMemory(id: string, reason: string | undefined, userId: string) {
      checkedReason(reason);
      const memory = await repo.getById(id, userId);
      if (!memory) throw new MemoryNotFoundError(id);
      if (memory.storageTier === StorageTier.ARCHIVE || memory.interferenceStatus === InterferenceStatus.ARCHIVED) {
        throw new ValidationError('This memory is already archived.');
      }
      if (memory.interferenceStatus === InterferenceStatus.COLD) {
        throw new ValidationError('This memory is in automatic cold storage. Resurrect it first, then archive it.');
      }
      // The statement carries the state it moves from, so a concurrent change
      // between the read above and this write leaves the row alone and says so.
      // The audit row is written by the same transaction as the state change.
      if (!(await repo.archiveByOwner(id, userId, reason ?? null))) {
        throw new ValidationError('This memory could not be archived: its state changed. Read it and retry.');
      }
      log.info(`Memory archived: ${id}`);
    },

    async unarchiveMemory(id: string, reason: string | undefined, userId: string) {
      checkedReason(reason);
      const memory = await repo.getById(id, userId);
      if (!memory) throw new MemoryNotFoundError(id);
      if (memory.storageTier !== StorageTier.ARCHIVE || memory.interferenceStatus !== InterferenceStatus.ARCHIVED) {
        throw new ValidationError('This memory is not archived.');
      }
      if (!(await repo.unarchiveByOwner(id, userId, reason ?? null))) {
        throw new ValidationError('This memory could not be unarchived: its state changed. Read it and retry.');
      }
      // T-909: the repository restores the row to every episode that still holds it
      // (an episode whose members were all archived is kept dormant for this). A
      // row can hold no membership when an ingest regenerated its subject's
      // episodes while it was archived. Then, if the subject has no episode at all,
      // rebuild them over its eligible facts, the same build an ingest runs; it
      // self-gates on EPISODES_ENABLED. If any episode of the subject exists, the
      // build is skipped, because it deletes every episode of the subject first and
      // forms none below three facts (Codex P2 at b7ad4e6); the row then rejoins at
      // the subject's next ingest, like any fact. The unarchive is committed, so a
      // failure here is logged.
      try {
        if (!(await repo.hasEpisodesForSubject(memory.subject, userId))) {
          await repo.buildEpisodesForSubjects(
            [memory.subject],
            process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || undefined,
            userId,
          );
        }
      } catch (err) {
        if (err instanceof UnqualifiedMemorySqlError && isBenchMode()) throw err;
        log.error({ err }, 'Episode build (on-unarchive) failed');
      }
      log.info(`Memory unarchived: ${id}`);
    },

    async getMetaMemoryStats(userId: string) {
      return repo.getMetaMemoryStats(userId);
    },

    async runSelfPlay() {
      return executeSelfPlay(repo, config);
    },

    async getLatestSelfPlayRun() {
      return repo.getLatestSelfPlayRun();
    },

    async runInterferenceBatch() {
      return executeInterferenceBatch(repo);
    },

    async getHubCandidates() {
      return identifyHubCandidates(repo);
    },

    async promoteToHub(memoryId: string, hubType = 'principle') {
      return executePromoteToHub(repo, memoryId, hubType);
    },

    async correctMemory(id: string, newClaim: string, reason: string, userId: string) {
      checkedReason(reason);
      const skipValidation = isTestMode() && process.env.NODE_ENV !== 'production';

      // Codex review of #382 (P2): a REST or MCP correction reaches here with no
      // length cap, and one injection pattern is superlinear, so an oversized
      // claim held the process for seconds before any check refused it. An add
      // never meets this, because its schema caps the claim before the scan.
      // Outside bench mode the same cap (AddMemoryInputSchema's claim) refuses
      // an oversized correction before the scan. Only the length is judged
      // here, so a missing id sent a short text is still a 404.
      const maxClaim = AddMemoryInputSchema.shape.claim.maxLength;
      if (!skipValidation && maxClaim !== null && newClaim.length > maxClaim) {
        throw new ValidationError(`Correction refused: Claim too long (max ${maxClaim} chars)`, 'newClaim');
      }

      // T-604: a correction replaces the claim in place, so it meets what an
      // add's claim meets. This tier always runs, bench mode included, and
      // before the store is read.
      const injection = detectInjection(newClaim);
      if (!injection.valid) {
        throw new ValidationError(`Correction refused: ${injection.reason}`, 'newClaim');
      }

      const memory = await repo.getById(id, userId);
      if (!memory) throw new MemoryNotFoundError(id);

      // T-604: the add path skips the remaining validators in bench mode, so a
      // correction skips them under the same condition. Outside it this tier
      // is what refuses a pattern split by zero-width characters, which the
      // injection check above does not normalize. No subject is passed because
      // a correction keeps the subject. It sits after the not-found check so a
      // missing id stays a 404 whatever text it was sent.
      if (!skipValidation) {
        const validation = validateMemoryInput(newClaim);
        if (!validation.valid) {
          throw new ValidationError(`Correction refused: ${validation.reason}`, 'newClaim');
        }
      }

      // S86: refresh the vector alongside the text. Fail-open preserves the
      // correction when embedding generation is unavailable.
      let embedding: number[] | undefined;
      try {
        embedding = await encode(newClaim);
      } catch (err) {
        log.warn({ err, memoryId: id }, 'correction re-embed failed; vector left stale');
      }
      if (embedding && embedding.length === 0) embedding = undefined;

      await repo.amend(id, userId, newClaim, reason, embedding);

      log.info({ memoryId: id }, 'Memory corrected through audited write envelope');
    },

    async runAutopsy(query: string, expected: string, predicted: string, searchTerms: string[], userId: string) {
      return executeAutopsy(repo, query, expected, predicted, searchTerms, userId);
    },

    // --- STONE methods ---

    async stoneSearchTurns(query: string, limit: number | undefined, userId: string) {
      if (!stone) throw new Error('STONE is not enabled. Set STONE_ENABLED=true.');
      if (!userId) throw new ValidationError('STONE tenant principal required');
      return stone.searchMessages(query, limit ?? 20, userId);
    },

    async stoneGetConversation(conversationId: string, userId: string) {
      if (!stone) throw new Error('STONE is not enabled. Set STONE_ENABLED=true.');
      if (!userId) throw new ValidationError('STONE tenant principal required');
      return {
        conversation: stone.getConversation(conversationId, userId),
        messages: stone.getMessages(conversationId, userId),
      };
    },

    async stoneListConversations(limit: number | undefined, userId: string) {
      if (!stone) throw new Error('STONE is not enabled. Set STONE_ENABLED=true.');
      if (!userId) throw new ValidationError('STONE tenant principal required');
      const convs = stone.listConversations(limit ?? 50, userId);
      return convs.map((c) => ({
        ...c,
        messageCount: stone.getMessageCount(c.id, userId),
        totalTokens: stone.getTotalTokens(c.id, userId),
      }));
    },

    async stoneGetNeighbors(
      conversationId: string,
      sequenceNumber: number,
      window: number | undefined,
      userId: string,
    ) {
      if (!stone) throw new Error('STONE is not enabled. Set STONE_ENABLED=true.');
      if (!userId) throw new ValidationError('STONE tenant principal required');
      return stone.getNeighborMessages(conversationId, sequenceNumber, window ?? 2, window ?? 2, userId);
    },

    // --- Temporal methods ---

    // F29: every temporal read takes the principal. The limit defaults moved
    // out of the signatures so the principal could be required after them.
    async temporalSearch(query: string, limit: number | undefined, userId: string) {
      if (!temporal) throw new Error('Temporal store not enabled. Set TEMPORAL_ENABLED=true.');
      if (!userId) throw new ValidationError('Temporal tenant principal required');
      return temporal.searchEvents(query, limit ?? 20, userId);
    },

    async temporalRange(startDatetime: string, endDatetime: string, limit: number | undefined, userId: string) {
      if (!temporal) throw new Error('Temporal store not enabled. Set TEMPORAL_ENABLED=true.');
      if (!userId) throw new ValidationError('Temporal tenant principal required');
      return temporal.getEventsInRange(startDatetime, endDatetime, limit ?? 50, userId);
    },

    async temporalBySubject(subject: string, limit: number | undefined, userId: string) {
      if (!temporal) throw new Error('Temporal store not enabled. Set TEMPORAL_ENABLED=true.');
      if (!userId) throw new ValidationError('Temporal tenant principal required');
      return temporal.getEventsBySubject(subject, limit ?? 20, userId);
    },

    async temporalTimeline(limit: number | undefined, userId: string) {
      if (!temporal) throw new Error('Temporal store not enabled. Set TEMPORAL_ENABLED=true.');
      if (!userId) throw new ValidationError('Temporal tenant principal required');
      return temporal.getTimeline(limit ?? 100, userId);
    },

    async temporalAddEvents(events: TemporalEvent[], userId: string) {
      if (!temporal) throw new Error('Temporal store not enabled. Set TEMPORAL_ENABLED=true.');
      if (!userId) throw new ValidationError('Temporal tenant principal required');

      // The anchor IS the tenant scope here, so it is checked before the write
      // rather than hoped for afterwards. `getById` is tenant-scoped, so a
      // source memory belonging to somebody else reads as absent, which is the
      // same refusal and the right one.
      for (const event of events) {
        if (!event.sourceMemoryId) {
          throw new ValidationError(
            'Temporal event requires sourceMemoryId. The table carries no user_id, so an event with ' +
              'no source memory cannot be reached by an account erasure and would outlive it ' +
              '(docs/erasure-reach.md).',
          );
        }
        const source = await repo.getById(event.sourceMemoryId, userId);
        if (!source) {
          throw new ValidationError(
            `Temporal event sourceMemoryId ${event.sourceMemoryId} does not resolve to a memory this ` +
              `principal owns. An event anchored to somebody else's memory is erased with THEIR account ` +
              `and not with yours.`,
          );
        }
        // F29: the anchor has to be approved. An event anchored to a
        // quarantined or rejected memory was written and then injected as a
        // dated fact, so the temporal store was a way around review.
        if (!isTrustedMemoryReadEligible(source)) {
          throw new ValidationError(
            `Temporal event sourceMemoryId ${event.sourceMemoryId} is not an approved memory. An event is ` +
              `served on the strength of its source memory, so the source has to be approved first.`,
          );
        }
      }

      return temporal.addEvents(events, userId);
    },

    async temporalEventCount(userId: string) {
      if (!temporal) throw new Error('Temporal store not enabled. Set TEMPORAL_ENABLED=true.');
      if (!userId) throw new ValidationError('Temporal tenant principal required');
      return temporal.getEventCount(userId);
    },
  };

  // The operator's stand-down. global_pause was stored and read back and
  // nothing else read it, so setting it stopped nothing. Every operation that
  // changes what a brain holds is wrapped here, once, over the finished
  // dispatch, so no transport and no later caller can reach a write that skips
  // it, and the bodies of the operations are untouched. The pause is read from
  // the store on each call, so it holds across processes and a clear takes
  // effect at once; a failed read refuses the write (it fails closed). Reads,
  // and the pause's own getter and setter, are not in the list.
  // The reads, wrapped once for the same reason. Under the pause a read runs in a
  // read-only scope: the answer is the one it gives unpaused, and the side
  // effects it would carry (access counters, recency, audit rows, stale-accept
  // recovery) are skipped. A failed pause read is treated as paused, which only
  // skips bookkeeping. The pause's own getter and setter, and the store closer,
  // are left as they are.
  const writes = new Set<string>(PAUSE_REFUSES);
  const readScopeExempt = new Set<string>(['getGlobalPause', 'setGlobalPause', 'sh' + 'utdown']);
  for (const name of Object.keys(dispatch) as (keyof CoreDispatch)[]) {
    if (writes.has(name) || readScopeExempt.has(name) || typeof dispatch[name] !== 'function') continue;
    const original = dispatch[name] as (...args: unknown[]) => Promise<unknown>;
    (dispatch as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      const paused = await dispatch.getGlobalPause().catch(() => true);
      if (!paused) return original.apply(dispatch, args);
      return readOnlyScope.run({ readOnly: true }, () => original.apply(dispatch, args));
    };
  }

  for (const name of PAUSE_REFUSES) {
    const original = dispatch[name] as (...args: unknown[]) => Promise<unknown>;
    (dispatch as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      if (await dispatch.getGlobalPause()) throw new GlobalPauseActiveError(name);
      return original.apply(dispatch, args);
    };
  }

  // W4 Track D: start the periodic warming cycle when both gates are open and
  // the trigger includes periodic. Returns null (no timer) otherwise, e.g. the
  // default on-ingest-only mode. The handle is unref'd and cleared on shutdown.
  warmingTimer = startPeriodicWarming(warmingDeps, loadWarmingConfig());

  return dispatch;
}
