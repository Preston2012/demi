import type { MemoryRecord, TrustClass, Provenance, Scope, PermanenceStatus } from '../../schema/memory.js';

/**
 * The one row-to-record mapping for the `memories` table.
 *
 * F4: this lived twice. `SqliteMemoryRepository` held it privately and
 * `src/retrieval/temporal-range.ts` held a copy, whose own doc comment said it
 * existed "to avoid exporting the private repo helper". The two had already
 * drifted: the copy omitted `rawClaim`, `normalization` and `origin`, and the
 * query feeding it selects `*`, so those columns arrived and were dropped. A
 * record off that leg carried `origin === undefined` and lost the S93
 * attribution entirely.
 *
 * It is a pure function in its own module rather than an export from
 * `index-base.ts` so a retrieval module can map a row without pulling the
 * repository, sqlite-vec and STONE into its import graph.
 *
 * Embeddings are never loaded here: they live in the vec tables, and the
 * reranker recomputes from candidate text on demand.
 */
export function rowToRecord(row: Record<string, unknown>): MemoryRecord {
  return {
    id: row.id as string,
    userId: (row.user_id as string) || 'system',
    externalRef: (row.external_ref as string) || null,
    claim: row.claim as string,
    subject: row.subject as string,
    scope: row.scope as Scope,
    validFrom: (row.valid_from as string) || null,
    validTo: (row.valid_to as string) || null,
    provenance: row.provenance as Provenance,
    trustClass: row.trust_class as TrustClass,
    confidence: row.confidence as number,
    sourceHash: row.source_hash as string,
    supersedes: (row.supersedes as string) || null,
    conflictsWith: JSON.parse((row.conflicts_with as string) || '[]'),
    reviewStatus: row.review_status as MemoryRecord['reviewStatus'],
    accessCount: row.access_count as number,
    lastAccessed: row.last_accessed as string,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    embedding: null, // Embeddings stored in vec table, not main table
    permanenceStatus: (row.permanence_status as PermanenceStatus) || 'provisional',
    hubId: (row.hub_id as string) || null,
    hubScore: (row.hub_score as number) ?? 0,
    resolution: (row.resolution as number) ?? 3,
    memoryType: (row.memory_type as string as MemoryRecord['memoryType']) ?? 'declarative',
    versionNumber: (row.version_number as number) ?? 1,
    parentVersionId: (row.parent_version_id as string) || null,
    frozenAt: (row.frozen_at as string) || null,
    decayScore: (row.decay_score as number) ?? 1,
    storageTier: (row.storage_tier as string as MemoryRecord['storageTier']) ?? 'active',
    isInhibitory: !!(row.is_inhibitory as number),
    inhibitionTarget: (row.inhibition_target as string) || null,
    interferenceStatus: (row.interference_status as string as MemoryRecord['interferenceStatus']) ?? 'active',
    correctionCount: (row.correction_count as number) ?? 0,
    isFrozen: !!(row.is_frozen as number),
    causedBy: (row.caused_by as string) || null,
    leadsTo: (row.leads_to as string) || null,
    canonicalFactId: (row.canonical_fact_id as string) || null,
    isCanonical: row.is_canonical === undefined ? true : !!(row.is_canonical as number),
    // Packet A: bi-temporal columns (Graphiti pattern)
    validAt: (row.valid_at as string) || null,
    invalidAt: (row.invalid_at as string) || null,
    // Packet C3 / Bug 3: persona flag
    persona: !!(row.persona as number),
    // S59 / TEMPR: session and episode IDs (nullable, set by writers with
    // session context; ordinary user writes leave NULL).
    sessionId: (row.session_id as string) || null,
    episodeId: (row.episode_id as string) || null,
    // D1 + A7 (S72): temporal parse IR audit columns. NULL when the
    // resolver did not mutate the claim (the common case).
    rawClaim: (row.raw_claim as string) || null,
    normalization: (row.normalization as string) || null,
    // S93: origin, reassembled from its three columns. The label is the
    // required part, so a row without one has no origin at all rather than an
    // origin with an empty name. Rows written before S93 have no columns to
    // read and land here as null, which is correct: the engine genuinely does
    // not know where they came from and must not imply otherwise.
    origin: row.origin_label
      ? {
          label: row.origin_label as string,
          uri: (row.origin_uri as string) || null,
          observedAt: (row.origin_observed_at as string) || null,
        }
      : null,
  };
}
