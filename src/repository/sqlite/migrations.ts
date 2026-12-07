import { randomUUID } from 'node:crypto';

import type Database from 'better-sqlite3-multiple-ciphers';

import { computeEntryHash, HASH_SCHEME_CUTOVER_KEY } from '../audit-log.js';
import { installProposalBounds } from './proposal-bounds.js';
import { installTextBounds } from './text-bounds.js';
// S86: pure subject-normalizer reused to backfill canonical_subject. This is a
// stateless helper (no schema-layer coupling), the same function the write path
// uses, so the backfilled values match what new writes persist.
import { normalizeSubject } from '../../write/subject-cardinality.js';

/**
 * Schema version stamped into system_metadata by runMigrations (R29 WB-1).
 * Bump when a future migration changes the on-disk shape in a way the
 * verifier or operators need to reason about.
 */
export const SCHEMA_VERSION = '2026-08-packet-h-vec-cosine';

/**
 * Stable identifier for the epoch-migration logic, recorded in the epoch
 * event's details so a future reader can tell which migration drew the
 * boundary. Bump only if the epoch computation itself changes.
 */
export const EPOCH_MIGRATION_CODE = 'r29-wb1-epoch-v1';

/**
 * Audit action literal for the epoch marker. Mirrors
 * AuditAction.CHAIN_EPOCH_MIGRATED; kept as a local literal so this DDL
 * module does not import the schema layer.
 */
const AUDIT_EPOCH_ACTION = 'chain-epoch-migrated';

/**
 * All DDL lives here. Run once at boot via initialize().
 * Order matters. Tables before indexes before FTS before vec.
 *
 * sqlite-vec virtual table uses float[${embeddingDim}] for BGE-small embeddings.
 * FTS5 uses porter tokenizer for English stemming on claim + subject.
 */
export function runMigrations(db: Database.Database): void {
  db.exec(`
    -- Core memory table
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      claim TEXT NOT NULL,
      subject TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'global',
      valid_from TEXT,
      valid_to TEXT,
      provenance TEXT NOT NULL,
      trust_class TEXT NOT NULL,
      confidence REAL NOT NULL,
      source_hash TEXT NOT NULL,
      supersedes TEXT,
      conflicts_with TEXT NOT NULL DEFAULT '[]',
      review_status TEXT NOT NULL DEFAULT 'pending',
      access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      permanence_status TEXT NOT NULL DEFAULT 'provisional',
      deleted_at TEXT,
      delete_reason TEXT,

      -- Hub-and-spoke (Novel Council: Fractal Hub-and-Spoke)
      hub_id TEXT,
      hub_score REAL NOT NULL DEFAULT 0.0,
      resolution INTEGER NOT NULL DEFAULT 3,
      memory_type TEXT NOT NULL DEFAULT 'declarative',

      -- Versioning (Novel Council: Memory Versioning)
      version_number INTEGER NOT NULL DEFAULT 1,
      parent_version_id TEXT,

      -- Decay management (Novel Council: Decay + Pause)
      frozen_at TEXT,
      decay_score REAL NOT NULL DEFAULT 1.0,
      storage_tier TEXT NOT NULL DEFAULT 'active',

      -- Inhibitory memory + interference
      is_inhibitory INTEGER NOT NULL DEFAULT 0,
      inhibition_target TEXT,
      interference_status TEXT NOT NULL DEFAULT 'active',

      -- Correction tracking
      correction_count INTEGER NOT NULL DEFAULT 0,

      -- Freeze flag
      is_frozen INTEGER NOT NULL DEFAULT 0,

      -- Causal/narrative chains
      caused_by TEXT,
      leads_to TEXT,

      -- Fact-Family Collapse
      canonical_fact_id TEXT,
      is_canonical INTEGER NOT NULL DEFAULT 1,

      CHECK (confidence >= 0.0 AND confidence <= 1.0),
      CHECK (scope IN ('global', 'project', 'session')),
      CHECK (provenance IN ('user-confirmed', 'llm-extracted-confident', 'llm-extracted-quarantine', 'imported')),
      CHECK (trust_class IN ('confirmed', 'auto-approved', 'quarantined', 'rejected')),
      CHECK (review_status IN ('approved', 'pending', 'rejected')),
      CHECK (permanence_status IN ('provisional', 'permanent', 'promotion-pending')),
      CHECK (hub_score >= 0.0 AND hub_score <= 1.0),
      CHECK (resolution IN (1, 2, 3)),
      CHECK (memory_type IN ('declarative', 'procedural', 'constraint')),
      CHECK (decay_score >= 0.0 AND decay_score <= 1.0),
      CHECK (storage_tier IN ('active', 'cold', 'archive')),
      CHECK (interference_status IN ('active', 'cold', 'archived'))
    );

    -- Indexes for common query patterns
    CREATE INDEX IF NOT EXISTS idx_memories_trust_class ON memories(trust_class) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_review_status ON memories(review_status) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_subject ON memories(subject) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_source_hash ON memories(source_hash);
    CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories(created_at);
    CREATE INDEX IF NOT EXISTS idx_memories_updated_at ON memories(updated_at);
    CREATE INDEX IF NOT EXISTS idx_memories_supersedes ON memories(supersedes) WHERE supersedes IS NOT NULL;

    -- Packet H tier 1c: the supersession relation, in full.
    --
    -- memories.supersedes is a single nullable UUID, but one write can supersede
    -- several older values at once (a subject with three stale entries, or a
    -- consensus round that invalidates a set). Storing only one of them would
    -- make the relation lossy the moment it started being recorded at all.
    -- Widening the column to a JSON array instead would break its Zod type,
    -- rowToRecord, the partial index above and every existing reader --
    -- including buildConflictTagMap, which reads it as a scalar and is
    -- explicitly out of scope for this packet.
    --
    -- So: the scalar column keeps the PRIMARY superseded id, which is what the
    -- existing readers want and have never had, and this table carries every
    -- edge. Same shape Packet G used for assertion_slot_keys beside
    -- assertion_triples, and for the same reason.
    CREATE TABLE IF NOT EXISTS memory_supersedes (
      new_id TEXT NOT NULL,
      old_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      superseded_at TEXT NOT NULL,
      PRIMARY KEY (new_id, old_id),
      FOREIGN KEY (new_id) REFERENCES memories(id) ON DELETE CASCADE,
      FOREIGN KEY (old_id) REFERENCES memories(id) ON DELETE CASCADE
    );
    -- Reverse lookup: "what replaced this fact?" is the question a correction
    -- trail asks, and it reads old_id, which the PK cannot serve.
    CREATE INDEX IF NOT EXISTS idx_memory_supersedes_old ON memory_supersedes(old_id);
    CREATE INDEX IF NOT EXISTS idx_memory_supersedes_user ON memory_supersedes(user_id, superseded_at);

    -- F29 trust model. A write that is not approved invalidates nothing. The
    -- rows it would supersede are recorded here in the insert's transaction and
    -- applied when the row is confirmed, or dropped when it is rejected. Before
    -- this a quarantined write set invalid_at on approved facts at once, and
    -- rejecting it did not bring them back.
    CREATE TABLE IF NOT EXISTS pending_supersessions (
      new_id TEXT NOT NULL,
      old_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      supersede_at TEXT NOT NULL,
      at_source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      old_claim_sha256 TEXT,
      new_claim_sha256 TEXT,
      PRIMARY KEY (new_id, old_id),
      FOREIGN KEY (new_id) REFERENCES memories(id) ON DELETE CASCADE,
      FOREIGN KEY (old_id) REFERENCES memories(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_pending_supersessions_old ON pending_supersessions(old_id);
    CREATE INDEX IF NOT EXISTS idx_pending_supersessions_user ON pending_supersessions(user_id);

    -- F29 trust model. What an agent credential writes. A proposal is not a
    -- memory: it has no vector, triple, facet, tag or STONE message, and no
    -- read path serves it except the two review tools. Only the claim and the
    -- subject are kept. Accepting one runs the ordinary write then.
    CREATE TABLE IF NOT EXISTS memory_proposals (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      claim TEXT NOT NULL,
      subject TEXT NOT NULL,
      claim_hash TEXT NOT NULL,
      writer TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined')),
      created_at TEXT NOT NULL,
      decided_at TEXT,
      decided_by TEXT,
      decision_reason TEXT,
      memory_id TEXT,
      edited_claim TEXT,
      attempt_token TEXT,
      edited_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_memory_proposals_user_status ON memory_proposals(user_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_memories_permanence ON memories(permanence_status) WHERE deleted_at IS NULL;

    -- Hub-and-spoke indexes
    CREATE INDEX IF NOT EXISTS idx_memories_hub_id ON memories(hub_id) WHERE hub_id IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_resolution ON memories(resolution) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_hub_score ON memories(hub_score) WHERE hub_score > 0.5 AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_memory_type ON memories(memory_type) WHERE deleted_at IS NULL;

    -- Versioning indexes
    CREATE INDEX IF NOT EXISTS idx_memories_parent_version ON memories(parent_version_id) WHERE parent_version_id IS NOT NULL;

    -- Decay indexes
    CREATE INDEX IF NOT EXISTS idx_memories_storage_tier ON memories(storage_tier) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_frozen ON memories(frozen_at) WHERE frozen_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_decay ON memories(decay_score) WHERE deleted_at IS NULL AND storage_tier = 'active';

    -- FTS5 for lexical search (claim + subject, porter stemmer)
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      claim,
      subject,
      content='memories',
      content_rowid='rowid',
      tokenize='porter'
    );

    -- FTS sync triggers: keep FTS index in sync with memories table
    CREATE TRIGGER IF NOT EXISTS memories_fts_insert AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, claim, subject)
      VALUES (NEW.rowid, NEW.claim, NEW.subject);
    END;

    CREATE TRIGGER IF NOT EXISTS memories_fts_delete AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, claim, subject)
      VALUES ('delete', OLD.rowid, OLD.claim, OLD.subject);
    END;

    CREATE TRIGGER IF NOT EXISTS memories_fts_update AFTER UPDATE OF claim, subject ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, claim, subject)
      VALUES ('delete', OLD.rowid, OLD.claim, OLD.subject);
      INSERT INTO memories_fts(rowid, claim, subject)
      VALUES (NEW.rowid, NEW.claim, NEW.subject);
    END;

    -- Audit log (append-only, hash-chained)
    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      memory_id TEXT,
      action TEXT NOT NULL,
      details TEXT,
      previous_hash TEXT,
      hash TEXT NOT NULL,
      timestamp TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_memory_id ON audit_log(memory_id) WHERE memory_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);

    -- Spot check tracking
    CREATE TABLE IF NOT EXISTS spot_checks (
      memory_id TEXT PRIMARY KEY,
      flagged_at TEXT NOT NULL,
      reviewed_at TEXT,
      FOREIGN KEY (memory_id) REFERENCES memories(id)
    );

    -- System metadata (key-value store for circuit breaker, etc.)
    CREATE TABLE IF NOT EXISTS system_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Memory edges: hub-spoke links + cross-domain bridges (Novel Council: Fractal Hub-and-Spoke)
    CREATE TABLE IF NOT EXISTS memory_edges (
      id TEXT PRIMARY KEY,
      src_id TEXT NOT NULL,
      dst_id TEXT NOT NULL,
      edge_type TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      shared_principle TEXT,
      provenance_count INTEGER NOT NULL DEFAULT 1,
      auto_discovered INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_validated_at TEXT NOT NULL,

      CHECK (edge_type IN ('hub-spoke', 'cross-domain', 'causal-cause', 'causal-effect')),
      CHECK (weight >= 0.0 AND weight <= 1.0),
      FOREIGN KEY (src_id) REFERENCES memories(id),
      FOREIGN KEY (dst_id) REFERENCES memories(id)
    );

    CREATE INDEX IF NOT EXISTS idx_edges_src ON memory_edges(src_id);
    CREATE INDEX IF NOT EXISTS idx_edges_dst ON memory_edges(dst_id);
    CREATE INDEX IF NOT EXISTS idx_edges_type ON memory_edges(edge_type);
    CREATE INDEX IF NOT EXISTS idx_edges_principle ON memory_edges(shared_principle) WHERE shared_principle IS NOT NULL;

    -- Structural tags for cross-domain discovery (Novel Council: Fractal Hub-and-Spoke)
    CREATE TABLE IF NOT EXISTS structural_tags (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      strength REAL NOT NULL DEFAULT 1.0,
      created_at TEXT NOT NULL,

      CHECK (strength >= 0.0 AND strength <= 1.0),
      FOREIGN KEY (memory_id) REFERENCES memories(id)
    );

    CREATE INDEX IF NOT EXISTS idx_tags_memory ON structural_tags(memory_id);
    CREATE INDEX IF NOT EXISTS idx_tags_tag ON structural_tags(tag);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_unique ON structural_tags(memory_id, tag);

    -- Hub stats materialized helper (Novel Council: Fractal Hub-and-Spoke)
    CREATE TABLE IF NOT EXISTS hub_stats (
      hub_id TEXT PRIMARY KEY,
      spoke_count INTEGER NOT NULL DEFAULT 0,
      reuse_count INTEGER NOT NULL DEFAULT 0,
      contradiction_count INTEGER NOT NULL DEFAULT 0,
      last_computed_at TEXT NOT NULL,
      FOREIGN KEY (hub_id) REFERENCES memories(id)
    );

    -- Inhibition edges: anti-memories (Novel Council: Inhibitory Memory)
    CREATE TABLE IF NOT EXISTS inhibition_edges (
      id TEXT PRIMARY KEY,
      src_id TEXT NOT NULL,
      dst_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'global',
      strength REAL NOT NULL DEFAULT 1.0,
      ttl TEXT,
      created_at TEXT NOT NULL,

      CHECK (strength >= 0.0 AND strength <= 1.0),
      CHECK (scope IN ('global', 'project', 'session')),
      FOREIGN KEY (src_id) REFERENCES memories(id),
      FOREIGN KEY (dst_id) REFERENCES memories(id)
    );

    CREATE INDEX IF NOT EXISTS idx_inhibit_dst ON inhibition_edges(dst_id);
    CREATE INDEX IF NOT EXISTS idx_inhibit_src ON inhibition_edges(src_id);

    -- Procedures table: procedural memory (Novel Council: Procedural Capsules)
    CREATE TABLE IF NOT EXISTS procedures (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL,
      trigger_pattern TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      compliance_rate REAL NOT NULL DEFAULT 0.0,
      correction_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,

      CHECK (compliance_rate >= 0.0 AND compliance_rate <= 1.0),
      FOREIGN KEY (memory_id) REFERENCES memories(id)
    );

    CREATE INDEX IF NOT EXISTS idx_procedures_memory ON procedures(memory_id);
    CREATE INDEX IF NOT EXISTS idx_procedures_trigger ON procedures(trigger_pattern);

    -- Self-play evaluation results (Novel Council: Self-Play Evaluation)
    CREATE TABLE IF NOT EXISTS self_play_results (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      query TEXT NOT NULL,
      expected_memory_id TEXT,
      actual_memory_id TEXT,
      passed INTEGER NOT NULL DEFAULT 0,
      score_gap REAL NOT NULL DEFAULT 0,
      details TEXT,
      FOREIGN KEY (run_id) REFERENCES self_play_runs(id)
    );

    CREATE INDEX IF NOT EXISTS idx_selfplay_run ON self_play_results(run_id);

    -- Priming cache: ephemeral per-session activation (Novel Council: Anticipatory + Priming)
    CREATE TABLE IF NOT EXISTS priming_cache (
      session_id TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      activation_score REAL NOT NULL DEFAULT 1.0,
      created_at TEXT NOT NULL,
      decay_rate REAL NOT NULL DEFAULT 0.1,

      PRIMARY KEY (session_id, memory_id),
      FOREIGN KEY (memory_id) REFERENCES memories(id)
    );

    CREATE INDEX IF NOT EXISTS idx_priming_session ON priming_cache(session_id);

    -- Tags (many-to-many)
    CREATE TABLE IF NOT EXISTS memory_tags (
      memory_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY (memory_id, tag),
      FOREIGN KEY (memory_id) REFERENCES memories(id)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_tags_tag ON memory_tags(tag);

    -- Hubs (fractal hub-and-spoke)
    CREATE TABLE IF NOT EXISTS memory_hubs (
      id TEXT PRIMARY KEY,
      claim TEXT NOT NULL,
      hub_type TEXT NOT NULL DEFAULT 'principle',
      created_at TEXT NOT NULL,
      access_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS hub_links (
      memory_id TEXT NOT NULL,
      hub_id TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      PRIMARY KEY (memory_id, hub_id),
      FOREIGN KEY (memory_id) REFERENCES memories(id),
      FOREIGN KEY (hub_id) REFERENCES memory_hubs(id)
    );
    CREATE INDEX IF NOT EXISTS idx_hub_links_hub ON hub_links(hub_id);

    -- Memory versions
    CREATE TABLE IF NOT EXISTS memory_versions (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL,
      claim TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      reason TEXT NOT NULL,
      FOREIGN KEY (memory_id) REFERENCES memories(id)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_versions_memory ON memory_versions(memory_id);

    -- Constraints
    CREATE TABLE IF NOT EXISTS memory_constraints (
      id TEXT PRIMARY KEY,
      claim TEXT NOT NULL,
      constraint_type TEXT NOT NULL DEFAULT 'hard',
      priority INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    -- Self-play runs
    CREATE TABLE IF NOT EXISTS self_play_runs (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      queries_generated INTEGER NOT NULL DEFAULT 0,
      retrievals_passed INTEGER NOT NULL DEFAULT 0,
      retrievals_failed INTEGER NOT NULL DEFAULT 0,
      notes TEXT
    );
    -- ============================================================
    -- R11: Fact Facets (annotation layer for episodes/state packs)
    -- ============================================================
    CREATE TABLE IF NOT EXISTS fact_facets (
      fact_id TEXT PRIMARY KEY,
      primary_subject TEXT NOT NULL,
      mentioned_subjects TEXT,
      fact_kind TEXT NOT NULL,
      topic_key TEXT,
      slot_group TEXT,
      slot_key TEXT,
      event_time TEXT,
      turn_span_start INTEGER,
      turn_span_end INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_facets_subject ON fact_facets(primary_subject);
    CREATE INDEX IF NOT EXISTS idx_facets_topic ON fact_facets(topic_key);
    CREATE INDEX IF NOT EXISTS idx_facets_kind ON fact_facets(fact_kind);
    CREATE INDEX IF NOT EXISTS idx_facets_slot ON fact_facets(slot_group, slot_key);

    -- R11: Episodes
    CREATE TABLE IF NOT EXISTS episodes (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      timeframe_start TEXT,
      timeframe_end TEXT,
      session_source TEXT,
      fact_count INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_episodes_subject ON episodes(subject);
    CREATE INDEX IF NOT EXISTS idx_episodes_timeframe ON episodes(timeframe_start);

    CREATE TABLE IF NOT EXISTS episode_facts (
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      fact_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      PRIMARY KEY (episode_id, fact_id)
    );
    CREATE INDEX IF NOT EXISTS idx_episode_facts_fact ON episode_facts(fact_id);

    -- R11: State Packs
    CREATE TABLE IF NOT EXISTS state_packs (
      id TEXT PRIMARY KEY,
      subject TEXT UNIQUE NOT NULL,
      updated_at TEXT DEFAULT (datetime('now')),
      version INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS state_pack_slots (
      id TEXT PRIMARY KEY,
      pack_id TEXT NOT NULL REFERENCES state_packs(id),
      slot_type TEXT NOT NULL,
      slot_key TEXT NOT NULL,
      slot_value TEXT NOT NULL,
      is_stale INTEGER DEFAULT 0,
      is_conflicted INTEGER DEFAULT 0,
      source_fact_id TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_slots_pack ON state_pack_slots(pack_id);
    CREATE INDEX IF NOT EXISTS idx_slots_type ON state_pack_slots(slot_type);
    CREATE INDEX IF NOT EXISTS idx_slots_stale ON state_pack_slots(is_stale);

    -- R11: Summaries
    CREATE TABLE IF NOT EXISTS summaries (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      topic TEXT NOT NULL,
      granularity TEXT NOT NULL,
      time_period_start TEXT,
      time_period_end TEXT,
      summary_text TEXT NOT NULL,
      source_episode_ids TEXT,
      fact_count INTEGER NOT NULL,
      version INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_summaries_subject ON summaries(subject, topic);

    -- R11: Bridge Facts
    CREATE TABLE IF NOT EXISTS bridge_facts (
      id TEXT PRIMARY KEY,
      subject_a TEXT NOT NULL,
      subject_b TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      episode_id TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_pair ON bridge_facts(subject_a, subject_b);

    -- ============================================================
    -- V2 Phase 1a: Claims Graph (council R17)
    -- Tables: entities, entity_aliases, claims, claim_links, current_fact_cache
    -- Feature flag: CLAIMS_GRAPH_ENABLED (default false, checked in write/read paths)
    -- Safe to migrate: write/read code does not touch these tables until Phase 1b+.
    -- Baseline guard: 62.8 LOCOMO must not regress. If it does, the DOWN migration
    -- in migrations-v2-down.sql restores the pre-V2 schema.
    -- ============================================================

    -- Canonical entity record (one row per resolved entity)
    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      canonical_key TEXT NOT NULL,
      display_name TEXT NOT NULL,
      entity_type TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_entities_canonical_key ON entities(canonical_key);
    CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(entity_type) WHERE entity_type IS NOT NULL;

    -- Entity aliases: surface form → canonical entity (many-to-one)
    CREATE TABLE IF NOT EXISTS entity_aliases (
      id TEXT PRIMARY KEY,
      entity_id TEXT NOT NULL,
      alias TEXT NOT NULL,
      alias_normalized TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'extraction',
      confidence REAL NOT NULL DEFAULT 1.0,
      created_at TEXT NOT NULL,

      CHECK (confidence >= 0.0 AND confidence <= 1.0),
      CHECK (source IN ('extraction', 'user-confirmed', 'inferred', 'imported')),
      FOREIGN KEY (entity_id) REFERENCES entities(id)
    );
    CREATE INDEX IF NOT EXISTS idx_aliases_entity ON entity_aliases(entity_id);
    CREATE INDEX IF NOT EXISTS idx_aliases_lookup ON entity_aliases(alias_normalized);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_aliases_normalized_unique
      ON entity_aliases(alias_normalized, entity_id);

    -- Claims: the edge. subject-predicate-object with temporal anchor.
    -- claim_type:
    --   event    , something happened (Alice moved to Seattle in March)
    --   state    , durable attribute (Alice lives in Seattle, valid_from=March)
    --   attribute, intrinsic property (Alice has blue eyes)
    --   opinion  , subjective view (Alice thinks Bob is funny)
    -- temporal_anchor_kind ladder (spec §Claims-as-edges):
    --   exact            , fully resolved timestamp
    --   relative_resolved, "last March" normalized against utterance time
    --   event_relative   , "after they met" anchored to another claim
    --   utterance        , inferred from when the statement was made
    --   unknown          , no temporal signal
    CREATE TABLE IF NOT EXISTS claims (
      id TEXT PRIMARY KEY,
      claim_type TEXT NOT NULL,
      predicate TEXT NOT NULL,
      subject_entity_id TEXT NOT NULL,
      object_entity_id TEXT,
      object_literal TEXT,

      valid_from TEXT,
      valid_to TEXT,
      asserted_at TEXT,
      temporal_anchor_kind TEXT NOT NULL DEFAULT 'unknown',

      confidence REAL NOT NULL DEFAULT 1.0,
      trust_class TEXT NOT NULL DEFAULT 'auto-approved',
      source_memory_id TEXT,
      source_hash TEXT NOT NULL,

      supersedes_claim_id TEXT,
      deleted_at TEXT,

      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,

      CHECK (claim_type IN ('event', 'state', 'attribute', 'opinion')),
      CHECK (temporal_anchor_kind IN ('exact', 'relative_resolved', 'event_relative', 'utterance', 'unknown')),
      CHECK (confidence >= 0.0 AND confidence <= 1.0),
      CHECK (trust_class IN ('confirmed', 'auto-approved', 'quarantined', 'rejected')),
      CHECK (object_entity_id IS NOT NULL OR object_literal IS NOT NULL),
      FOREIGN KEY (subject_entity_id) REFERENCES entities(id),
      FOREIGN KEY (object_entity_id) REFERENCES entities(id),
      FOREIGN KEY (supersedes_claim_id) REFERENCES claims(id),
      FOREIGN KEY (source_memory_id) REFERENCES memories(id)
    );

    -- Indexes per spec (SPO, subject+predicate+time, object+predicate)
    CREATE INDEX IF NOT EXISTS idx_claims_spo
      ON claims(subject_entity_id, predicate, object_entity_id)
      WHERE deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_claims_subject_predicate_time
      ON claims(subject_entity_id, predicate, valid_from DESC)
      WHERE deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_claims_object_predicate
      ON claims(object_entity_id, predicate)
      WHERE object_entity_id IS NOT NULL AND deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_claims_type
      ON claims(claim_type) WHERE deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_claims_predicate_type
      ON claims(predicate, claim_type) WHERE deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_claims_source_memory
      ON claims(source_memory_id)
      WHERE source_memory_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_claims_supersedes
      ON claims(supersedes_claim_id)
      WHERE supersedes_claim_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_claims_trust_class
      ON claims(trust_class) WHERE deleted_at IS NULL;

    -- Claim links: edges between claims (derived_state, causes, contradicts, supports)
    -- Most common: event claim → derived_state claim, created at write time.
    CREATE TABLE IF NOT EXISTS claim_links (
      id TEXT PRIMARY KEY,
      src_claim_id TEXT NOT NULL,
      dst_claim_id TEXT NOT NULL,
      link_type TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      created_at TEXT NOT NULL,

      CHECK (link_type IN ('derived_state', 'causes', 'contradicts', 'supports')),
      CHECK (confidence >= 0.0 AND confidence <= 1.0),
      FOREIGN KEY (src_claim_id) REFERENCES claims(id),
      FOREIGN KEY (dst_claim_id) REFERENCES claims(id)
    );
    CREATE INDEX IF NOT EXISTS idx_claim_links_src ON claim_links(src_claim_id);
    CREATE INDEX IF NOT EXISTS idx_claim_links_dst ON claim_links(dst_claim_id);
    CREATE INDEX IF NOT EXISTS idx_claim_links_type ON claim_links(link_type);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_claim_links_unique
      ON claim_links(src_claim_id, dst_claim_id, link_type);

    -- Current-fact cache: materialized current state per (subject, predicate).
    -- Rebuilt at write time when a new state claim supersedes an older one.
    -- Fast path for lookup+current+scalar queries (spec §Current-state cache).
    CREATE TABLE IF NOT EXISTS current_fact_cache (
      subject_entity_id TEXT NOT NULL,
      predicate TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      valid_from TEXT,
      confidence REAL NOT NULL DEFAULT 1.0,
      updated_at TEXT NOT NULL,

      PRIMARY KEY (subject_entity_id, predicate),
      CHECK (confidence >= 0.0 AND confidence <= 1.0),
      FOREIGN KEY (subject_entity_id) REFERENCES entities(id),
      FOREIGN KEY (claim_id) REFERENCES claims(id)
    );
    CREATE INDEX IF NOT EXISTS idx_current_fact_predicate ON current_fact_cache(predicate);
    CREATE INDEX IF NOT EXISTS idx_current_fact_claim ON current_fact_cache(claim_id);

    -- Wedge 3: Materializer. Versioned extraction-policy registry plus a
    -- durable projection cache keyed by (stone_window, policy_id, asOf_minute).
    -- Schema is W3/W4 forward-compatible: adjudication_state JSON column
    -- holds the binary detectInjection decision in W3, and the calibrated
    -- model score + expanded reason_codes in W4 -- no migration needed.
    CREATE TABLE IF NOT EXISTS materialization_policies (
      policy_id       TEXT PRIMARY KEY,
      version         INTEGER NOT NULL,
      prompt_template TEXT NOT NULL,
      model_id        TEXT NOT NULL,
      params          TEXT,
      created_at      TEXT NOT NULL,
      retired_at      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mat_policies_active ON materialization_policies(retired_at);

    CREATE TABLE IF NOT EXISTS materializations (
      cache_key          TEXT PRIMARY KEY,
      policy_id          TEXT NOT NULL,
      stone_window_start INTEGER,
      stone_window_end   INTEGER,
      conversation_id    TEXT,
      asof_anchor        TEXT,
      assertions         TEXT NOT NULL,
      adjudication_state TEXT NOT NULL,
      cost_usd           REAL NOT NULL DEFAULT 0,
      created_at         TEXT NOT NULL,
      last_accessed_at   TEXT NOT NULL,
      hit_count          INTEGER NOT NULL DEFAULT 0,
      stale_at           TEXT,
      FOREIGN KEY (policy_id) REFERENCES materialization_policies(policy_id)
    );
    CREATE INDEX IF NOT EXISTS idx_mat_conv ON materializations(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_mat_policy ON materializations(policy_id);
    CREATE INDEX IF NOT EXISTS idx_mat_stale ON materializations(stale_at);
    CREATE INDEX IF NOT EXISTS idx_mat_window ON materializations(conversation_id, stone_window_start, stone_window_end);
    CREATE INDEX IF NOT EXISTS idx_mat_last_accessed ON materializations(last_accessed_at);

  `);

  // Migration: add permanence_status column to existing databases
  const columns = db.pragma('table_info(memories)') as { name: string }[];
  const hasPermanence = columns.some((c) => c.name === 'permanence_status');
  if (!hasPermanence) {
    db.exec(`ALTER TABLE memories ADD COLUMN permanence_status TEXT NOT NULL DEFAULT 'provisional'`);
  }

  // Migration: Novel Council schema additions
  const hasHubId = columns.some((c) => c.name === 'hub_id');
  if (!hasHubId) {
    db.exec(`ALTER TABLE memories ADD COLUMN hub_id TEXT`);
    db.exec(`ALTER TABLE memories ADD COLUMN hub_score REAL NOT NULL DEFAULT 0.0`);
    db.exec(`ALTER TABLE memories ADD COLUMN resolution INTEGER NOT NULL DEFAULT 3`);
    db.exec(`ALTER TABLE memories ADD COLUMN memory_type TEXT NOT NULL DEFAULT 'declarative'`);
    db.exec(`ALTER TABLE memories ADD COLUMN version_number INTEGER NOT NULL DEFAULT 1`);
    db.exec(`ALTER TABLE memories ADD COLUMN parent_version_id TEXT`);
    db.exec(`ALTER TABLE memories ADD COLUMN frozen_at TEXT`);
    db.exec(`ALTER TABLE memories ADD COLUMN decay_score REAL NOT NULL DEFAULT 1.0`);
    db.exec(`ALTER TABLE memories ADD COLUMN storage_tier TEXT NOT NULL DEFAULT 'active'`);
  }

  // Migration: Packet 2a inhibitory/interference/causal columns
  const refreshedCols = db.pragma('table_info(memories)') as { name: string }[];
  if (!refreshedCols.some((c) => c.name === 'is_inhibitory')) {
    db.exec(`ALTER TABLE memories ADD COLUMN is_inhibitory INTEGER NOT NULL DEFAULT 0`);
    db.exec(`ALTER TABLE memories ADD COLUMN inhibition_target TEXT`);
    db.exec(`ALTER TABLE memories ADD COLUMN interference_status TEXT NOT NULL DEFAULT 'active'`);
    db.exec(`ALTER TABLE memories ADD COLUMN correction_count INTEGER NOT NULL DEFAULT 0`);
    db.exec(`ALTER TABLE memories ADD COLUMN is_frozen INTEGER NOT NULL DEFAULT 0`);
    db.exec(`ALTER TABLE memories ADD COLUMN caused_by TEXT`);
    db.exec(`ALTER TABLE memories ADD COLUMN leads_to TEXT`);
  }

  // Migration: canonical fact columns (Packet 2b / STONE)
  const cols2b = db.pragma('table_info(memories)') as { name: string }[];
  if (!cols2b.some((c) => c.name === 'canonical_fact_id')) {
    db.exec(`ALTER TABLE memories ADD COLUMN canonical_fact_id TEXT`);
    db.exec(`ALTER TABLE memories ADD COLUMN is_canonical INTEGER NOT NULL DEFAULT 1`);
  }

  // Novel indexes (Packet 2a)
  const idxCheck = db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name=?`);
  if (!idxCheck.get('idx_memories_inhibitory')) {
    db.exec(
      `CREATE INDEX idx_memories_inhibitory ON memories(is_inhibitory) WHERE is_inhibitory = 1 AND deleted_at IS NULL`,
    );
    db.exec(`CREATE INDEX idx_memories_interference ON memories(interference_status) WHERE deleted_at IS NULL`);
    db.exec(`CREATE INDEX idx_memories_is_frozen ON memories(is_frozen) WHERE is_frozen = 1 AND deleted_at IS NULL`);
    db.exec(
      `CREATE INDEX idx_memories_caused_by ON memories(caused_by) WHERE caused_by IS NOT NULL AND deleted_at IS NULL`,
    );
    db.exec(
      `CREATE INDEX idx_memories_leads_to ON memories(leads_to) WHERE leads_to IS NOT NULL AND deleted_at IS NULL`,
    );
  }

  // Migration: recreate self_play_results if it has the old Packet 1 schema
  const spCols = db.pragma('table_info(self_play_results)') as { name: string }[];
  if (spCols.length > 0 && !spCols.some((c) => c.name === 'run_id')) {
    db.exec(`DROP TABLE IF EXISTS self_play_results`);
    db.exec(`
      CREATE TABLE self_play_results (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        query TEXT NOT NULL,
        expected_memory_id TEXT,
        actual_memory_id TEXT,
        passed INTEGER NOT NULL DEFAULT 0,
        score_gap REAL NOT NULL DEFAULT 0,
        details TEXT,
        FOREIGN KEY (run_id) REFERENCES self_play_runs(id)
      )
    `);
    db.exec(`CREATE INDEX idx_selfplay_run ON self_play_results(run_id)`);
  }

  // ============================================================
  // Packet 0: User-scoped requests
  // Add user_id partition column + indexes to top-level row tables.
  // Existing rows backfill to 'system' via DEFAULT during ALTER.
  // V2 graph tables (claims, entities, claim_links, current_fact_cache,
  // entity_aliases) are intentionally not scoped here, they are
  // feature-flag OFF in production. Defer to a later packet.
  // state_packs UNIQUE(subject) is preserved (state_packs are flag-OFF;
  // single-tenant invariant holds). Composite UNIQUE(user_id, subject)
  // lands when per-user state packs ship.
  // ============================================================
  for (const table of ['memories', 'audit_log', 'episodes', 'state_packs', 'summaries']) {
    const tcols = db.pragma(`table_info(${table})`) as { name: string }[];
    if (tcols.length === 0) continue; // table doesn't exist yet (shouldn't happen, runs after CREATE TABLE block)
    if (!tcols.some((c) => c.name === 'user_id')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN user_id TEXT NOT NULL DEFAULT 'system'`);
    }
  }

  // External_ref idempotency column for memories (caller-controlled dedup).
  const memCols = db.pragma('table_info(memories)') as { name: string }[];
  if (!memCols.some((c) => c.name === 'external_ref')) {
    db.exec(`ALTER TABLE memories ADD COLUMN external_ref TEXT`);
  }

  // User-scoped indexes (idempotent).
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memories_user
      ON memories(user_id) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_user_subject
      ON memories(user_id, subject) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_user_review
      ON memories(user_id, review_status) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_audit_user
      ON audit_log(user_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_episodes_user
      ON episodes(user_id, subject);
    CREATE INDEX IF NOT EXISTS idx_summaries_user
      ON summaries(user_id, subject, topic);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_user_external_ref
      ON memories(user_id, external_ref) WHERE external_ref IS NOT NULL;
  `);

  // Migration: Packet A bi-temporal columns + entity_index denormalized table.
  // Idempotent. Safe to re-run on existing databases.
  const colsPacketA = db.pragma('table_info(memories)') as { name: string }[];
  if (!colsPacketA.some((c) => c.name === 'valid_at')) {
    db.exec(`ALTER TABLE memories ADD COLUMN valid_at TEXT`);
    db.exec(`ALTER TABLE memories ADD COLUMN invalid_at TEXT`);
    db.exec(`UPDATE memories SET valid_at = created_at WHERE valid_at IS NULL`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_invalid_at ON memories(invalid_at)`);
  }

  // Packet C3 / Bug 3: persona flag for skin-persona retrieval boost.
  // Idempotent. Safe to re-run on existing databases.
  const colsPacketC3 = db.pragma('table_info(memories)') as { name: string }[];
  if (!colsPacketC3.some((c) => c.name === 'persona')) {
    db.exec(`ALTER TABLE memories ADD COLUMN persona INTEGER NOT NULL DEFAULT 0`);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_memories_user_persona ON memories(user_id, persona) WHERE persona = 1 AND deleted_at IS NULL`,
    );
  }

  // S86 (F-D2-3): canonical_subject for an indexed, complete supersession scan.
  // The old conflict scan was searchFTS(subject, 20): top-20 BM25 hits on the
  // subject token, so at scale the true conflicting fact ranks below the cut and
  // supersession is silently skipped. Persisting normalizeSubject(subject) lets
  // findConflicts do an indexed, current-only lookup with no top-N cap, and lets
  // synonym surfaces ("city" / "location") collapse to one canonical key.
  // Idempotent. Safe to re-run on existing databases.
  const colsS86 = db.pragma('table_info(memories)') as { name: string }[];
  if (!colsS86.some((c) => c.name === 'canonical_subject')) {
    db.exec(`ALTER TABLE memories ADD COLUMN canonical_subject TEXT`);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_memories_user_canonical_subject ON memories(user_id, canonical_subject) WHERE deleted_at IS NULL`,
    );
    // Backfill existing rows in JS (one-time, bounded) so historical facts are
    // reachable by the new canonical scan, not just rows written after upgrade.
    // Mirrors the valid_at backfill above; uses the same normalizer as the write
    // path so backfilled and freshly-written values are identical.
    const toBackfill = db.prepare(`SELECT id, subject FROM memories WHERE canonical_subject IS NULL`).all() as {
      id: string;
      subject: string;
    }[];
    if (toBackfill.length > 0) {
      const setCanonical = db.prepare(`UPDATE memories SET canonical_subject = @canonical WHERE id = @id`);
      const run = db.transaction((rows: { id: string; subject: string }[]) => {
        for (const r of rows) setCanonical.run({ id: r.id, canonical: normalizeSubject(r.subject) });
      });
      run(toBackfill);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_index (
      entity_text TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      user_id TEXT NOT NULL DEFAULT 'system',
      created_at TEXT NOT NULL,
      PRIMARY KEY (entity_text, memory_id),
      FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
    );
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_index_text ON entity_index(entity_text, user_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_index_memory ON entity_index(memory_id)`);

  // S86 backfill (idempotent, runs every boot in milliseconds): entity_index
  // rows were written under the 'system' default while their memories belong
  // to real users, and primary entities were stored only as full composites
  // ("name:facet") that a bare query entity can never equal-match (brain
  // #4116). Fix ownership first, then materialize the bare name-segment
  // rows under the corrected owner. OR IGNORE rides the (entity_text,
  // memory_id) primary key.
  db.exec(`
    UPDATE entity_index SET user_id = (
      SELECT m.user_id FROM memories m WHERE m.id = entity_index.memory_id
    )
    WHERE user_id = 'system' AND EXISTS (
      SELECT 1 FROM memories m
      WHERE m.id = entity_index.memory_id AND m.user_id != 'system'
    )
  `);
  db.exec(`
    INSERT OR IGNORE INTO entity_index (entity_text, memory_id, is_primary, user_id, created_at)
    SELECT substr(entity_text, 1, instr(entity_text, ':') - 1), memory_id, 1, user_id, created_at
    FROM entity_index
    WHERE is_primary = 1 AND instr(entity_text, ':') > 1
  `);

  // S59 / TEMPR: nullable session_id + episode_id columns on memories for direct
  // pre-rerank filter speed at retrieval time. Distinct from the normalized
  // episodes / episode_facts tables, those are write-side structure; these are
  // read-side speed. Populated by writers that have session context (DialSim);
  // production users will leave NULL and the filter degrades gracefully.
  const colsTempr = db.pragma('table_info(memories)') as { name: string }[];
  if (!colsTempr.some((c) => c.name === 'session_id')) {
    db.exec(`ALTER TABLE memories ADD COLUMN session_id TEXT`);
  }
  if (!colsTempr.some((c) => c.name === 'episode_id')) {
    db.exec(`ALTER TABLE memories ADD COLUMN episode_id TEXT`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_session ON memories(session_id) WHERE session_id IS NOT NULL`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_episode ON memories(episode_id) WHERE episode_id IS NOT NULL`);

  // S93: origin columns. WHERE a fact came from, as opposed to how it was
  // classified. `provenance` is a four-value enum and the input `source` is a
  // three-value enum; neither can hold "the Tuesday standup" or "invoice
  // 4471.pdf". Three explicit nullable columns rather than one JSON blob so
  // origin_label stays indexable, which is what a per-source query needs.
  // NULL on every pre-S93 row and on any write whose caller knows no origin.
  const colsOrigin = db.pragma('table_info(memories)') as { name: string }[];
  if (!colsOrigin.some((c) => c.name === 'origin_label')) {
    db.exec(`ALTER TABLE memories ADD COLUMN origin_label TEXT`);
  }
  if (!colsOrigin.some((c) => c.name === 'origin_uri')) {
    db.exec(`ALTER TABLE memories ADD COLUMN origin_uri TEXT`);
  }
  if (!colsOrigin.some((c) => c.name === 'origin_observed_at')) {
    db.exec(`ALTER TABLE memories ADD COLUMN origin_observed_at TEXT`);
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_memories_origin_label
       ON memories(user_id, origin_label) WHERE origin_label IS NOT NULL`,
  );

  // D399-4: the claim a pending supersession was weighed against, as a hash.
  // Approval retires the old fact only while it still says this. NULL on rows
  // recorded before the column existed, which are applied as before.
  const colsPending = db.pragma('table_info(pending_supersessions)') as { name: string }[];
  if (!colsPending.some((c) => c.name === 'old_claim_sha256')) {
    db.exec(`ALTER TABLE pending_supersessions ADD COLUMN old_claim_sha256 TEXT`);
  }
  // Codex 4589141984: the claim of the pending row itself when the supersession was
  // recorded. Correcting the row before it is confirmed changes it, and the
  // supersession was computed for the original text. NULL applies as before.
  if (!colsPending.some((c) => c.name === 'new_claim_sha256')) {
    db.exec(`ALTER TABLE pending_supersessions ADD COLUMN new_claim_sha256 TEXT`);
  }

  // D399-3: the exact text an accept approved, stored with the decision. A
  // database created at an earlier head of this table has no such column.
  const colsProposals = db.pragma('table_info(memory_proposals)') as { name: string }[];
  if (!colsProposals.some((c) => c.name === 'edited_claim')) {
    db.exec(`ALTER TABLE memory_proposals ADD COLUMN edited_claim TEXT`);
  }
  // D399-2: which accept attempt holds the decision (see decideProposal).
  if (!colsProposals.some((c) => c.name === 'attempt_token')) {
    db.exec(`ALTER TABLE memory_proposals ADD COLUMN attempt_token TEXT`);
  }
  // PR 399 (Opus check M3): who wrote the edited text, stored in the same UPDATE as
  // edited_claim, so the two-party rule reads a column and not the audit text.
  if (!colsProposals.some((c) => c.name === 'edited_by')) {
    db.exec(`ALTER TABLE memory_proposals ADD COLUMN edited_by TEXT`);
  }
  // PR 399 class close: the store itself refuses a proposal value past its
  // retention bound, whichever statement wrote it. After the columns exist,
  // because the triggers name every column.
  installProposalBounds(db);

  // S94: the read path calls getRecentCorrections on EVERY retrieval, and its
  // cost was a function of total row count rather than of how many corrections
  // exist. This partial index carries only invalidated rows, which is a small
  // fraction of any store, and serves both halves of the rewritten query: the
  // existence guard (user_id lookup) and the corrected-subject set (user_id,
  // subject). A store with no corrections answers from an empty index instead
  // of scanning the table.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_memories_invalidated
       ON memories(user_id, subject) WHERE invalid_at IS NOT NULL AND deleted_at IS NULL`,
  );

  // D1 + A7 (S72): additive-only audit columns for write-time temporal resolution.
  // raw_claim preserves the original phrasing when the resolver mutates a claim;
  // normalization stores the audit JSON. Both NULL when no mutation happened
  // (the common case). See src/inject/temporal-parse-ir.ts.
  const colsTemporal = db.pragma('table_info(memories)') as { name: string }[];
  if (!colsTemporal.some((c) => c.name === 'raw_claim')) {
    db.exec(`ALTER TABLE memories ADD COLUMN raw_claim TEXT`);
  }
  if (!colsTemporal.some((c) => c.name === 'normalization')) {
    db.exec(`ALTER TABLE memories ADD COLUMN normalization TEXT`);
  }

  // Wedge 2 (S74): assertion_triples, typed (subject, predicate, object)
  // index over assertions, populated at write time by the hybrid decomposer
  // in src/plan/triples.ts. The plan executor's lookup operator reads from
  // idx_triple_sp / idx_triple_op. The CHECK enforces that every row has
  // either a parsed predicate or a fallback object_literal (the decomposer
  // emits a fallback row when no grammar pattern matches). conflict_set_id
  // is the lexicographically-lowest assertion_id in the conflict cluster,
  // so idx_triple_conflict turns "list every triple in this cluster" into
  // an O(log n) equality lookup. See docs/internal/WEDGE_2_PACKET.md §3.
  db.exec(`
    CREATE TABLE IF NOT EXISTS assertion_triples (
      assertion_id    TEXT NOT NULL,
      subject         TEXT NOT NULL,
      predicate       TEXT,
      object          TEXT,
      object_literal  TEXT,
      valid_from      TEXT,
      valid_to        TEXT,
      confidence      REAL,
      conflict_set_id TEXT,
      created_at      TEXT NOT NULL,
      FOREIGN KEY (assertion_id) REFERENCES memories(id) ON DELETE CASCADE,
      CHECK (predicate IS NOT NULL OR object_literal IS NOT NULL),
      CHECK (confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0))
    );
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_triple_sp        ON assertion_triples(subject, predicate)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_triple_op        ON assertion_triples(object, predicate)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_triple_conflict  ON assertion_triples(conflict_set_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_triple_subject   ON assertion_triples(subject)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_triple_assertion ON assertion_triples(assertion_id)`);

  // Packet D: canonical grouping key, `entities.canonical_key + '::' + slot`.
  // Nullable and never backfilled at boot: the backfill is flag gated and
  // potentially expensive, so it stays an opt in CLI
  // (scripts/backfill-slot-keys.ts). Written at write time only when
  // SLOT_KEY_ENABLED=true, so with the flag unset every existing path is byte
  // identical and the column stays null, which is what makes this ablatable.
  //
  // NULL means "not comparable", which is deliberately NOT the same as a
  // residual 'other' bucket. See the argument on buildSlotKey in
  // src/plan/slot-vocabulary.ts: a key that groups an entity's entire
  // unclassified tail is worse than no key at all.
  //
  // Distinct from `fact_facets.slot_key` and `episodes.slot_key`, which are
  // facet slots within a fact kind and have no entity half. The two are never
  // joined and the column is always table qualified.
  //
  // Nothing in this packet READS this column.
  const colsSlotKey = db.pragma('table_info(assertion_triples)') as { name: string }[];
  if (!colsSlotKey.some((c) => c.name === 'slot_key')) {
    db.exec(`ALTER TABLE assertion_triples ADD COLUMN slot_key TEXT`);
  }
  // Outside the guard so it self heals on a database where the column exists but
  // the index was dropped. Partial, so it costs nothing while the flag is off.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_triple_slot_key ON assertion_triples(slot_key) WHERE slot_key IS NOT NULL`);

  // Packet G: every resolvable candidate, not one per assertion.
  //
  // The classifier offers a mean of 3.00 candidates per memory and
  // `assertion_triples.slot_key` can hold exactly one, so 17 of 24 superseding-pair
  // misses were COVERAGE misses rather than disagreements. This table holds the rest.
  //
  // `assertion_triples.slot_key` keeps holding the rank 0 key and is NOT touched, so
  // every existing reader keeps its current behaviour and the whole packet is
  // reversible by ignoring one table.
  //
  // `rank` is the classifier's ordering, most load-bearing first, with rank 0 being
  // the candidate `pair` selected (which is not necessarily the model's first: the
  // keyable-candidate rule reorders). A candidate that does not resolve leaves a GAP
  // in the ranks rather than renumbering, because renumbering would claim the model
  // ranked something it did not.
  //
  // `user_id` is denormalized from `memories.user_id` for the same reason
  // `entity_index` denormalizes it: `assertion_triples` has none and every scoped
  // read would otherwise need the join.
  //
  // Nothing READS this table. Written only by scripts/backfill-slot-keys.ts under
  // --multi-key, which is default off.
  db.exec(`
    CREATE TABLE IF NOT EXISTS assertion_slot_keys (
      assertion_id TEXT NOT NULL,
      slot_key     TEXT NOT NULL,
      rank         INTEGER NOT NULL,
      user_id      TEXT NOT NULL DEFAULT 'system',
      created_at   TEXT NOT NULL,
      PRIMARY KEY (assertion_id, slot_key),
      FOREIGN KEY (assertion_id) REFERENCES memories(id) ON DELETE CASCADE
    );
  `);
  // Outside any guard so it self heals on a database where the table exists but the
  // index was dropped, the same reason idx_triple_slot_key sits outside its guard.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_assertion_slot_keys_key ON assertion_slot_keys(slot_key)`);

  // T-652: id-only tombstone for a memory its owner deleted. No column holds
  // text, because a tombstone that kept the claim would be a second copy of
  // exactly what the owner asked to have removed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_tombstones (
      memory_id  TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      deleted_at TEXT NOT NULL
    );
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_tombstones_user ON memory_tombstones(user_id)`);

  // ============================================================
  // R29 WB-1: integrity epoch + per-user chain head (F-D6-1 / F-D6-3,
  // R29-N7 / R29-N8). One migration, idempotent, safe on both a fresh DB
  // and an already-populated (legacy) one.
  //
  // chain_head is the authoritative per-user audit head. The write path
  // (insertWithAudit / appendAuditLog) reads and updates it under a
  // compare-and-set inside an IMMEDIATE transaction, so two concurrent
  // writers cannot fork a user's chain (R29-N8). It is left empty here on
  // purpose: post-epoch chains start fresh per user (previousHash = null on
  // the first write), which is exactly what the epoch-aware verifier expects.
  //
  // On an already-populated DB we also write a ONE-TIME signed, audited
  // epoch marker (R29-N7). The marker is itself a hash-chained audit_log row
  // whose previousHash is the legacy global head, so the boundary between
  // the legacy era and the per-user era cannot be forged or relabeled
  // without breaking the chain. A fresh/empty DB has no legacy chain, so no
  // marker is written and the plain per-user verifier path is used unchanged
  // (this also keeps the existing fresh-DB tests' entry counts intact).
  // ============================================================
  // F-013: stamped BEFORE the epoch marker is written, so the marker is held
  // to the new scheme like any other row this engine writes today. Everything
  // already in audit_log at this point predates identity binding and keeps the
  // hash it was written with.
  stampHashSchemeCutover(db);

  runChainEpochMigration(db);

  // PR 399 (Codex, reason length): audit_log, memory_versions and
  // audit_tombstones hold the reasons and details a review or client call
  // writes, and the store refuses a value past its bound whichever statement
  // wrote it. Installed last (Opus check L1): after every column of all three
  // exists, and after the epoch marker, whose details carry every tenant's
  // pre-epoch chain head and so grow with the tenant count. With the triggers
  // ahead of it, a store of 100 or more tenants failed to start.
  installTextBounds(db);
}

/**
 * R29 WB-1 helper. Extracted so the logic is unit-testable and the
 * idempotency guards stay legible. See the block in runMigrations for the
 * design rationale.
 */
export function runChainEpochMigration(db: Database.Database): void {
  const nowIso = new Date().toISOString();

  db.exec(`
    CREATE TABLE IF NOT EXISTS chain_head (
      user_id    TEXT PRIMARY KEY,
      last_hash  TEXT,
      updated_at TEXT NOT NULL
    );
  `);

  // Deletion tombstone manifest (R29-N7). When audit rows are intentionally
  // removed (a user delete, or the one-time pre-epoch legacy wipe per ruling
  // 2), the head hash of the removed segment is recorded here. The verifier
  // tolerates a dangling previousHash ONLY when it is covered by one of these
  // rows, so an intentional deletion reads as a deletion and a tamper that
  // removes rows without a manifest entry still reads as a break.
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_tombstones (
      id                   TEXT PRIMARY KEY,
      user_id              TEXT NOT NULL,
      deleted_through_hash TEXT,
      reason               TEXT NOT NULL,
      operator             TEXT,
      created_at           TEXT NOT NULL
    );
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_audit_tombstones_hash ON audit_tombstones(deleted_through_hash)`);

  // B4: the idempotency ledger for the audited-write envelope. A write that
  // carries a key records the key with the record and the audit row it
  // produced, inside the same transaction as both. A retry on that key returns
  // what the first call produced instead of writing a second record or a second
  // audit row, and a retry that lost a race finds the winner's row already here.
  //
  // Scoped by user because the key is caller-controlled: two tenants using the
  // same string are two different writes.
  db.exec(`
    CREATE TABLE IF NOT EXISTS write_idempotency (
      user_id         TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      memory_id       TEXT,
      audit_id        TEXT NOT NULL,
      created_at      TEXT NOT NULL,
      PRIMARY KEY (user_id, idempotency_key)
    );
  `);

  // Stamp the schema version (upsert so a re-run reflects the current value).
  db.prepare(
    `INSERT INTO system_metadata (key, value, updated_at)
     VALUES ('schema_version', @value, @updatedAt)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run({ value: SCHEMA_VERSION, updatedAt: nowIso });

  const legacyCount = (db.prepare(`SELECT COUNT(*) AS c FROM audit_log`).get() as { c: number }).c;
  const epochCount = (
    db.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE action = ?`).get(AUDIT_EPOCH_ACTION) as { c: number }
  ).c;

  // Only mark an epoch on a populated DB that has not already been marked.
  // A fresh DB (legacyCount === 0) gets no marker. A re-run (epochCount > 0)
  // is a no-op.
  if (legacyCount === 0 || epochCount > 0) return;

  const headRow = db.prepare(`SELECT hash FROM audit_log ORDER BY rowid DESC LIMIT 1`).get() as
    { hash: string } | undefined;
  const rangeRow = db.prepare(`SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM audit_log`).get() as {
    lo: number;
    hi: number;
  };
  const perUserHeads = db
    .prepare(
      `SELECT user_id AS userId, hash FROM audit_log a
       WHERE a.rowid = (SELECT MAX(b.rowid) FROM audit_log b WHERE b.user_id IS a.user_id)`,
    )
    .all() as { userId: string | null; hash: string }[];

  const legacyGlobalHead = headRow?.hash ?? null;
  const details = JSON.stringify({
    kind: 'chain-epoch',
    schemaVersion: SCHEMA_VERSION,
    migrationCode: EPOCH_MIGRATION_CODE,
    legacyRowidRange: [rangeRow.lo, rangeRow.hi],
    legacyGlobalHead,
    perUserPreEpochHeads: Object.fromEntries(perUserHeads.map((r) => [r.userId ?? 'system', r.hash])),
    operator: process.env.DEMIURGE_OPERATOR ?? 'migration',
    timestamp: nowIso,
  });

  // The marker continues (and terminates) the legacy global chain: its
  // previousHash is the legacy global head. Recomputing this hash and
  // confirming previousHash === legacyGlobalHead is how the verifier proves
  // the boundary was not forged.
  // F-013: the marker binds its own row id and tenant. It used to be written
  // in the legacy format, which left the one row whose whole job is to be an
  // unforgeable boundary as the one row that could be relabeled onto another
  // tenant and still verify.
  const id = randomUUID();
  const core = { id, userId: 'system', memoryId: null, action: AUDIT_EPOCH_ACTION, details, timestamp: nowIso };
  const hash = computeEntryHash(core, legacyGlobalHead);

  db.prepare(
    `INSERT INTO audit_log (id, user_id, memory_id, action, details, previous_hash, hash, timestamp)
     VALUES (@id, 'system', NULL, @action, @details, @previousHash, @hash, @timestamp)`,
  ).run({ id, action: AUDIT_EPOCH_ACTION, details, previousHash: legacyGlobalHead, hash, timestamp: nowIso });
}

/**
 * F-013: stamp the v2 hash cutover, once per database.
 *
 * The value is the highest audit_log rowid that existed the first time this
 * ran. Rows at or below it were written before identity binding and keep
 * verifying under the scheme they carry. Rows above it must be v2, so a writer
 * that reaches the table outside the repository can no longer opt out of
 * binding the audit row id and the tenant simply by writing a legacy hash.
 *
 * A fresh database stamps 0, which means every row it will ever hold must be
 * v2. That is the right answer for a database born after the cutover, and it
 * costs no audit row, which is why the cutover is a watermark rather than a
 * marker row: a marker on every fresh database would change the entry count
 * every test that counts audit rows depends on.
 *
 * Write-once. A re-run must not move it, because moving it forward would
 * grandfather rows the previous value refused.
 *
 * What this does NOT do, and it is filed rather than hidden: system_metadata
 * is not itself hash-chained, so an operator with write access to the database
 * can raise the watermark and re-open the legacy window for rows below the new
 * value. Closing that needs the cutover bound into the chain the way the epoch
 * marker is, and that costs an audit row on every fresh database. The
 * guarantee here is that an ordinary append cannot escape the check, not that
 * a writer who can edit metadata cannot move the line.
 */
export function stampHashSchemeCutover(db: Database.Database): void {
  const existing = db.prepare(`SELECT value FROM system_metadata WHERE key = ?`).get(HASH_SCHEME_CUTOVER_KEY) as
    { value: string } | undefined;
  if (existing !== undefined) return;

  const maxRow = db.prepare(`SELECT MAX(rowid) AS hi FROM audit_log`).get() as { hi: number | null };
  db.prepare(`INSERT INTO system_metadata (key, value, updated_at) VALUES (?, ?, ?)`).run(
    HASH_SCHEME_CUTOVER_KEY,
    String(maxRow.hi ?? 0),
    new Date().toISOString(),
  );
}

/**
 * The float vector tables. All three store unit vectors from the same encoder
 * and are read through the same distance-to-similarity conversion, so they
 * migrate together. The `_bit` tables are Hamming over binary vectors, a
 * genuinely different metric, and are deliberately absent.
 */
const FLOAT_VEC_TABLES = ['memories_vec', 'episode_vec', 'summary_vec'] as const;

/**
 * Packet H tier 1b: read a vec0 table's declared distance metric.
 *
 * sqlite-vec has no pragma for this, but the CREATE statement is preserved
 * verbatim in sqlite_master, and `distance_metric=cosine` appears in it only
 * when it was declared. A table that does not exist reports null so the caller
 * can tell "absent" from "L2", which are different situations.
 */
export function vecTableMetric(db: Database.Database, table: string): 'l2' | 'cosine' | null {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
    { sql: string | null } | undefined;
  if (!row?.sql) return null;
  return /distance_metric\s*=\s*cosine/i.test(row.sql) ? 'cosine' : 'l2';
}

/**
 * Packet H tier 1b: rebuild any float vector table still declared as L2.
 *
 * CREATE VIRTUAL TABLE IF NOT EXISTS is a no-op against an existing table, so a
 * store created before this change keeps its L2 metric forever unless it is
 * rebuilt. A vec0 table cannot be ALTERed, so the rebuild is drop, recreate and
 * copy the vectors back.
 *
 * The vectors themselves do not change and are NOT re-embedded: they are read
 * out as the raw fp32 blobs sqlite-vec stores and written straight back, so
 * this is a metric declaration change, not a data change. What it costs is a
 * full-table rewrite on first open after upgrade, which is why the row count is
 * logged rather than done quietly.
 *
 * Runs inside one transaction per table: a store that dies mid-migration must
 * come back with the whole old table or the whole new one, never a vec table
 * holding some fraction of its memories, which would read as silent recall loss.
 */
function migrateFloatVecTablesToCosine(db: Database.Database, embeddingDim: number): void {
  for (const table of FLOAT_VEC_TABLES) {
    if (vecTableMetric(db, table) !== 'l2') continue;

    const rows = db.prepare(`SELECT id, embedding FROM ${table}`).all() as Array<{
      id: string;
      embedding: Buffer;
    }>;

    const rebuild = db.transaction(() => {
      db.exec(`DROP TABLE ${table}`);
      db.exec(`
        CREATE VIRTUAL TABLE ${table} USING vec0(
          id TEXT PRIMARY KEY,
          embedding float[${embeddingDim}] distance_metric=cosine
        );
      `);
      const insert = db.prepare(`INSERT INTO ${table}(id, embedding) VALUES (?, ?)`);
      for (const r of rows) insert.run(r.id, r.embedding);
    });
    rebuild();

    const after = (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    if (after !== rows.length) {
      // Loud, not swallowed: a short vec table is silent recall loss, and the
      // only symptom is worse answers.
      throw new Error(
        `vec metric migration lost rows in ${table}: had ${rows.length}, rebuilt with ${after}. ` +
          `The store has NOT been left half-migrated (the rebuild is transactional), but do not run on it until this is understood.`,
      );
    }
    // eslint-disable-next-line no-console
    console.warn(`[migrations] ${table}: rebuilt L2 -> cosine, ${after} vectors carried over (Packet H tier 1b)`);
  }
}

/**
 * Initialize sqlite-vec virtual table.
 * Called separately because sqlite-vec must be loaded as an extension first.
 */
export function initializeVectorTable(db: Database.Database, embeddingDim: number = 384): void {
  // Packet H tier 1b (S91 A14/A15). These three float tables were created with
  // no distance_metric, so their MATCH metric was sqlite-vec's default, L2, and
  // the code read `1 - distance` off them as though it were a cosine. Tier 1a
  // corrected the arithmetic; declaring the metric makes the table return the
  // number the code wanted in the first place, so `1 - distance` becomes exactly
  // right rather than corrected after the fact.
  //
  // The binary tables below are Hamming and stay as they are.
  for (const table of FLOAT_VEC_TABLES) {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(
        id TEXT PRIMARY KEY,
        embedding float[${embeddingDim}] distance_metric=cosine
      );
    `);
  }
  migrateFloatVecTablesToCosine(db, embeddingDim);

  // R12: Binary quantized vec tables (pre-filter seam for future optimization)
  // Binary vectors: 384-dim = 48 bytes vs 1536 bytes for float32 (32x smaller)
  // Hamming distance search is ~10x faster at 5K vectors.
  // Current use: dual-write only. Binary search activates at 50K+ scale.
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_vec_bit USING vec0(
      id TEXT PRIMARY KEY,
      embedding bit[${embeddingDim}]
    );
  `);
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS episode_vec_bit USING vec0(
      id TEXT PRIMARY KEY,
      embedding bit[${embeddingDim}]
    );
  `);
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS summary_vec_bit USING vec0(
      id TEXT PRIMARY KEY,
      embedding bit[${embeddingDim}]
    );
  `);
}
