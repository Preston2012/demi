import type Database from 'better-sqlite3-multiple-ciphers';
import { notOwnerArchivedPredicate, trustedMemoryReadPredicate } from '../read-eligibility.js';

/**
 * Minimal statement wrapper, just the methods we use.
 * Avoids exposing BetterSqlite3.Statement in public type surface.
 */
export interface PreparedStatement {
  run(...params: unknown[]): Database.RunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface PreparedStatements {
  insertMemory: PreparedStatement;
  softDeleteMemory: PreparedStatement;
  getById: PreparedStatement;
  bySubjectHistory: PreparedStatement;
  getByIds: PreparedStatement;
  findBySourceHash: PreparedStatement;
  findSupersededBySourceHash: PreparedStatement;
  findByExternalRef: PreparedStatement;
  getConflicts: PreparedStatement;
  searchFTS: PreparedStatement;
  searchFTSBiTemporal: PreparedStatement;
  searchFTSHistory: PreparedStatement;
  /** S67: bi-temporal id filter for searchVector, cacheable single prepared
   *  statement using json_each, replacing per-call dynamic IN-clause builds. */
  filterValidIds: PreparedStatement;
  // Account deletion (Packet 0)
  deleteUserMemories: PreparedStatement;
  deleteUserAuditLog: PreparedStatement;
  deleteUserEpisodes: PreparedStatement;
  deleteUserStatePacks: PreparedStatement;
  deleteUserSummaries: PreparedStatement;
  deleteUserMemoriesVec: PreparedStatement;
  deleteUserMemoriesVecBit: PreparedStatement;
  deleteUserEpisodeVec: PreparedStatement;
  deleteUserEpisodeVecBit: PreparedStatement;
  deleteUserSummaryVec: PreparedStatement;
  deleteUserSummaryVecBit: PreparedStatement;
  getPendingReview: PreparedStatement;
  getSpotCheckBatch: PreparedStatement;
  flagForSpotCheck: PreparedStatement;
  incrementAccessCount: PreparedStatement;
  /** S67: batched access-count increment for retrieval hot path. Single SQL
   *  using json_each instead of N awaited individual UPDATEs from
   *  decayTracker.recordAccessBatch which fired after every retrieval. */
  incrementAccessCountBatch: PreparedStatement;
  updateLastAccessed: PreparedStatement;
  filterTrustedIds: PreparedStatement;
  filterTrustedIdsHistory: PreparedStatement;
  /** T-909: write-time semantic dedup anchors; the serving filters without the archive predicate. */
  filterDedupAnchorIds: PreparedStatement;
  filterDedupAnchorIdsCurrent: PreparedStatement;
  insertAuditEntry: PreparedStatement;
  getAuditByMemoryId: PreparedStatement;
  getLatestAuditHash: PreparedStatement;
  // R29 WB-2: per-user chain head, written under compare-and-set.
  selectChainHead: PreparedStatement;
  insertChainHead: PreparedStatement;
  casUpdateChainHead: PreparedStatement;
  deleteChainHead: PreparedStatement;
  insertTombstone: PreparedStatement;
  getTombstoneHashes: PreparedStatement;
  // B4: audited-write idempotency ledger.
  getAuditById: PreparedStatement;
  selectIdempotentWrite: PreparedStatement;
  insertIdempotentWrite: PreparedStatement;
  deleteUserIdempotency: PreparedStatement;
  countAll: PreparedStatement;
  countByTrustClass: PreparedStatement;
  countByProvenance: PreparedStatement;
  countByScope: PreparedStatement;
  countPendingReview: PreparedStatement;
  avgConfidence: PreparedStatement;
  oldestMemory: PreparedStatement;
  newestMemory: PreparedStatement;
  lastActivity: PreparedStatement;
  exportPage: PreparedStatement;
  setMetadata: PreparedStatement;
  getMetadata: PreparedStatement;
  // Tags
  getMemoryTags: PreparedStatement;
  deleteMemoryTags: PreparedStatement;
  insertMemoryTag: PreparedStatement;
  searchByTag: PreparedStatement;
  getAllTags: PreparedStatement;
  // Hubs
  getHubs: PreparedStatement;
  getHubById: PreparedStatement;
  /** S67: batched hub fetch by ids. */
  getHubsByIds: PreparedStatement;
  insertHub: PreparedStatement;
  insertHubLink: PreparedStatement;
  deleteHubLink: PreparedStatement;
  getHubLinks: PreparedStatement;
  /** S67: batched hub_links fetch for many memory ids. */
  getHubLinksForMany: PreparedStatement;
  getHubMembers: PreparedStatement;
  incrementHubAccess: PreparedStatement;
  // Versions
  insertVersion: PreparedStatement;
  getVersionHistory: PreparedStatement;
  // Inhibitory
  getInhibitoryMemories: PreparedStatement;
  getInhibitoryBySubject: PreparedStatement;
  // Interference
  getColdStorage: PreparedStatement;
  setInterferenceStatus: PreparedStatement;
  resurrectFromColdStorage: PreparedStatement;
  ownerArchive: PreparedStatement;
  ownerUnarchive: PreparedStatement;
  countOwnerArchived: PreparedStatement;
  countOwnerArchivedTrusted: PreparedStatement;
  // Constraints
  getConstraints: PreparedStatement;
  getActiveConstraints: PreparedStatement;
  insertConstraint: PreparedStatement;
  deactivateConstraint: PreparedStatement;
  // Causal
  // Self-play
  insertSelfPlayRun: PreparedStatement;
  updateSelfPlayRun: PreparedStatement;
  insertSelfPlayResult: PreparedStatement;
  getSelfPlayResults: PreparedStatement;
  getLatestSelfPlayRun: PreparedStatement;
  // Freeze
  getFrozenMemories: PreparedStatement;
  freezeMemory: PreparedStatement;
  unfreezeMemory: PreparedStatement;
  // Correction
  incrementCorrectionCount: PreparedStatement;
  // Meta-memory
  topSubjects: PreparedStatement;
  stalestMemories: PreparedStatement;
  mostAccessedMemories: PreparedStatement;
  countInhibitory: PreparedStatement;
  countFrozen: PreparedStatement;
  countColdStorage: PreparedStatement;
  countHubs: PreparedStatement;
  countInhibitoryTrusted: PreparedStatement;
  countFrozenTrusted: PreparedStatement;
  countColdStorageTrusted: PreparedStatement;
  countHubsTrusted: PreparedStatement;
  countAllTrusted: PreparedStatement;
}

/**
 * Prepared statement factories. Each returns a prepared statement
 * bound to the database instance. Cached per-connection.
 *
 * All queries exclude soft-deleted records (deleted_at IS NULL)
 * unless explicitly noted.
 */
export function prepareStatements(db: Database.Database): PreparedStatements {
  return {
    // --- Write ---

    insertMemory: db.prepare(`
      INSERT INTO memories (
        id, user_id, external_ref,
        claim, subject, canonical_subject, scope, valid_from, valid_to,
        provenance, trust_class, confidence, source_hash,
        supersedes, conflicts_with, review_status,
        access_count, last_accessed, created_at, updated_at,
        permanence_status,
        hub_id, hub_score, resolution, memory_type,
        version_number, parent_version_id,
        frozen_at, decay_score, storage_tier,
        is_inhibitory, inhibition_target, interference_status,
        correction_count, is_frozen, caused_by, leads_to,
        canonical_fact_id, is_canonical,
        valid_at, invalid_at,
        persona,
        session_id, episode_id,
        raw_claim, normalization,
        origin_label, origin_uri, origin_observed_at
      ) VALUES (
        @id, @userId, @externalRef,
        @claim, @subject, @canonicalSubject, @scope, @validFrom, @validTo,
        @provenance, @trustClass, @confidence, @sourceHash,
        @supersedes, @conflictsWith, @reviewStatus,
        @accessCount, @lastAccessed, @createdAt, @updatedAt,
        @permanenceStatus,
        @hubId, @hubScore, @resolution, @memoryType,
        @versionNumber, @parentVersionId,
        @frozenAt, @decayScore, @storageTier,
        @isInhibitory, @inhibitionTarget, @interferenceStatus,
        @correctionCount, @isFrozen, @causedBy, @leadsTo,
        @canonicalFactId, @isCanonical,
        @validAt, @invalidAt,
        @persona,
        @sessionId, @episodeId,
        @rawClaim, @normalization,
        @originLabel, @originUri, @originObservedAt
      )
    `),

    // Packet 0: every prepared statement that touches `memories` now filters
    // by user_id at the WHERE level. Cross-user reads/writes are silently
    // empty (no information leak, same shape as a missing id).
    softDeleteMemory: db.prepare(`
      UPDATE memories
      SET deleted_at = @deletedAt, delete_reason = @deleteReason, updated_at = @updatedAt
      WHERE id = @id AND user_id = @userId AND deleted_at IS NULL
    `),

    // --- Read ---

    getById: db.prepare(`
      SELECT * FROM memories WHERE id = @id AND user_id = @userId AND deleted_at IS NULL
    `),

    // AUDIT SURFACE, not a current read. B1 added `invalid_at IS NULL` to
    // getBySubject because invalidated rows are history and must never reach
    // injection. That left nothing able to answer "what happened to this
    // subject", so the supersession eval asserted a demotion through a read
    // that had just been taught to hide demoted rows, and reported a working
    // engine as broken. The two surfaces are named separately now.
    //
    // Tenant is required and soft-deleted rows stay hidden: erasure must stay
    // erased. Trust is NOT filtered, because a quarantined row is exactly the
    // kind of history an audit asks about.
    bySubjectHistory: db.prepare(`
      SELECT * FROM memories
      WHERE subject = @subject AND user_id = @userId AND deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT @limit
    `),

    getByIds: db.prepare(`
      SELECT * FROM memories
      WHERE id IN (SELECT value FROM json_each(@ids))
        AND user_id = @userId
        AND deleted_at IS NULL
    `),

    // R29-WD-3 (F-D2-2): dedup must only match a CURRENT, non-rejected row.
    // Anchoring on superseded (invalid_at set) or rejected rows meant a value
    // that was once superseded could never be re-asserted (it kept hitting the
    // dead row as a "duplicate"). Excluding those rows here lets a re-assertion
    // flow through the normal supersession path; re-stating the current value is
    // still caught (invalid_at IS NULL still matches it).
    findBySourceHash: db.prepare(`
      SELECT * FROM memories
      WHERE source_hash = @sourceHash
        AND user_id = @userId
        AND deleted_at IS NULL
        AND invalid_at IS NULL
        AND trust_class != 'rejected'
      ORDER BY (trust_class IN ('confirmed', 'auto-approved') AND review_status != 'rejected') DESC, created_at ASC
      LIMIT 1
    `),

    // R29-WD-3: recurrence detection. Find previously-superseded (or otherwise
    // bi-temporally-invalid) rows that carry the same value as a new write, so
    // the pipeline can audit REASSERTED_PRIOR_VALUE and link the historical row.
    // Rejected rows are excluded (a rejected value is not a "prior value").
    findSupersededBySourceHash: db.prepare(`
      SELECT id FROM memories
      WHERE source_hash = @sourceHash
        AND user_id = @userId
        AND deleted_at IS NULL
        AND invalid_at IS NOT NULL
        AND trust_class != 'rejected'
      ORDER BY invalid_at DESC
    `),

    findByExternalRef: db.prepare(`
      SELECT * FROM memories
      WHERE user_id = @userId
        AND external_ref = @externalRef
        AND deleted_at IS NULL
      LIMIT 1
    `),

    getConflicts: db.prepare(`
      SELECT m.* FROM memories m, json_each(@conflictIds) j
      WHERE m.id = j.value
        AND m.user_id = @userId
        AND m.deleted_at IS NULL
    `),

    // --- FTS5 search ---

    searchFTS: db.prepare(`
      SELECT
        m.*,
        bm25(memories_fts) AS fts_rank
      FROM memories_fts f
      JOIN memories m ON m.rowid = f.rowid
      WHERE memories_fts MATCH @query
        AND m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND ${notOwnerArchivedPredicate('m')}
        AND m.invalid_at IS NULL
      ORDER BY fts_rank
      LIMIT @limit
    `),

    // Packet A: bi-temporal-aware FTS (Graphiti pattern, graphiti_core/edges.py)
    // Filters out facts that have been superseded (invalid_at <= query reference time)
    // HISTORY LEG. No invalid_at clause at all, on purpose. The intent-aware
    // exemption in retrieval/index.ts exists so a temporal or synthesis question
    // can reach a superseded fact, and it signalled that by withholding nowIso,
    // which selected searchFTS and its flat `invalid_at IS NULL`. So the
    // exemption was a no-op: there was no FTS path that returned a superseded
    // row, and Bench 1 list scored 0.0 against 96.9 because of it. Measured
    // 2026-09-13 on a two-row store. Trust and soft delete still apply, because
    // quarantined and erased rows are not history a reader may have.
    searchFTSHistory: db.prepare(`
      SELECT
        m.*,
        bm25(memories_fts) AS fts_rank
      FROM memories_fts f
      JOIN memories m ON m.rowid = f.rowid
      WHERE memories_fts MATCH @query
        AND m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND ${notOwnerArchivedPredicate('m')}
      ORDER BY fts_rank
      LIMIT @limit
    `),

    searchFTSBiTemporal: db.prepare(`
      SELECT
        m.*,
        bm25(memories_fts) AS fts_rank
      FROM memories_fts f
      JOIN memories m ON m.rowid = f.rowid
      WHERE memories_fts MATCH @query
        AND m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND ${notOwnerArchivedPredicate('m')}
        AND (m.invalid_at IS NULL OR m.invalid_at > @nowIso)
      ORDER BY fts_rank
      LIMIT @limit
    `),

    // S67: bi-temporal id filter for searchVector. Replaces per-call
    // db.prepare("... id IN (?,?,?,...)") with N placeholders that varied by
    // candidate count, defeating better-sqlite3's prepare cache. The
    // json_each(@ids) form is one cacheable statement regardless of N.
    // S95: CROSS JOIN, and the order is the point.
    //
    // As `id IN (SELECT value FROM json_each(@ids))` this entered through
    // `idx_memories_user_canonical_subject (user_id=?)`, per EXPLAIN. One user
    // owns 4869 of 4870 rows on the real store, so the planner's "selective"
    // index walks the whole table to check thirty primary keys: a single-tenant
    // store wearing a multi-tenant index. It measured 20.28ms inside
    // findSimilar, 36.3pct of the entire dedup scan, second only to the vector
    // MATCH itself.
    //
    // CROSS JOIN fixes the join order outright, so json_each drives and
    // `memories` is entered by `sqlite_autoindex_memories_1 (id=?)`: 2.27ms to
    // 0.05ms, 45x, identical rows.
    //
    // Do NOT "simplify" this to a plain JOIN. That was tried and measured
    // 19.79ms, NINE TIMES WORSE than the original, because the planner still
    // entered on user_id and scanned json_each once per row. A rewrite that
    // reads more id-driven is not one. `tests/unit/query-plan-hot-paths.test.ts`
    // asserts the plan and will fail if this reverts.
    filterValidIds: db.prepare(`
      SELECT m.id FROM json_each(@ids) j
      CROSS JOIN memories m ON m.id = j.value
      WHERE m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND ${notOwnerArchivedPredicate('m')}
        AND (m.invalid_at IS NULL OR m.invalid_at > @nowIso)
    `),

    // T-909 (Codex P2 on PR 417 at 65a9351): write-time semantic dedup anchors.
    // The serving filters (filterValidIds, filterTrustedIds) drop owner-archived
    // rows, and the global dedup path read through them, so a paraphrase of an
    // archived claim was stored as a new live row: the archive undone by a re-add.
    // Dedup keeps seeing archived rows (READ-PATHS.md, Decisions), exactly as the
    // subject-scoped path (findSimilarBySubject) always did; every other predicate
    // matches the serving filter it mirrors.
    filterDedupAnchorIds: db.prepare(`
      SELECT m.id FROM json_each(@ids) j
      CROSS JOIN memories m ON m.id = j.value
      WHERE m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND (m.invalid_at IS NULL OR m.invalid_at > @nowIso)
    `),

    filterDedupAnchorIdsCurrent: db.prepare(`
      SELECT m.id FROM json_each(@ids) j
      CROSS JOIN memories m ON m.id = j.value
      WHERE m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND m.invalid_at IS NULL
    `),

    // B1: current-read filter for vector legs when no reference time is supplied.
    // Rejected, quarantined, and already-invalidated rows are audit history, not live candidates.
    // S95: same rewrite as filterValidIds above, same reason. This statement had
    // the identical shape and therefore the identical planner defect; fixing one
    // and leaving the other is how half a bug survives.
    // HISTORY LEG for the vector path, same reason as searchFTSHistory above.
    // Both retrieval legs had the identical shape, and fixing one and leaving
    // the other is how half a bug survives.
    filterTrustedIdsHistory: db.prepare(`
      SELECT m.id FROM json_each(@ids) j
      CROSS JOIN memories m ON m.id = j.value
      WHERE m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND ${notOwnerArchivedPredicate('m')}
    `),

    filterTrustedIds: db.prepare(`
      SELECT m.id FROM json_each(@ids) j
      CROSS JOIN memories m ON m.id = j.value
      WHERE m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND ${notOwnerArchivedPredicate('m')}
        AND m.invalid_at IS NULL
    `),

    // --- Review queue ---

    getPendingReview: db.prepare(`
      SELECT * FROM memories
      WHERE review_status = 'pending'
        AND user_id = @userId
        AND deleted_at IS NULL
      ORDER BY created_at ASC
      LIMIT @limit
    `),

    getSpotCheckBatch: db.prepare(`
      SELECT m.* FROM spot_checks sc
      JOIN memories m ON m.id = sc.memory_id
      WHERE sc.reviewed_at IS NULL
        AND m.user_id = @userId
        AND m.deleted_at IS NULL
      ORDER BY sc.flagged_at ASC
      LIMIT @limit
    `),

    flagForSpotCheck: db.prepare(`
      INSERT OR IGNORE INTO spot_checks (memory_id, flagged_at)
      VALUES (@memoryId, @flaggedAt)
    `),

    // --- Metadata fast path ---

    incrementAccessCount: db.prepare(`
      UPDATE memories
      SET access_count = access_count + 1, last_accessed = @now, updated_at = @now
      WHERE id = @id AND user_id = @userId AND deleted_at IS NULL
    `),

    // S67: batched form. Decay tracker calls this once per retrieval with the
    // full candidate id list. Single SQL traversal beats N awaited UPDATEs.
    incrementAccessCountBatch: db.prepare(`
      UPDATE memories
      SET access_count = access_count + 1, last_accessed = @now, updated_at = @now
      WHERE id IN (SELECT value FROM json_each(@ids))
        AND user_id = @userId
        AND deleted_at IS NULL
    `),

    updateLastAccessed: db.prepare(`
      UPDATE memories
      SET last_accessed = @now, updated_at = @now
      WHERE id = @id AND user_id = @userId AND deleted_at IS NULL
    `),

    // --- Audit log ---

    insertAuditEntry: db.prepare(`
      INSERT INTO audit_log (id, user_id, memory_id, action, details, previous_hash, hash, timestamp)
      VALUES (@id, @userId, @memoryId, @action, @details, @previousHash, @hash, @timestamp)
    `),

    getAuditByMemoryId: db.prepare(`
      SELECT * FROM audit_log
      WHERE memory_id = @memoryId
      ORDER BY timestamp ASC
    `),

    // S2 fix: chain is per-user. Without the user_id filter, writes by
    // user B linked to user A's last hash and the chain interleaved across
    // tenants, every user's chain looked tampered.
    getLatestAuditHash: db.prepare(`
      SELECT hash FROM audit_log
      WHERE user_id = @userId
      ORDER BY rowid DESC
      LIMIT 1
    `),

    // R29 WB-2: chain_head is the authoritative per-user audit head. Reads
    // and the compare-and-set update both run inside an IMMEDIATE
    // transaction in the write path so concurrent writers cannot fork a
    // user's chain (R29-N8). casUpdateChainHead uses IS for null-safe
    // matching of the prior head.
    selectChainHead: db.prepare(`
      SELECT last_hash AS lastHash FROM chain_head WHERE user_id = @userId
    `),
    insertChainHead: db.prepare(`
      INSERT INTO chain_head (user_id, last_hash, updated_at)
      VALUES (@userId, @lastHash, @updatedAt)
    `),
    casUpdateChainHead: db.prepare(`
      UPDATE chain_head SET last_hash = @newHash, updated_at = @updatedAt
      WHERE user_id = @userId AND last_hash IS @oldHash
    `),
    deleteChainHead: db.prepare(`DELETE FROM chain_head WHERE user_id = @userId`),

    // R29-N7 deletion tombstone manifest.
    insertTombstone: db.prepare(`
      INSERT INTO audit_tombstones (id, user_id, deleted_through_hash, reason, operator, created_at)
      VALUES (@id, @userId, @deletedThroughHash, @reason, @operator, @createdAt)
    `),
    getTombstoneHashes: db.prepare(`
      SELECT deleted_through_hash AS hash FROM audit_tombstones
      WHERE deleted_through_hash IS NOT NULL
    `),

    // B4: read back the audit row a replayed idempotent write produced, so a
    // retry returns the entry that was actually written rather than a
    // reconstruction of it.
    getAuditById: db.prepare(`
      SELECT id, user_id, memory_id, action, details, previous_hash, hash, timestamp
      FROM audit_log WHERE id = @id
    `),

    // B4: the idempotency ledger. Both statements run inside the envelope's
    // IMMEDIATE transaction, so the lookup and the write that follows it cannot
    // be split by a concurrent writer.
    selectIdempotentWrite: db.prepare(`
      SELECT memory_id AS memoryId, audit_id AS auditId
      FROM write_idempotency
      WHERE user_id = @userId AND idempotency_key = @idempotencyKey
    `),
    insertIdempotentWrite: db.prepare(`
      INSERT INTO write_idempotency (user_id, idempotency_key, memory_id, audit_id, created_at)
      VALUES (@userId, @idempotencyKey, @memoryId, @auditId, @createdAt)
    `),
    deleteUserIdempotency: db.prepare(`DELETE FROM write_idempotency WHERE user_id = @userId`),

    // --- Stats (per-user, Packet 0) ---

    countAll: db.prepare(`
      SELECT COUNT(*) AS count FROM memories
      WHERE user_id = @userId AND deleted_at IS NULL
    `),

    countByTrustClass: db.prepare(`
      SELECT trust_class, COUNT(*) AS count
      FROM memories WHERE user_id = @userId AND deleted_at IS NULL
      GROUP BY trust_class
    `),

    countByProvenance: db.prepare(`
      SELECT provenance, COUNT(*) AS count
      FROM memories WHERE user_id = @userId AND deleted_at IS NULL
      GROUP BY provenance
    `),

    countByScope: db.prepare(`
      SELECT scope, COUNT(*) AS count
      FROM memories WHERE user_id = @userId AND deleted_at IS NULL
      GROUP BY scope
    `),

    countPendingReview: db.prepare(`
      SELECT COUNT(*) AS count
      FROM memories
      WHERE review_status = 'pending'
        AND user_id = @userId
        AND deleted_at IS NULL
    `),

    avgConfidence: db.prepare(`
      SELECT AVG(confidence) AS avg
      FROM memories WHERE user_id = @userId AND deleted_at IS NULL
    `),

    oldestMemory: db.prepare(`
      SELECT created_at FROM memories
      WHERE user_id = @userId AND deleted_at IS NULL
      ORDER BY created_at ASC LIMIT 1
    `),

    newestMemory: db.prepare(`
      SELECT created_at FROM memories
      WHERE user_id = @userId AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT 1
    `),

    // The breaker asks when this tenant last WROTE. updated_at deliberately
    // carries the claim's valid_from, because freshness scoring reads it, so a
    // tenant seeding history reads as inactive for as long as the history is
    // old: every LOCOMO import, every dogfood import and every seeded benchmark
    // would lock itself out the moment it started. created_at is the write
    // clock and is set to now on insert, so it is the column that answers the
    // question the breaker is actually asking.
    lastActivity: db.prepare(`
      SELECT MAX(created_at) AS last FROM memories WHERE user_id = @userId
    `),

    // --- Export (cursor-based for AsyncIterable) ---

    exportPage: db.prepare(`
      SELECT * FROM memories
      WHERE user_id = @userId
        AND deleted_at IS NULL
        AND created_at > @cursor
      ORDER BY created_at ASC
      LIMIT @pageSize
    `),

    // --- Account deletion (Packet 0) ---

    deleteUserMemories: db.prepare(`DELETE FROM memories WHERE user_id = @userId`),
    deleteUserAuditLog: db.prepare(`DELETE FROM audit_log WHERE user_id = @userId`),
    deleteUserEpisodes: db.prepare(`DELETE FROM episodes WHERE user_id = @userId`),
    deleteUserStatePacks: db.prepare(`DELETE FROM state_packs WHERE user_id = @userId`),
    deleteUserSummaries: db.prepare(`DELETE FROM summaries WHERE user_id = @userId`),
    deleteUserMemoriesVec: db.prepare(`
      DELETE FROM memories_vec
      WHERE id IN (SELECT id FROM memories WHERE user_id = @userId)
    `),
    // R29-WB cascade fix: the cascade previously cleared only memories_vec,
    // leaving orphaned embeddings in the binary mirror and the episode/summary
    // vec tables after a user delete (a privacy + consistency leak, F-D4-3).
    // These are virtual (vec0) tables, so they never fire the memories DELETE
    // triggers and must be cleared explicitly, keyed off the parent rows BEFORE
    // those parents are deleted.
    deleteUserMemoriesVecBit: db.prepare(`
      DELETE FROM memories_vec_bit
      WHERE id IN (SELECT id FROM memories WHERE user_id = @userId)
    `),
    deleteUserEpisodeVec: db.prepare(`
      DELETE FROM episode_vec
      WHERE id IN (SELECT id FROM episodes WHERE user_id = @userId)
    `),
    deleteUserEpisodeVecBit: db.prepare(`
      DELETE FROM episode_vec_bit
      WHERE id IN (SELECT id FROM episodes WHERE user_id = @userId)
    `),
    deleteUserSummaryVec: db.prepare(`
      DELETE FROM summary_vec
      WHERE id IN (SELECT id FROM summaries WHERE user_id = @userId)
    `),
    deleteUserSummaryVecBit: db.prepare(`
      DELETE FROM summary_vec_bit
      WHERE id IN (SELECT id FROM summaries WHERE user_id = @userId)
    `),

    // --- System metadata ---

    setMetadata: db.prepare(`
      INSERT OR REPLACE INTO system_metadata (key, value, updated_at)
      VALUES (@key, @value, @updatedAt)
    `),

    getMetadata: db.prepare(`
      SELECT value FROM system_metadata WHERE key = @key
    `),

    // --- Tags ---
    getMemoryTags: db.prepare(`
      SELECT mt.tag FROM memory_tags mt
      JOIN memories m ON m.id = mt.memory_id
      WHERE mt.memory_id = @memoryId
        AND m.user_id = @userId
        AND m.deleted_at IS NULL
      ORDER BY mt.tag
    `),
    deleteMemoryTags: db.prepare(`
      DELETE FROM memory_tags
      WHERE memory_id = @memoryId
        AND EXISTS (
          SELECT 1 FROM memories m
          WHERE m.id = @memoryId
            AND m.user_id = @userId
            AND m.deleted_at IS NULL
        )
    `),
    insertMemoryTag: db.prepare(`
      INSERT OR IGNORE INTO memory_tags (memory_id, tag)
      SELECT @memoryId, @tag
      WHERE EXISTS (
        SELECT 1 FROM memories m
        WHERE m.id = @memoryId
          AND m.user_id = @userId
          AND m.deleted_at IS NULL
      )
    `),
    // PH-02 Wall (F28): both tag reads are served (searchByTag through MCP
    // memory_search_tag) and neither is a review view, so both carry the trust
    // predicate. A tag held only by quarantined or rejected rows is not listed:
    // the tag text is caller-supplied content like a subject is.
    searchByTag: db.prepare(`
      SELECT m.* FROM memory_tags mt JOIN memories m ON m.id = mt.memory_id
      WHERE mt.tag = @tag
        AND m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND ${notOwnerArchivedPredicate('m')}
      ORDER BY m.access_count DESC LIMIT @limit
    `),
    getAllTags: db.prepare(`
      SELECT mt.tag, COUNT(*) AS count FROM memory_tags mt
      JOIN memories m ON m.id = mt.memory_id
      WHERE m.user_id = @userId AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND ${notOwnerArchivedPredicate('m')}
      GROUP BY mt.tag ORDER BY count DESC
    `),

    // --- Hubs ---
    getHubs: db.prepare(`
      SELECT h.* FROM memory_hubs h
      WHERE EXISTS (
        SELECT 1 FROM hub_links hl
        JOIN memories m ON m.id = hl.memory_id
        WHERE hl.hub_id = h.id
          AND m.user_id = @userId
          AND m.deleted_at IS NULL AND ${notOwnerArchivedPredicate('m')}
      )
      ORDER BY h.access_count DESC LIMIT @limit
    `),
    getHubById: db.prepare(`SELECT * FROM memory_hubs WHERE id = @id`),
    // S67: batched hub-by-ids, single round-trip. Mirrors getByIds JSON IN-clause pattern.
    getHubsByIds: db.prepare(`
      SELECT * FROM memory_hubs
      WHERE id IN (SELECT value FROM json_each(@ids))
    `),
    insertHub: db.prepare(`
      INSERT INTO memory_hubs (id, claim, hub_type, created_at, access_count)
      VALUES (@id, @claim, @hubType, @createdAt, @accessCount)
    `),
    insertHubLink: db.prepare(
      `INSERT OR IGNORE INTO hub_links (memory_id, hub_id, linked_at) VALUES (@memoryId, @hubId, @linkedAt)`,
    ),
    deleteHubLink: db.prepare(`DELETE FROM hub_links WHERE memory_id = @memoryId AND hub_id = @hubId`),
    getHubLinks: db.prepare(`SELECT * FROM hub_links WHERE memory_id = @memoryId ORDER BY linked_at`),
    // S67: batched links-for-many, single round-trip across N memory ids.
    getHubLinksForMany: db.prepare(`
      SELECT * FROM hub_links
      WHERE memory_id IN (SELECT value FROM json_each(@memoryIds))
      ORDER BY linked_at
    `),
    getHubMembers: db.prepare(`
      SELECT m.* FROM hub_links hl JOIN memories m ON m.id = hl.memory_id
      WHERE hl.hub_id = @hubId
        AND m.user_id = @userId
        AND m.deleted_at IS NULL AND ${notOwnerArchivedPredicate('m')}
      ORDER BY m.access_count DESC LIMIT @limit
    `),
    incrementHubAccess: db.prepare(`UPDATE memory_hubs SET access_count = access_count + 1 WHERE id = @id`),

    // --- Versions ---
    insertVersion: db.prepare(`
      INSERT INTO memory_versions (id, memory_id, claim, changed_at, reason)
      VALUES (@id, @memoryId, @claim, @changedAt, @reason)
    `),
    getVersionHistory: db.prepare(`
      SELECT mv.* FROM memory_versions mv
      WHERE mv.memory_id = @memoryId
        AND EXISTS (
          SELECT 1 FROM memories m
          WHERE m.id = mv.memory_id AND m.user_id = @userId
        )
      ORDER BY mv.changed_at ASC
    `),

    // --- Inhibitory ---
    // S91 audit 1.3: was `WHERE is_inhibitory = 1 AND deleted_at IS NULL` with
    // no user_id and no LIMIT, and getActiveInhibitions calls it on EVERY
    // retrieval. Two defects in one statement. (1) applyInhibition matches on
    // subject alone, so one tenant's inhibitory memory suppressed another
    // tenant's candidates: a cross-tenant integrity break, and a silent one,
    // because a suppressed result looks the same as an absent one. (2) it
    // fully hydrated every inhibitory row in the database on every query, so
    // the cost grew with total inhibition count across all users.
    //
    // PH-02 Wall (F28): a third defect in the same statement. It had no trust
    // predicate, and a row returned here does not only get read, it ACTS:
    // retrieval applies every one of them, so a quarantined or rejected
    // inhibitory row removed approved facts on its target subject from the
    // result, and a write that lands in quarantine (source import, or low
    // confidence) can carry isInhibitory. The predicate sits before ORDER and
    // LIMIT so unapproved rows cannot crowd approved ones out of the scan cap.
    getInhibitoryMemories: db.prepare(
      `SELECT * FROM memories WHERE is_inhibitory = 1 AND user_id = @userId AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()} ORDER BY created_at DESC LIMIT @limit`,
    ),
    getInhibitoryBySubject: db.prepare(`
      SELECT * FROM memories WHERE is_inhibitory = 1 AND user_id = @userId AND inhibition_target = @subject AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()} ORDER BY confidence DESC LIMIT @limit
    `),

    // --- Interference ---
    // PH-02 Wall (F28): served through MCP memory_cold_storage, not a review
    // view. An unapproved row is reviewed through getPendingReview, which does
    // not look at interference_status, so nothing is hidden from review here.
    getColdStorage: db.prepare(
      `SELECT * FROM memories WHERE interference_status = 'cold' AND user_id = @userId AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} ORDER BY last_accessed ASC LIMIT @limit`,
    ),
    // The only unscoped WRITE to memories that had a live caller. Its
    // neighbour resurrectFromColdStorage carries the predicate and this did
    // not, which is the shape that hides one: the pair reads as symmetric.
    setInterferenceStatus: db.prepare(
      `UPDATE memories SET interference_status = @status, updated_at = @now WHERE id = @id AND user_id = @userId AND deleted_at IS NULL AND storage_tier != 'archive'`,
    ),
    // T-909: the owner archive. Both statements carry the exact state they move
    // from, so a second archive, an unarchive of a row that is not archived and
    // an archive of an automatic cold row change nothing, and the caller reads
    // the change count. Neither touches trust_class, is_frozen or any other
    // column, which is what makes the inverse exact.
    ownerArchive: db.prepare(
      `UPDATE memories SET storage_tier = 'archive', interference_status = 'archived', updated_at = @now WHERE id = @id AND user_id = @userId AND deleted_at IS NULL AND storage_tier = 'active' AND interference_status = 'active'`,
    ),
    ownerUnarchive: db.prepare(
      `UPDATE memories SET storage_tier = 'active', interference_status = 'active', updated_at = @now WHERE id = @id AND user_id = @userId AND deleted_at IS NULL AND storage_tier = 'archive' AND interference_status = 'archived'`,
    ),
    countOwnerArchived: db.prepare(
      `SELECT COUNT(*) AS count FROM memories WHERE user_id = @userId AND storage_tier = 'archive' AND deleted_at IS NULL`,
    ),
    countOwnerArchivedTrusted: db.prepare(
      `SELECT COUNT(*) AS count FROM memories WHERE user_id = @userId AND storage_tier = 'archive' AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()}`,
    ),
    resurrectFromColdStorage: db.prepare(
      `UPDATE memories SET interference_status = 'active', updated_at = @now WHERE id = @id AND user_id = @userId AND deleted_at IS NULL AND interference_status = 'cold' AND storage_tier != 'archive'`,
    ),

    // --- Constraints ---
    getConstraints: db.prepare(`SELECT * FROM memory_constraints ORDER BY priority DESC`),
    getActiveConstraints: db.prepare(`SELECT * FROM memory_constraints WHERE is_active = 1 ORDER BY priority DESC`),
    insertConstraint: db.prepare(`
      INSERT INTO memory_constraints (id, claim, constraint_type, priority, is_active, created_at)
      VALUES (@id, @claim, @constraintType, @priority, @isActive, @createdAt)
    `),
    deactivateConstraint: db.prepare(`UPDATE memory_constraints SET is_active = 0 WHERE id = @id`),

    // --- Causal ---
    // getCausedBy and getLeadsTo were here. Byte-identical statements with no
    // caller anywhere in the tree, prepared once each on every repository
    // initialise, which is the whole of why the debt file's top row read 850.
    // The number that was being used to rank this work by severity was mostly
    // two dead prepares. getCausalChain walks getById and never touched them.

    // --- Self-play ---
    insertSelfPlayRun: db.prepare(`
      INSERT INTO self_play_runs (id, started_at, completed_at, queries_generated, retrievals_passed, retrievals_failed, notes)
      VALUES (@id, @startedAt, @completedAt, @queriesGenerated, @retrievalsPassed, @retrievalsFailed, @notes)
    `),
    updateSelfPlayRun: db.prepare(`
      UPDATE self_play_runs SET completed_at = @completedAt, queries_generated = @queriesGenerated,
      retrievals_passed = @retrievalsPassed, retrievals_failed = @retrievalsFailed, notes = @notes WHERE id = @id
    `),
    insertSelfPlayResult: db.prepare(`
      INSERT INTO self_play_results (id, run_id, query, expected_memory_id, actual_memory_id, passed, score_gap, details)
      VALUES (@id, @runId, @query, @expectedMemoryId, @actualMemoryId, @passed, @scoreGap, @details)
    `),
    getSelfPlayResults: db.prepare(`SELECT * FROM self_play_results WHERE run_id = @runId ORDER BY rowid ASC`),
    getLatestSelfPlayRun: db.prepare(`SELECT * FROM self_play_runs ORDER BY started_at DESC LIMIT 1`),

    // --- Freeze ---
    // PH-02 Wall (F28): no caller in src today. It is on the repository
    // interface, so it is gated before the first caller arrives, not after.
    getFrozenMemories: db.prepare(
      `SELECT * FROM memories WHERE is_frozen = 1 AND user_id = @userId AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} ORDER BY updated_at DESC LIMIT @limit`,
    ),
    freezeMemory: db.prepare(
      `UPDATE memories SET is_frozen = 1, updated_at = @now WHERE id = @id AND user_id = @userId AND deleted_at IS NULL`,
    ),
    unfreezeMemory: db.prepare(
      `UPDATE memories SET is_frozen = 0, updated_at = @now WHERE id = @id AND user_id = @userId AND deleted_at IS NULL`,
    ),

    // --- Correction ---
    incrementCorrectionCount: db.prepare(
      `UPDATE memories SET correction_count = correction_count + 1, updated_at = @now WHERE id = @id AND user_id = @userId AND deleted_at IS NULL`,
    ),

    // --- Meta-memory ---
    // PH-02 Wall (F28): the three statements that return TEXT (a subject or a
    // claim) carry the trust predicate. topSubjects feeds the header the
    // injector writes before every context block, so without it the subject of
    // rows nobody approved was put in front of the model once they outnumbered
    // approved subjects; all three are returned by MCP memory_meta. The four
    // counts below (inhibitory, frozen, cold, hubs) come in two forms: the
    // whole-store statements feed the operator getStats beside the
    // per-trust-class breakdown, and the Trusted statements feed the injected
    // header, where a quarantined inhibitory row must not read as an active
    // inhibition (D398-1).
    topSubjects: db.prepare(
      `SELECT subject, COUNT(*) AS count FROM memories WHERE user_id = @userId AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()} GROUP BY subject ORDER BY count DESC LIMIT 10`,
    ),
    stalestMemories: db.prepare(
      `SELECT id, claim, last_accessed FROM memories WHERE user_id = @userId AND deleted_at IS NULL AND is_frozen = 0 AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()} ORDER BY last_accessed ASC LIMIT 10`,
    ),
    mostAccessedMemories: db.prepare(
      `SELECT id, claim, access_count FROM memories WHERE user_id = @userId AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()} ORDER BY access_count DESC LIMIT 10`,
    ),
    countInhibitory: db.prepare(
      `SELECT COUNT(*) AS count FROM memories WHERE user_id = @userId AND is_inhibitory = 1 AND deleted_at IS NULL`,
    ),
    countFrozen: db.prepare(
      `SELECT COUNT(*) AS count FROM memories WHERE user_id = @userId AND is_frozen = 1 AND deleted_at IS NULL`,
    ),
    countColdStorage: db.prepare(
      `SELECT COUNT(*) AS count FROM memories WHERE user_id = @userId AND interference_status = 'cold' AND deleted_at IS NULL`,
    ),
    countHubs: db.prepare(`
      SELECT COUNT(DISTINCT hl.hub_id) AS count
      FROM hub_links hl
      JOIN memories m ON m.id = hl.memory_id
      WHERE m.user_id = @userId AND m.deleted_at IS NULL
    `),
    countAllTrusted: db.prepare(
      `SELECT COUNT(*) AS count FROM memories WHERE user_id = @userId AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()}`,
    ),
    countInhibitoryTrusted: db.prepare(
      `SELECT COUNT(*) AS count FROM memories WHERE user_id = @userId AND is_inhibitory = 1 AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()}`,
    ),
    countFrozenTrusted: db.prepare(
      `SELECT COUNT(*) AS count FROM memories WHERE user_id = @userId AND is_frozen = 1 AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()}`,
    ),
    countColdStorageTrusted: db.prepare(
      `SELECT COUNT(*) AS count FROM memories WHERE user_id = @userId AND interference_status = 'cold' AND deleted_at IS NULL AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()}`,
    ),
    countHubsTrusted: db.prepare(`
      SELECT COUNT(DISTINCT hl.hub_id) AS count
      FROM hub_links hl
      JOIN memories m ON m.id = hl.memory_id
      WHERE m.user_id = @userId AND m.deleted_at IS NULL AND ${trustedMemoryReadPredicate('m')} AND ${notOwnerArchivedPredicate('m')}
    `),
  };
}
