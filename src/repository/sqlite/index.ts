import type Database from 'better-sqlite3-multiple-ciphers';
import { randomUUID } from 'node:crypto';

import {
  SqliteMemoryRepository as BaseSqliteMemoryRepository,
  type EpisodeSnapshot,
  type EpisodeRebuildOutcome,
} from './index-base.js';
import type { HardDeleteCounts } from '../interface.js';
import { DatabaseError } from '../../errors.js';
import { AuditAction } from '../../schema/audit.js';
import { SYSTEM_SCOPE_SQL_MARKER } from './tenant-qualified.js';
import { erasureDataDir } from '../../security/erasure-ledger.js';
import { readMemoryDeleteState, matchDeletedMemories, recordMemoryDeletion } from '../../security/memory-tombstone.js';
import { assertMemoryStatusPair, reviewStatusForTrustClass } from '../status-vocabulary.js';
import { createLogger } from '../../config.js';
import { TEMPORAL_MIGRATIONS } from '../../temporal/index.js';

export * from './index-base.js';

const logger = createLogger('repository');

type ErasureCountKey = 'embedding' | 'tags' | 'versions' | 'hubLinks' | 'episodes';

type MemoryErasureStep = {
  sql: (memoryIds: string) => string;
  targetRefs?: 1 | 2;
  countAs?: ErasureCountKey;
};

type MemoryErasureTarget = {
  selectIds: string;
  params: unknown[];
};

/**
 * B3: one ordered contract for rows owned by a memory.
 *
 * Both per-memory hard deletion and account deletion execute this exact map.
 * Optional/legacy tables soft-fail only when the table is absent, matching the
 * previous cascade behavior. Predicates are subqueries instead of materialized
 * IN (?,...) lists, so the contract does not acquire a variable-count ceiling.
 */
const MEMORY_ERASURE_MAP: readonly MemoryErasureStep[] = [
  { sql: (ids) => `DELETE FROM memory_tags WHERE memory_id IN (${ids})`, countAs: 'tags' },
  { sql: (ids) => `DELETE FROM memory_versions WHERE memory_id IN (${ids})`, countAs: 'versions' },
  { sql: (ids) => `DELETE FROM hub_links WHERE memory_id IN (${ids})`, countAs: 'hubLinks' },
  { sql: (ids) => `DELETE FROM structural_tags WHERE memory_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM spot_checks WHERE memory_id IN (${ids})` },
  {
    sql: (ids) => `DELETE FROM memory_edges WHERE src_id IN (${ids}) OR dst_id IN (${ids})`,
    targetRefs: 2,
  },
  {
    sql: (ids) => `DELETE FROM inhibition_edges WHERE src_id IN (${ids}) OR dst_id IN (${ids})`,
    targetRefs: 2,
  },
  { sql: (ids) => `DELETE FROM procedures WHERE memory_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM hub_stats WHERE hub_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM priming_cache WHERE memory_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM entity_index WHERE memory_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM assertion_triples WHERE assertion_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM assertion_slot_keys WHERE assertion_id IN (${ids})` },
  {
    sql: (ids) => `DELETE FROM memory_supersedes WHERE new_id IN (${ids}) OR old_id IN (${ids})`,
    targetRefs: 2,
  },
  // F29: the supersessions an unapproved row is holding, from either side.
  {
    sql: (ids) => `DELETE FROM pending_supersessions WHERE new_id IN (${ids}) OR old_id IN (${ids})`,
    targetRefs: 2,
  },
  {
    sql: (ids) =>
      `DELETE FROM claim_links WHERE src_claim_id IN (SELECT id FROM claims WHERE source_memory_id IN (${ids})) OR dst_claim_id IN (SELECT id FROM claims WHERE source_memory_id IN (${ids}))`,
    targetRefs: 2,
  },
  {
    sql: (ids) =>
      `DELETE FROM current_fact_cache WHERE claim_id IN (SELECT id FROM claims WHERE source_memory_id IN (${ids}))`,
  },
  { sql: (ids) => `DELETE FROM claims WHERE source_memory_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM episode_facts WHERE fact_id IN (${ids})`, countAs: 'episodes' },
  // MSP-3: three tables keyed to a memory the tenant owns were absent from
  // this contract, so a hard delete left them behind. fact_facets.fact_id is
  // a MemoryRecord id (src/write/facets.ts populates it from record.id), and
  // so is bridge_facts.fact_id. temporal_events carries no user_id at all and
  // reaches its owner only through source_memory_id.
  //
  // bridge_facts has no live writer today: it is one of the dead R11 stubs
  // docs/principal-gaps.md records, and that page warns that reimplementing
  // one reintroduces an unscoped surface silently. Covering it now costs one
  // no-op DELETE and means the erasure contract is already correct if it is.
  { sql: (ids) => `DELETE FROM fact_facets WHERE fact_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM bridge_facts WHERE fact_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM temporal_events WHERE source_memory_id IN (${ids})` },
  // F29: an accepted proposal keeps the claim and subject it was proposed
  // with, and memory_id is its only link to the memory it became. Deleting
  // that memory takes the proposal with it, or the text outlives the delete.
  { sql: (ids) => `DELETE FROM memory_proposals WHERE memory_id IN (${ids})` },
  { sql: (ids) => `DELETE FROM memories_vec WHERE id IN (${ids})`, countAs: 'embedding' },
  { sql: (ids) => `DELETE FROM memories_vec_bit WHERE id IN (${ids})` },
];

/**
 * MSP-3 is "hard delete with verification" and the verification half did not
 * exist. Every DELETE above runs through guardedRun, which swallows "no such
 * table" so an optional or legacy table cannot break a cascade. That leniency
 * is right for deleting and wrong for proving: a renamed table would report a
 * clean erasure while holding every row.
 *
 * So the read-back is separate, and it says which of the two it saw. A table
 * that is absent is reported as absent rather than counted as zero, and a
 * table that still holds rows for this tenant fails the delete inside the
 * transaction, which rolls it back. G-083: refusing is not the same as
 * leaving it intact, and a success code cannot tell you which happened.
 */
const RESIDUE_CHECKS: readonly { table: string; sql: (memIds: string) => string }[] = [
  { table: 'memory_tags', sql: (ids) => `SELECT COUNT(*) AS n FROM memory_tags WHERE memory_id IN (${ids})` },
  { table: 'memory_versions', sql: (ids) => `SELECT COUNT(*) AS n FROM memory_versions WHERE memory_id IN (${ids})` },
  { table: 'hub_links', sql: (ids) => `SELECT COUNT(*) AS n FROM hub_links WHERE memory_id IN (${ids})` },
  { table: 'structural_tags', sql: (ids) => `SELECT COUNT(*) AS n FROM structural_tags WHERE memory_id IN (${ids})` },
  { table: 'spot_checks', sql: (ids) => `SELECT COUNT(*) AS n FROM spot_checks WHERE memory_id IN (${ids})` },
  { table: 'procedures', sql: (ids) => `SELECT COUNT(*) AS n FROM procedures WHERE memory_id IN (${ids})` },
  { table: 'priming_cache', sql: (ids) => `SELECT COUNT(*) AS n FROM priming_cache WHERE memory_id IN (${ids})` },
  { table: 'entity_index', sql: (ids) => `SELECT COUNT(*) AS n FROM entity_index WHERE memory_id IN (${ids})` },
  {
    table: 'assertion_triples',
    sql: (ids) => `SELECT COUNT(*) AS n FROM assertion_triples WHERE assertion_id IN (${ids})`,
  },
  {
    table: 'assertion_slot_keys',
    sql: (ids) => `SELECT COUNT(*) AS n FROM assertion_slot_keys WHERE assertion_id IN (${ids})`,
  },
  { table: 'claims', sql: (ids) => `SELECT COUNT(*) AS n FROM claims WHERE source_memory_id IN (${ids})` },
  { table: 'episode_facts', sql: (ids) => `SELECT COUNT(*) AS n FROM episode_facts WHERE fact_id IN (${ids})` },
  { table: 'fact_facets', sql: (ids) => `SELECT COUNT(*) AS n FROM fact_facets WHERE fact_id IN (${ids})` },
  { table: 'bridge_facts', sql: (ids) => `SELECT COUNT(*) AS n FROM bridge_facts WHERE fact_id IN (${ids})` },
  {
    table: 'temporal_events',
    sql: (ids) => `SELECT COUNT(*) AS n FROM temporal_events WHERE source_memory_id IN (${ids})`,
  },
  {
    table: 'pending_supersessions',
    // One reference to the id list, because the caller binds it once: the ids
    // go through a CTE and both sides of the edge are read from that.
    sql: (ids) =>
      `WITH e(id) AS (${ids}) SELECT COUNT(*) AS n FROM pending_supersessions WHERE new_id IN (SELECT id FROM e) OR old_id IN (SELECT id FROM e)`,
  },
  { table: 'memory_proposals', sql: (ids) => `SELECT COUNT(*) AS n FROM memory_proposals WHERE memory_id IN (${ids})` },
  { table: 'memories_vec', sql: (ids) => `SELECT COUNT(*) AS n FROM memories_vec WHERE id IN (${ids})` },
  { table: 'memories_vec_bit', sql: (ids) => `SELECT COUNT(*) AS n FROM memories_vec_bit WHERE id IN (${ids})` },
];

export type ErasureResidueReport = {
  residual: { table: string; rows: number }[];
  absentTables: string[];
};

/**
 * Count what survived an erasure. Exported so a caller can prove the contract
 * rather than trust it, and so a test can point it at a table name that does
 * not exist and watch it say so.
 */
export function collectErasureResidue(
  db: Database.Database,
  target: MemoryErasureTarget,
  checks: readonly { table: string; sql: (memIds: string) => string }[] = RESIDUE_CHECKS,
): ErasureResidueReport {
  const residual: { table: string; rows: number }[] = [];
  const absentTables: string[] = [];

  for (const check of checks) {
    try {
      const row = db.prepare(check.sql(target.selectIds)).get(...target.params) as { n: number } | undefined;
      const rows = Number(row?.n ?? 0);
      if (rows > 0) residual.push({ table: check.table, rows });
    } catch (err) {
      if (isMissingTable(err)) {
        absentTables.push(check.table);
        continue;
      }
      throw err;
    }
  }

  return { residual, absentTables };
}

function isMissingTable(err: unknown): boolean {
  return err instanceof Error && err.message.includes('no such table');
}

function guardedRun(db: Database.Database, sql: string, params: unknown[]): number {
  try {
    const result = db.prepare(sql).run(...params);
    return Number(result.changes ?? 0);
  } catch (err) {
    if (isMissingTable(err)) return 0;
    throw err;
  }
}

/** Every claim a memory carried before an in-place correction replaced it. */
function versionClaims(db: Database.Database, memoryId: string): string[] {
  try {
    const rows = db.prepare(`SELECT claim FROM memory_versions WHERE memory_id = ?`).all(memoryId) as {
      claim: string;
    }[];
    return rows.map((r) => r.claim);
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

/**
 * T-652: whether another memory of the tenant still carries `text`, as its
 * claim, its raw claim or an earlier version. Its STONE copy is then that
 * memory's record as much as the deleted one's, so it stays.
 */
function textHeldElsewhere(db: Database.Database, memoryId: string, userId: string, text: string): boolean {
  const live = db
    .prepare(`SELECT 1 FROM memories WHERE user_id = ? AND id != ? AND (claim = ? OR raw_claim = ?) LIMIT 1`)
    .get(userId, memoryId, text, text);
  if (live !== undefined) return true;
  try {
    const versioned = db
      .prepare(
        `SELECT 1 FROM memory_versions v JOIN memories m ON m.id = v.memory_id WHERE m.user_id = ? AND m.id != ? AND v.claim = ? LIMIT 1`,
      )
      .get(userId, memoryId, text);
    return versioned !== undefined;
  } catch (err) {
    if (isMissingTable(err)) return false;
    throw err;
  }
}

type TemporalEventText = { rowid: number; subject: string; verb: string; object: string | null };

/** The temporal events a memory carries, with the text their index entries were made from. */
function temporalEventsOf(db: Database.Database, memoryId: string): TemporalEventText[] {
  try {
    return db
      .prepare(`SELECT rowid, subject, verb, object FROM temporal_events WHERE source_memory_id = ?`)
      .all(memoryId) as TemporalEventText[];
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

/**
 * How many of these events temporal_events_fts still matches by their own
 * text and rowid. The index keeps no memory id and reads its columns from the
 * content table, so a COUNT against the content rows cannot see a stale entry:
 * only a MATCH reaches the index itself. Each column is quoted as a phrase,
 * which FTS5 tokenizes with the table's own tokenizer.
 */
function temporalIndexResidue(db: Database.Database, events: readonly TemporalEventText[]): number {
  let left = 0;
  for (const ev of events) {
    const phrases = [ev.subject, ev.verb, ev.object]
      .filter((t): t is string => typeof t === 'string' && /[\p{L}\p{N}]/u.test(t))
      // FTS5 reads the expression up to its first NUL, so a NUL inside a
      // quoted phrase leaves the string unterminated and MATCH throws. Control
      // characters are separators to unicode61, so a space in their place
      // gives the phrase the same tokens the index holds.
      // eslint-disable-next-line no-control-regex
      .map((t) => `"${t.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/"/g, '""')}"`);
    if (phrases.length === 0) continue;
    try {
      const row = db
        .prepare(`SELECT COUNT(*) AS n FROM temporal_events_fts WHERE temporal_events_fts MATCH ? AND rowid = ?`)
        .get(phrases.join(' OR '), ev.rowid) as { n: number } | undefined;
      left += Number(row?.n ?? 0);
    } catch (err) {
      if (isMissingTable(err)) return 0;
      throw err;
    }
  }
  return left;
}

function eraseMemoryChildren(
  db: Database.Database,
  target: MemoryErasureTarget,
): Partial<Record<ErasureCountKey, number>> {
  const counts: Partial<Record<ErasureCountKey, number>> = {};

  for (const step of MEMORY_ERASURE_MAP) {
    const refs = step.targetRefs ?? 1;
    const params = refs === 2 ? [...target.params, ...target.params] : target.params;
    const changes = guardedRun(db, step.sql(target.selectIds), params);
    if (step.countAs) counts[step.countAs] = (counts[step.countAs] ?? 0) + changes;
  }

  return counts;
}

/**
 * B3 keeps the pre-existing repository implementation byte-for-byte in
 * index-base.ts and overrides only surfaces whose contracts need one shared
 * choke point.
 */
export class SqliteMemoryRepository extends BaseSqliteMemoryRepository {
  override async initialize(): Promise<void> {
    await super.initialize();
    // The purge below deletes temporal_events rows, and only the
    // temporal_fts_delete trigger takes their tokens out of
    // temporal_events_fts. TemporalStore installs that trigger, but boot
    // constructs it after this returns, so a store from before the trigger
    // existed would purge the rows and keep their text in the index, where a
    // reused rowid later answers it as an unrelated event. The DDL is
    // TemporalStore's own and idempotent, so there is one source for it.
    this.getDatabase().exec(TEMPORAL_MIGRATIONS);
    // The deletion salt is made at open, not at the first deletion. A bundle
    // written before any deletion would otherwise carry no salt, and restore
    // reads a bundle with no salt as one from before T-652: it skips the
    // lineage check, so a memory the source deleted after the bundle comes
    // back on a fresh host. With the salt laid down here, every bundle of an
    // opened store carries it, and restore refuses a target that cannot vouch.
    this.memoryDeleteSalt();
    await this.purgeAtOpen();
  }

  private async purgeAtOpen(): Promise<void> {
    const db = this.getDatabase();
    const dir = erasureDataDir(this.config.dbPath);

    // Only rows with deleted_at set: a rejected memory is a status, not a delete.
    const soft = db
      .prepare(`${SYSTEM_SCOPE_SQL_MARKER} SELECT id, user_id AS userId FROM memories WHERE deleted_at IS NOT NULL`)
      .all() as { id: string; userId: string }[];
    for (const { id, userId } of soft) {
      // The ledger line goes first, as in deleteMemory: a purge that commits
      // without it can be undone by a restore. A row whose line cannot be
      // written stays soft-deleted, unread by every query, and is tried again
      // at the next open.
      try {
        if (dir !== null) recordMemoryDeletion(dir, id);
      } catch (err) {
        logger.error(
          { id, err },
          'soft-deleted memory not purged at open: its deletion could not be recorded beside the store',
        );
        continue;
      }
      await this.hardDelete(id, userId, 'purged at open: soft-deleted before hard delete existed');
    }

    if (dir === null) return;
    const state = readMemoryDeleteState(dir);
    if (!state || state.entries.length === 0) return;
    const all = db.prepare(`${SYSTEM_SCOPE_SQL_MARKER} SELECT id, user_id AS userId FROM memories`).all() as {
      id: string;
      userId: string;
    }[];
    const hit = new Set(
      matchDeletedMemories(
        state,
        all.map((r) => r.id),
      ),
    );
    for (const row of all) {
      if (hit.has(row.id)) {
        await this.hardDelete(row.id, row.userId, 'purged at open: deleted by its owner before a restore');
      }
    }
  }

  private assertNotTombstoned(id: string): void {
    const row = this.getDatabase().prepare(`SELECT 1 AS x FROM memory_tombstones WHERE memory_id = ?`).get(id);
    if (row) {
      throw new DatabaseError(`Memory ${id} was deleted by its owner; a deleted memory is not written back.`);
    }
  }

  override async insert(...args: Parameters<BaseSqliteMemoryRepository['insert']>): Promise<string> {
    const [record] = args;
    assertMemoryStatusPair(record.trustClass, record.reviewStatus);
    this.assertNotTombstoned(record.id);
    return super.insert(...args);
  }

  override async insertWithAudit(...args: Parameters<BaseSqliteMemoryRepository['insertWithAudit']>) {
    const [record] = args;
    assertMemoryStatusPair(record.trustClass, record.reviewStatus);
    this.assertNotTombstoned(record.id);
    return super.insertWithAudit(...args);
  }

  override async update(...args: Parameters<BaseSqliteMemoryRepository['update']>): Promise<void> {
    const [id, originalPatch] = args;
    const userId = args[2];
    // F29: the state guard a trust-moving caller passes goes through to the
    // statement. Dropped here, a guarded reject was an unguarded one.
    const guard = args[3];
    let patch = originalPatch;

    if (patch.trustClass !== undefined) {
      const canonicalReviewStatus = reviewStatusForTrustClass(patch.trustClass);
      if (patch.reviewStatus !== undefined) {
        assertMemoryStatusPair(patch.trustClass, patch.reviewStatus);
      }
      patch = { ...patch, reviewStatus: canonicalReviewStatus };
    } else if (patch.reviewStatus !== undefined) {
      const existing = await super.getById(id, userId);
      if (!existing) return super.update(...args);
      assertMemoryStatusPair(existing.trustClass, patch.reviewStatus);
      const { reviewStatus: _reviewStatus, ...rest } = patch;
      patch = rest;
    }

    // T-605: super.update rebuilds the episodes of a rejected memory in its own transaction.
    await super.update(id, patch, userId, guard);
  }

  /**
   * T-652 (PROD-01): the per-memory delete dispatch.deleteMemory routes here.
   * The soft delete it replaces only set deleted_at, so the claim stayed in its
   * versions, vectors, FTS entries, tags, triples and the raw STONE copy.
   *
   * The purge, the id-only tombstone and the DELETED entry run in one audited
   * transaction, and the store is read back before it commits: a survivor
   * rolls the whole delete back, because a caller told "deleted" cannot tell a
   * complete purge from a partial one. The tombstone names the id and never the
   * text, so the same claim said again is a new memory nothing refuses.
   *
   * A memory this tenant does not own is a no-op: zero counts, no audit entry.
   */
  override async hardDelete(memoryId: string, userId: string, reason?: string): Promise<HardDeleteCounts> {
    const db = this.getDatabase();
    const zero: HardDeleteCounts = {
      memory: 0,
      embedding: 0,
      fts: 0,
      tags: 0,
      versions: 0,
      hubLinks: 0,
      episodes: 0,
    };

    const ownerRow = db.prepare(`SELECT user_id FROM memories WHERE id = ?`).get(memoryId) as
      { user_id: string } | undefined;
    if (!ownerRow || ownerRow.user_id !== userId) return zero;

    // T-605: the episodes that held this memory, and what comes of each. Both
    // are set inside the transaction (which can retry) and used after it commits.
    let heldEpisodes: EpisodeSnapshot[] = [];
    let episodeOutcomes: EpisodeRebuildOutcome[] = [];

    try {
      const { result } = this.runAuditedWrite(userId, (timestamp) => {
        const counts: HardDeleteCounts = { ...zero };
        db.pragma('defer_foreign_keys = ON');

        // Before the erasure map below removes the membership rows it is found by.
        heldEpisodes = this.snapshotEpisodesHolding(memoryId, userId);

        const row = db
          .prepare(`SELECT claim, raw_claim AS rawClaim FROM memories WHERE id = ? AND user_id = ?`)
          .get(memoryId, userId) as { claim: string; rawClaim: string | null } | undefined;
        // A concurrent delete committed between the ownership check and this
        // transaction, so there is nothing left to purge or to audit.
        if (!row) return { audits: [], result: counts };

        // STONE keeps no memory id, so its copy is found by tenant and exact
        // text, never by conversation: Chere' writes every memory of a tenant
        // into one conversation, and the other messages there are not this
        // memory's.
        const texts = new Set<string>([row.claim]);
        if (row.rawClaim) texts.add(row.rawClaim);
        for (const claim of versionClaims(db, memoryId)) texts.add(claim);
        const stoneTexts = [...texts].filter((text) => !textHeldElsewhere(db, memoryId, userId, text));
        for (const text of stoneTexts) {
          guardedRun(db, `DELETE FROM conversation_messages WHERE user_id = ? AND content = ?`, [userId, text]);
        }

        // temporal_events_fts is an external-content index, so its tokens are
        // not rows the counts below can see once the events are gone. The
        // events are read first, and the index is asked about each rowid after.
        const temporalEvents = temporalEventsOf(db, memoryId);

        const childCounts = eraseMemoryChildren(db, {
          selectIds: `SELECT id FROM memories WHERE id = ? AND user_id = ?`,
          params: [memoryId, userId],
        });
        counts.embedding = childCounts.embedding ?? 0;
        counts.tags = childCounts.tags ?? 0;
        counts.versions = childCounts.versions ?? 0;
        counts.hubLinks = childCounts.hubLinks ?? 0;
        counts.episodes = childCounts.episodes ?? 0;

        // Left in place, the ledger row would replay the dead memory: a retried
        // add with the same key would answer an id that is not live instead of
        // writing the claim again as a new memory.
        guardedRun(db, `DELETE FROM write_idempotency WHERE user_id = ? AND memory_id = ?`, [userId, memoryId]);

        const memRes = db.prepare(`DELETE FROM memories WHERE id = ? AND user_id = ?`).run(memoryId, userId);
        counts.memory = Number(memRes.changes ?? 0);
        counts.fts = counts.memory;

        db.prepare(`INSERT OR REPLACE INTO memory_tombstones (memory_id, user_id, deleted_at) VALUES (?, ?, ?)`).run(
          memoryId,
          userId,
          timestamp,
        );

        // T-605: the claim must not survive in the text of an episode it was in.
        // Inside the transaction, so a failed read-back below rolls this back too.
        const rebuilt = this.rebuildEpisodesSync(heldEpisodes, memoryId, userId, 'hard-deleted', timestamp);
        episodeOutcomes = rebuilt.outcomes;

        // The id is bound directly: the memories row is already gone, so a
        // subquery against it would select nothing and every check would pass
        // whatever survived.
        const residue = collectErasureResidue(db, { selectIds: `SELECT ?`, params: [memoryId] });
        const readBack = (table: string, sql: string, params: unknown[]): void => {
          try {
            const n = Number((db.prepare(sql).get(...params) as { n: number } | undefined)?.n ?? 0);
            if (n > 0) residue.residual.push({ table, rows: n });
          } catch (err) {
            if (!isMissingTable(err)) throw err;
          }
        };
        readBack('memories', `SELECT COUNT(*) AS n FROM memories WHERE id = ? AND user_id = ?`, [memoryId, userId]);
        readBack(
          'write_idempotency',
          `SELECT COUNT(*) AS n FROM write_idempotency WHERE user_id = ? AND memory_id = ?`,
          [userId, memoryId],
        );
        for (const text of stoneTexts) {
          readBack(
            'conversation_messages',
            `SELECT COUNT(*) AS n FROM conversation_messages WHERE user_id = ? AND content = ?`,
            [userId, text],
          );
        }
        const indexed = temporalIndexResidue(db, temporalEvents);
        if (indexed > 0) residue.residual.push({ table: 'temporal_events_fts', rows: indexed });
        if (residue.residual.length > 0) {
          const named = residue.residual.map((r) => `${r.table}=${r.rows}`).join(', ');
          throw new DatabaseError(`hardDelete left rows behind: ${named}. The delete was rolled back.`);
        }

        return {
          audits: [{ memoryId, action: AuditAction.DELETED, details: reason ?? null }, ...rebuilt.audits],
          result: counts,
        };
      });
      if (result !== undefined) await this.refreshRebuiltEpisodes(heldEpisodes, episodeOutcomes, userId);
      return result ?? zero;
    } catch (err) {
      throw new DatabaseError(`Failed to hard-delete memory: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  override async deleteUserCascade(userId: string): Promise<{
    memories: number;
    audit: number;
    episodes: number;
    statePacks: number;
    summaries: number;
  }> {
    const db = this.getDatabase();

    const txn = db.transaction(() => {
      db.pragma('defer_foreign_keys = ON');

      // The verification at the end of this transaction has to ask about the
      // memories this tenant OWNED. By then they are deleted, so a subquery
      // against `memories` would select nothing and every residue count would
      // come back zero no matter what survived: a check that cannot fail is
      // not a check. The ids are captured here, before anything is removed,
      // and the verification reads them from this table instead.
      //
      // A temp table rather than a bound id list, for the same reason the
      // erasure map uses subqueries: no variable-count ceiling.
      db.prepare(`CREATE TEMP TABLE IF NOT EXISTS _erasure_ids (id TEXT PRIMARY KEY)`).run();
      db.prepare(`DELETE FROM _erasure_ids`).run();
      db.prepare(`INSERT INTO _erasure_ids (id) SELECT id FROM memories WHERE user_id = ?`).run(userId);

      eraseMemoryChildren(db, {
        selectIds: `SELECT id FROM memories WHERE user_id = ?`,
        params: [userId],
      });

      guardedRun(db, `DELETE FROM episode_facts WHERE episode_id IN (SELECT id FROM episodes WHERE user_id = ?)`, [
        userId,
      ]);
      guardedRun(db, `DELETE FROM state_pack_slots WHERE pack_id IN (SELECT id FROM state_packs WHERE user_id = ?)`, [
        userId,
      ]);

      // F-004: raw STONE is tenant-owned durable content too. Child rows go
      // first so the conversation foreign keys remain valid throughout the
      // transaction. The STONE delete trigger removes message rows from FTS.
      guardedRun(db, `DELETE FROM extraction_log WHERE user_id = ?`, [userId]);
      // MSP-3: a materialization caches adjudicated assertions built from one
      // conversation's window, so it is tenant content and it outlived the
      // conversation it came from. It has to go before the conversations row
      // it selects on.
      guardedRun(
        db,
        `DELETE FROM materializations WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)`,
        [userId],
      );
      guardedRun(db, `DELETE FROM conversation_messages WHERE user_id = ?`, [userId]);
      guardedRun(db, `DELETE FROM conversations WHERE user_id = ?`, [userId]);

      // B4: the write idempotency ledger is tenant-owned and carries the
      // caller's own key strings. A ledger that outlived the erasure would also
      // make a re-created tenant's first write replay a record that is gone.
      guardedRun(db, `DELETE FROM write_idempotency WHERE user_id = ?`, [userId]);
      // T-652: a tombstone holds no text, but the list of what one person
      // deleted is still a record about them, and it goes with the tenant.
      guardedRun(db, `DELETE FROM memory_tombstones WHERE user_id = ?`, [userId]);
      // F29: a proposal is the tenant's text held outside memories, and a
      // pending supersession names the tenant's memories. Both go by user: a
      // tenant with proposals and no memory row still has something to erase.
      guardedRun(db, `DELETE FROM memory_proposals WHERE user_id = ?`, [userId]);
      guardedRun(db, `DELETE FROM pending_supersessions WHERE user_id = ?`, [userId]);

      // Non-memory vector mirrors remain account-scoped and are deliberately
      // outside MEMORY_ERASURE_MAP.
      for (const sql of [
        `DELETE FROM episode_vec WHERE id IN (SELECT id FROM episodes WHERE user_id = ?)`,
        `DELETE FROM episode_vec_bit WHERE id IN (SELECT id FROM episodes WHERE user_id = ?)`,
        `DELETE FROM summary_vec WHERE id IN (SELECT id FROM summaries WHERE user_id = ?)`,
        `DELETE FROM summary_vec_bit WHERE id IN (SELECT id FROM summaries WHERE user_id = ?)`,
      ]) {
        guardedRun(db, sql, [userId]);
      }
      // T-605: ownerless binary mirrors left by the pre-fix refresh (see the base cascade).
      guardedRun(db, `DELETE FROM episode_vec_bit WHERE id NOT IN (SELECT id FROM episodes)`, []);

      const memRes = db.prepare(`DELETE FROM memories WHERE user_id = ?`).run(userId);
      const epRes = db.prepare(`DELETE FROM episodes WHERE user_id = ?`).run(userId);
      const spRes = db.prepare(`DELETE FROM state_packs WHERE user_id = ?`).run(userId);
      const sumRes = db.prepare(`DELETE FROM summaries WHERE user_id = ?`).run(userId);

      const headRow = db.prepare(`SELECT last_hash AS lastHash FROM chain_head WHERE user_id = ?`).get(userId) as
        { lastHash: string | null } | undefined;
      let deletedThroughHash = headRow?.lastHash ?? null;
      if (deletedThroughHash === null) {
        const fallbackRow = db
          .prepare(`SELECT hash FROM audit_log WHERE user_id = ? ORDER BY rowid DESC LIMIT 1`)
          .get(userId) as { hash: string } | undefined;
        deletedThroughHash = fallbackRow?.hash ?? null;
      }
      if (deletedThroughHash !== null) {
        db.prepare(
          `INSERT INTO audit_tombstones (id, user_id, deleted_through_hash, reason, operator, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          randomUUID(),
          userId,
          deletedThroughHash,
          'user-cascade-delete',
          process.env.DEMIURGE_OPERATOR ?? null,
          new Date().toISOString(),
        );
      }
      db.prepare(`DELETE FROM chain_head WHERE user_id = ?`).run(userId);
      const auditRes = db.prepare(`DELETE FROM audit_log WHERE user_id = ?`).run(userId);

      // MSP-3, the verification half. Read the tenant back before the
      // transaction commits. Anything still standing rolls the whole erasure
      // back rather than reporting counts for a deletion that did not finish,
      // because a caller told "success" cannot tell a complete erasure from a
      // partial one, and the counts above are what was deleted, not what is
      // gone. The memories row is deleted last, so this reads the ids from the
      // rows that are already gone and every check must be empty by now.
      const residue = collectErasureResidue(db, {
        selectIds: `SELECT id FROM _erasure_ids`,
        params: [],
      });
      // B4: account-scoped, so it cannot be expressed as a memory-id check and
      // is read back here. Same rule as the rest: rows left standing roll the
      // erasure back rather than reporting a success the tenant did not get.
      try {
        const left = db.prepare(`SELECT COUNT(*) AS n FROM write_idempotency WHERE user_id = ?`).get(userId) as
          { n: number } | undefined;
        const rows = Number(left?.n ?? 0);
        if (rows > 0) residue.residual.push({ table: 'write_idempotency', rows });
      } catch (err) {
        if (isMissingTable(err)) residue.absentTables.push('write_idempotency');
        else throw err;
      }
      try {
        const left = db.prepare(`SELECT COUNT(*) AS n FROM memory_tombstones WHERE user_id = ?`).get(userId) as
          { n: number } | undefined;
        const rows = Number(left?.n ?? 0);
        if (rows > 0) residue.residual.push({ table: 'memory_tombstones', rows });
      } catch (err) {
        if (isMissingTable(err)) residue.absentTables.push('memory_tombstones');
        else throw err;
      }
      // F29: the two account-scoped tables the trust model adds, read back
      // under the same rule.
      for (const table of ['memory_proposals', 'pending_supersessions']) {
        try {
          const left = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(userId) as
            { n: number } | undefined;
          const rows = Number(left?.n ?? 0);
          if (rows > 0) residue.residual.push({ table, rows });
        } catch (err) {
          if (isMissingTable(err)) residue.absentTables.push(table);
          else throw err;
        }
      }
      db.prepare(`DROP TABLE IF EXISTS _erasure_ids`).run();
      if (residue.residual.length > 0) {
        const named = residue.residual.map((r) => `${r.table}=${r.rows}`).join(', ');
        const absent = residue.absentTables.length
          ? ` (tables absent from this database, not checked: ${residue.absentTables.join(', ')})`
          : '';
        throw new DatabaseError(
          `deleteUserCascade left tenant rows behind: ${named}${absent}. The erasure was rolled back.`,
        );
      }

      return {
        memories: Number(memRes.changes ?? 0),
        episodes: Number(epRes.changes ?? 0),
        statePacks: Number(spRes.changes ?? 0),
        summaries: Number(sumRes.changes ?? 0),
        audit: Number(auditRes.changes ?? 0),
      };
    });

    const counts = txn();

    // S291 / F-007: the rows are gone and their bytes are not.
    //
    // SQLite leaves a deleted row readable in the freed page until something
    // overwrites it, so a grep of the file after an erasure still finds the
    // claim text. The telemetry store closed this in packet K by opening with
    // `secure_delete = ON` and VACUUMing on erasure, and it could afford to:
    // it is a small append-only store. This one is the hot write path, where
    // `secure_delete` costs write amplification on every write and a VACUUM
    // takes an exclusive lock for as long as it takes to rewrite the whole
    // database. Choosing that for one tenant chooses it for every other tenant
    // at the same time, so it is the operator's call and it is off by default.
    //
    // docs/erasure-reach.md carried this as a paragraph and an argument. It is
    // a switch now, because an operator who wants byte-level erasure should be
    // able to have it without editing the erasure path.
    //
    // The VACUUM is the load-bearing half and the pragma alone is not enough:
    // `secure_delete` zeroes pages as they are freed from the moment it is set,
    // and a VACUUM rewrites the file from the live rows, so it is what reaches
    // pages freed before the flag was ever turned on.
    //
    // Outside the transaction, because SQLite refuses a VACUUM inside one, and
    // best-effort, because the erasure itself has already committed and
    // verified. A reclaim that could not run is not a rollback.
    if (this.config.erasureVacuumEnabled) {
      try {
        db.pragma('wal_checkpoint(TRUNCATE)');
        db.exec('VACUUM');
      } catch {
        // Nothing to unwind. The rows are deleted either way; what did not
        // happen is the byte-level reclaim, and countUserTelemetry's sibling
        // here is the residue check that already passed above.
      }
    }

    return counts;
  }
}
