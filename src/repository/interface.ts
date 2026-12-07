import type {
  MemoryRecord,
  ScoredCandidate,
  RepositoryStats,
  MemoryHub,
  HubLink,
  MemoryVersion,
  MemoryConstraint,
  SelfPlayRun,
  SelfPlayResult,
  MetaMemoryStats,
} from '../schema/memory.js';
import type { AuditEntry, NewAuditEntry } from '../schema/audit.js';
import type { AssertionTriple } from '../plan/types.js';
import { SYSTEM_USER_ID } from '../schema/memory.js';

/**
 * The migration seam. This is the ONLY interface that touches storage.
 * SQLite impl today. pgvector impl when trigger conditions are met.
 * See V2_ROADMAP.md: pgvector migration.
 *
 * Rules:
 * - No LLM calls inside any method.
 * - No embedding computation inside any method (caller provides embeddings).
 * - All methods are async (even if SQLite impl is sync) to support future pgvector.
 * - Errors throw typed DemiurgeError subclasses.
 */
/**
 * Packet 0 user-scoped requests:
 *
 * Methods touching memory data accept a `userId` partition key. The repository
 * filters every relevant SQL with `AND user_id = @userId` at the WHERE level,
 * so the caller cannot read or mutate another user's rows even if they hold
 * a valid memory id.
 *
 * `userId` is REQUIRED on every method that takes one. It was optional on
 * twenty-nine of them until S291, and the SQLite implementation resolved an
 * omitted one to `'system'`, so a caller could read or write across the
 * partition boundary and type-check cleanly. Three separate defects came in
 * through that door: see the `getActiveInhibitions` note below, plus
 * `src/retrieval/entity-split.ts` and `src/retrieval/entity-expansion.ts`,
 * which each record the same bug being fixed by adding the argument that was
 * missing. A caller with no tenant to carry names `SYSTEM_SCOPE` above.
 *
 * `'system'` is still the partition benchmarks, MCP and pre-Packet-0 rows
 * live on. It is no longer what happens when you say nothing.
 *
 * Methods that do NOT take userId (hubs, novel features, R11 episodes, etc.)
 * are not exposed via the user-scoped HTTP routes in Packet 0; they remain
 * on the system partition until those routes are user-scoped in a later
 * packet. See PR description for the deferred list.
 */
/**
 * The principal for a read or write that is deliberately not tenant scoped.
 *
 * Every `userId` on this interface is required, so a sweep or a bench fixture
 * that legitimately operates on the system partition has to name it. The name
 * is the point: `SYSTEM_SCOPE` at a call site is greppable and countable where
 * `'system'` is not, so a reviewer can ask how many there are and get a number.
 *
 * It is not a way back to the default this replaced. Passing it is a claim that
 * the call has no tenant to carry, and the comment beside each use says what
 * makes that true. A comment that only restates the code is not an answer.
 *
 * Same value as SYSTEM_USER_ID, which names the system tenant itself. Two names
 * because they are two claims: one says which partition, the other says no
 * partition was asked for.
 */
export const SYSTEM_SCOPE = SYSTEM_USER_ID;

/** F29: what approveMemory did, for the caller's log and the STONE claim log. */
export interface ApproveMemoryResult {
  /** The trust class the row held before approval. */
  priorTrustClass: string;
  /** Ids whose invalid_at this approval set. */
  supersededIds: string[];
  claim: string;
  provenance: string;
}

/** F29: one row of memory_proposals. */
export interface MemoryProposal {
  id: string;
  userId: string;
  claim: string;
  subject: string;
  claimHash: string;
  writer: string;
  status: 'pending' | 'accepted' | 'declined';
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionReason: string | null;
  memoryId: string | null;
  /** D399-3: the exact text an accept approved when it was edited; null when the proposal's own text was approved. */
  editedClaim?: string | null;
  /** PR 399 (Opus check M3): the credential tag that wrote `editedClaim`; null when the text was not edited. */
  editedBy?: string | null;
}

/** 'linked', 'erased' (the memory was already deleted, so the proposal was deleted with it), or 'conflict'. */
export type ProposalLinkResult = 'linked' | 'erased' | 'conflict';

export interface IMemoryRepository {
  // --- Lifecycle ---
  initialize(): Promise<void>;
  close(): Promise<void>;

  // --- STONE access ---
  getStoneStore?(): any;

  // --- Write ---
  /**
   * S3: better-sqlite3 transactions are synchronous. The previous version
   * accepted an `async` function and ran `BEGIN ... await fn() ... COMMIT`,
   * which held the write lock across the await, every concurrent writer
   * queued behind it. The contract now requires a synchronous function; if
   * you need async I/O, do it BEFORE entering the transaction.
   */
  runInTransaction<T>(fn: () => T): T;
  insert(record: MemoryRecord): Promise<string>;

  /**
   * S5: atomic insert + bi-temporal supersession + audit-log append in
   * one synchronous SQLite transaction. Use this from the write pipeline
   * instead of the three-call sequence (insert, raw supersede UPDATE,
   * appendAuditLog), those run in separate transactions, so a crash
   * between them leaves the DB in an inconsistent state (memory exists
   * with no audit entry, or superseded facts still marked valid).
   *
   * Returns the audit entry that was written so the caller can log it.
   *
   * B4: with `idempotencyKey`, this is the one envelope that writes and audits
   * together under one key. Two calls carrying the same key for the same
   * tenant produce one record and one audit row; the second runs no body,
   * advances no chain head, and reports `replayed: true` with the first call's
   * memory id.
   */
  insertWithAudit(
    record: MemoryRecord,
    audit: NewAuditEntry,
    userId: string,
    options?: {
      supersedeIds?: string[];
      supersedeAt?: string;
      /**
       * Packet H tier 1c: also persist the supersession RELATION, not just the
       * invalidation. Writes memories.supersedes, one memory_supersedes edge
       * per superseded id, and one AuditAction.SUPERSEDED entry per edge, all
       * inside the same transaction as the invalid_at updates. Off means the
       * pre-Packet-H behaviour exactly: the losers are invalidated and nothing
       * records what replaced them.
       */
      persistSupersedes?: boolean;
      /**
       * B4: caller-supplied idempotency key, scoped to this tenant. The ledger
       * lookup, the mutation, the audit append and the ledger write all run in
       * the one transaction, so a retry that lost a race finds the winner's
       * row rather than writing a second record.
       */
      idempotencyKey?: string;
      /**
       * F29: the rows this write would supersede once it is approved. Recorded
       * in pending_supersessions in the same transaction and NOT applied. Set
       * instead of supersedeIds when the write's final action is not confirmed
       * or stored. supersedeAt is required with it.
       */
      pendingSupersedeIds?: string[];
      /** F29: which clock supersedeAt came from, kept beside the pending rows. */
      supersedeAtSource?: string;
      /**
       * Codex 4588899117: the proposal this write is the accept of. The link
       * (memory_proposals.memory_id) is written in the same transaction as the
       * memory, so a process that dies after the write cannot leave an accepted
       * proposal that no memory delete reaches.
       */
      linkProposal?: {
        id: string;
        decidedBy: string;
        decidedAt: string;
        editedClaim?: string | null;
        editedBy?: string | null;
      };
    },
  ): Promise<{ memoryId: string; audit: AuditEntry; replayed: boolean }>;
  /**
   * F29: `guard.expectTrustClass` makes the UPDATE conditional on the trust
   * class the caller read, and the call throws when the row moved in between.
   * A patch that rejects the row also drops its pending supersessions, in the
   * same transaction.
   */
  update(id: string, patch: MemoryRecordPatch, userId: string, guard?: { expectTrustClass?: string }): Promise<void>;
  /**
   * F29: approve a row and apply what its approval was waiting to do, in one
   * transaction with the audit entry. The row is read inside the transaction,
   * the transition is checked there, and the UPDATE carries the trust class it
   * read. Each pending supersession sets invalid_at only on a row of this user
   * that is still current and not deleted; with `persistSupersedes` the edge
   * rows and one SUPERSEDED audit entry per edge are written too.
   */
  approveMemory(
    id: string,
    userId: string,
    details: string | null,
    options?: {
      persistSupersedes?: boolean;
      /** Refuse unless the row is quarantined: the reviewer role decides pending rows only. */
      requireQuarantined?: boolean;
    },
  ): Promise<ApproveMemoryResult>;

  // --- F29: proposals (what an agent credential writes) ---
  /**
   * Append a pending proposal. A pending or declined proposal with the same
   * subject and claim hash returns its id and writes nothing, so the same text
   * cannot be queued again after a reviewer declined it. Past `cap` pending
   * rows for this user the call returns `full` and writes nothing.
   */
  insertProposal(
    proposal: {
      id: string;
      userId: string;
      claim: string;
      subject: string;
      claimHash: string;
      writer: string;
      createdAt: string;
    },
    cap: number,
  ): Promise<{ id: string; outcome: 'created' | 'existing' | 'full' }>;
  /**
   * `readOnly` (PR 399, Codex P2 on fa6b2d4): answer without the stale-accept recovery write. A stale accept is listed
   * as the pending proposal the recovery would have made of it, so the answer is the same and nothing is stored.
   */
  listProposals(limit: number, userId: string, options?: { readOnly?: boolean }): Promise<MemoryProposal[]>;
  /**
   * Move a proposal out of pending, only if it is still pending and its hash
   * is `claimHash`. One guarded UPDATE. Null when nothing moved. An accept may
   * also land on a row that is accepted with no memory (an accept the process
   * died inside); a decline may not.
   *
   * D399-3: `editedClaim` is the text an accept approves, stored in the same
   * UPDATE as the decision. A repeat of an accept on an accepted row with no
   * memory finds the stored text and moves nothing when it names other text.
   */
  decideProposal(
    id: string,
    userId: string,
    claimHash: string,
    decision: {
      status: 'accepted' | 'declined';
      decidedBy: string;
      reason: string | null;
      decidedAt: string;
      editedClaim?: string | null;
      /**
       * PR 399 (Opus check M3, M5): the caller's own tag, for every role. A repeat of an accept on a row that carries
       * an edit moves only for the recorded editor, or for a caller who names that exact edited text. A row with an
       * edit and no recorded editor moves for nobody who does not name the text. So nobody approves text they have not
       * seen, and a retry never takes over somebody else's edit.
       */
      editorGuard?: string | null;
      /**
       * D399-2: who is making this attempt. A pending row takes the token. A
       * repeat on an accepted row with no memory only takes it over once the
       * stored attempt is older than the lease, so an accept still writing is
       * never displaced by a retry. Without a token the row behaves as before.
       */
      attemptToken?: string;
    },
  ): Promise<MemoryProposal | null>;
  /**
   * Back to pending, only from accepted with no memory written. With
   * `attemptToken`, only when the stored token is that attempt's own (D399-2):
   * a retry that does not hold the attempt cannot reopen what another accept
   * is still writing.
   */
  reopenProposal(id: string, userId: string, attemptToken?: string): Promise<boolean>;
  /**
   * PR 399 round 3: the proposal row under that hash, whatever its status, or null. Read-only; the claim is empty once
   * a proposal is declined.
   */
  getProposalByHash(id: string, userId: string, claimHash: string): Promise<MemoryProposal | null>;
  /**
   * PR 399 round 3/4: close a proposal whose write was refused for a reason that read the store. Declined, text gone,
   * `reasonClass` recorded as the decision reason.
   * Only from accepted with no memory written, and only for the attempt that holds the row. Returns whether it closed.
   */
  closeProposalRefused(id: string, userId: string, attemptToken: string, reasonClass: string): Promise<boolean>;
  /** PR 399 (Opus check M3): the credential tag that edited the proposal this memory came from, or null. */
  getProposalEditorForMemory(memoryId: string, userId: string): Promise<string | null>;
  /** PR 399 (L13): the proposal row carries an edit and no known editor; a reviewer role fails closed on it. */
  proposalEditorUnknownForMemory(memoryId: string, userId: string): Promise<boolean>;
  /**
   * PR 399 (Opus check L9): the memory a proposal became was rejected, so the proposal is closed the way a decline
   * closes one: declined, with its text and its edited text gone. Returns whether a proposal was closed.
   */
  declineProposalForMemory(memoryId: string, userId: string): Promise<boolean>;
  setProposalMemory(
    id: string,
    userId: string,
    memoryId: string,
    decision: { decidedBy: string; decidedAt: string; editedClaim?: string | null; editedBy?: string | null },
  ): Promise<ProposalLinkResult>;
  /**
   * Nothing in src calls this. The SQLite store purges a soft-deleted row at
   * the next open, because a soft delete leaves the claim in every table.
   */
  softDelete(id: string, reason: string, userId: string): Promise<void>;

  // --- Wedge 1.5 Phase 4: AMB S1 (hard-delete cascade) ---
  /**
   * Purges the memory's derived rows, vectors, FTS entries and matching STONE
   * copies, appends one DELETED audit entry carrying `reason`, and records an
   * id-only tombstone; a write of a tombstoned id is refused. A failed
   * read-back throws and changes nothing. Zero counts mean the tenant does
   * not own the memory.
   */
  hardDelete(memoryId: string, userId: string, reason?: string): Promise<HardDeleteCounts>;

  // --- Wedge 1.5 Phase 4: AMB S3 (right-to-amendment) ---
  amend(
    memoryId: string,
    userId: string,
    newClaim: string,
    reason: string,
    newEmbedding?: number[],
  ): Promise<AmendResult>;

  // --- Read: candidate generation ---
  searchFTS(
    query: string,
    limit: number,
    userId: string,
    nowIso?: string,
    /** History scope: no invalid_at filter. For query types that ask what changed. */
    includeInvalidated?: boolean,
  ): Promise<ScoredCandidate[]>;
  searchVector(
    embedding: number[],
    limit: number,
    userId: string,
    nowIso?: string,
    includeInvalidated?: boolean,
  ): Promise<ScoredCandidate[]>;

  /**
   * S86: subject-scoped semantic dedup scan. Scores vector similarity only over
   * rows sharing canonicalSubject (idx_memories_user_canonical_subject), so the
   * per-write dedup cost is bounded by per-subject cardinality instead of the
   * global O(N) vector scan in searchVector. Implementations MUST score the same
   * way as searchVector (same metric/threshold convention) and MUST fall back to
   * a global findSimilar when canonicalSubject is empty.
   */
  findSimilarBySubject(
    embedding: number[],
    threshold: number,
    userId: string,
    canonicalSubject: string,
    nowIso?: string,
  ): Promise<ScoredCandidate[]>;

  /**
   * A3: binary-quantized first-pass vector search. Queries the
   * `memories_vec_bit` table (48-byte rows vs 1.5KB float32, ~32× smaller)
   * using Hamming distance. Returns the same `ScoredCandidate` shape as
   * `searchVector` so callers can swap in transparently.
   *
   * Optional, implementations that don't have a binary vector table can
   * omit this; callers must check before invoking. Today only the SQLite
   * repo implements it; the retrieval-vector flag-gate is the only call
   * site (see src/retrieval/vector.ts).
   */
  searchVectorBinary?(
    embedding: number[],
    limit: number,
    userId: string,
    nowIso?: string,
    includeInvalidated?: boolean,
  ): Promise<ScoredCandidate[]>;
  getById(id: string, userId: string): Promise<MemoryRecord | null>;
  /**
   * Hydrate records by id, scoped to a tenant. APPLIES NO TRUST PREDICATE, on
   * purpose: the write pipeline hydrates conflict rows through here and a
   * quarantined conflict is still a conflict. A caller on a READ surface must
   * filter its own id set with trustedMemoryReadPredicate first. Persona boost
   * did not, and left a hole open past the F-020 fix.
   */
  getByIds(ids: string[], userId: string): Promise<MemoryRecord[]>;
  getConflicts(id: string, userId: string): Promise<MemoryRecord[]>;

  /**
   * Sanity-probe helper: return ANY one memory row owned by `userId`,
   * or null when the partition is empty. Used by the S67 bench probe
   * in scripts/benchmark-*.ts to verify writes landed in the expected
   * user partition WITHOUT going through retrieval (which is subject
   * to rerank confidence floors, vector search availability, etc.).
   * The probe should answer "did the writes land in this partition?"
   * with a SQL lookup, not a full search pipeline.
   *
   * Implementation chooses the row by `rowid ASC LIMIT 1` so the
   * result is deterministic for a given seeded conversation. Callers
   * use `record.subject` or a slice of `record.claim` as a real query
   * the reranker's confidence floor will accept.
   */
  getOneByUser(userId: string): Promise<MemoryRecord | null>;

  // --- Read: dedup ---
  findBySourceHash(hash: string, userId: string): Promise<MemoryRecord | null>;
  // R29-WD-3: previously-superseded row ids carrying the same value (for
  // REASSERTED_PRIOR_VALUE auditing on re-assertion).
  findSupersededBySourceHash(hash: string, userId: string): Promise<string[]>;
  findSimilar(embedding: number[], threshold: number, userId: string, nowIso?: string): Promise<ScoredCandidate[]>;
  findByExternalRef(userId: string, externalRef: string): Promise<MemoryRecord | null>;

  // --- Review queue ---
  getPendingReview(limit: number, userId: string): Promise<MemoryRecord[]>;
  getSpotCheckBatch(limit: number, userId: string): Promise<MemoryRecord[]>;
  flagForSpotCheck(id: string): Promise<void>;

  // --- Metadata updates (fast path, no LLM) ---
  incrementAccessCount(id: string, userId: string): Promise<void>;
  /** S67: single-SQL batch form of incrementAccessCount. Used by the decay
   *  tracker's recordAccessBatch hot path (called after every retrieval).
   *  Scoped by user_id (Packet 0 invariant: cross-user mutation impossible). */
  incrementAccessCountBatch(ids: string[], userId: string): Promise<void>;
  updateLastAccessed(id: string, userId: string): Promise<void>;

  // --- Audit log ---
  appendAuditLog(entry: NewAuditEntry, userId: string): Promise<AuditEntry>;
  /**
   * B4: the audit row a previous write on this idempotency key produced, or
   * null when the key has not been used. Optional on the interface because a
   * store with no idempotency ledger can honestly answer nothing rather than
   * pretend to one.
   */
  findAuditIdForIdempotencyKey?(userId: string, idempotencyKey: string): Promise<string | null>;
  getAuditLog(memoryId: string): Promise<AuditEntry[]>;
  /**
   * S2: chain head is per-user. Returns the latest hash for the given user,
   * or null if that user has no audit entries yet. Default 'system' for
   * back-compat with callers that haven't been threaded through yet.
   */
  getLatestAuditHash(userId: string): Promise<string | null>;
  /** Wedge 1.5 Phase 4: full ordered audit chain for cron verification (admin/system). */
  getAllAuditEntries(): Promise<AuditEntry[]>;

  // --- Export / stats ---
  exportAll(userId: string): AsyncIterable<MemoryRecord>;
  getStats(userId: string): Promise<RepositoryStats>;
  getLastActivityTimestamp(userId: string): Promise<string | null>;

  // --- Bulk (for circuit breaker) ---
  countAll(userId: string): Promise<number>;

  // --- Account deletion (Packet 0: cascading per-user wipe) ---
  deleteUserCascade(userId: string): Promise<{
    memories: number;
    audit: number;
    episodes: number;
    statePacks: number;
    summaries: number;
  }>;

  // --- System metadata (key-value store for circuit breaker, etc.) ---
  setMetadata(key: string, value: string): Promise<void>;
  getMetadata(key: string): Promise<string | null>;

  // --- Tags ---
  getMemoryTags(memoryId: string, userId: string): Promise<string[]>;
  setMemoryTags(memoryId: string, tags: string[], userId: string): Promise<void>;
  /** Approved rows only (PH-02 Wall, F28). Served through MCP memory_search_tag. */
  searchByTag(tag: string, limit: number, userId: string): Promise<MemoryRecord[]>;
  /** Tags carried by at least one approved row, counted over approved rows only (PH-02 Wall, F28). */
  getAllTags(userId: string): Promise<{ tag: string; count: number }[]>;

  // --- Hubs (fractal hub-and-spoke) ---
  getHubs(limit: number, userId: string): Promise<MemoryHub[]>;
  getHubById(hubId: string): Promise<MemoryHub | null>;
  /** S67: batched fetch for hub-cascade hot path. Single round-trip for many hub ids. */
  getHubsByIds(hubIds: string[]): Promise<MemoryHub[]>;
  createHub(hub: MemoryHub): Promise<string>;
  linkToHub(memoryId: string, hubId: string): Promise<void>;
  unlinkFromHub(memoryId: string, hubId: string): Promise<void>;
  getHubLinks(memoryId: string): Promise<HubLink[]>;
  /** S67: batched fetch for hub-cascade hot path. Single round-trip for many memory ids. */
  getHubLinksForMany(memoryIds: string[]): Promise<HubLink[]>;
  getHubMembers(hubId: string, limit: number, userId: string): Promise<MemoryRecord[]>;
  incrementHubAccessCount(hubId: string): Promise<void>;

  // --- Memory versions ---
  createVersion(version: MemoryVersion): Promise<string>;
  getVersionHistory(memoryId: string, userId: string): Promise<MemoryVersion[]>;

  // --- Inhibitory memory ---
  /** S91 audit 1.3: tenant-scoped and bounded. Was neither. */
  /**
   * `subject` is `string | undefined` rather than optional so the required
   * principal can stay last. Same shape the triple readers below already use
   * for `limit`. Reordering instead would silently invert the arguments at any
   * call site the compiler cannot see, and tsconfig excludes `tests`.
   *
   * Approved rows only (PH-02 Wall, F28), with or without a subject. A row
   * returned here is applied by retrieval, so an unapproved one must not be.
   */
  getInhibitoryMemories(subject: string | undefined, userId: string): Promise<MemoryRecord[]>;
  getBySubject(subject: string, limit: number, userId: string): Promise<MemoryRecord[]>;
  /** AUDIT surface: every row for a subject including invalidated history. Never for injection. */
  getSubjectHistory(subject: string, limit: number, userId: string): Promise<MemoryRecord[]>;
  /**
   * S86 (F-D2-3): current, non-rejected memories matching a canonical subject
   * key, via the canonical_subject index. Used by the write-path supersession
   * scan instead of a capped FTS scan so it stays complete as the store grows.
   * Returns only rows with invalid_at IS NULL (or > nowIso when supplied).
   */
  findCurrentByCanonicalSubject(canonical: string, userId: string, nowIso?: string): Promise<MemoryRecord[]>;
  /** L3 continuity: current facts that superseded an earlier value, most recent first. */
  getRecentCorrections(limit: number, userId: string): Promise<MemoryRecord[]>;
  /** L3 continuity: the most recent episode (current focus), or null if none. */
  getRecentEpisode(userId: string): Promise<{ subject: string; title: string; summary: string } | null>;
  /**
   * S91 audit 1.3: takes the caller's tenant. This runs on every retrieval and
   * previously scanned every inhibitory row across ALL users with no limit,
   * while applyInhibition matches on subject alone: one tenant's inhibitory
   * memory could suppress another tenant's candidates, invisibly.
   *
   * PH-02 Wall (F28): approved rows only. A quarantined or rejected inhibitory
   * row suppressed approved facts the same invisible way until this was gated.
   */
  getActiveInhibitions(userId: string): Promise<MemoryRecord[]>;

  // --- Interference (cold storage) ---
  /** Approved rows only (PH-02 Wall, F28). Served through MCP memory_cold_storage. */
  getColdStorageMemories(limit: number, userId: string): Promise<MemoryRecord[]>;
  /**
   * The one unscoped WRITE to memories that had a live caller.
   * resurrectFromColdStorage beside it always carried the predicate, which is
   * what made the gap easy to miss: the pair reads as a symmetric pair.
   */
  moveToColdStorage(id: string, userId: string): Promise<void>;
  /**
   * True when a cold row was restored, false when nothing changed (not cold,
   * archived, or not this tenant's). The RESURRECTED audit row commits with the
   * state change; a call that changed nothing writes none.
   */
  resurrectFromColdStorage(id: string, userId: string): Promise<boolean>;
  /**
   * T-909: the owner archive. True when this call moved the row, false when it
   * did not (already archived, in automatic cold storage, not this tenant's).
   * Distinct from moveToColdStorage: the interference batch never selects or
   * restores an archived row, and resurrectFromColdStorage does not undo one.
   * The state change and its audit row (archived, unarchived) commit together
   * or not at all; a call that moved no row writes no audit row.
   */
  archiveByOwner(id: string, userId: string, reason?: string | null): Promise<boolean>;
  unarchiveByOwner(id: string, userId: string, reason?: string | null): Promise<boolean>;

  // --- Constraints ---
  getConstraints(activeOnly?: boolean): Promise<MemoryConstraint[]>;
  insertConstraint(constraint: MemoryConstraint): Promise<string>;
  deactivateConstraint(id: string): Promise<void>;

  // --- Causal/narrative chains ---
  getCausalChain(memoryId: string, direction: 'up' | 'down', maxDepth: number): Promise<MemoryRecord[]>;

  // --- Self-play ---
  insertSelfPlayRun(run: SelfPlayRun): Promise<string>;
  updateSelfPlayRun(runId: string, patch: Partial<SelfPlayRun>): Promise<void>;
  insertSelfPlayResult(result: SelfPlayResult): Promise<string>;
  getSelfPlayResults(runId: string): Promise<SelfPlayResult[]>;
  getLatestSelfPlayRun(): Promise<SelfPlayRun | null>;

  // --- Freeze / pause ---
  /** Approved rows only (PH-02 Wall, F28). */
  getFrozenMemories(limit: number, userId: string): Promise<MemoryRecord[]>;
  freezeMemory(id: string, userId: string): Promise<void>;
  unfreezeMemory(id: string, userId: string): Promise<void>;

  // --- Meta-memory (computed) ---
  /**
   * PH-02 Wall (F28): every TEXT field (topSubjects, stalestMemories,
   * mostAccessed) is drawn from approved rows only, because this feeds the
   * header injected before every context block and MCP memory_meta. So are the
   * total, inhibitory, frozen, cold and hub counts (D398-1). The operator stats
   * in dispatch getStats pass `wholeStore: true` to get those counts over
   * every row, unapproved included.
   */
  getMetaMemoryStats(userId: string, opts?: { wholeStore?: boolean }): Promise<MetaMemoryStats>;

  // --- Correction tracking ---
  incrementCorrectionCount(id: string, userId: string): Promise<void>;

  // --- R11: Facets ---
  populateFacets(record: MemoryRecord): Promise<void>;

  // --- R11: Episodes ---
  /**
   * F-006: every episode read takes the principal, and takes it REQUIRED.
   *
   * Three of these ran unscoped while getEpisodeFactClaims beside them was
   * correct, which is the shape that hid the defect: the test aimed at the
   * scoped method and the path around it went ungraded. An episode summary is
   * an LLM-written account of a tenant's conversation, so a foreign episode
   * hydrated with an empty claim list is still a leak, because the formatter
   * renders title and summary before it looks at the claims.
   *
   * Required rather than optional on purpose. An optional principal is the
   * cooperative user_id channel again, and every one of these has a caller that
   * holds a real one.
   */
  searchEpisodeVec(
    embedding: number[],
    limit: number,
    userId: string,
  ): Promise<Array<{ id: string; distance: number }>>;
  getEpisodeMemberFactIds(episodeId: string, userId: string): Promise<string[]>;
  getEpisodeById(
    episodeId: string,
    userId: string,
  ): Promise<{
    id: string;
    subject: string;
    title: string;
    summary: string;
    timeframe_start: string | null;
    timeframe_end: string | null;
    fact_count: number;
  } | null>;
  getEpisodeFactClaims(episodeId: string, userId: string, nowIso: string): Promise<string[]>;
  /**
   * The owner is written, not defaulted. episodes.user_id arrived as an ALTER
   * TABLE with NOT NULL DEFAULT 'system' and this method never named the
   * column, so every episode every tenant ever created was labelled system and
   * deleteUserCascade, which deletes WHERE user_id = ?, could never reach one.
   */
  insertEpisode(episode: {
    id: string;
    subject: string;
    title: string;
    summary: string;
    timeframe_start: string | null;
    timeframe_end: string | null;
    session_source: string | null;
    fact_count: number;
    userId: string;
  }): Promise<void>;
  insertEpisodeFact(episodeId: string, factId: string, ordinal: number): Promise<void>;
  insertEpisodeVec(id: string, embedding: number[]): Promise<void>;

  // --- R11: State Packs ---
  updateStatePack(record: MemoryRecord): Promise<void>;
  buildStatePackInjection(query: string, isCurrentState: boolean): Promise<string>;

  // --- R11: Summaries ---
  buildSummaryInjection(queryEmbedding: number[]): Promise<{ text: string; subjects: string[] }>;

  // --- R11: Bridge ---
  retrieveBridgeFacts(subjects: string[]): Promise<Array<{ id: string; record: any; score: number }>>;
  populateBridgeFact(factId: string, primarySubject: string, mentionedSubjectsJson: string): Promise<void>;
  backfillBridgeFacts(): Promise<number>;

  // --- R11: Benchmark post-seed hooks ---
  runPostSeedHooks(apiKey?: string): Promise<{ episodes: number; summaries: number; bridges: number }>;

  /**
   * S79 fix #2: rebuild episodes for the given subjects over all their current
   * facts. Called synchronously at the end of dispatch.ingest so prod and bench
   * build episodes on the same path. Idempotent: deletes each subject's existing
   * episodes before rebuilding. Self-gates on EPISODES_ENABLED. Returns the
   * number of episodes built.
   */
  buildEpisodesForSubjects(subjects: string[], apiKey: string | undefined, userId: string): Promise<number>;

  /** T-909: whether this tenant has any episode for the subject (used before a subject rebuild that would delete them). */
  hasEpisodesForSubject(subject: string, userId: string): Promise<boolean>;

  // --- Wedge 2 (S74): assertion_triples ---
  /**
   * Write a batch of triples for one assertion. Called immediately after
   * `insert(record)` from the write pipeline, atomically via runInTransaction
   * so memory + triples commit together. `assertion_id` on every row must
   * match `assertionId`; the implementation validates this defensively.
   */
  insertTriples(assertionId: string, rows: AssertionTriple[]): Promise<void>;
  /**
   * Every triple read takes the principal, and takes it REQUIRED.
   *
   * assertion_triples has no user_id of its own: ownership is the foreign key
   * assertion_id -> memories(id), so each of these joins memories to find it.
   * That join has a second effect. The B2 boundary matches `memories`, so
   * unscoped these statements never reached it and were never counted as debt.
   * Scoped, they are inside the boundary and qualified by it, which is the
   * order that makes the scoreboard mean something.
   *
   * The caller that was dropping it is executeLookup, which holds
   * OperatorContext.userId, the field whose own doc comment calls it the
   * partition for read scoping.
   */
  searchTriplesBySubject(
    subject: string,
    predicate: string | null,
    limit: number | undefined,
    userId: string,
  ): Promise<AssertionTriple[]>;
  /** Object lookup. `predicate=null` returns every match regardless of predicate. */
  searchTriplesByObject(
    object: string,
    predicate: string | null,
    limit: number | undefined,
    userId: string,
  ): Promise<AssertionTriple[]>;
  /** Predicate-only scan, the broadest of the four. Skips fallback rows (predicate IS NULL). */
  searchTriplesByPredicate(predicate: string, limit: number | undefined, userId: string): Promise<AssertionTriple[]>;
  /** Cluster lookup by anchor uuid. Returns every triple whose conflict_set_id matches. */
  searchTriplesByConflictSet(conflictSetId: string, userId: string): Promise<AssertionTriple[]>;
  /** Used by the backfill script to skip rows that already have triples. */
  hasTriplesForAssertion(assertionId: string, userId: string): Promise<boolean>;
}

/**
 * Wedge 1.5 Phase 4 (AMB S1): per-table row counts purged by a hardDelete call.
 * Used by the AMB hard-delete-cascade harness scorecard.
 */
export interface HardDeleteCounts {
  memory: number;
  embedding: number;
  fts: number;
  tags: number;
  versions: number;
  hubLinks: number;
  episodes: number;
}

/**
 * Wedge 1.5 Phase 4 (AMB S3): result of an amend call. fromVersion is the
 * version_number of the row before the amendment; toVersion is after.
 */
export interface AmendResult {
  memoryId: string;
  fromVersion: number;
  toVersion: number;
  reason: string;
}

/**
 * Subset of MemoryRecord fields that can be patched.
 * Excludes: id, createdAt, sourceHash (immutable after creation).
 */
export interface MemoryRecordPatch {
  claim?: string;
  subject?: string;
  scope?: string;
  validFrom?: string | null;
  validTo?: string | null;
  provenance?: string;
  trustClass?: string;
  confidence?: number;
  supersedes?: string | null;
  conflictsWith?: string[];
  reviewStatus?: string;
  accessCount?: number;
  lastAccessed?: string;
  updatedAt?: string;
  embedding?: number[] | null;
  permanenceStatus?: string;
  hubId?: string | null;
  hubScore?: number;
  resolution?: number;
  memoryType?: string;
  versionNumber?: number;
  parentVersionId?: string | null;
  frozenAt?: string | null;
  decayScore?: number;
  storageTier?: string;
  isInhibitory?: boolean;
  inhibitionTarget?: string | null;
  interferenceStatus?: string;
  correctionCount?: number;
  isFrozen?: boolean;
  causedBy?: string | null;
  leadsTo?: string | null;
  // Packet A: bi-temporal
  validAt?: string | null;
  invalidAt?: string | null;
  // Packet C3 / Bug 3: persona flag
  persona?: boolean;
}
