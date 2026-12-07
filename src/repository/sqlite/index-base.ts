import type Database from 'better-sqlite3-multiple-ciphers';
import { openCipherDb } from '../../db/cipher-open.js';
import { withTenantQualification } from './tenant-qualified.js';
import { onByDefault } from '../../config/flag-defaults.js';
import * as sqliteVec from 'sqlite-vec';
import { createHash, randomUUID as uuid } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { StoneStore } from '../../stone/index.js';
import {
  SYSTEM_SCOPE,
  type IMemoryRepository,
  type MemoryRecordPatch,
  type HardDeleteCounts,
  type AmendResult,
  type ApproveMemoryResult,
  type MemoryProposal,
  type ProposalLinkResult,
} from '../interface.js';
import type { AssertionTriple } from '../../plan/types.js';
import type {
  MemoryRecord,
  ScoredCandidate,
  RepositoryStats,
  TrustClass,
  Provenance,
  Scope,
  MemoryHub,
  HubLink,
  MemoryVersion,
  MemoryConstraint,
  SelfPlayRun,
  SelfPlayResult,
  MetaMemoryStats,
} from '../../schema/memory.js';
import { AuditAction } from '../../schema/audit.js';
import { computeEntryHash, HASH_SCHEME_CUTOVER_KEY } from '../audit-log.js';
import { loadMemoryDeleteSalt, idempotencyKeyHash } from '../../security/memory-tombstone.js';
import { rowToRecord } from './row-mapping.js';
import type { AuditEntry, NewAuditEntry } from '../../schema/audit.js';
import { DatabaseError, MemoryNotFoundError, ValidationError } from '../../errors.js';
import { isValidTransition } from '../../schema/memory.js';
import { runMigrations, initializeVectorTable, vecTableMetric } from './migrations.js';
import { populateFacets as doPopulateFacets } from '../../write/facets.js';
import { normalizeSubject } from '../../write/subject-cardinality.js';
import { normalizeForComparison } from '../../write/validators.js';
import { vecDistanceToCosine, type VecMetric } from '../../embeddings/metric.js';
import {
  buildEpisodes,
  deterministicTitleSummary,
  generateTitleAndSummary,
  forgetEpisodeTitles,
} from '../../write/episodes.js';
import { encode, isInitialized } from '../../embeddings/index.js';
import { createLogger } from '../../config.js';
import { prepareStatements, type PreparedStatements } from './queries.js';
import { notOwnerArchivedPredicate, trustedMemoryReadPredicate } from '../read-eligibility.js';
import type { Config } from '../../config.js';
import { span } from '../../telemetry/index.js';
import { bindMaterializer, seedDefaultPolicies } from '../../materializer/index.js';

/**
 * S91 audit 1.3: cap on the per-retrieval inhibition scan.
 *
 * getActiveInhibitions runs on EVERY retrieval and previously selected every
 * inhibitory row in the database with no LIMIT and no user_id, hydrating each
 * one through rowToRecord. Now scoped to the caller's tenant and bounded.
 * Inhibitions are a suppression list, not a ranked channel, so a tenant with
 * more than this many is already past the point where subject-matching is the
 * right mechanism; the cap keeps a pathological store from making every read
 * slow rather than silently truncating a normal one.
 */
const INHIBITION_SCAN_LIMIT = 500;

/**
 * R29 WB-2: thrown inside the audit write transaction when the per-user
 * chain_head moved between read and compare-and-set. Caught by the bounded
 * retry loop in appendAuditWithChainHead; never escapes the repository.
 */
class ChainHeadConflict extends Error {
  constructor() {
    super('chain_head compare-and-set miss');
    this.name = 'ChainHeadConflict';
  }
}

/**
 * SQLite implementation of IMemoryRepository.
 * This is the ONLY module that touches sqlite-vec and FTS5.
 * Everything else goes through the IMemoryRepository interface.
 *
 * better-sqlite3 is synchronous. Methods are async to match the
 * interface (future pgvector impl will be truly async).
 */
/**
 * B4: what a replayed idempotent write returns. Present only when the key had
 * already been used, in which case this call wrote nothing at all.
 */
export interface ReplayedWrite {
  memoryId: string | null;
  auditId: string;
}

const episodeLog = createLogger('episode-rebuild');

/**
 * T-605: an episode is read-before-removal state: its id, its subject and the
 * claim set it was built from (the title cache is keyed on that set).
 */
export interface EpisodeSnapshot {
  id: string;
  subject: string;
  claims: string[];
}

/** What a rebuild of one episode did, for the audit entry and the async tail. */
export interface EpisodeRebuildOutcome {
  episodeId: string;
  outcome: 'rebuilt' | 'deleted' | 'dormant';
  members: number;
}

/**
 * Above this many eligible members the model call is skipped and the episode
 * keeps the engine's deterministic text. A prompt carries every claim, and a
 * rebuild must stay cheap enough to sit behind a reject.
 */
const EPISODE_LLM_REFRESH_MAX_MEMBERS = 200;

function claimSha256(claim: string): string {
  return createHash('sha256').update(claim).digest('hex');
}

/**
 * Codex 4589219792: a declined proposal keeps its hash and decision fields and
 * no claim or subject text, and a tenant keeps at most this many declined rows.
 * Past it the oldest decisions are dropped, so declined proposals cannot grow
 * the store while a reviewer drains the queue.
 */
export const PROPOSALS_DECLINED_RETAINED = 200;

/** D399-2: how long an accept owns its decision before a repeat may take it over. */
const PROPOSAL_ATTEMPT_LEASE_MS = 5 * 60 * 1000;

export class SqliteMemoryRepository implements IMemoryRepository {
  private db: Database.Database | null = null;
  private stmts: PreparedStatements | null = null;
  /**
   * Packet H tier 1b: the distance metric memories_vec actually declares, read
   * once at initialize(). Defaults to 'l2' so a repository used before
   * initialize() -- which cannot query anyway -- reports the pre-migration
   * scale rather than optimistically claiming the new one.
   */
  private vecMetricCache: VecMetric = 'l2';
  private deleteSalt: string | null = null;
  protected readonly config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  async initialize(): Promise<void> {
    try {
      // Ensure data directory exists
      mkdirSync(dirname(this.config.dbPath), { recursive: true });

      // S50: SQLCipher encryption-at-rest. The key must be applied BEFORE any
      // other pragma or DDL so the file header is encrypted from the first
      // write. :memory: databases are unencrypted, since the driver rejects
      // PRAGMA key on them. S102: the pragma pair moved into openCipherDb,
      // which is now the only place in the tree that writes it; see
      // src/db/cipher-open.ts for why the order is load-bearing.
      // B2. The boundary is installed on the handle rather than at a call
      // site, because every module that prepares memory SQL takes its handle
      // from getDb() below. Wrapping one caller would meter that caller.
      // B3 moved initialize() into this base class and the wrap has to come
      // with it. Left in the subclass it opens a raw handle here, the tree
      // typechecks, and the boundary is absent while every other test passes:
      // the ratchet grades the wrapper on a fake handle and meas-02 grades
      // behaviour that holds either way. The test that refuses that state is
      // tests/integration/tenant-boundary-on-repository-handle.test.ts.
      this.db = withTenantQualification(
        openCipherDb(this.config.dbPath, {
          key: this.config.dbPath === ':memory:' ? undefined : this.config.dbEncryptionKey,
        }),
      );

      // WAL mode for concurrent reads
      if (this.config.walMode) {
        this.db.pragma('journal_mode = WAL');
      }
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('busy_timeout = 5000');

      // S291 / F-007: zero a page as it is freed, so a deleted row's bytes
      // stop being readable in the file. Tied to the same switch as the
      // post-erasure VACUUM, and off by default for the same reason: this is
      // the hot write path and the cost is write amplification on every write,
      // not just on an erasure. Telemetry carries it unconditionally because
      // it is small; this store is not.
      if (this.config.erasureVacuumEnabled) {
        this.db.pragma('secure_delete = ON');
      }

      // Load sqlite-vec extension
      sqliteVec.load(this.db);

      // Run schema migrations
      runMigrations(this.db);
      initializeVectorTable(this.db, this.config.embeddingDim);
      // Packet H tier 1b: read the metric back from the table we just ensured,
      // rather than assuming the migration ran. A store on a read-only mount,
      // or one an older binary created after this one last touched it, must
      // still be scored on the scale it actually has.
      this.vecMetricCache = vecTableMetric(this.db, 'memories_vec') ?? 'cosine';

      // Prepare all statements
      this.stmts = prepareStatements(this.db);
      this.rehashIdempotencyKeys(this.db);

      // Wedge 3: bind materializer + seed default policies. Both run
      // unconditionally. Seed is idempotent (INSERT OR IGNORE) so it
      // costs nothing when the flag is off, and it removes the
      // footgun where flipping MATERIALIZER_ENABLED at runtime
      // without restart would throw on missing 'default' policy.
      const stone = new StoneStore(this.db);
      bindMaterializer(this.db, stone);
      seedDefaultPolicies(this.db);
    } catch (err) {
      throw new DatabaseError(`Failed to initialize database: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Loaded once and cached. SqliteMemoryRepository.initialize calls it at open, so every store has a salt file. */
  protected memoryDeleteSalt(): string {
    return (this.deleteSalt ??= loadMemoryDeleteSalt(this.config.dbPath));
  }

  protected idempotencyLedgerKey(userId: string, key: string): string {
    return idempotencyKeyHash(this.memoryDeleteSalt(), userId, key);
  }

  /** One-time move of plaintext ledger keys to salted hashes, so a key cannot carry deleted text. */
  private rehashIdempotencyKeys(db: Database.Database): void {
    const stmts = this.getStmts();
    const marker = stmts.getMetadata.get({ key: 'write_idempotency_keys' }) as { value: string } | undefined;
    if (marker?.value === 'hmac-sha256-v1') return;
    db.transaction(() => {
      const rows = db.prepare(`SELECT user_id, idempotency_key FROM write_idempotency`).all() as {
        user_id: string;
        idempotency_key: string;
      }[];
      const upd = db.prepare(
        `UPDATE write_idempotency SET idempotency_key = ? WHERE user_id = ? AND idempotency_key = ?`,
      );
      for (const r of rows) {
        upd.run(this.idempotencyLedgerKey(r.user_id, r.idempotency_key), r.user_id, r.idempotency_key);
      }
      stmts.setMetadata.run({
        key: 'write_idempotency_keys',
        value: 'hmac-sha256-v1',
        updatedAt: new Date().toISOString(),
      });
    })();
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
      this.stmts = null;
    }
  }

  /**
   * S3: synchronous-only transaction wrapper. better-sqlite3 is sync; the
   * earlier implementation accepted an async fn and held the write lock
   * across `await`, which would freeze every concurrent writer behind any
   * I/O performed inside the transaction. The new contract requires a
   * sync function, do all I/O (LLM calls, HTTP, etc.) BEFORE calling
   * this, and only enter the transaction for the actual SQL batch.
   *
   * Uses better-sqlite3's native `db.transaction()` which manages
   * BEGIN/COMMIT/ROLLBACK + savepoints correctly under nesting.
   */
  runInTransaction<T>(fn: () => T): T {
    const db = this.getDb();
    const txn = db.transaction(fn);
    return txn();
  }

  // --- Internal helpers ---

  private getDb(): Database.Database {
    if (!this.db) throw new DatabaseError('Database not initialized. Call initialize() first.');
    return this.db;
  }

  /** Get a StoneStore for STONE writes. Cached singleton. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _stoneStore: any = null;
  getStoneStore(): unknown {
    if (!this._stoneStore) {
      const db = this.getDb();

      // StoneStore imported at top level
      this._stoneStore = new StoneStore(db);
    }
    return this._stoneStore;
  }

  /** Public accessor for raw DB handle (used by StoneStore). */
  getDatabase(): Database.Database {
    return this.getDb();
  }

  private getStmts(): PreparedStatements {
    if (!this.stmts) throw new DatabaseError('Database not initialized. Call initialize() first.');
    return this.stmts;
  }

  /**
   * F4: one mapping, shared with the retrieval leg that used to keep a copy.
   * Kept as a thin private delegate so the call sites inside this class stay
   * as they were.
   */
  private rowToRecord(row: Record<string, unknown>): MemoryRecord {
    return rowToRecord(row);
  }

  private recordToRow(record: MemoryRecord) {
    return {
      id: record.id,
      userId: record.userId || 'system',
      externalRef: record.externalRef ?? null,
      claim: record.claim,
      subject: record.subject,
      // S86 (F-D2-3): denormalized canonical key for the indexed supersession
      // scan. Derived here (not on MemoryRecord) so it stays a write-path index
      // column; the same normalizer backfills historical rows in migrations.
      canonicalSubject: normalizeSubject(record.subject),
      scope: record.scope,
      validFrom: record.validFrom,
      validTo: record.validTo,
      provenance: record.provenance,
      trustClass: record.trustClass,
      confidence: record.confidence,
      sourceHash: record.sourceHash,
      supersedes: record.supersedes,
      conflictsWith: JSON.stringify(record.conflictsWith),
      reviewStatus: record.reviewStatus,
      accessCount: record.accessCount,
      lastAccessed: record.lastAccessed,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      permanenceStatus: record.permanenceStatus || 'provisional',
      hubId: record.hubId,
      hubScore: record.hubScore ?? 0,
      resolution: record.resolution ?? 3,
      memoryType: record.memoryType ?? 'declarative',
      versionNumber: record.versionNumber ?? 1,
      parentVersionId: record.parentVersionId,
      frozenAt: record.frozenAt,
      decayScore: record.decayScore ?? 1,
      storageTier: record.storageTier ?? 'active',
      isInhibitory: record.isInhibitory ? 1 : 0,
      inhibitionTarget: record.inhibitionTarget,
      interferenceStatus: record.interferenceStatus ?? 'active',
      correctionCount: record.correctionCount ?? 0,
      isFrozen: record.isFrozen ? 1 : 0,
      causedBy: record.causedBy,
      leadsTo: record.leadsTo,
      canonicalFactId: record.canonicalFactId ?? null,
      isCanonical: record.isCanonical === false ? 0 : 1,
      // Packet A: bi-temporal columns
      validAt: record.validAt ?? null,
      invalidAt: record.invalidAt ?? null,
      // Packet C3 / Bug 3: persona flag
      persona: record.persona ? 1 : 0,
      // S59 / TEMPR: session and episode IDs
      sessionId: record.sessionId ?? null,
      episodeId: record.episodeId ?? null,
      // D1 + A7 (S72): temporal parse IR audit columns
      rawClaim: record.rawClaim ?? null,
      normalization: record.normalization ?? null,
      // S93: origin. Flattened to three columns so the label stays indexable.
      // The whole object is optional, so a record without one writes three nulls
      // rather than a partially populated row.
      originLabel: record.origin?.label ?? null,
      originUri: record.origin?.uri ?? null,
      originObservedAt: record.origin?.observedAt ?? null,
    };
  }

  /**
   * F-013: the writer and the verifier used to carry two copies of the field
   * list, held together by a comment saying they must match. They are one
   * function now, so agreement is structural rather than remembered. Every
   * repository write supplies both identity fields, so every row written here
   * is v2.
   */
  private computeAuditHash(
    entry: {
      id: string;
      userId: string;
      memoryId: string | null;
      action: string;
      details: string | null;
      timestamp: string;
    },
    previousHash: string | null,
  ): string {
    return computeEntryHash(entry, previousHash);
  }

  /**
   * Run a mutation and its audit append under the same per-user chain-head
   * compare-and-set. The transaction body may return no audit entries only
   * when it performed no mutation, which is how an exact idempotent retry is
   * represented.
   *
   * B4: with an idempotency key, the ledger lookup, the mutation, the audit
   * rows and the ledger write all happen inside the one IMMEDIATE transaction.
   * A second call on the same key runs no body, writes no record, writes no
   * audit row and does not advance the chain head; it returns what the first
   * call produced. That is the whole of "writing twice with the same key
   * produces one record and one audit row", and it holds under a race because
   * the loser's INSERT into write_idempotency cannot land while the winner's
   * transaction holds the write lock.
   */
  protected runAuditedWrite<T>(
    userId: string,
    inTxnBody: (timestamp: string) => { audits: NewAuditEntry[]; result: T },
    idempotency?: { key: string; memoryId: string | null },
  ): { audit: AuditEntry | null; result: T | undefined; replayed: ReplayedWrite | null } {
    const db = this.getDb();
    const stmts = this.getStmts();
    const MAX_ATTEMPTS = 8;
    const ledgerKey = idempotency === undefined ? undefined : this.idempotencyLedgerKey(userId, idempotency.key);

    type Outcome = { audit: AuditEntry | null; result: T | undefined; replayed: ReplayedWrite | null };

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        const txn = db.transaction((): Outcome => {
          if (idempotency !== undefined) {
            const prior = stmts.selectIdempotentWrite.get({ userId, idempotencyKey: ledgerKey }) as
              { memoryId: string | null; auditId: string } | undefined;
            if (prior !== undefined) {
              return {
                audit: this.readAuditById(prior.auditId),
                result: undefined,
                replayed: { memoryId: prior.memoryId, auditId: prior.auditId },
              };
            }
          }

          const headRow = stmts.selectChainHead.get({ userId }) as { lastHash: string | null } | undefined;
          const previousHash = headRow?.lastHash ?? null;
          const timestamp = new Date().toISOString();
          const { audits, result } = inTxnBody(timestamp);

          let linkHash = previousHash;
          let first: AuditEntry | null = null;

          for (const audit of audits) {
            const core = {
              id: uuid(),
              userId,
              memoryId: audit.memoryId,
              action: audit.action,
              details: audit.details,
              timestamp,
            };
            const hash = this.computeAuditHash(core, linkHash);
            const fullEntry: AuditEntry = { ...core, previousHash: linkHash, hash };

            stmts.insertAuditEntry.run({
              id: fullEntry.id,
              userId,
              memoryId: fullEntry.memoryId,
              action: fullEntry.action,
              details: fullEntry.details,
              previousHash: fullEntry.previousHash,
              hash: fullEntry.hash,
              timestamp: fullEntry.timestamp,
            });

            linkHash = hash;
            first ??= fullEntry;
          }

          if (first === null) {
            // No mutation happened, so there is nothing to make idempotent and
            // nothing to record. amend's exact-retry no-op lands here.
            return { audit: null, result, replayed: null };
          }

          if (headRow === undefined) {
            stmts.insertChainHead.run({ userId, lastHash: linkHash, updatedAt: timestamp });
          } else {
            const res = stmts.casUpdateChainHead.run({
              userId,
              oldHash: previousHash,
              newHash: linkHash,
              updatedAt: timestamp,
            });
            if (res.changes !== 1) throw new ChainHeadConflict();
          }

          if (idempotency !== undefined) {
            stmts.insertIdempotentWrite.run({
              userId,
              idempotencyKey: ledgerKey,
              memoryId: idempotency.memoryId,
              auditId: first.id,
              createdAt: timestamp,
            });
          }

          return { audit: first, result, replayed: null };
        });

        return txn.immediate() as Outcome;
      } catch (err) {
        if (err instanceof ChainHeadConflict) continue;
        if (err instanceof Error && /UNIQUE constraint failed: chain_head/.test(err.message)) {
          continue;
        }
        throw err;
      }
    }

    throw new DatabaseError(
      `audit chain_head compare-and-set failed after ${MAX_ATTEMPTS} attempts (concurrent writers on user ${userId})`,
    );
  }

  /**
   * Append one or more audit rows, optionally with a mutation body, through the
   * shared audited-write transaction.
   */
  private appendAuditWithChainHead(
    userId: string,
    audits: NewAuditEntry[],
    inTxnBody?: () => void,
    idempotency?: { key: string; memoryId: string | null },
  ): { audit: AuditEntry; replayed: ReplayedWrite | null } {
    const { audit, replayed } = this.runAuditedWrite(
      userId,
      () => {
        inTxnBody?.();
        return { audits, result: undefined };
      },
      idempotency,
    );

    if (audit === null) throw new DatabaseError('appendAuditWithChainHead called with no entries');
    return { audit, replayed };
  }

  /**
   * B4: read one audit row back by id, for a replayed idempotent write. The
   * retry returns the entry that was actually written rather than a
   * reconstruction of it.
   */
  private readAuditById(id: string): AuditEntry | null {
    const row = this.getStmts().getAuditById.get({ id }) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    return {
      id: row.id as string,
      userId: (row.user_id as string) ?? null,
      memoryId: (row.memory_id as string) || null,
      action: row.action as AuditEntry['action'],
      details: (row.details as string) || null,
      previousHash: (row.previous_hash as string) || null,
      hash: row.hash as string,
      timestamp: row.timestamp as string,
    };
  }

  // --- Write ---

  async insert(record: MemoryRecord): Promise<string> {
    const db = this.getDb();
    const stmts = this.getStmts();

    const txn = db.transaction(() => {
      // Insert main record
      stmts.insertMemory.run(this.recordToRow(record));

      // Insert embedding into vec table if present
      if (record.embedding) {
        db.prepare(`INSERT INTO memories_vec (id, embedding) VALUES (?, ?)`).run(
          record.id,
          new Float32Array(record.embedding),
        );
        // R12: Dual-write binary quantized vector
        db.prepare(`INSERT INTO memories_vec_bit (id, embedding) VALUES (?, vec_quantize_binary(vec_f32(?)))`).run(
          record.id,
          new Float32Array(record.embedding),
        );
      }
    });

    try {
      txn();
      return record.id;
    } catch (err) {
      throw new DatabaseError(`Failed to insert memory: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * S5: atomic write of a memory record together with its supersession
   * updates and audit-log entry, inside a single synchronous transaction.
   *
   * Before this method, the write pipeline did three things back-to-back
   * as separate calls: `repo.insert(record)`, raw `UPDATE memories SET
   * invalid_at` per superseded id, then `repo.appendAuditLog(...)`. If
   * the process died between any two, the DB ended up in a half-written
   * state (memory exists with no audit entry, or superseded facts not
   * invalidated). The per-call transactions inside `insert()` and
   * `appendAuditLog()` didn't protect against the cross-call gap.
   *
   * This method takes all the pieces, computes the audit hash up-front
   * (so no async work happens inside the sync transaction), then runs
   * insert + vec + bit + supersession + audit in one BEGIN/COMMIT block.
   *
   * Returns the full audit entry that was written so callers can log it.
   */
  async insertWithAudit(
    record: MemoryRecord,
    audit: NewAuditEntry,
    userId: string,
    options: {
      supersedeIds?: string[];
      supersedeAt?: string;
      persistSupersedes?: boolean;
      /**
       * B4: caller-supplied idempotency key. Two calls carrying the same key
       * for the same tenant produce one record and one audit row; the second
       * returns the first one's ids and writes nothing.
       */
      idempotencyKey?: string;
      /** F29: recorded, not applied. See IMemoryRepository.insertWithAudit. */
      pendingSupersedeIds?: string[];
      supersedeAtSource?: string;
      /** Codex 4588899117: link this memory to its proposal in the same transaction. */
      linkProposal?: {
        id: string;
        decidedBy: string;
        decidedAt: string;
        editedClaim?: string | null;
        editedBy?: string | null;
      };
    } = {},
  ): Promise<{ memoryId: string; audit: AuditEntry; replayed: boolean }> {
    const db = this.getDb();
    const stmts = this.getStmts();

    // R29 WB-2: the head read, memory/vector/supersession writes, audit
    // insert, and chain_head compare-and-set all run in one IMMEDIATE
    // transaction (see appendAuditWithChainHead). The supersession block is
    // unchanged: we don't filter on user_id because the write pipeline only
    // feeds us supersedeIds owned by this user (the trust branch already
    // scoped them via repo.getByIds(..., userId)).
    // Packet H tier 1c: when the caller asks for the relation to be persisted,
    // one SUPERSEDED audit row is emitted per superseded fact, in the SAME
    // transaction as the edge rows and the invalid_at updates. One row per edge
    // rather than one row listing them all, because audit `details` is capped
    // at 2000 chars and a wide supersession would silently truncate the very
    // list the row exists to record.
    const supersedeIds = options.supersedeIds ?? [];
    const persistEdges = options.persistSupersedes === true && supersedeIds.length > 0 && !!options.supersedeAt;
    const audits: NewAuditEntry[] = [audit];
    if (persistEdges) {
      for (const oldId of supersedeIds) {
        audits.push({
          memoryId: oldId,
          action: AuditAction.SUPERSEDED,
          details: JSON.stringify({ supersededBy: record.id, at: options.supersedeAt, subject: record.subject }),
        });
      }
    }

    try {
      const { audit: fullAudit, replayed } = this.appendAuditWithChainHead(
        userId,
        audits,
        () => {
          stmts.insertMemory.run(this.recordToRow(record));
          if (record.embedding) {
            db.prepare(`INSERT INTO memories_vec (id, embedding) VALUES (?, ?)`).run(
              record.id,
              new Float32Array(record.embedding),
            );
            db.prepare(`INSERT INTO memories_vec_bit (id, embedding) VALUES (?, vec_quantize_binary(vec_f32(?)))`).run(
              record.id,
              new Float32Array(record.embedding),
            );
          }
          // F29: a write that is not approved invalidates nothing. What it would
          // supersede is recorded for approveMemory to apply.
          const pendingIds = options.pendingSupersedeIds ?? [];
          if (pendingIds.length > 0) {
            if (!options.supersedeAt) {
              throw new DatabaseError('pendingSupersedeIds needs supersedeAt');
            }
            const pend = db.prepare(
              `INSERT OR IGNORE INTO pending_supersessions (new_id, old_id, user_id, supersede_at, at_source, created_at, old_claim_sha256, new_claim_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            const oldClaim = db.prepare(`SELECT claim FROM memories WHERE id = ? AND user_id = ?`);
            for (const oldId of pendingIds) {
              // D399-4: the claim this proposal was weighed against. Approval
              // retires the old fact only while it still says this.
              const seen = oldClaim.get(oldId, userId) as { claim: string } | undefined;
              pend.run(
                record.id,
                oldId,
                userId,
                options.supersedeAt,
                options.supersedeAtSource ?? 'unknown',
                record.createdAt,
                seen ? claimSha256(seen.claim) : null,
                claimSha256(record.claim),
              );
            }
          }
          if (options.linkProposal) {
            // Same rule as setProposalMemory: the first link wins, a decline that
            // raced the accept stays declined, and the decision fields a reopen
            // cleared are restored.
            const link = options.linkProposal;
            const linked = db
              .prepare(
                `UPDATE memory_proposals
                   SET memory_id = ?,
                       status = CASE WHEN status = 'declined' THEN 'declined' ELSE 'accepted' END,
                       decided_at = COALESCE(decided_at, ?),
                       decided_by = COALESCE(decided_by, ?),
                       edited_claim = CASE WHEN ? = 1 THEN ? ELSE edited_claim END,
                       edited_by = CASE WHEN ? = 1 THEN ? ELSE edited_by END
                 WHERE id = ? AND user_id = ? AND memory_id IS NULL`,
              )
              .run(
                record.id,
                link.decidedAt,
                link.decidedBy,
                link.editedClaim === undefined ? 0 : 1,
                link.editedClaim ?? null,
                link.editedBy === undefined ? 0 : 1,
                link.editedBy ?? null,
                link.id,
                userId,
              );
            if (linked.changes === 0) {
              // No row to link is not the same as a row already linked. A row that is already linked is a repeat of an
              // accept, and the first link wins. A row that is gone was erased (the owner's account deletion cascades
              // over the proposals) while this accept was in flight: the memory about to commit would bring the erased
              // claim back, so the whole write aborts here and rolls back with its audit row.
              const present = db
                .prepare(`SELECT memory_id FROM memory_proposals WHERE id = ? AND user_id = ?`)
                .get(link.id, userId) as { memory_id: string | null } | undefined;
              if (present === undefined) {
                throw new Error(`proposal ${link.id} no longer exists; its accepted write is aborted`);
              }
              // CX4b: a held memory written by a proposal accept is linked to its proposal or it does not exist. A
              // proposal already linked to a different memory means a recovered attempt and a later accept both got
              // this far with different text: the one that lost the link aborts and rolls back with its audit row.
              if (present.memory_id !== null && present.memory_id !== record.id) {
                throw new Error(`proposal ${link.id} is already linked to another memory; this write is aborted`);
              }
            }
          }
          if (supersedeIds.length > 0 && options.supersedeAt) {
            const stmt = db.prepare(`UPDATE memories SET invalid_at = ? WHERE id = ? AND invalid_at IS NULL`);
            for (const oldId of supersedeIds) {
              stmt.run(options.supersedeAt, oldId);
            }
            if (persistEdges) {
              // The forward pointer, which has never existed on this store. The
              // invalid_at update above says "this fact stopped being current";
              // these rows say WHAT replaced it, which is the question every
              // correction trail actually asks.
              const edge = db.prepare(
                `INSERT OR IGNORE INTO memory_supersedes (new_id, old_id, user_id, superseded_at) VALUES (?, ?, ?, ?)`,
              );
              for (const oldId of supersedeIds) {
                edge.run(record.id, oldId, userId, options.supersedeAt);
              }
            }
          }
        },
        options.idempotencyKey === undefined ? undefined : { key: options.idempotencyKey, memoryId: record.id },
      );
      // A replay wrote nothing: no record, no audit row, no chain-head move.
      // The memory id it reports is the one the first call created, which is
      // what an idempotent retry is supposed to hand back.
      return {
        memoryId: replayed?.memoryId ?? record.id,
        audit: fullAudit,
        replayed: replayed !== null,
      };
    } catch (err) {
      throw new DatabaseError(`Failed atomic insertWithAudit: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async update(
    id: string,
    patch: MemoryRecordPatch,
    userId: string,
    guard: { expectTrustClass?: string } = {},
  ): Promise<void> {
    const db = this.getDb();
    const existing = await this.getById(id, userId);
    if (!existing) throw new MemoryNotFoundError(id);

    // Build dynamic UPDATE (only patched fields). user_id is part of the
    // WHERE clause to prevent cross-user mutation; never SET-able.
    const setClauses: string[] = [];
    const values: Record<string, unknown> = { id, userId };

    if (patch.claim !== undefined) {
      setClauses.push('claim = @claim');
      values.claim = patch.claim;
    }
    if (patch.subject !== undefined) {
      setClauses.push('subject = @subject');
      values.subject = patch.subject;
      // S86: keep the denormalized canonical key in sync with subject edits so
      // the indexed supersession scan does not go stale on amend.
      setClauses.push('canonical_subject = @canonicalSubject');
      values.canonicalSubject = normalizeSubject(patch.subject);
    }
    if (patch.scope !== undefined) {
      setClauses.push('scope = @scope');
      values.scope = patch.scope;
    }
    if (patch.validFrom !== undefined) {
      setClauses.push('valid_from = @validFrom');
      values.validFrom = patch.validFrom;
    }
    if (patch.validTo !== undefined) {
      setClauses.push('valid_to = @validTo');
      values.validTo = patch.validTo;
    }
    if (patch.provenance !== undefined) {
      setClauses.push('provenance = @provenance');
      values.provenance = patch.provenance;
    }
    if (patch.trustClass !== undefined) {
      setClauses.push('trust_class = @trustClass');
      values.trustClass = patch.trustClass;
    }
    if (patch.confidence !== undefined) {
      setClauses.push('confidence = @confidence');
      values.confidence = patch.confidence;
    }
    if (patch.supersedes !== undefined) {
      setClauses.push('supersedes = @supersedes');
      values.supersedes = patch.supersedes;
    }
    if (patch.conflictsWith !== undefined) {
      setClauses.push('conflicts_with = @conflictsWith');
      values.conflictsWith = JSON.stringify(patch.conflictsWith);
    }
    if (patch.reviewStatus !== undefined) {
      setClauses.push('review_status = @reviewStatus');
      values.reviewStatus = patch.reviewStatus;
    }
    if (patch.accessCount !== undefined) {
      setClauses.push('access_count = @accessCount');
      values.accessCount = patch.accessCount;
    }
    if (patch.lastAccessed !== undefined) {
      setClauses.push('last_accessed = @lastAccessed');
      values.lastAccessed = patch.lastAccessed;
    }
    if (patch.permanenceStatus !== undefined) {
      setClauses.push('permanence_status = @permanenceStatus');
      values.permanenceStatus = patch.permanenceStatus;
    }
    if (patch.hubId !== undefined) {
      setClauses.push('hub_id = @hubId');
      values.hubId = patch.hubId;
    }
    if (patch.hubScore !== undefined) {
      setClauses.push('hub_score = @hubScore');
      values.hubScore = patch.hubScore;
    }
    if (patch.resolution !== undefined) {
      setClauses.push('resolution = @resolution');
      values.resolution = patch.resolution;
    }
    if (patch.memoryType !== undefined) {
      setClauses.push('memory_type = @memoryType');
      values.memoryType = patch.memoryType;
    }
    if (patch.versionNumber !== undefined) {
      setClauses.push('version_number = @versionNumber');
      values.versionNumber = patch.versionNumber;
    }
    if (patch.parentVersionId !== undefined) {
      setClauses.push('parent_version_id = @parentVersionId');
      values.parentVersionId = patch.parentVersionId;
    }
    if (patch.frozenAt !== undefined) {
      setClauses.push('frozen_at = @frozenAt');
      values.frozenAt = patch.frozenAt;
    }
    if (patch.decayScore !== undefined) {
      setClauses.push('decay_score = @decayScore');
      values.decayScore = patch.decayScore;
    }
    if (patch.storageTier !== undefined) {
      setClauses.push('storage_tier = @storageTier');
      values.storageTier = patch.storageTier;
    }
    if (patch.isInhibitory !== undefined) {
      setClauses.push('is_inhibitory = @isInhibitory');
      values.isInhibitory = patch.isInhibitory ? 1 : 0;
    }
    if (patch.inhibitionTarget !== undefined) {
      setClauses.push('inhibition_target = @inhibitionTarget');
      values.inhibitionTarget = patch.inhibitionTarget;
    }
    if (patch.interferenceStatus !== undefined) {
      setClauses.push('interference_status = @interferenceStatus');
      values.interferenceStatus = patch.interferenceStatus;
    }
    if (patch.correctionCount !== undefined) {
      setClauses.push('correction_count = @correctionCount');
      values.correctionCount = patch.correctionCount;
    }
    if (patch.isFrozen !== undefined) {
      setClauses.push('is_frozen = @isFrozen');
      values.isFrozen = patch.isFrozen ? 1 : 0;
    }
    if (patch.causedBy !== undefined) {
      setClauses.push('caused_by = @causedBy');
      values.causedBy = patch.causedBy;
    }
    if (patch.leadsTo !== undefined) {
      setClauses.push('leads_to = @leadsTo');
      values.leadsTo = patch.leadsTo;
    }
    // Packet A: bi-temporal patch handlers
    if (patch.validAt !== undefined) {
      setClauses.push('valid_at = @validAt');
      values.validAt = patch.validAt;
    }
    if (patch.invalidAt !== undefined) {
      setClauses.push('invalid_at = @invalidAt');
      values.invalidAt = patch.invalidAt;
    }

    // Always update updated_at
    const now = patch.updatedAt ?? new Date().toISOString();
    setClauses.push('updated_at = @updatedAt');
    values.updatedAt = now;

    if (setClauses.length === 1) return; // Only updated_at, nothing to patch

    // T-605: a rejection and the rebuild of the episodes holding the memory commit
    // together. A rebuild that throws rolls the status change back, so the memory
    // stays un-rejected and the reject can simply be retried; the text of a
    // rejected memory is never left in an episode by a half-done reject.
    const rejecting = patch.trustClass === 'rejected' || patch.reviewStatus === 'rejected';
    let heldEpisodes: EpisodeSnapshot[] = [];
    let episodeOutcomes: EpisodeRebuildOutcome[] = [];

    // F29: a state guard for the callers that move trust. Without it a reject
    // and a confirm that both read the row before either wrote could each
    // apply, and the second one landed on a state its caller never saw.
    const guarded = guard.expectTrustClass !== undefined;
    if (guarded) values.expectTrustClass = guard.expectTrustClass;

    const txn = db.transaction(() => {
      const moved = db
        .prepare(
          `UPDATE memories SET ${setClauses.join(', ')} WHERE id = @id AND user_id = @userId AND deleted_at IS NULL${
            guarded ? ' AND trust_class = @expectTrustClass' : ''
          }`,
        )
        .run(values);
      if (guarded && moved.changes !== 1) {
        throw new DatabaseError(`memory ${id} changed trust class before this update applied`);
      }
      if (rejecting) {
        // F29: a rejected row supersedes nothing, so what it was waiting to
        // supersede is dropped with it.
        db.prepare(`DELETE FROM pending_supersessions WHERE new_id = ? AND user_id = ?`).run(id, userId);
        const rebuilt = this.rebuildEpisodesAtomically(id, userId, 'rejected');
        heldEpisodes = rebuilt.snapshot;
        episodeOutcomes = rebuilt.outcomes;
      }

      // Update embedding in vec table if present in patch
      if (patch.embedding !== undefined) {
        db.prepare(`DELETE FROM memories_vec WHERE id = ?`).run(id);
        db.prepare(`DELETE FROM memories_vec_bit WHERE id = ?`).run(id);
        if (patch.embedding) {
          db.prepare(`INSERT INTO memories_vec (id, embedding) VALUES (?, ?)`).run(
            id,
            new Float32Array(patch.embedding),
          );
          // R12: Dual-write binary quantized vector
          db.prepare(`INSERT INTO memories_vec_bit (id, embedding) VALUES (?, vec_quantize_binary(vec_f32(?)))`).run(
            id,
            new Float32Array(patch.embedding),
          );
        }
      }
    });

    try {
      txn();
    } catch (err) {
      throw new DatabaseError(`Failed to update memory: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (rejecting) await this.refreshRebuiltEpisodes(heldEpisodes, episodeOutcomes, userId);
  }

  // --- F29: approval, and the supersession it was holding ---

  async approveMemory(
    id: string,
    userId: string,
    details: string | null,
    options: { persistSupersedes?: boolean; requireQuarantined?: boolean } = {},
  ): Promise<ApproveMemoryResult> {
    const db = this.getDb();
    try {
      const { result } = this.runAuditedWrite<ApproveMemoryResult>(userId, (timestamp) => {
        const row = db
          .prepare(
            `SELECT trust_class, claim, subject, provenance, source_hash FROM memories
             WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
          )
          .get(id, userId) as
          { trust_class: string; claim: string; subject: string; provenance: string; source_hash: string } | undefined;
        if (!row) throw new MemoryNotFoundError(id);
        if (options.requireQuarantined === true && row.trust_class !== 'quarantined') {
          throw new ValidationError('This credential decides rows that are pending review, and this row is not');
        }
        // An approved copy of this claim may have been written while this row
        // waited (dedup lets a trusted write past an unapproved copy).
        // Approving the copy too would leave the fact stored twice. The hash is
        // taken at write time and a correction does not move it, so the text
        // is compared as it stands now: a copy that was corrected since is a
        // different fact and does not block this one. "The same claim" is the
        // one the write dedup uses (normalizeForComparison, which also feeds
        // computeSourceHash), not a byte compare: a copy that differs only in
        // case, punctuation or spacing is the same fact (S436, Codex P2).
        if (row.trust_class === 'quarantined') {
          const wanted = normalizeForComparison(row.claim);
          const copies = db
            .prepare(
              `SELECT id, claim FROM memories
               WHERE user_id = ? AND source_hash = ? AND id != ? AND deleted_at IS NULL AND invalid_at IS NULL
                 AND ${trustedMemoryReadPredicate()}`,
            )
            .all(userId, row.source_hash, id) as { id: string; claim: string }[];
          const copy = copies.find((c) => normalizeForComparison(c.claim) === wanted);
          if (copy) {
            throw new ValidationError(`An approved copy of this claim exists (${copy.id}). Reject this row.`);
          }
        }
        if (!isValidTransition(row.trust_class as TrustClass, 'confirmed' as TrustClass)) {
          throw new ValidationError(`Cannot transition from ${row.trust_class} to confirmed`);
        }

        const moved = db
          .prepare(
            `UPDATE memories SET trust_class = 'confirmed', review_status = 'approved', updated_at = ?
             WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND trust_class = ?`,
          )
          .run(timestamp, id, userId, row.trust_class);
        if (moved.changes !== 1) {
          throw new DatabaseError(`memory ${id} changed trust class before the approval applied`);
        }

        const audits: NewAuditEntry[] = [{ memoryId: id, action: AuditAction.CONFIRMED, details }];
        const pending = db
          .prepare(
            `SELECT old_id, supersede_at, old_claim_sha256, new_claim_sha256 FROM pending_supersessions WHERE new_id = ? AND user_id = ? ORDER BY rowid`,
          )
          .all(id, userId) as {
          old_id: string;
          supersede_at: string;
          old_claim_sha256: string | null;
          new_claim_sha256: string | null;
        }[];
        const supersededIds: string[] = [];
        if (pending.length > 0) {
          // The tenant is in the WHERE clause, unlike the statement the insert
          // path has always used: a pending row names an id, and an id alone is
          // not ownership. Only a row that is still current is invalidated, so
          // a fact something else superseded or deleted since is left as it is.
          const invalidate = db.prepare(
            `UPDATE memories SET invalid_at = ? WHERE id = ? AND user_id = ? AND invalid_at IS NULL AND deleted_at IS NULL`,
          );
          const edge = db.prepare(
            `INSERT OR IGNORE INTO memory_supersedes (new_id, old_id, user_id, superseded_at) VALUES (?, ?, ?, ?)`,
          );
          const currentClaim = db.prepare(`SELECT claim FROM memories WHERE id = ? AND user_id = ?`);
          for (const p of pending) {
            if (p.old_id === id) continue;
            // D399-4: a fact corrected while this row waited is a different
            // fact, and the proposal never conflicted with the corrected text.
            // A row recorded before the hash existed (null) is applied as before.
            // Codex 4589141984: and the row being approved must still say what it
            // said when the supersession was recorded; a correction in between
            // makes the supersession a decision about text that is gone.
            if (p.new_claim_sha256 !== null && claimSha256(row.claim) !== p.new_claim_sha256) {
              audits.push({
                memoryId: p.old_id,
                action: AuditAction.UPDATED,
                details: JSON.stringify({
                  supersessionSkipped: true,
                  reason: 'the approved row was corrected after the supersession was recorded',
                  approvedMemory: id,
                }),
              });
              continue;
            }
            if (p.old_claim_sha256 !== null) {
              const now = currentClaim.get(p.old_id, userId) as { claim: string } | undefined;
              if (now && claimSha256(now.claim) !== p.old_claim_sha256) {
                audits.push({
                  memoryId: p.old_id,
                  action: AuditAction.UPDATED,
                  details: JSON.stringify({
                    supersessionSkipped: true,
                    reason: 'claim changed since the proposal was written',
                    approvedMemory: id,
                  }),
                });
                continue;
              }
            }
            if (invalidate.run(p.supersede_at, p.old_id, userId).changes !== 1) continue;
            supersededIds.push(p.old_id);
            if (options.persistSupersedes === true) {
              edge.run(id, p.old_id, userId, p.supersede_at);
              audits.push({
                memoryId: p.old_id,
                action: AuditAction.SUPERSEDED,
                details: JSON.stringify({ supersededBy: id, at: p.supersede_at, subject: row.subject }),
              });
            }
          }
          if (options.persistSupersedes === true && supersededIds.length > 0) {
            db.prepare(`UPDATE memories SET supersedes = ? WHERE id = ? AND user_id = ?`).run(
              supersededIds[0],
              id,
              userId,
            );
          }
          db.prepare(`DELETE FROM pending_supersessions WHERE new_id = ? AND user_id = ?`).run(id, userId);
        }

        return {
          audits,
          result: { priorTrustClass: row.trust_class, supersededIds, claim: row.claim, provenance: row.provenance },
        };
      });
      if (result === undefined) {
        throw new DatabaseError('approveMemory produced no result, which the envelope only does on a keyed replay');
      }
      return result;
    } catch (err) {
      if (err instanceof MemoryNotFoundError || err instanceof ValidationError || err instanceof DatabaseError) {
        throw err;
      }
      throw new DatabaseError(`Failed to approve memory: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // --- F29: proposals ---

  private rowToProposal(r: Record<string, unknown>): MemoryProposal {
    return {
      id: r.id as string,
      userId: r.user_id as string,
      claim: r.claim as string,
      subject: r.subject as string,
      claimHash: r.claim_hash as string,
      writer: r.writer as string,
      status: r.status as MemoryProposal['status'],
      createdAt: r.created_at as string,
      decidedAt: (r.decided_at as string | null) ?? null,
      decidedBy: (r.decided_by as string | null) ?? null,
      decisionReason: (r.decision_reason as string | null) ?? null,
      memoryId: (r.memory_id as string | null) ?? null,
      editedClaim: (r.edited_claim as string | null) ?? null,
      editedBy: (r.edited_by as string | null) ?? null,
    };
  }

  async insertProposal(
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
  ): Promise<{ id: string; outcome: 'created' | 'existing' | 'full' }> {
    const db = this.getDb();
    // One immediate transaction: the duplicate check, the cap and the insert
    // see the same rows, so two concurrent proposals cannot both pass the cap.
    const txn = db.transaction((): { id: string; outcome: 'created' | 'existing' | 'full' } => {
      this.recoverStaleAccepts(proposal.userId, proposal.createdAt);
      const twin = db
        .prepare(
          `SELECT id FROM memory_proposals
             WHERE user_id = ? AND status IN ('pending', 'declined') AND claim_hash = ?
               AND (status = 'declined' OR subject = ?) LIMIT 1`,
        )
        .get(proposal.userId, proposal.claimHash, proposal.subject) as { id: string } | undefined;
      if (twin) return { id: twin.id, outcome: 'existing' };
      // The cap counts every row that is neither declined nor tied to a memory: pending rows, and accepted rows with
      // no memory (an accept still writing, or one that died inside its lease). Each row of a tenant is then in one
      // bounded place: here, among the declined rows a decline prunes, or linked to a memory that erases it.
      const open = db
        .prepare(
          `SELECT COUNT(*) AS n FROM memory_proposals
            WHERE user_id = ? AND (status = 'pending' OR (status = 'accepted' AND memory_id IS NULL))`,
        )
        .get(proposal.userId) as { n: number };
      if (open.n >= cap) return { id: proposal.id, outcome: 'full' };
      db.prepare(
        `INSERT INTO memory_proposals (id, user_id, claim, subject, claim_hash, writer, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      ).run(
        proposal.id,
        proposal.userId,
        proposal.claim,
        proposal.subject,
        proposal.claimHash,
        proposal.writer,
        proposal.createdAt,
      );
      return { id: proposal.id, outcome: 'created' };
    });
    return txn.immediate();
  }

  /**
   * An accepted row with no memory is an accept still writing or one that died. Past the attempt lease it is a dead
   * one: nothing lists it, no decision reaches it except a repeat that still knows its hash, and no memory will ever
   * erase its text. It goes back to pending, with the fields a reopen clears, so a reviewer sees it and can decide it
   * again. An accept that was only slow still links when its write lands: the link does not depend on the status.
   */
  private recoverStaleAccepts(userId: string, nowIso: string): number {
    const cutoff = new Date(Date.parse(nowIso) - PROPOSAL_ATTEMPT_LEASE_MS).toISOString();
    return this.getDb()
      .prepare(
        `UPDATE memory_proposals
            SET status = 'pending', decided_at = NULL, decided_by = NULL, decision_reason = NULL, edited_claim = NULL, edited_by = NULL,
                attempt_token = NULL
          WHERE user_id = ? AND status = 'accepted' AND memory_id IS NULL AND (decided_at IS NULL OR decided_at < ?)`,
      )
      .run(userId, cutoff).changes;
  }

  async listProposals(limit: number, userId: string, options?: { readOnly?: boolean }): Promise<MemoryProposal[]> {
    if (options?.readOnly) {
      // PR 399 (Codex P2 on fa6b2d4): under the global pause a list may not write. It answers what the recovery would
      // have made of the rows: a stale accept (no memory, decided before the lease) is listed as the pending proposal
      // it would have been reopened as, and nothing is stored.
      const cutoff = new Date(Date.now() - PROPOSAL_ATTEMPT_LEASE_MS).toISOString();
      const rows = this.getDb()
        .prepare(
          `SELECT * FROM memory_proposals WHERE user_id = ? AND (status = 'pending' OR (status = 'accepted' AND memory_id IS NULL AND (decided_at IS NULL OR decided_at < ?))) ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(userId, cutoff, limit) as Record<string, unknown>[];
      return rows.map((r) =>
        this.rowToProposal(
          r.status === 'pending'
            ? r
            : {
                ...r,
                status: 'pending',
                decided_at: null,
                decided_by: null,
                decision_reason: null,
                edited_claim: null,
                edited_by: null,
                attempt_token: null,
              },
        ),
      );
    }
    this.recoverStaleAccepts(userId, new Date().toISOString());
    const rows = this.getDb()
      .prepare(
        `SELECT * FROM memory_proposals WHERE user_id = ? AND status = 'pending' ORDER BY created_at ASC, id ASC LIMIT ?`,
      )
      .all(userId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.rowToProposal(r));
  }

  async decideProposal(
    id: string,
    userId: string,
    claimHash: string,
    decision: {
      status: 'accepted' | 'declined';
      decidedBy: string;
      reason: string | null;
      decidedAt: string;
      editedClaim?: string | null;
      editorGuard?: string | null;
      attemptToken?: string;
    },
  ): Promise<MemoryProposal | null> {
    const db = this.getDb();
    // D399-2: an accepted row with no memory is what a crash leaves and also
    // what an accept still writing looks like. The decision fields and the
    // attempt token belong to the attempt that moved the row out of pending.
    // A repeat may write (the idempotency key makes that safe) but only takes
    // the fields over when the stored decision is older than the lease.
    const cutoff = new Date(Date.parse(decision.decidedAt) - PROPOSAL_ATTEMPT_LEASE_MS).toISOString();
    const takes = `(status = 'pending' OR @token IS NULL OR decided_at IS NULL OR decided_at < @cutoff)`;
    // D399-3: the approved text is written with the decision, from the pending
    // row only. A repeat on an accepted row with no memory keeps the stored text
    // and moves nothing when it names other text, so the memory a retry writes
    // is the text the first decision approved.
    const edited = decision.status === 'accepted' ? (decision.editedClaim ?? null) : null;
    const moved = db
      .prepare(
        `UPDATE memory_proposals
            SET status = @status,
                claim = CASE WHEN @status = 'declined' THEN '' ELSE claim END,
                subject = CASE WHEN @status = 'declined' THEN '' ELSE subject END,
                decided_at = CASE WHEN ${takes} THEN @decidedAt ELSE decided_at END,
                decided_by = CASE WHEN ${takes} THEN @decidedBy ELSE decided_by END,
                decision_reason = CASE WHEN ${takes} THEN @reason ELSE decision_reason END,
                attempt_token = CASE WHEN ${takes} THEN @token ELSE attempt_token END,
                edited_claim = CASE WHEN status = 'pending' THEN @edited ELSE edited_claim END,
                edited_by = CASE WHEN status = 'pending' THEN @editedBy ELSE edited_by END
         -- Codex 4589219792: a decline keeps the hash and the decision fields, not the text.
         WHERE id = @id AND user_id = @userId AND claim_hash = @claimHash
           AND (status = 'pending'${
             decision.status === 'accepted'
               ? ` OR (status = 'accepted' AND memory_id IS NULL AND (@edited IS NULL OR COALESCE(edited_claim, claim) = @edited) AND (edited_claim IS NULL OR (@edited IS NOT NULL AND edited_claim = @edited) OR (edited_by IS NOT NULL AND edited_by = @guard)))`
               : ''
           })`,
      )
      .run({
        status: decision.status,
        decidedAt: decision.decidedAt,
        decidedBy: decision.decidedBy,
        reason: decision.reason,
        edited,
        editedBy: edited !== null ? decision.decidedBy : null,
        guard: decision.editorGuard ?? null,
        token: decision.attemptToken ?? null,
        cutoff,
        id,
        userId,
        claimHash,
      });
    if (moved.changes !== 1) return null;
    if (decision.status === 'declined') {
      // Bound what is retained: the newest PROPOSALS_DECLINED_RETAINED declined
      // rows stay (hash and decision fields only), older ones go. A declined row
      // that a memory is linked to is left for the memory's own erasure.
      db.prepare(
        `DELETE FROM memory_proposals
          WHERE user_id = @userId AND status = 'declined' AND memory_id IS NULL
            AND id NOT IN (
              SELECT id FROM memory_proposals WHERE user_id = @userId AND status = 'declined'
               ORDER BY decided_at DESC, id DESC LIMIT @keep
            )`,
      ).run({ userId, keep: PROPOSALS_DECLINED_RETAINED });
    }
    const row = db.prepare(`SELECT * FROM memory_proposals WHERE id = ? AND user_id = ?`).get(id, userId) as
      Record<string, unknown> | undefined;
    return row ? this.rowToProposal(row) : null;
  }

  /**
   * PR 399 (CX4 follow-up, L13): true when the proposal this memory came from carries an edit and names no editor, so
   * nobody can be refused as its author. The edit shows as edited_claim set, or as memory text that differs from the
   * proposal's own claim (a declined proposal keeps no claim, so it never counts).
   */
  async proposalEditorUnknownForMemory(memoryId: string, userId: string): Promise<boolean> {
    const row = this.getDb()
      .prepare(
        `SELECT p.edited_claim AS edited_claim, p.edited_by AS edited_by, p.claim AS claim, m.claim AS memory_claim
           FROM memory_proposals p JOIN memories m ON m.id = p.memory_id AND m.user_id = p.user_id
          WHERE p.memory_id = ? AND p.user_id = ?`,
      )
      .get(memoryId, userId) as
      { edited_claim: string | null; edited_by: string | null; claim: string; memory_claim: string } | undefined;
    if (row === undefined || row.edited_by !== null) return false;
    return row.edited_claim !== null || (row.claim !== '' && row.memory_claim !== row.claim);
  }

  async getProposalEditorForMemory(memoryId: string, userId: string): Promise<string | null> {
    const row = this.getDb()
      .prepare(`SELECT edited_by FROM memory_proposals WHERE memory_id = ? AND user_id = ?`)
      .get(memoryId, userId) as { edited_by: string | null } | undefined;
    return row?.edited_by ?? null;
  }

  async declineProposalForMemory(memoryId: string, userId: string): Promise<boolean> {
    return (
      this.getDb()
        .prepare(
          `UPDATE memory_proposals
              SET status = 'declined', claim = '', subject = '', edited_claim = NULL
            WHERE memory_id = ? AND user_id = ? AND status = 'accepted'`,
        )
        .run(memoryId, userId).changes > 0
    );
  }

  async getProposalByHash(id: string, userId: string, claimHash: string): Promise<MemoryProposal | null> {
    const row = this.getDb()
      .prepare(`SELECT * FROM memory_proposals WHERE id = ? AND user_id = ? AND claim_hash = ?`)
      .get(id, userId, claimHash) as Record<string, unknown> | undefined;
    return row ? this.rowToProposal(row) : null;
  }

  async closeProposalRefused(id: string, userId: string, attemptToken: string, reasonClass: string): Promise<boolean> {
    const db = this.getDb();
    const moved = db
      .prepare(
        `UPDATE memory_proposals
            SET status = 'declined', claim = '', subject = '', edited_claim = NULL, decision_reason = @reasonClass
          WHERE id = @id AND user_id = @userId AND status = 'accepted' AND memory_id IS NULL
            AND attempt_token = @token`,
      )
      .run({ id, userId, token: attemptToken, reasonClass: reasonClass.slice(0, 64) });
    if (moved.changes !== 1) return false;
    // The same bound a decline keeps: the newest PROPOSALS_DECLINED_RETAINED declined rows stay.
    db.prepare(
      `DELETE FROM memory_proposals
        WHERE user_id = @userId AND status = 'declined' AND memory_id IS NULL
          AND id NOT IN (
            SELECT id FROM memory_proposals WHERE user_id = @userId AND status = 'declined'
             ORDER BY decided_at DESC, id DESC LIMIT @keep
          )`,
    ).run({ userId, keep: PROPOSALS_DECLINED_RETAINED });
    return true;
  }

  async reopenProposal(id: string, userId: string, attemptToken?: string): Promise<boolean> {
    const moved = this.getDb()
      .prepare(
        `UPDATE memory_proposals
            SET status = 'pending', decided_at = NULL, decided_by = NULL, decision_reason = NULL, edited_claim = NULL, edited_by = NULL,
                attempt_token = NULL
         WHERE id = @id AND user_id = @userId AND status = 'accepted' AND memory_id IS NULL
           AND (@token IS NULL OR attempt_token = @token)`,
      )
      .run({ id, userId, token: attemptToken ?? null });
    return moved.changes === 1;
  }

  /**
   * Link a proposal to the memory it became. Two accepts of one proposal may overlap (an accepted row with no memory is
   * also what an accept in flight looks like), and the one whose write is refused reopens the row to pending while
   * the other's write succeeds. So the link cannot require the row to still be accepted: a memory that exists was made
   * from this proposal, and the link is what lets deleting the memory erase the proposal's text. The first link wins,
   * the decision fields a reopen cleared are restored, and a proposal a reviewer declined in the meantime stays
   * declined but is still linked. Returns 'linked' when the proposal now links this memory, 'erased' when the memory was
   * already deleted and the proposal went with it, and 'conflict' when the proposal links a different memory.
   */
  async setProposalMemory(
    id: string,
    userId: string,
    memoryId: string,
    decision: { decidedBy: string; decidedAt: string; editedClaim?: string | null; editedBy?: string | null },
  ): Promise<ProposalLinkResult> {
    const db = this.getDb();
    // One transaction, so the memory cannot be deleted between the look and the link. A memory that is already gone was
    // deleted by its owner while the accept was still finishing: linking the proposal to it would keep the claim and
    // the subject in the database and its backups with nothing left that erases them, so the proposal is erased too.
    return db.transaction((): ProposalLinkResult => {
      const alive = db.prepare(`SELECT 1 AS present FROM memories WHERE id = ? AND user_id = ?`).get(memoryId, userId);
      if (alive === undefined) {
        db.prepare(`DELETE FROM memory_proposals WHERE id = ? AND user_id = ? AND memory_id IS NULL`).run(id, userId);
        const left = db
          .prepare(`SELECT 1 AS present FROM memory_proposals WHERE id = ? AND user_id = ?`)
          .get(id, userId);
        return left === undefined ? 'erased' : 'conflict';
      }
      db.prepare(
        `UPDATE memory_proposals
           SET memory_id = ?,
               status = CASE WHEN status = 'declined' THEN 'declined' ELSE 'accepted' END,
               decided_at = COALESCE(decided_at, ?),
               decided_by = COALESCE(decided_by, ?),
               edited_claim = CASE WHEN ? = 1 THEN ? ELSE edited_claim END,
               edited_by = CASE WHEN ? = 1 THEN ? ELSE edited_by END
         WHERE id = ? AND user_id = ? AND memory_id IS NULL`,
      ).run(
        memoryId,
        decision.decidedAt,
        decision.decidedBy,
        decision.editedClaim === undefined ? 0 : 1,
        decision.editedClaim ?? null,
        decision.editedBy === undefined ? 0 : 1,
        decision.editedBy ?? null,
        id,
        userId,
      );
      const row = db.prepare(`SELECT memory_id FROM memory_proposals WHERE id = ? AND user_id = ?`).get(id, userId) as
        { memory_id: string | null } | undefined;
      return row?.memory_id === memoryId ? 'linked' : 'conflict';
    })();
  }

  async softDelete(id: string, reason: string, userId: string): Promise<void> {
    const stmts = this.getStmts();
    const existing = await this.getById(id, userId);
    if (!existing) throw new MemoryNotFoundError(id);

    const now = new Date().toISOString();
    // T-605: the soft delete and the episode rebuild commit together (see update).
    let heldEpisodes: EpisodeSnapshot[] = [];
    let episodeOutcomes: EpisodeRebuildOutcome[] = [];
    const txn = this.getDb().transaction(() => {
      const result = stmts.softDeleteMemory.run({
        id,
        userId,
        deletedAt: now,
        deleteReason: reason,
        updatedAt: now,
      });
      if (result.changes === 0) {
        throw new MemoryNotFoundError(id);
      }
      const rebuilt = this.rebuildEpisodesAtomically(id, userId, 'soft-deleted');
      heldEpisodes = rebuilt.snapshot;
      episodeOutcomes = rebuilt.outcomes;
    });
    txn();
    await this.refreshRebuiltEpisodes(heldEpisodes, episodeOutcomes, userId);
  }

  // --- Wedge 1.5 Phase 4: AMB S1 hard-delete cascade ---

  async hardDelete(memoryId: string, userId: string): Promise<HardDeleteCounts> {
    const db = this.getDb();

    const zero: HardDeleteCounts = {
      memory: 0,
      embedding: 0,
      fts: 0,
      tags: 0,
      versions: 0,
      hubLinks: 0,
      episodes: 0,
    };

    // Defense-in-depth: ownership pre-check. If the memory does not exist
    // or belongs to a different user, return zero-counts (cross-tenant no-op).
    // Tenant scoping is also enforced in the final DELETE WHERE clause.
    const ownerRow = db.prepare(`SELECT user_id FROM memories WHERE id = ?`).get(memoryId) as
      { user_id: string } | undefined;
    if (!ownerRow || ownerRow.user_id !== userId) {
      return zero;
    }

    const counts: HardDeleteCounts = { ...zero };

    const txn = db.transaction(() => {
      // Children first (mirrors deleteUserCascade table inventory + guards).
      const guardedRun = (sql: string, params: unknown[]): number => {
        try {
          const res = db.prepare(sql).run(...params);
          return Number(res.changes ?? 0);
        } catch (err) {
          if (err instanceof Error && err.message.includes('no such table')) return 0;
          throw err;
        }
      };

      counts.tags = guardedRun(`DELETE FROM memory_tags WHERE memory_id = ?`, [memoryId]);
      counts.versions = guardedRun(`DELETE FROM memory_versions WHERE memory_id = ?`, [memoryId]);
      counts.hubLinks = guardedRun(`DELETE FROM hub_links WHERE memory_id = ?`, [memoryId]);
      guardedRun(`DELETE FROM structural_tags WHERE memory_id = ?`, [memoryId]);
      guardedRun(`DELETE FROM spot_checks WHERE memory_id = ?`, [memoryId]);
      guardedRun(`DELETE FROM memory_edges WHERE src_id = ? OR dst_id = ?`, [memoryId, memoryId]);
      guardedRun(`DELETE FROM inhibition_edges WHERE src_id = ? OR dst_id = ?`, [memoryId, memoryId]);
      guardedRun(`DELETE FROM procedures WHERE memory_id = ?`, [memoryId]);

      counts.episodes = guardedRun(`DELETE FROM episode_facts WHERE fact_id = ?`, [memoryId]);

      // Vec tables (virtual; not driven by memories triggers).
      counts.embedding = guardedRun(`DELETE FROM memories_vec WHERE id = ?`, [memoryId]);
      guardedRun(`DELETE FROM memories_vec_bit WHERE id = ?`, [memoryId]);

      // Parent. The FTS table's AFTER DELETE trigger purges memories_fts;
      // we infer fts=1 from a successful memory delete (the trigger fires
      // synchronously in the same transaction).
      const memRes = db.prepare(`DELETE FROM memories WHERE id = ? AND user_id = ?`).run(memoryId, userId);
      counts.memory = Number(memRes.changes ?? 0);
      counts.fts = counts.memory; // trigger purges 1 fts row per deleted memory
    });

    try {
      txn();
    } catch (err) {
      throw new DatabaseError(`Failed to hard-delete memory: ${err instanceof Error ? err.message : String(err)}`);
    }

    return counts;
  }

  // --- Wedge 1.5 Phase 4: AMB S3 right-to-amendment ---

  async amend(
    memoryId: string,
    userId: string,
    newClaim: string,
    reason: string,
    newEmbedding?: number[],
  ): Promise<AmendResult> {
    const db = this.getDb();

    try {
      const { result } = this.runAuditedWrite(userId, (timestamp) => {
        const existingRow = db
          .prepare(
            `SELECT id, user_id, claim, version_number
             FROM memories
             WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
          )
          .get(memoryId, userId) as { id: string; user_id: string; claim: string; version_number: number } | undefined;

        if (!existingRow) throw new MemoryNotFoundError(memoryId);

        const fromVersion = existingRow.version_number ?? 1;
        if (existingRow.claim === newClaim) {
          return {
            audits: [],
            result: { memoryId, fromVersion, toVersion: fromVersion, reason },
          };
        }

        const toVersion = fromVersion + 1;

        db.prepare(`INSERT INTO memory_versions (id, memory_id, claim, changed_at, reason) VALUES (?, ?, ?, ?, ?)`).run(
          uuid(),
          memoryId,
          existingRow.claim,
          timestamp,
          reason,
        );

        const updated = db
          .prepare(
            `UPDATE memories
             SET claim = ?, version_number = ?, correction_count = correction_count + 1, updated_at = ?
             WHERE id = ? AND user_id = ? AND version_number = ? AND deleted_at IS NULL`,
          )
          .run(newClaim, toVersion, timestamp, memoryId, userId, fromVersion);

        if (updated.changes !== 1) {
          throw new DatabaseError(`Failed to amend memory ${memoryId}: concurrent version change`);
        }

        if (newEmbedding) {
          db.prepare(`DELETE FROM memories_vec WHERE id = ?`).run(memoryId);
          db.prepare(`DELETE FROM memories_vec_bit WHERE id = ?`).run(memoryId);
          db.prepare(`INSERT INTO memories_vec (id, embedding) VALUES (?, ?)`).run(
            memoryId,
            new Float32Array(newEmbedding),
          );
          db.prepare(`INSERT INTO memories_vec_bit (id, embedding) VALUES (?, vec_quantize_binary(vec_f32(?)))`).run(
            memoryId,
            new Float32Array(newEmbedding),
          );
        }

        return {
          audits: [
            {
              memoryId,
              action: AuditAction.CORRECTION,
              details: JSON.stringify({ reason, fromVersion, toVersion }),
            },
          ],
          result: { memoryId, fromVersion, toVersion, reason },
        };
      });

      // amend passes no idempotency key: its no-op case is "the claim is
      // already what you are asking for", decided from state rather than from
      // a key, so the body always runs and always returns a result.
      if (result === undefined) {
        throw new DatabaseError('amend produced no result, which the envelope only does on a keyed replay');
      }
      return result;
    } catch (err) {
      if (err instanceof MemoryNotFoundError || err instanceof DatabaseError) throw err;
      throw new DatabaseError(`Failed to amend memory: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // --- Read: candidate generation ---

  /**
   * Three temporal scopes, stated rather than inferred.
   *   includeInvalidated true : history, no invalid_at filter
   *   nowIso given             : as-of, rows still valid at that instant
   *   neither                  : current, invalid_at IS NULL
   * The caller says which it wants. Encoding that in the presence of nowIso is
   * what made the intent-aware exemption a no-op.
   */
  async searchFTS(
    query: string,
    limit: number,
    userId: string,
    nowIso?: string,
    includeInvalidated = false,
  ): Promise<ScoredCandidate[]> {
    return span(
      'lexical.search',
      async () => {
        const stmts = this.getStmts();

        try {
          const rows = includeInvalidated
            ? (stmts.searchFTSHistory.all({ query, limit, userId }) as Record<string, unknown>[])
            : nowIso
              ? (stmts.searchFTSBiTemporal.all({ query, limit, userId, nowIso }) as Record<string, unknown>[])
              : (stmts.searchFTS.all({ query, limit, userId }) as Record<string, unknown>[]);
          return rows.map((row) => ({
            id: row.id as string,
            record: this.rowToRecord(row),
            lexicalScore: Math.abs(row.fts_rank as number), // bm25 returns negative scores
            vectorScore: 0,
            source: 'fts' as const,
            hubExpansionScore: 0,
            inhibitionPenalty: 0,
            primingBonus: 0,
            cascadeDepth: 0,
          }));
        } catch (err) {
          // FTS5 MATCH can throw on malformed query syntax
          if (err instanceof Error && err.message.includes('fts5')) {
            return [];
          }
          throw new DatabaseError(`FTS search failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
      { topk: limit },
    );
  }

  async searchVector(
    embedding: number[],
    limit: number,
    userId: string,
    nowIso?: string,
    includeInvalidated = false,
    // T-909: true only from findSimilar (write-time dedup): owner-archived rows
    // stay dedup anchors. Never set on a serving read.
    dedupAnchors = false,
  ): Promise<ScoredCandidate[]> {
    return span(
      'vector.search',
      async () => {
        const db = this.getDb();

        try {
          // sqlite-vec virtual tables don't accept user_id in the MATCH clause,
          // so we overfetch and filter in the join. For a busy multi-tenant
          // index, this can degrade recall for small tenants; acceptable for
          // Packet 0 (one heavy 'system' tenant + occasional API tenants).
          const overfetch = Math.max(limit * this.config.candidateOverfetchMultiplier, limit);
          const rows = db
            .prepare(
              `
        SELECT id, distance
        FROM memories_vec
        WHERE embedding MATCH ?
        ORDER BY distance
        LIMIT ?
      `,
            )
            .all(new Float32Array(embedding), overfetch) as { id: string; distance: number }[];

          // Packet A: bi-temporal filter (Graphiti pattern). Drop superseded ids
          // before hydration, invalid_at column is on memories table, not exposed
          // on MemoryRecord, so we filter at SQL layer using the candidate ids.
          // S67: routed through stmts.filterValidIds (json_each) so it's one
          // cacheable prepared statement instead of a per-call dynamic IN-clause
          // build that varied placeholder count with overfetch.
          // R29 WD-2: always drop rejected/quarantined rows (trust filter);
          // additionally drop bi-temporally-invalid rows when a `now` is given.
          // Previously this only filtered when nowIso was set, leaking rejected
          // rows into the vector candidate set (F-D2-1).
          let validIds: Set<string> | null = null;
          if (rows.length > 0) {
            const stmts = this.getStmts();
            const ids = JSON.stringify(rows.map((r) => r.id));
            const validRows = (
              includeInvalidated
                ? stmts.filterTrustedIdsHistory.all({ ids, userId })
                : dedupAnchors
                  ? nowIso
                    ? stmts.filterDedupAnchorIds.all({ ids, userId, nowIso })
                    : stmts.filterDedupAnchorIdsCurrent.all({ ids, userId })
                  : nowIso
                    ? stmts.filterValidIds.all({ ids, userId, nowIso })
                    : stmts.filterTrustedIds.all({ ids, userId })
            ) as { id: string }[];
            validIds = new Set(validRows.map((r) => r.id));
          }

          // S67 perf: was N+1, getById per vec hit. Now: take the top-`limit`
          // ids that survive the bi-temporal filter, hydrate via single getByIds
          // batch (one IN-clause query). Distance is preserved by id-keyed lookup
          // so we don't lose the per-row vector score.
          const survivors: Array<{ id: string; distance: number }> = [];
          for (const row of rows) {
            if (survivors.length >= limit) break;
            if (validIds && !validIds.has(row.id)) continue;
            survivors.push(row);
          }
          if (survivors.length === 0) return [];

          const records = await this.getByIds(
            survivors.map((s) => s.id),
            userId,
          );
          // getByIds may return fewer rows than asked (deleted, wrong user, etc).
          // Index by id so we keep the original vec ordering and pair with distances.
          const byId = new Map<string, MemoryRecord>();
          for (const r of records) byId.set(r.id, r);

          const candidates: ScoredCandidate[] = [];
          for (const s of survivors) {
            const record = byId.get(s.id);
            if (!record) continue;
            candidates.push({
              id: s.id,
              record,
              lexicalScore: 0,
              // S91 A14: this was `1 - s.distance` under the comment "Convert
              // distance to similarity". The table's metric was L2 and the
              // result was consumed as a cosine, which silently moved the dedup
              // gate from a documented 0.95 to an effective 0.99875. The table
              // now declares distance_metric=cosine (tier 1b), so on a migrated
              // store `1 - distance` IS the cosine and this helper is a
              // pass-through; a store still declared L2 gets the quadratic
              // conversion. Either way the number that comes out is a cosine.
              vectorScore: vecDistanceToCosine(s.distance, this.vecMetric()),
              source: 'vector' as const,
              hubExpansionScore: 0,
              inhibitionPenalty: 0,
              primingBonus: 0,
              cascadeDepth: 0,
            });
          }
          return candidates;
        } catch (err) {
          throw new DatabaseError(`Vector search failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
      { topk: limit },
    );
  }

  /**
   * A3: binary-quantized vector search.
   *
   * Mirrors `searchVector` in structure (overfetch + bi-temporal filter via
   * stmts.filterValidIds + batched getByIds hydration) so the surface and
   * latency profile match. Differences:
   *   - Queries `memories_vec_bit` and converts the query embedding via
   *     `vec_quantize_binary(vec_f32(?))` on the fly.
   *   - Hamming distance ∈ [0, dim]. Convert to similarity by
   *     `1 - (distance / dim)` so downstream scoring is uniform with the
   *     float path's `1 - L2distance`.
   *
   * Flag-gated entry point lives at src/retrieval/vector.ts. Defaults to
   * off so LOCOMO/LME runs are unaffected until benched.
   */
  async searchVectorBinary(
    embedding: number[],
    limit: number,
    userId: string,
    nowIso?: string,
    includeInvalidated = false,
  ): Promise<ScoredCandidate[]> {
    return span(
      'vector.search.binary',
      async () => {
        const db = this.getDb();
        try {
          // Same overfetch policy as searchVector, binary hit rate at top-K
          // is slightly lower than float (Hamming ≠ L2 ordering), so we want
          // headroom for the bi-temporal filter to drop superseded rows
          // without starving the final pool.
          const overfetch = Math.max(limit * this.config.candidateOverfetchMultiplier, limit);
          const rows = db
            .prepare(
              `
        SELECT id, distance
        FROM memories_vec_bit
        WHERE embedding MATCH vec_quantize_binary(vec_f32(?))
        ORDER BY distance
        LIMIT ?
      `,
            )
            .all(new Float32Array(embedding), overfetch) as { id: string; distance: number }[];

          if (rows.length === 0) return [];

          // R29 WD-2: trust filter always, bi-temporal filter when nowIso set
          // (same statements as searchVector).
          let validIds: Set<string> | null = null;
          if (rows.length > 0) {
            const stmts = this.getStmts();
            const ids = JSON.stringify(rows.map((r) => r.id));
            const validRows = (
              includeInvalidated
                ? stmts.filterTrustedIdsHistory.all({ ids, userId })
                : nowIso
                  ? stmts.filterValidIds.all({ ids, userId, nowIso })
                  : stmts.filterTrustedIds.all({ ids, userId })
            ) as { id: string }[];
            validIds = new Set(validRows.map((r) => r.id));
          }

          const survivors: Array<{ id: string; distance: number }> = [];
          for (const row of rows) {
            if (survivors.length >= limit) break;
            if (validIds && !validIds.has(row.id)) continue;
            survivors.push(row);
          }
          if (survivors.length === 0) return [];

          const records = await this.getByIds(
            survivors.map((s) => s.id),
            userId,
          );
          const byId = new Map<string, MemoryRecord>();
          for (const r of records) byId.set(r.id, r);

          // Hamming distance is [0, dim]; normalize to similarity [0, 1].
          // Using the embedding dimension here (not the bit-table dim) is
          // correct because vec_quantize_binary preserves dimensionality:
          // 384 floats → 384 bits.
          const dim = embedding.length || 1;
          const candidates: ScoredCandidate[] = [];
          for (const s of survivors) {
            const record = byId.get(s.id);
            if (!record) continue;
            const similarity = Math.max(0, Math.min(1, 1 - s.distance / dim));
            candidates.push({
              id: s.id,
              record,
              lexicalScore: 0,
              vectorScore: similarity,
              source: 'vector' as const,
              hubExpansionScore: 0,
              inhibitionPenalty: 0,
              primingBonus: 0,
              cascadeDepth: 0,
            });
          }
          return candidates;
        } catch (err) {
          throw new DatabaseError(`Binary vector search failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
      { topk: limit },
    );
  }

  async getById(id: string, userId: string): Promise<MemoryRecord | null> {
    const stmts = this.getStmts();
    const row = stmts.getById.get({ id, userId }) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  /**
   * AUDIT SURFACE. Every row this tenant ever held on a subject, invalidated
   * ones included, newest first. getBySubject is a CURRENT read and hides
   * history by design; this one exists so that asking what happened to a
   * subject does not require reading a surface built to hide the answer.
   * Never use it to build injection context: it does not filter trust.
   */
  async getSubjectHistory(subject: string, limit: number, userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    const rows = stmts.bySubjectHistory.all({ subject, userId, limit }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async getByIds(ids: string[], userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    if (ids.length === 0) return [];
    const rows = stmts.getByIds.all({ ids: JSON.stringify(ids), userId }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  /**
   * S74 sanity-probe helper. ANY one row owned by `userId`, or null
   * when empty. Ordered by `rowid ASC` for deterministic results on a
   * given seeded corpus. Filters out soft-deleted + rejected rows so
   * the probe doesn't latch onto a row the bench would never retrieve.
   */
  async getOneByUser(userId: string): Promise<MemoryRecord | null> {
    const db = this.getDb();
    const row = db
      .prepare(
        `SELECT * FROM memories
         WHERE user_id = ?
           AND deleted_at IS NULL
           AND trust_class != 'rejected'
         ORDER BY rowid ASC
         LIMIT 1`,
      )
      .get(userId) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  async getConflicts(id: string, userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    const record = await this.getById(id, userId);
    if (!record || record.conflictsWith.length === 0) return [];

    const rows = stmts.getConflicts.all({
      conflictIds: JSON.stringify(record.conflictsWith),
      userId,
    }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  // --- Read: dedup ---

  async findBySourceHash(hash: string, userId: string): Promise<MemoryRecord | null> {
    const stmts = this.getStmts();
    const row = stmts.findBySourceHash.get({ sourceHash: hash, userId }) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  // R29-WD-3: ids of previously-superseded rows carrying the same value as a
  // new write (most-recently-superseded first). Used to audit a re-assertion
  // (REASSERTED_PRIOR_VALUE) of a value that was once current then replaced.
  async findSupersededBySourceHash(hash: string, userId: string): Promise<string[]> {
    const stmts = this.getStmts();
    const rows = stmts.findSupersededBySourceHash.all({ sourceHash: hash, userId }) as { id: string }[];
    return rows.map((r) => r.id);
  }

  async findByExternalRef(userId: string, externalRef: string): Promise<MemoryRecord | null> {
    const stmts = this.getStmts();
    const row = stmts.findByExternalRef.get({ userId, externalRef }) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  /** The scale memories_vec MATCH distances come back on. See vecMetricCache. */
  private vecMetric(): VecMetric {
    return this.vecMetricCache;
  }

  async findSimilar(
    embedding: number[],
    threshold: number,
    userId: string,
    nowIso?: string,
  ): Promise<ScoredCandidate[]> {
    // S86 (F-D2-2): when a nowIso is supplied, searchVector routes through
    // filterValidIds, which drops bi-temporally-invalid (superseded) rows in
    // addition to rejected/quarantined. Without it the semantic dedup layer
    // anchored on dead rows, so a previously superseded value at >= threshold
    // cosine blocked its own legitimate re-assertion as a "duplicate". Passing
    // the current time keeps only live rows as dedup anchors.
    // T-909: dedup anchors include owner-archived rows (see filterDedupAnchorIds).
    const candidates = await this.searchVector(embedding, 10, userId, nowIso, false, true);
    return candidates.filter((c) => c.vectorScore >= threshold);
  }

  /**
   * S86 scaling: subject-scoped semantic dedup. Two bounded steps instead of a
   * global KNN: (1) get the current, trusted ids that share canonicalSubject via
   * idx_memories_user_canonical_subject (mirrors findCurrentByCanonicalSubject);
   * (2) score distance with vec_distance_cosine over ONLY those vectors. vec0
   * MATCH cannot filter by subject, so we read the bounded id set then score
   * directly.
   * NOTE: vec_distance_cosine is a scalar function over the stored blobs, so it
   * returns a cosine distance whatever metric the table declares. That makes
   * this path agree with the global findSimilar path BY CONSTRUCTION rather
   * than by two conversions happening to match -- which is the flag-off path
   * the dedup threshold is tuned on. Before S91 A14 the two shared a conversion
   * that was wrong in the SAME way, which is exactly why the divergence was
   * invisible; a test now asserts they agree rather than trusting it.
   * Cost is bounded by per-subject cardinality, so ingest stops being O(N^2).
   * Empty subject falls back to the global findSimilar to preserve recall.
   */
  async findSimilarBySubject(
    embedding: number[],
    threshold: number,
    userId: string,
    canonicalSubject: string,
    nowIso?: string,
  ): Promise<ScoredCandidate[]> {
    if (!canonicalSubject) return this.findSimilar(embedding, threshold, userId, nowIso);
    const db = this.getDb();
    const bitemporal = nowIso ? 'AND (invalid_at IS NULL OR invalid_at > @nowIso)' : 'AND invalid_at IS NULL';
    const idRows = db
      .prepare(
        `SELECT id FROM memories
         WHERE canonical_subject = @canonical
           AND user_id = @userId
           AND deleted_at IS NULL
           AND ${trustedMemoryReadPredicate()}
           ${bitemporal}`,
      )
      .all({ canonical: canonicalSubject, userId, nowIso }) as { id: string }[];
    if (idRows.length === 0) return [];
    const ids = JSON.stringify(idRows.map((r) => r.id));
    const scored = db
      .prepare(
        `SELECT id, vec_distance_cosine(embedding, @q) AS distance
         FROM memories_vec
         WHERE id IN (SELECT value FROM json_each(@ids))
         ORDER BY distance ASC
         LIMIT 10`,
      )
      .all({ q: new Float32Array(embedding), ids }) as { id: string; distance: number }[];
    const survivors = scored.filter((r) => 1 - r.distance >= threshold);
    if (survivors.length === 0) return [];
    const records = await this.getByIds(
      survivors.map((s) => s.id),
      userId,
    );
    const byId = new Map<string, MemoryRecord>();
    for (const r of records) byId.set(r.id, r);
    const candidates: ScoredCandidate[] = [];
    for (const s of survivors) {
      const record = byId.get(s.id);
      if (!record) continue;
      candidates.push({
        id: s.id,
        record,
        lexicalScore: 0,
        vectorScore: 1 - s.distance,
        source: 'vector' as const,
        hubExpansionScore: 0,
        inhibitionPenalty: 0,
        primingBonus: 0,
        cascadeDepth: 0,
      });
    }
    return candidates;
  }

  // --- Review queue ---

  async getPendingReview(limit: number, userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    const rows = stmts.getPendingReview.all({ limit, userId }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async getSpotCheckBatch(limit: number, userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    const rows = stmts.getSpotCheckBatch.all({ limit, userId }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async flagForSpotCheck(id: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.flagForSpotCheck.run({
      memoryId: id,
      flaggedAt: new Date().toISOString(),
    });
  }

  // --- Metadata updates (fast path, no LLM) ---

  async incrementAccessCount(id: string, userId: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.incrementAccessCount.run({ id, userId, now: new Date().toISOString() });
  }

  async incrementAccessCountBatch(ids: string[], userId: string): Promise<void> {
    if (ids.length === 0) return;
    const stmts = this.getStmts();
    stmts.incrementAccessCountBatch.run({
      ids: JSON.stringify(ids),
      userId,
      now: new Date().toISOString(),
    });
  }

  async updateLastAccessed(id: string, userId: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.updateLastAccessed.run({ id, userId, now: new Date().toISOString() });
  }

  // --- Audit log ---

  async appendAuditLog(entry: NewAuditEntry, userId: string): Promise<AuditEntry> {
    // S2: chain head is per-user. R29 WB-2: the head read and write run
    // under a compare-and-set inside an IMMEDIATE transaction so concurrent
    // writers cannot fork a user's chain.
    return this.appendAuditWithChainHead(userId, [entry]).audit;
  }

  /**
   * B4: the audit row a previous write on this idempotency key produced.
   *
   * The short-circuit paths in the write pipeline answer "you already wrote
   * this" without reaching the envelope, and used to have nothing to say about
   * the audit trail. This is how they say which row records the write, so a
   * duplicate reads as audited once rather than as not audited at all.
   */
  async findAuditIdForIdempotencyKey(userId: string, idempotencyKey: string): Promise<string | null> {
    const row = this.getStmts().selectIdempotentWrite.get({
      userId,
      idempotencyKey: this.idempotencyLedgerKey(userId, idempotencyKey),
    }) as { auditId: string } | undefined;
    return row?.auditId ?? null;
  }

  async getAuditLog(memoryId: string): Promise<AuditEntry[]> {
    const stmts = this.getStmts();
    const rows = stmts.getAuditByMemoryId.all({ memoryId }) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: row.id as string,
      memoryId: (row.memory_id as string) || null,
      action: row.action as AuditEntry['action'],
      details: (row.details as string) || null,
      previousHash: (row.previous_hash as string) || null,
      hash: row.hash as string,
      timestamp: row.timestamp as string,
    }));
  }

  async getLatestAuditHash(userId: string): Promise<string | null> {
    const stmts = this.getStmts();
    const row = stmts.getLatestAuditHash.get({ userId }) as { hash: string } | undefined;
    return row?.hash ?? null;
  }

  /**
   * Wedge 1.5 Phase 4: full ordered chain for the verify-audit-chain cron.
   *
   * Ordering by SQLite rowid (implicit autoincrement column since 'id' is
   * TEXT and not INTEGER PRIMARY KEY). rowid is monotonically increasing
   * within a connection, so insertion order is preserved even when multiple
   * appendAuditLog calls land in the same millisecond.
   *
   * Previous ordering (timestamp ASC, id ASC) was timestamp-flaky: ISO
   * timestamps have only ms precision, ties resolved by UUID lex order,
   * which scrambled hash-chain order and broke verifyChain on fast hardware.
   * S73 fix.
   */
  async getAllAuditEntries(): Promise<AuditEntry[]> {
    const db = this.getDb();
    // S2: include user_id so the cron verifier can group per-user chains.
    // The order is rowid ASC globally; per-user order is preserved inside
    // each group because rowid is monotonic per connection.
    const rows = db
      .prepare(
        `SELECT rowid AS rowid, id, user_id, memory_id, action, details, previous_hash, hash, timestamp
         FROM audit_log
         ORDER BY rowid ASC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      id: row.id as string,
      userId: (row.user_id as string) ?? null,
      memoryId: (row.memory_id as string) || null,
      action: row.action as AuditEntry['action'],
      details: (row.details as string) || null,
      previousHash: (row.previous_hash as string) || null,
      hash: row.hash as string,
      timestamp: row.timestamp as string,
      // F-013: carried so the verifier can place a row against the v2 hash
      // cutover. rowid is assigned by SQLite, not by the inserting statement,
      // so a row appended after the cutover cannot claim to predate it.
      rowid: row.rowid as number,
    }));
  }

  /**
   * F-013: the audit_log rowid the v2 hash cutover took effect after, or null
   * on a database stamped before this existed. Rows above it must carry a
   * v2 hash; rows at or below it verify under the scheme they were written
   * with and are counted, never rewritten.
   */
  async getHashSchemeCutoverRowid(): Promise<number | null> {
    const value = await this.getMetadata(HASH_SCHEME_CUTOVER_KEY);
    if (value === null) return null;
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /**
   * R29-N7: the set of audit heads that were intentionally deleted (user
   * deletes, pre-epoch legacy wipe). The epoch-aware verifier uses this to
   * tolerate dangling references created by those deletions while still
   * flagging tampering that removes rows without a manifest entry.
   */
  async getAuditTombstoneHashes(): Promise<Set<string>> {
    const stmts = this.getStmts();
    const rows = stmts.getTombstoneHashes.all() as { hash: string | null }[];
    const set = new Set<string>();
    for (const r of rows) if (r.hash) set.add(r.hash);
    return set;
  }

  /**
   * R29-N7: record a deletion tombstone. Used by the one-time pre-epoch
   * legacy-wipe operator path (ruling 2) so the epoch marker's dangling
   * previousHash reads as an intentional deletion rather than a break.
   */
  async recordAuditTombstone(
    userId: string,
    deletedThroughHash: string | null,
    reason: string,
    operator?: string | null,
  ): Promise<void> {
    const stmts = this.getStmts();
    stmts.insertTombstone.run({
      id: uuid(),
      userId,
      deletedThroughHash,
      reason,
      operator: operator ?? process.env.DEMIURGE_OPERATOR ?? null,
      createdAt: new Date().toISOString(),
    });
  }

  // --- Export / stats ---

  async *exportAll(userId: string): AsyncIterable<MemoryRecord> {
    const stmts = this.getStmts();
    const pageSize = 100;
    let cursor = '';

    while (true) {
      const rows = stmts.exportPage.all({ cursor, pageSize, userId }) as Record<string, unknown>[];
      if (rows.length === 0) break;

      for (const row of rows) {
        yield this.rowToRecord(row);
      }

      const lastRow = rows[rows.length - 1];
      if (!lastRow) break;
      cursor = lastRow.created_at as string;
    }
  }

  async getStats(userId: string): Promise<RepositoryStats> {
    const stmts = this.getStmts();

    const totalRow = stmts.countAll.get({ userId }) as { count: number };
    const trustRows = stmts.countByTrustClass.all({ userId }) as { trust_class: string; count: number }[];
    const provRows = stmts.countByProvenance.all({ userId }) as { provenance: string; count: number }[];
    const scopeRows = stmts.countByScope.all({ userId }) as { scope: string; count: number }[];
    const pendingRow = stmts.countPendingReview.get({ userId }) as { count: number };
    const avgRow = stmts.avgConfidence.get({ userId }) as { avg: number | null };
    const oldestRow = stmts.oldestMemory.get({ userId }) as { created_at: string } | undefined;
    const newestRow = stmts.newestMemory.get({ userId }) as { created_at: string } | undefined;

    const byTrustClass = {
      confirmed: 0,
      'auto-approved': 0,
      quarantined: 0,
      rejected: 0,
    } as Record<TrustClass, number>;
    for (const row of trustRows) {
      byTrustClass[row.trust_class as TrustClass] = row.count;
    }

    const byProvenance = {
      'user-confirmed': 0,
      'llm-extracted-confident': 0,
      'llm-extracted-quarantine': 0,
      imported: 0,
    } as Record<Provenance, number>;
    for (const row of provRows) {
      byProvenance[row.provenance as Provenance] = row.count;
    }

    const byScope = {
      global: 0,
      project: 0,
      session: 0,
    } as Record<Scope, number>;
    for (const row of scopeRows) {
      byScope[row.scope as Scope] = row.count;
    }

    return {
      totalMemories: totalRow.count,
      byTrustClass,
      byProvenance,
      byScope,
      pendingReview: pendingRow.count,
      averageConfidence: avgRow.avg ?? 0,
      oldestMemory: oldestRow?.created_at ?? null,
      newestMemory: newestRow?.created_at ?? null,
    };
  }

  async getLastActivityTimestamp(userId: string): Promise<string | null> {
    const stmts = this.getStmts();
    const row = stmts.lastActivity.get({ userId }) as { last: string | null } | undefined;
    return row?.last ?? null;
  }

  // --- Bulk (for circuit breaker) ---

  async countAll(userId: string): Promise<number> {
    const stmts = this.getStmts();
    const row = stmts.countAll.get({ userId }) as { count: number };
    return row.count;
  }

  // --- Account deletion (Packet 0) ---

  async deleteUserCascade(userId: string): Promise<{
    memories: number;
    audit: number;
    episodes: number;
    statePacks: number;
    summaries: number;
  }> {
    const db = this.getDb();
    const stmts = this.getStmts();

    // Children first, parents last. Vec table is virtual so we delete it
    // explicitly (FTS triggers handle memories_fts on the memories DELETE).
    // state_pack_slots and episode_facts are children of state_packs and
    // episodes respectively; delete them via subquery before the parent.
    const txn = db.transaction(() => {
      // Defer FK checks to commit so child-before-parent order and the
      // self-referential claims.supersedes_claim_id link cannot fail mid-cascade.
      db.pragma('defer_foreign_keys = ON');
      // Children of memories
      const memIdsRows = db.prepare(`SELECT id FROM memories WHERE user_id = ?`).all(userId) as { id: string }[];
      const memIds = memIdsRows.map((r) => r.id);

      if (memIds.length > 0) {
        const placeholders = memIds.map(() => '?').join(',');
        // Tables that may not exist in every install, guard with try/catch.
        for (const sql of [
          `DELETE FROM memory_tags WHERE memory_id IN (${placeholders})`,
          `DELETE FROM memory_versions WHERE memory_id IN (${placeholders})`,
          `DELETE FROM hub_links WHERE memory_id IN (${placeholders})`,
          `DELETE FROM structural_tags WHERE memory_id IN (${placeholders})`,
          `DELETE FROM spot_checks WHERE memory_id IN (${placeholders})`,
          `DELETE FROM memory_edges WHERE src_id IN (${placeholders}) OR dst_id IN (${placeholders})`,
          `DELETE FROM inhibition_edges WHERE src_id IN (${placeholders}) OR dst_id IN (${placeholders})`,
          `DELETE FROM procedures WHERE memory_id IN (${placeholders})`,
          `DELETE FROM hub_stats WHERE hub_id IN (${placeholders})`,
          `DELETE FROM priming_cache WHERE memory_id IN (${placeholders})`,
          `DELETE FROM entity_index WHERE memory_id IN (${placeholders})`,
          `DELETE FROM assertion_triples WHERE assertion_id IN (${placeholders})`,
          `DELETE FROM assertion_slot_keys WHERE assertion_id IN (${placeholders})`,
          // Packet H tier 1c. The FK cascade already covers this table from
          // both sides, but this list is the STATED erasure contract and a
          // silent dependency on a foreign key is not a contract. Same
          // reasoning Packet G recorded when it added assertion_slot_keys.
          `DELETE FROM memory_supersedes WHERE new_id IN (${placeholders}) OR old_id IN (${placeholders})`,
          // F29: same contract for the supersessions an unapproved row holds.
          `DELETE FROM pending_supersessions WHERE new_id IN (${placeholders}) OR old_id IN (${placeholders})`,
          `DELETE FROM claim_links WHERE src_claim_id IN (SELECT id FROM claims WHERE source_memory_id IN (${placeholders})) OR dst_claim_id IN (SELECT id FROM claims WHERE source_memory_id IN (${placeholders}))`,
          `DELETE FROM current_fact_cache WHERE claim_id IN (SELECT id FROM claims WHERE source_memory_id IN (${placeholders}))`,
          `DELETE FROM claims WHERE source_memory_id IN (${placeholders})`,
        ]) {
          try {
            // Some statements bind the memIds twice (memory_edges, inhibition_edges,
            // memory_supersedes, pending_supersessions).
            const bindCount = (sql.match(/\(\?(?:,\?)*\)/g) || []).length;
            const params = bindCount === 2 ? [...memIds, ...memIds] : memIds;
            db.prepare(sql).run(...params);
          } catch (err) {
            // Table may not exist in older schemas. Soft-fail.
            if (!(err instanceof Error && err.message.includes('no such table'))) throw err;
          }
        }
      }

      // F29: a proposal is the user's text held outside memories, so the account
      // erasure takes it by user. Outside the id list above on purpose: a user
      // with proposals and no memory row still has something to erase.
      for (const sql of [
        `DELETE FROM memory_proposals WHERE user_id = ?`,
        `DELETE FROM pending_supersessions WHERE user_id = ?`,
      ]) {
        try {
          db.prepare(sql).run(userId);
        } catch (err) {
          if (!(err instanceof Error && err.message.includes('no such table'))) throw err;
        }
      }

      // Children of episodes
      try {
        db.prepare(`DELETE FROM episode_facts WHERE episode_id IN (SELECT id FROM episodes WHERE user_id = ?)`).run(
          userId,
        );
      } catch (err) {
        if (!(err instanceof Error && err.message.includes('no such table'))) throw err;
      }

      // Children of state_packs
      try {
        db.prepare(`DELETE FROM state_pack_slots WHERE pack_id IN (SELECT id FROM state_packs WHERE user_id = ?)`).run(
          userId,
        );
      } catch (err) {
        if (!(err instanceof Error && err.message.includes('no such table'))) throw err;
      }

      // Vec tables (virtual; don't fire memories_fts triggers). Clear all five
      // mirrors keyed off the parent rows BEFORE the parents are deleted below,
      // so a user delete leaves no orphaned embeddings (R29-WB / F-D4-3).
      for (const vecStmt of [
        stmts.deleteUserMemoriesVec,
        stmts.deleteUserMemoriesVecBit,
        stmts.deleteUserEpisodeVec,
        stmts.deleteUserEpisodeVecBit,
        stmts.deleteUserSummaryVec,
        stmts.deleteUserSummaryVecBit,
      ]) {
        try {
          vecStmt.run({ userId });
        } catch (err) {
          if (!(err instanceof Error && err.message.includes('no such table'))) throw err;
        }
      }
      // T-605: a vector row whose episode is gone has no owner to key on. Binary mirrors
      // written by the post-removal refresh before this fix can be such rows, and they
      // quantize summaries that may name erased text.
      try {
        db.prepare(`DELETE FROM episode_vec_bit WHERE id NOT IN (SELECT id FROM episodes)`).run();
      } catch (err) {
        if (!(err instanceof Error && err.message.includes('no such table'))) throw err;
      }

      // Top-level scoped tables
      const memRes = stmts.deleteUserMemories.run({ userId });
      const epRes = stmts.deleteUserEpisodes.run({ userId });
      const spRes = stmts.deleteUserStatePacks.run({ userId });
      const sumRes = stmts.deleteUserSummaries.run({ userId });

      // R29-N7: before removing the user's audit rows, record a deletion
      // tombstone covering the chain head we are about to delete, then drop
      // the chain_head row. This keeps the deletion auditable and lets the
      // verifier tell an intentional delete (covered by a manifest entry)
      // apart from a tamper that silently removes rows.
      const headRow = stmts.selectChainHead.get({ userId }) as { lastHash: string | null } | undefined;
      // S83: legacy (pre-epoch) users have no chain_head row because the
      // epoch migration records their heads only in the marker details, so
      // the R29-N7 tombstone write silently no-ops for them (observed on the
      // ruling-2 wipe: 142 cascades, zero tombstones). Fall back to deriving
      // the head from the user's audit rows before they are deleted below.
      let deletedThroughHash = headRow?.lastHash ?? null;
      if (deletedThroughHash === null) {
        const fallbackRow = db
          .prepare(`SELECT hash FROM audit_log WHERE user_id = ? ORDER BY rowid DESC LIMIT 1`)
          .get(userId) as { hash: string } | undefined;
        deletedThroughHash = fallbackRow?.hash ?? null;
      }
      if (deletedThroughHash !== null) {
        stmts.insertTombstone.run({
          id: uuid(),
          userId,
          deletedThroughHash,
          reason: 'user-cascade-delete',
          operator: process.env.DEMIURGE_OPERATOR ?? null,
          createdAt: new Date().toISOString(),
        });
      }
      stmts.deleteChainHead.run({ userId });

      // B4: the idempotency ledger is per-tenant and carries the caller's own
      // key strings, so it goes with the rest of the user's rows. A ledger that
      // outlived the erasure would also make a re-created tenant's first write
      // replay a record that no longer exists.
      try {
        stmts.deleteUserIdempotency.run({ userId });
      } catch (err) {
        if (!(err instanceof Error && err.message.includes('no such table'))) throw err;
      }

      // Audit last so it captures history if anything fails
      const auditRes = stmts.deleteUserAuditLog.run({ userId });

      return {
        memories: Number(memRes.changes ?? 0),
        episodes: Number(epRes.changes ?? 0),
        statePacks: Number(spRes.changes ?? 0),
        summaries: Number(sumRes.changes ?? 0),
        audit: Number(auditRes.changes ?? 0),
      };
    });

    return txn();
  }

  // --- System metadata ---

  async setMetadata(key: string, value: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.setMetadata.run({ key, value, updatedAt: new Date().toISOString() });
  }

  async getMetadata(key: string): Promise<string | null> {
    const stmts = this.getStmts();
    const row = stmts.getMetadata.get({ key }) as { value: string } | undefined;
    return row?.value ?? null;
  }

  // --- Tags ---

  async getMemoryTags(memoryId: string, userId: string): Promise<string[]> {
    const stmts = this.getStmts();
    const rows = stmts.getMemoryTags.all({ memoryId, userId }) as { tag: string }[];
    return rows.map((r) => r.tag);
  }

  async setMemoryTags(memoryId: string, tags: string[], userId: string): Promise<void> {
    const db = this.getDb();
    const stmts = this.getStmts();
    db.transaction(() => {
      stmts.deleteMemoryTags.run({ memoryId, userId });
      for (const tag of tags) {
        stmts.insertMemoryTag.run({ memoryId, tag, userId });
      }
    })();
  }

  async searchByTag(tag: string, limit: number, userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    const rows = stmts.searchByTag.all({ tag, limit, userId }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async getAllTags(userId: string): Promise<{ tag: string; count: number }[]> {
    const stmts = this.getStmts();
    return stmts.getAllTags.all({ userId }) as { tag: string; count: number }[];
  }

  // --- Hubs ---

  async getHubs(limit: number, userId: string): Promise<MemoryHub[]> {
    const stmts = this.getStmts();
    const rows = stmts.getHubs.all({ limit, userId }) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as string,
      claim: r.claim as string,
      hubType: r.hub_type as string,
      createdAt: r.created_at as string,
      accessCount: r.access_count as number,
    }));
  }

  async getHubById(hubId: string): Promise<MemoryHub | null> {
    const stmts = this.getStmts();
    const row = stmts.getHubById.get({ id: hubId }) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: row.id as string,
      claim: row.claim as string,
      hubType: row.hub_type as string,
      createdAt: row.created_at as string,
      accessCount: row.access_count as number,
    };
  }

  // S67: batched hub fetch. Single round-trip for many ids.
  async getHubsByIds(hubIds: string[]): Promise<MemoryHub[]> {
    if (hubIds.length === 0) return [];
    const stmts = this.getStmts();
    const rows = stmts.getHubsByIds.all({ ids: JSON.stringify(hubIds) }) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: row.id as string,
      claim: row.claim as string,
      hubType: row.hub_type as string,
      createdAt: row.created_at as string,
      accessCount: row.access_count as number,
    }));
  }

  async createHub(hub: MemoryHub): Promise<string> {
    const stmts = this.getStmts();
    stmts.insertHub.run({
      id: hub.id,
      claim: hub.claim,
      hubType: hub.hubType,
      createdAt: hub.createdAt,
      accessCount: hub.accessCount,
    });
    return hub.id;
  }

  async linkToHub(memoryId: string, hubId: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.insertHubLink.run({ memoryId, hubId, linkedAt: new Date().toISOString() });
  }

  async unlinkFromHub(memoryId: string, hubId: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.deleteHubLink.run({ memoryId, hubId });
  }

  async getHubLinks(memoryId: string): Promise<HubLink[]> {
    const stmts = this.getStmts();
    const rows = stmts.getHubLinks.all({ memoryId }) as Record<string, unknown>[];
    return rows.map((r) => ({
      memoryId: r.memory_id as string,
      hubId: r.hub_id as string,
      linkedAt: r.linked_at as string,
    }));
  }

  // S67: batched hub_links fetch. Single round-trip across N memory ids.
  async getHubLinksForMany(memoryIds: string[]): Promise<HubLink[]> {
    if (memoryIds.length === 0) return [];
    const stmts = this.getStmts();
    const rows = stmts.getHubLinksForMany.all({ memoryIds: JSON.stringify(memoryIds) }) as Record<string, unknown>[];
    return rows.map((r) => ({
      memoryId: r.memory_id as string,
      hubId: r.hub_id as string,
      linkedAt: r.linked_at as string,
    }));
  }

  async getHubMembers(hubId: string, limit: number, userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    const rows = stmts.getHubMembers.all({ hubId, limit, userId }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async incrementHubAccessCount(hubId: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.incrementHubAccess.run({ id: hubId });
  }

  // --- Versions ---

  async createVersion(version: MemoryVersion): Promise<string> {
    const stmts = this.getStmts();
    stmts.insertVersion.run({
      id: version.id,
      memoryId: version.memoryId,
      claim: version.claim,
      changedAt: version.changedAt,
      reason: version.reason,
    });
    return version.id;
  }

  async getVersionHistory(memoryId: string, userId: string): Promise<MemoryVersion[]> {
    const stmts = this.getStmts();
    const rows = stmts.getVersionHistory.all({ memoryId, userId }) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as string,
      memoryId: r.memory_id as string,
      claim: r.claim as string,
      changedAt: r.changed_at as string,
      reason: r.reason as string,
    }));
  }

  // --- Inhibitory ---

  /**
   * S91 audit 1.3: now tenant-scoped and bounded. See the statement comments in
   * queries.ts for what the unscoped version did. `userId` defaults to 'system'
   * to match every other accessor on this repository.
   */
  async getInhibitoryMemories(subject: string | undefined, userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    const limit = INHIBITION_SCAN_LIMIT;
    const rows = subject
      ? (stmts.getInhibitoryBySubject.all({ subject, userId, limit }) as Record<string, unknown>[])
      : (stmts.getInhibitoryMemories.all({ userId, limit }) as Record<string, unknown>[]);
    return rows.map((row) => this.rowToRecord(row));
  }

  async getBySubject(subject: string, limit: number, userId: string): Promise<MemoryRecord[]> {
    // B1: this accessor is a current read surface. Invalidated rows are history
    // and must be filtered before ORDER/LIMIT, alongside trust and soft delete.
    //
    // S291: this used to branch on a falsy userId and run the same query with no
    // user_id predicate at all. That was not a default resolving to the system
    // partition, it was every tenant's rows on one subject in one result set,
    // and the steering layer reached it on every retrieval. The branch is gone
    // and the principal is required.
    const TRUST = `AND ${trustedMemoryReadPredicate()} AND ${notOwnerArchivedPredicate()}`;
    const rows = this.db!.prepare(
      `SELECT * FROM memories WHERE subject = ? AND user_id = ? AND deleted_at IS NULL AND invalid_at IS NULL ${TRUST} ORDER BY created_at DESC LIMIT ?`,
    ).all(subject, userId, limit) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async findCurrentByCanonicalSubject(canonical: string, userId: string, nowIso?: string): Promise<MemoryRecord[]> {
    // S86 (F-D2-3): indexed (idx_memories_user_canonical_subject), current-only
    // supersession candidate scan. No top-N cap: a single-valued subject has at
    // most a handful of current rows, and the index bounds the work to rows that
    // actually share the canonical key, so this scales where searchFTS(subject,
    // 20) silently dropped the true conflict below the cut. Current-only +
    // trust-filtered: never anchor supersession on a dead or rejected row.
    if (!canonical) return [];
    const bitemporal = nowIso ? 'AND (invalid_at IS NULL OR invalid_at > @nowIso)' : 'AND invalid_at IS NULL';
    const rows = this.db!.prepare(
      `SELECT * FROM memories
       WHERE canonical_subject = @canonical
         AND user_id = @userId
         AND deleted_at IS NULL
         AND ${trustedMemoryReadPredicate()}
         ${bitemporal}
       ORDER BY created_at DESC`,
    ).all({ canonical, userId, nowIso }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async getRecentCorrections(limit: number, userId: string): Promise<MemoryRecord[]> {
    // A "correction" is a current fact (invalid_at NULL) whose subject also has
    // an earlier value that was superseded (invalid_at set by the bi-temporal
    // write path). This detects the relationship via the existence of an
    // invalidated sibling on the same subject rather than by reading supersedes,
    // because supersedes was hardcoded null on every write.
    //
    // Packet H tier 1c populates it, so under DEMIURGE_PERSIST_SUPERSESSION this
    // subject-sibling heuristic can be replaced by a join on memory_supersedes,
    // which is exact rather than approximate (it cannot pair a correction with
    // an unrelated invalidated fact that merely shares a subject). Left in place
    // deliberately: swapping it while the flag is off would change this method's
    // results for stores that have no edges yet, and this packet's job is to
    // make the relation exist, not to re-point its readers.
    //
    // S94 PERFORMANCE. This method runs on EVERY retrieval through the steering
    // layer, and the shape above was a correlated EXISTS evaluated once per
    // candidate row. `ORDER BY created_at DESC LIMIT ?` cannot short-circuit
    // until it has found `limit` matches, so a store with NO corrections is the
    // worst case: nothing ever matches, and SQLite walks the whole table to
    // return an empty array. Measured at HEAD on an in-memory store, median ms:
    // 96.7 at 2,000 rows, 354.1 at 6,000, 704.8 at 12,000, which was 93 pct of
    // the entire search at the top end while every other per-retrieval call
    // stayed under 1 ms.
    //
    // The rewrite below returns the SAME rows. `EXISTS(sibling on the same
    // subject, same tenant, invalidated, not deleted)` is exactly membership in
    // the set of corrected subjects, so the set is computed once instead of
    // re-derived per row. The guard in front answers the empty case from
    // idx_memories_invalidated without touching the table at all.
    //
    // S291: both queries below used to have an unscoped twin, taken whenever
    // userId was falsy, which paired one tenant's corrected subjects with every
    // tenant's current rows. The steering layer called this on every retrieval.
    const db = this.db!;
    const hasAnyCorrection = db
      .prepare(
        `SELECT 1 FROM memories
         WHERE invalid_at IS NOT NULL AND deleted_at IS NULL AND user_id = ? LIMIT 1`,
      )
      .get(userId);
    if (!hasAnyCorrection) return [];

    const rows = db
      .prepare(
        `WITH corrected AS (
           SELECT DISTINCT subject FROM memories
           WHERE invalid_at IS NOT NULL AND deleted_at IS NULL AND user_id = ?
         )
         SELECT m.* FROM memories m
         JOIN corrected c ON c.subject = m.subject
         WHERE m.invalid_at IS NULL AND m.deleted_at IS NULL AND m.user_id = ?
           AND ${trustedMemoryReadPredicate('m')}
           AND ${notOwnerArchivedPredicate('m')}
         ORDER BY m.created_at DESC LIMIT ?`,
      )
      .all(userId, userId, limit) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async getRecentEpisode(userId: string): Promise<{ subject: string; title: string; summary: string } | null> {
    // S291: the falsy-userId branch returned the newest episode in the store
    // regardless of who owned it. An episode is an LLM-written account of a
    // tenant's conversation, and this feeds the steering layer's current focus.
    // T-909 (Codex P2 on PR 417): an episode that has members, none of them
    // eligible now by the predicates getEpisodeFactClaims applies, is skipped, so
    // an episode whose members were all archived, rejected or deleted cannot reach
    // the steering focus through its title. A row with no membership rows at all
    // was not built from memories and is read as before.
    const row = this.db!.prepare(
      `SELECT e.subject AS subject, e.title AS title, e.summary AS summary FROM episodes e
       WHERE e.user_id = @userId
         AND (
           NOT EXISTS (SELECT 1 FROM episode_facts ef0 WHERE ef0.episode_id = e.id)
           OR EXISTS (
             SELECT 1 FROM episode_facts ef JOIN memories m ON m.id = ef.fact_id
             WHERE ef.episode_id = e.id
               AND m.user_id = @userId
               AND m.deleted_at IS NULL
               AND ${trustedMemoryReadPredicate('m')}
               AND ${notOwnerArchivedPredicate('m')}
               AND (m.invalid_at IS NULL OR m.invalid_at > @nowIso)
           )
         )
       ORDER BY e.created_at DESC LIMIT 1`,
    ).get({ userId, nowIso: new Date().toISOString() }) as
      { subject?: string; title?: string; summary?: string } | undefined;
    if (!row) return null;
    return {
      subject: row.subject ?? '',
      title: row.title ?? '',
      summary: row.summary ?? '',
    };
  }

  async getActiveInhibitions(userId: string): Promise<MemoryRecord[]> {
    return this.getInhibitoryMemories(undefined, userId);
  }

  // --- Interference ---

  async getColdStorageMemories(limit: number, userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    const rows = stmts.getColdStorage.all({ limit, userId }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async moveToColdStorage(id: string, userId: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.setInterferenceStatus.run({ id, userId, status: 'cold', now: new Date().toISOString() });
  }

  /**
   * The cold-to-active move and its RESURRECTED audit row are one audited-write
   * transaction, so a failed audit insert leaves the row cold and a retry still
   * works. A row that was not cold moves nothing and writes no audit row.
   */
  async resurrectFromColdStorage(id: string, userId: string): Promise<boolean> {
    return this.ownerArchiveMove('resurrectFromColdStorage', AuditAction.RESURRECTED, id, userId, null);
  }

  // --- Owner archive (T-909) ---

  /**
   * The state change and its audit row are one audited-write transaction: a
   * failed audit insert rolls the state change back, and a change that moved no
   * row writes no audit row. Without that, a crash between the two left the row
   * in its new state with no record, and a retry was refused because the row was
   * already there.
   */
  private ownerArchiveMove(
    stmt: 'ownerArchive' | 'ownerUnarchive' | 'resurrectFromColdStorage',
    action: NewAuditEntry['action'],
    id: string,
    userId: string,
    reason: string | null,
  ): boolean {
    const stmts = this.getStmts();
    const { result } = this.runAuditedWrite<boolean>(userId, (timestamp) => {
      const moved = stmts[stmt].run({ id, userId, now: timestamp }).changes === 1;
      return { audits: moved ? [{ memoryId: id, action, details: reason }] : [], result: moved };
    });
    return result === true;
  }

  /**
   * T-909 (Codex P2 on PR 417): an episode's title and summary are written from its
   * member claims, so archiving a member left its text in the episode row, which
   * still reached the prompt while another member was eligible, and reached the
   * steering focus through getRecentEpisode. The move, its audit row and the
   * rebuild of every episode holding the memory commit together (as a reject or
   * soft delete does under T-605), so no reader sees archived text on an episode.
   */
  private async ownerArchiveWithEpisodes(
    stmt: 'ownerArchive' | 'ownerUnarchive',
    action: NewAuditEntry['action'],
    trigger: 'owner-archived' | 'owner-unarchived',
    id: string,
    userId: string,
    reason: string | null,
  ): Promise<boolean> {
    let moved = false;
    let heldEpisodes: EpisodeSnapshot[] = [];
    let episodeOutcomes: EpisodeRebuildOutcome[] = [];
    const txn = this.getDb().transaction(() => {
      moved = this.ownerArchiveMove(stmt, action, id, userId, reason);
      if (!moved) return;
      const rebuilt = this.rebuildEpisodesAtomically(id, userId, trigger);
      heldEpisodes = rebuilt.snapshot;
      episodeOutcomes = rebuilt.outcomes;
    });
    txn();
    if (moved) await this.refreshRebuiltEpisodes(heldEpisodes, episodeOutcomes, userId);
    return moved;
  }

  async archiveByOwner(id: string, userId: string, reason?: string | null): Promise<boolean> {
    return this.ownerArchiveWithEpisodes(
      'ownerArchive',
      AuditAction.ARCHIVED,
      'owner-archived',
      id,
      userId,
      reason ?? null,
    );
  }

  async unarchiveByOwner(id: string, userId: string, reason?: string | null): Promise<boolean> {
    return this.ownerArchiveWithEpisodes(
      'ownerUnarchive',
      AuditAction.UNARCHIVED,
      'owner-unarchived',
      id,
      userId,
      reason ?? null,
    );
  }

  // --- Constraints ---

  async getConstraints(activeOnly = false): Promise<MemoryConstraint[]> {
    const stmts = this.getStmts();
    const rows = (activeOnly ? stmts.getActiveConstraints : stmts.getConstraints).all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as string,
      claim: r.claim as string,
      constraintType: r.constraint_type as string,
      priority: r.priority as number,
      isActive: Boolean(r.is_active),
      createdAt: r.created_at as string,
    }));
  }

  async insertConstraint(constraint: MemoryConstraint): Promise<string> {
    const stmts = this.getStmts();
    stmts.insertConstraint.run({
      id: constraint.id,
      claim: constraint.claim,
      constraintType: constraint.constraintType,
      priority: constraint.priority,
      isActive: constraint.isActive ? 1 : 0,
      createdAt: constraint.createdAt,
    });
    return constraint.id;
  }

  async deactivateConstraint(id: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.deactivateConstraint.run({ id });
  }

  // --- Causal chains ---

  /**
   * S291: this takes no principal, so the walk below can only name the system
   * scope. It is not a leak today, because getById filters `AND user_id =
   * @userId` and therefore resolves nothing outside that partition, but it does
   * mean a tenant's causal chain is unreachable through this method. The
   * signature needs a principal; adding one changes the interface and every
   * caller, and this method currently has no production caller at all, so it is
   * recorded in docs/principal-gaps.md rather than widened here.
   */
  async getCausalChain(memoryId: string, direction: 'up' | 'down', maxDepth: number): Promise<MemoryRecord[]> {
    const chain: MemoryRecord[] = [];
    let currentId: string | null = memoryId;
    let depth = 0;
    while (currentId && depth < maxDepth) {
      const record = await this.getById(currentId, SYSTEM_SCOPE);
      if (!record) break;
      if (depth > 0) chain.push(record);
      currentId = direction === 'up' ? record.causedBy : record.leadsTo;
      depth++;
    }
    return chain;
  }

  // --- Self-play ---

  async insertSelfPlayRun(run: SelfPlayRun): Promise<string> {
    const stmts = this.getStmts();
    stmts.insertSelfPlayRun.run({
      id: run.id,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      queriesGenerated: run.queriesGenerated,
      retrievalsPassed: run.retrievalsPassed,
      retrievalsFailed: run.retrievalsFailed,
      notes: run.notes,
    });
    return run.id;
  }

  async updateSelfPlayRun(runId: string, patch: Partial<SelfPlayRun>): Promise<void> {
    const stmts = this.getStmts();
    stmts.updateSelfPlayRun.run({
      id: runId,
      completedAt: patch.completedAt ?? null,
      queriesGenerated: patch.queriesGenerated ?? 0,
      retrievalsPassed: patch.retrievalsPassed ?? 0,
      retrievalsFailed: patch.retrievalsFailed ?? 0,
      notes: patch.notes ?? null,
    });
  }

  async insertSelfPlayResult(result: SelfPlayResult): Promise<string> {
    const stmts = this.getStmts();
    stmts.insertSelfPlayResult.run({
      id: result.id,
      runId: result.runId,
      query: result.query,
      expectedMemoryId: result.expectedMemoryId,
      actualMemoryId: result.actualMemoryId,
      passed: result.passed ? 1 : 0,
      scoreGap: result.scoreGap,
      details: result.details,
    });
    return result.id;
  }

  async getSelfPlayResults(runId: string): Promise<SelfPlayResult[]> {
    const stmts = this.getStmts();
    const rows = stmts.getSelfPlayResults.all({ runId }) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as string,
      runId: r.run_id as string,
      query: r.query as string,
      expectedMemoryId: (r.expected_memory_id as string) || null,
      actualMemoryId: (r.actual_memory_id as string) || null,
      passed: Boolean(r.passed),
      scoreGap: r.score_gap as number,
      details: (r.details as string) || null,
    }));
  }

  async getLatestSelfPlayRun(): Promise<SelfPlayRun | null> {
    const stmts = this.getStmts();
    const row = stmts.getLatestSelfPlayRun.get() as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: row.id as string,
      startedAt: row.started_at as string,
      completedAt: (row.completed_at as string) || null,
      queriesGenerated: row.queries_generated as number,
      retrievalsPassed: row.retrievals_passed as number,
      retrievalsFailed: row.retrievals_failed as number,
      notes: (row.notes as string) || null,
    };
  }

  // --- Freeze ---

  async getFrozenMemories(limit: number, userId: string): Promise<MemoryRecord[]> {
    const stmts = this.getStmts();
    const rows = stmts.getFrozenMemories.all({ limit, userId }) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async freezeMemory(id: string, userId: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.freezeMemory.run({ id, userId, now: new Date().toISOString() });
  }

  async unfreezeMemory(id: string, userId: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.unfreezeMemory.run({ id, userId, now: new Date().toISOString() });
  }

  // --- Correction ---

  async incrementCorrectionCount(id: string, userId: string): Promise<void> {
    const stmts = this.getStmts();
    stmts.incrementCorrectionCount.run({ id, userId, now: new Date().toISOString() });
  }

  // --- R11: Facets ---

  async populateFacets(record: MemoryRecord): Promise<void> {
    const db = this.getDb();
    doPopulateFacets(db, record);
  }

  // --- R11: Episodes ---

  async searchEpisodeVec(
    embedding: number[],
    limit: number,
    userId: string,
  ): Promise<Array<{ id: string; distance: number }>> {
    const db = this.getDb();
    try {
      // F-006: the vec table holds no tenant, so the join to episodes carries
      // it. Ranking every tenant's vectors and filtering afterwards would still
      // spend the caller's limit on rows they cannot have, so the predicate is
      // inside the ranked set rather than after it.
      const rows = db
        .prepare(
          `
        SELECT ev.id AS id, vec_distance_cosine(ev.embedding, ?) AS distance
        FROM episode_vec ev
        JOIN episodes e ON e.id = ev.id
        WHERE e.user_id = ?
        ORDER BY distance ASC
        LIMIT ?
      `,
        )
        .all(new Float32Array(embedding), userId, limit) as Array<{ id: string; distance: number }>;
      return rows;
    } catch {
      // episode_vec may be empty
      return [];
    }
  }

  async getEpisodeMemberFactIds(episodeId: string, userId: string): Promise<string[]> {
    const db = this.getDb();
    const rows = db
      .prepare(
        `SELECT ef.fact_id AS fact_id
         FROM episode_facts ef
         JOIN episodes e ON e.id = ef.episode_id
         WHERE ef.episode_id = ? AND e.user_id = ?
         ORDER BY ef.ordinal`,
      )
      .all(episodeId, userId) as Array<{ fact_id: string }>;
    return rows.map((r) => r.fact_id);
  }

  async getEpisodeById(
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
  } | null> {
    const db = this.getDb();
    const row = db.prepare('SELECT * FROM episodes WHERE id = ? AND user_id = ?').get(episodeId, userId) as
      Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: row.id as string,
      subject: row.subject as string,
      title: row.title as string,
      summary: row.summary as string,
      timeframe_start: (row.timeframe_start as string) || null,
      timeframe_end: (row.timeframe_end as string) || null,
      fact_count: (row.fact_count as number) || 0,
    };
  }

  async getEpisodeFactClaims(episodeId: string, userId: string, nowIso: string): Promise<string[]> {
    const db = this.getDb();
    const rows = db
      .prepare(
        `
      SELECT m.claim FROM episode_facts ef
      JOIN memories m ON m.id = ef.fact_id
      WHERE ef.episode_id = @episodeId
        AND m.user_id = @userId
        AND m.deleted_at IS NULL
        AND ${trustedMemoryReadPredicate('m')}
        AND ${notOwnerArchivedPredicate('m')}
        AND (m.invalid_at IS NULL OR m.invalid_at > @nowIso)
      ORDER BY ef.ordinal ASC
    `,
      )
      .all({ episodeId, userId, nowIso }) as Array<{ claim: string }>;
    return rows.map((r) => r.claim);
  }

  async insertEpisode(episode: {
    id: string;
    subject: string;
    title: string;
    summary: string;
    timeframe_start: string | null;
    timeframe_end: string | null;
    session_source: string | null;
    fact_count: number;
    userId: string;
  }): Promise<void> {
    const db = this.getDb();
    const now = new Date().toISOString();
    // The owner column is named here. It was not, and its ALTER TABLE default
    // of 'system' meant every episode looked like an engine row: invisible to
    // deleteUserCascade, which deletes WHERE user_id = ?, so erasure never
    // removed one.
    db.prepare(
      `
      INSERT OR REPLACE INTO episodes (id, subject, title, summary, timeframe_start, timeframe_end, session_source, fact_count, user_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      episode.id,
      episode.subject,
      episode.title,
      episode.summary,
      episode.timeframe_start,
      episode.timeframe_end,
      episode.session_source,
      episode.fact_count,
      episode.userId,
      now,
      now,
    );
  }

  async insertEpisodeFact(episodeId: string, factId: string, ordinal: number): Promise<void> {
    const db = this.getDb();
    db.prepare('INSERT OR IGNORE INTO episode_facts (episode_id, fact_id, ordinal) VALUES (?, ?, ?)').run(
      episodeId,
      factId,
      ordinal,
    );
  }

  async insertEpisodeVec(id: string, embedding: number[]): Promise<void> {
    const db = this.getDb();
    db.prepare('INSERT OR REPLACE INTO episode_vec (id, embedding) VALUES (?, ?)').run(id, new Float32Array(embedding));
    db.prepare(
      'INSERT OR REPLACE INTO episode_vec_bit (id, embedding) VALUES (?, vec_quantize_binary(vec_f32(?)))',
    ).run(id, new Float32Array(embedding));
  }

  // --- R11: State Packs ---

  async updateStatePack(_record: MemoryRecord): Promise<void> {
    // R11 KILLED: State packs (-2.4 LOCOMO, -2.3 BEAM)
  }

  async buildStatePackInjection(_query: string, _isCurrentState: boolean): Promise<string> {
    // R11 KILLED: State packs
    return '';
  }

  // --- R11: Summaries ---

  // --- R11: Bridge ---

  async retrieveBridgeFacts(_subjects: string[]): Promise<Array<{ id: string; record: MemoryRecord; score: number }>> {
    // R11 KILLED: Bridge retrieval (-0.3)
    return [];
  }

  async populateBridgeFact(_factId: string, _primarySubject: string, _mentionedSubjectsJson: string): Promise<void> {
    // R11 KILLED: Bridge retrieval
  }

  async backfillBridgeFacts(): Promise<number> {
    // R11 KILLED: Bridge retrieval
    return 0;
  }

  // --- R11: Post-seed hooks for benchmarks ---

  async runPostSeedHooks(_apiKey?: string): Promise<{ episodes: number; summaries: number; bridges: number }> {
    // S79 fix #2: episodes are built on the prod ingest path
    // (dispatch.ingest -> buildEpisodesForSubjects). runPostSeedHooks must NOT
    // also build them here, or it double-builds (duplicate episodes) on top of
    // the ingest-built ones. Left as a no-op (episodes stays 0). If a full
    // backfill entry point is still wanted, expose buildAllEpisodes as a
    // separate rebuildAllEpisodes() method rather than running it here.

    // R11 KILLED: summaries (-1.0) and bridge retrieval (-0.3)
    return { episodes: 0, summaries: 0, bridges: 0 };
  }

  // --- T-605: episodes follow the lifecycle of their members ---

  /**
   * The episodes of this tenant that hold the memory, with the claim set each
   * was built from. Read BEFORE a hard delete, which removes the membership
   * rows this finds them by.
   */
  protected snapshotEpisodesHolding(memoryId: string, userId: string): EpisodeSnapshot[] {
    const db = this.getDb();
    const held = db
      .prepare(
        `SELECT e.id AS id, e.subject AS subject FROM episode_facts ef
         JOIN episodes e ON e.id = ef.episode_id
         WHERE ef.fact_id = ? AND e.user_id = ?`,
      )
      .all(memoryId, userId) as Array<{ id: string; subject: string }>;
    return held.map((ep) => {
      const claims = db
        .prepare(
          `SELECT m.claim AS claim FROM episode_facts ef
           JOIN memories m ON m.id = ef.fact_id
           WHERE ef.episode_id = @episodeId AND m.user_id = @userId
           ORDER BY ef.ordinal ASC`,
        )
        .all({ episodeId: ep.id, userId }) as Array<{ claim: string }>;
      return { id: ep.id, subject: ep.subject, claims: claims.map((c) => c.claim) };
    });
  }

  /**
   * Rebuild each snapshotted episode from its still-eligible members, or delete
   * it when none remain. Synchronous on purpose: it runs inside the transaction
   * of the lifecycle change (hard delete) or straight after it with no await
   * between, so no reader sees the removed text on the episode row. The text
   * comes from the engine's own builder (the deterministic path here; the model
   * path refines it afterwards, see refreshRebuiltEpisodes). The episode vector
   * embeds the old summary, so it is dropped here and re-embedded after.
   *
   * "Eligible" is exactly what the reader applies (getEpisodeFactClaims): not
   * deleted, trusted and not rejected, not owner-archived, and valid now. The
   * removed memory is therefore out by its own status; on a removal its
   * membership row is dropped as well so fact_count and the rows agree.
   *
   * T-909 (Codex P2 on PR 417): the owner archive is reversible, so an archive or
   * unarchive keeps the membership row. fact_count counts eligible members; an
   * archived member's row stays so unarchive restores it to the same episode. An
   * episode whose members are all archived is kept dormant (no text, no vector)
   * rather than deleted, so a full archive and unarchive round trip restores it
   * exactly (Codex review at 022cb17).
   */
  protected rebuildEpisodesSync(
    snapshot: EpisodeSnapshot[],
    memoryId: string,
    userId: string,
    trigger: 'rejected' | 'soft-deleted' | 'hard-deleted' | 'owner-archived' | 'owner-unarchived',
    nowIso: string,
  ): { outcomes: EpisodeRebuildOutcome[]; audits: NewAuditEntry[] } {
    const db = this.getDb();
    const outcomes: EpisodeRebuildOutcome[] = [];
    const keepsMembership = trigger === 'owner-archived' || trigger === 'owner-unarchived';
    for (const ep of snapshot) {
      if (!keepsMembership) {
        db.prepare('DELETE FROM episode_facts WHERE episode_id = ? AND fact_id = ?').run(ep.id, memoryId);
      }
      const members = db
        .prepare(
          `SELECT m.claim AS claim, COALESCE(ff.event_time, m.created_at) AS at
           FROM episode_facts ef
           JOIN memories m ON m.id = ef.fact_id
           LEFT JOIN fact_facets ff ON ff.fact_id = m.id
           WHERE ef.episode_id = @episodeId
             AND m.user_id = @userId
             AND m.deleted_at IS NULL
             AND ${trustedMemoryReadPredicate('m')}
             AND ${notOwnerArchivedPredicate('m')}
             AND (m.invalid_at IS NULL OR m.invalid_at > @nowIso)
           ORDER BY ef.ordinal ASC`,
        )
        .all({ episodeId: ep.id, userId, nowIso }) as Array<{ claim: string; at: string | null }>;

      if (members.length === 0 && keepsMembership) {
        // T-909 (Codex P2 at 022cb17): every member is archived. The episode is
        // kept dormant so an unarchive restores it with its members: no text, no
        // vector, fact_count 0. Nothing serves it (no vector to find it by, no
        // eligible claim, and getRecentEpisode skips an episode with members but
        // none eligible); the next ingest on the subject replaces it as usual.
        db.prepare(
          `UPDATE episodes SET title = '', summary = '', fact_count = 0, timeframe_start = NULL, timeframe_end = NULL, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        ).run(nowIso, ep.id, userId);
        db.prepare('DELETE FROM episode_vec WHERE id = ?').run(ep.id);
        db.prepare('DELETE FROM episode_vec_bit WHERE id = ?').run(ep.id);
        outcomes.push({ episodeId: ep.id, outcome: 'dormant', members: 0 });
        continue;
      }

      if (members.length === 0) {
        db.prepare('DELETE FROM episode_vec WHERE id = ?').run(ep.id);
        db.prepare('DELETE FROM episode_vec_bit WHERE id = ?').run(ep.id);
        db.prepare('DELETE FROM episode_facts WHERE episode_id = ?').run(ep.id);
        db.prepare('DELETE FROM episodes WHERE id = ? AND user_id = ?').run(ep.id, userId);
        outcomes.push({ episodeId: ep.id, outcome: 'deleted', members: 0 });
        continue;
      }

      const { title, summary } = deterministicTitleSummary(
        ep.subject,
        members.map((m) => m.claim),
      );
      const times = members
        .map((m) => m.at)
        .filter((t): t is string => !!t && !isNaN(new Date(t).getTime()))
        .sort();
      db.prepare(
        `UPDATE episodes SET title = ?, summary = ?, fact_count = ?, timeframe_start = ?, timeframe_end = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(title, summary, members.length, times[0] ?? null, times[times.length - 1] ?? null, nowIso, ep.id, userId);
      db.prepare('DELETE FROM episode_vec WHERE id = ?').run(ep.id);
      db.prepare('DELETE FROM episode_vec_bit WHERE id = ?').run(ep.id);
      outcomes.push({ episodeId: ep.id, outcome: 'rebuilt', members: members.length });
    }

    // The audit entry names the episode and the trigger, never a claim: the
    // text that was removed must not be copied into the chain that outlives it.
    const audits: NewAuditEntry[] = outcomes.map((o) => ({
      memoryId,
      action: AuditAction.UPDATED,
      details: JSON.stringify({
        event: 'episode-rebuilt',
        episodeId: o.episodeId,
        outcome: o.outcome,
        members: o.members,
        trigger,
      }),
    }));
    return { outcomes, audits };
  }

  /**
   * The asynchronous tail of a rebuild: forget the title-cache entries written
   * from the old claim sets, let the engine's model builder refine the text of
   * each kept episode, and re-embed it. The refinement is written only if the
   * eligible member set is the one it was built from (a reject or delete that
   * landed during the model call rebuilds the episode itself, and a stale
   * refinement must not overwrite that).
   */
  protected async refreshRebuiltEpisodes(
    snapshot: EpisodeSnapshot[],
    outcomes: EpisodeRebuildOutcome[],
    userId: string,
  ): Promise<void> {
    for (const ep of snapshot) forgetEpisodeTitles(ep.subject, ep.claims);

    for (const o of outcomes) {
      if (o.outcome !== 'rebuilt') continue;
      const ep = snapshot.find((e) => e.id === o.episodeId);
      if (!ep) continue;
      try {
        const nowIso = new Date().toISOString();
        const claims = await this.getEpisodeFactClaims(o.episodeId, userId, nowIso);
        if (claims.length > 0 && claims.length <= EPISODE_LLM_REFRESH_MAX_MEMBERS) {
          const { title, summary } = await generateTitleAndSummary(ep.subject, claims, undefined);
          const again = await this.getEpisodeFactClaims(o.episodeId, userId, new Date().toISOString());
          if (again.length === claims.length && again.every((c, i) => c === claims[i])) {
            this.getDb()
              .prepare('UPDATE episodes SET title = ?, summary = ? WHERE id = ? AND user_id = ?')
              .run(title, summary, o.episodeId, userId);
          }
        }
        if (!isInitialized()) continue;
        const row = await this.getEpisodeById(o.episodeId, userId);
        if (!row) continue;
        const embedding = await encode(row.summary);
        // The episode can be deleted while the summary is embedded; a vector
        // for an episode that is gone would outlive it.
        const still = await this.getEpisodeById(o.episodeId, userId);
        if (still && still.summary === row.summary) {
          // vec0 does not replace on its primary key, and a concurrent rebuild of the
          // same episode may have embedded it already: clear, then insert, in one tick.
          const db = this.getDb();
          db.prepare('DELETE FROM episode_vec WHERE id = ?').run(o.episodeId);
          db.prepare('DELETE FROM episode_vec_bit WHERE id = ?').run(o.episodeId);
          await this.insertEpisodeVec(o.episodeId, embedding);
        }
      } catch (err) {
        episodeLog.warn(
          { episodeId: o.episodeId, err },
          'Episode refresh after a removal failed; the deterministic text stands',
        );
      }
    }
  }

  /**
   * T-605 (Preston, 2026-11-11, the S349 option): when a memory is rejected or
   * soft-deleted, every episode that holds it is rebuilt from its still-eligible
   * members, and an episode with none left is deleted. The rebuild and its
   * audit entries commit together.
   */
  /** Snapshot, rebuild and audit in one audited write. Synchronous, so it can run inside a caller's transaction. */
  protected rebuildEpisodesAtomically(
    memoryId: string,
    userId: string,
    trigger: 'rejected' | 'soft-deleted' | 'owner-archived' | 'owner-unarchived',
  ): { snapshot: EpisodeSnapshot[]; outcomes: EpisodeRebuildOutcome[] } {
    const snapshot = this.snapshotEpisodesHolding(memoryId, userId);
    if (snapshot.length === 0) return { snapshot, outcomes: [] };
    const { result } = this.runAuditedWrite<EpisodeRebuildOutcome[]>(userId, (timestamp) => {
      const rebuilt = this.rebuildEpisodesSync(snapshot, memoryId, userId, trigger, timestamp);
      return { audits: rebuilt.audits, result: rebuilt.outcomes };
    });
    return { snapshot, outcomes: result ?? [] };
  }

  async rebuildEpisodesAfterRemoval(
    memoryId: string,
    userId: string,
    trigger: 'rejected' | 'soft-deleted',
  ): Promise<EpisodeRebuildOutcome[]> {
    const { snapshot, outcomes } = this.rebuildEpisodesAtomically(memoryId, userId, trigger);
    await this.refreshRebuiltEpisodes(snapshot, outcomes, userId);
    return outcomes;
  }

  async hasEpisodesForSubject(subject: string, userId: string): Promise<boolean> {
    const row = this.getDb()
      .prepare('SELECT 1 AS hit FROM episodes WHERE subject = ? AND user_id = ? LIMIT 1')
      .get(subject, userId) as { hit: number } | undefined;
    return row !== undefined;
  }

  async buildEpisodesForSubjects(subjects: string[], apiKey: string | undefined, userId: string): Promise<number> {
    if (!onByDefault(process.env.EPISODES_ENABLED)) return 0;
    if (subjects.length === 0) return 0;
    const db = this.getDb();

    // Idempotency: drop each subject's existing episodes (and their vec and
    // fact rows) before rebuild. buildEpisodes only inserts, so without this
    // every ingest touching a subject would accumulate duplicate episodes.
    // episodes.subject is the facet primary_subject buildEpisodes writes, which
    // equals memories.subject verbatim (src/write/facets.ts), so deleting by the
    // subject getBySubject filters on matches the rows buildEpisodes will write.
    const factIds: string[] = [];
    for (const subject of subjects) {
      const existing = db.prepare('SELECT id FROM episodes WHERE subject = ? AND user_id = ?').all(subject, userId) as {
        id: string;
      }[];
      for (const { id } of existing) {
        db.prepare('DELETE FROM episode_vec WHERE id = ?').run(id);
        // T-605: the post-removal refresh writes the binary mirror too.
        db.prepare('DELETE FROM episode_vec_bit WHERE id = ?').run(id);
        db.prepare('DELETE FROM episode_facts WHERE episode_id = ?').run(id);
        db.prepare('DELETE FROM episodes WHERE id = ?').run(id);
      }
      const rows = await this.getBySubject(subject, 10000, userId);
      for (const r of rows) factIds.push(r.id);
    }

    const eps = await buildEpisodes(db, factIds, apiKey, userId);
    return eps.length;
  }

  async buildSummaryInjection(_queryEmbedding: number[]): Promise<{ text: string; subjects: string[] }> {
    // R11 KILLED: Summaries (-1.0)
    return { text: '', subjects: [] };
  }

  // --- Meta-memory ---

  async getMetaMemoryStats(userId: string, opts?: { wholeStore?: boolean }): Promise<MetaMemoryStats> {
    const stmts = this.getStmts();
    // D398-1: the total is part of the same header line, so it follows the same rule as the counts below.
    const whole = opts?.wholeStore === true;
    const totalRow = (whole ? stmts.countAll : stmts.countAllTrusted).get({ userId }) as { count: number };
    const topSubjects = stmts.topSubjects.all({ userId }) as { subject: string; count: number }[];
    const stalest = stmts.stalestMemories.all({ userId }) as { id: string; claim: string; last_accessed: string }[];
    const mostAccessed = stmts.mostAccessedMemories.all({ userId }) as {
      id: string;
      claim: string;
      access_count: number;
    }[];
    // D398-1: the injected header and MCP memory_meta count approved rows only;
    // the operator getStats asks for the whole store.
    const inhibRow = (whole ? stmts.countInhibitory : stmts.countInhibitoryTrusted).get({ userId }) as {
      count: number;
    };
    const frozenRow = (whole ? stmts.countFrozen : stmts.countFrozenTrusted).get({ userId }) as { count: number };
    const coldRow = (whole ? stmts.countColdStorage : stmts.countColdStorageTrusted).get({ userId }) as {
      count: number;
    };
    const hubRow = (whole ? stmts.countHubs : stmts.countHubsTrusted).get({ userId }) as { count: number };
    const archivedRow = (whole ? stmts.countOwnerArchived : stmts.countOwnerArchivedTrusted).get({ userId }) as {
      count: number;
    };

    return {
      totalMemories: totalRow.count,
      topSubjects,
      coverageGaps: [], // Computed by learn layer, not repository
      stalestMemories: stalest.map((r) => ({ id: r.id, claim: r.claim, lastAccessed: r.last_accessed })),
      mostAccessed: mostAccessed.map((r) => ({ id: r.id, claim: r.claim, accessCount: r.access_count })),
      inhibitoryCount: inhibRow.count,
      frozenCount: frozenRow.count,
      coldStorageCount: coldRow.count,
      archivedCount: archivedRow.count,
      hubCount: hubRow.count,
    };
  }

  // --- Wedge 2 (S74): assertion_triples ---

  async insertTriples(assertionId: string, rows: AssertionTriple[]): Promise<void> {
    if (rows.length === 0) return;
    const db = this.getDb();
    const now = new Date().toISOString();
    const stmt = db.prepare(`
      INSERT INTO assertion_triples
        (assertion_id, subject, predicate, object, object_literal,
         valid_from, valid_to, confidence, conflict_set_id, created_at, slot_key)
      VALUES
        (@assertion_id, @subject, @predicate, @object, @object_literal,
         @valid_from, @valid_to, @confidence, @conflict_set_id, @created_at, @slot_key)
    `);
    const txn = db.transaction((batch: AssertionTriple[]) => {
      for (const t of batch) {
        if (t.assertion_id !== assertionId) {
          throw new DatabaseError(
            `insertTriples: row.assertion_id (${t.assertion_id}) does not match assertionId (${assertionId})`,
          );
        }
        stmt.run({
          assertion_id: t.assertion_id,
          subject: t.subject,
          predicate: t.predicate,
          object: t.object,
          object_literal: t.object_literal,
          valid_from: t.valid_from,
          valid_to: t.valid_to,
          confidence: t.confidence,
          conflict_set_id: t.conflict_set_id,
          created_at: now,
          // `?? null` is load bearing: better-sqlite3 named parameters require
          // the key to be present, and AssertionTriple.slot_key is optional.
          slot_key: t.slot_key ?? null,
        });
      }
    });
    try {
      txn(rows);
    } catch (err) {
      throw new DatabaseError(`Failed to insert triples: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // T-909 (Codex P1 on PR 417): the plan executor reads facts through these four
  // readers and hydrates them by id, outside filterInjectable. An archived row is
  // out of circulation, so each reader composes the archive predicate beside the
  // trust predicate, exactly as every other serving read does (READ-PATHS.md).
  async searchTriplesBySubject(
    subject: string,
    predicate: string | null,
    limit: number = 256,
    userId: string,
  ): Promise<AssertionTriple[]> {
    const db = this.getDb();
    const norm = subject.trim().toLowerCase();
    const rows =
      predicate === null
        ? (db
            .prepare(
              `SELECT t.* FROM assertion_triples t JOIN memories m ON m.id = t.assertion_id
               WHERE t.subject = ? AND m.user_id = ? AND m.deleted_at IS NULL AND ${trustedMemoryReadPredicate('m')} AND ${notOwnerArchivedPredicate('m')}
               ORDER BY t.created_at DESC LIMIT ?`,
            )
            .all(norm, userId, limit) as TripleRow[])
        : (db
            .prepare(
              `SELECT t.* FROM assertion_triples t JOIN memories m ON m.id = t.assertion_id
               WHERE t.subject = ? AND t.predicate = ? AND m.user_id = ? AND m.deleted_at IS NULL AND ${trustedMemoryReadPredicate('m')} AND ${notOwnerArchivedPredicate('m')}
               ORDER BY t.created_at DESC LIMIT ?`,
            )
            .all(norm, predicate, userId, limit) as TripleRow[]);
    return rows.map(rowToTriple);
  }

  async searchTriplesByObject(
    object: string,
    predicate: string | null,
    limit: number = 256,
    userId: string,
  ): Promise<AssertionTriple[]> {
    const db = this.getDb();
    const norm = object.trim().toLowerCase();
    const rows =
      predicate === null
        ? (db
            .prepare(
              `SELECT t.* FROM assertion_triples t JOIN memories m ON m.id = t.assertion_id
               WHERE t.object = ? AND m.user_id = ? AND m.deleted_at IS NULL AND ${trustedMemoryReadPredicate('m')} AND ${notOwnerArchivedPredicate('m')}
               ORDER BY t.created_at DESC LIMIT ?`,
            )
            .all(norm, userId, limit) as TripleRow[])
        : (db
            .prepare(
              `SELECT t.* FROM assertion_triples t JOIN memories m ON m.id = t.assertion_id
               WHERE t.object = ? AND t.predicate = ? AND m.user_id = ? AND m.deleted_at IS NULL AND ${trustedMemoryReadPredicate('m')} AND ${notOwnerArchivedPredicate('m')}
               ORDER BY t.created_at DESC LIMIT ?`,
            )
            .all(norm, predicate, userId, limit) as TripleRow[]);
    return rows.map(rowToTriple);
  }

  async searchTriplesByPredicate(predicate: string, limit: number = 256, userId: string): Promise<AssertionTriple[]> {
    const db = this.getDb();
    const rows = db
      .prepare(
        `SELECT t.* FROM assertion_triples t JOIN memories m ON m.id = t.assertion_id
         WHERE t.predicate = ? AND m.user_id = ? AND m.deleted_at IS NULL AND ${trustedMemoryReadPredicate('m')} AND ${notOwnerArchivedPredicate('m')}
         ORDER BY t.created_at DESC LIMIT ?`,
      )
      .all(predicate, userId, limit) as TripleRow[];
    return rows.map(rowToTriple);
  }

  async searchTriplesByConflictSet(conflictSetId: string, userId: string): Promise<AssertionTriple[]> {
    const db = this.getDb();
    const rows = db
      .prepare(
        `SELECT t.* FROM assertion_triples t JOIN memories m ON m.id = t.assertion_id
         WHERE t.conflict_set_id = ? AND m.user_id = ? AND m.deleted_at IS NULL AND ${trustedMemoryReadPredicate('m')} AND ${notOwnerArchivedPredicate('m')}
         ORDER BY t.created_at ASC`,
      )
      .all(conflictSetId, userId) as TripleRow[];
    return rows.map(rowToTriple);
  }

  async hasTriplesForAssertion(assertionId: string, userId: string): Promise<boolean> {
    const db = this.getDb();
    const row = db
      .prepare(
        `SELECT 1 AS hit FROM assertion_triples t JOIN memories m ON m.id = t.assertion_id
         WHERE t.assertion_id = ? AND m.user_id = ? LIMIT 1`,
      )
      .get(assertionId, userId) as { hit: number } | undefined;
    return row !== undefined;
  }
}

// ----------------------------------------------------------------------------
// Row → AssertionTriple mapping
// ----------------------------------------------------------------------------

interface TripleRow {
  assertion_id: string;
  subject: string;
  predicate: string | null;
  object: string | null;
  object_literal: string | null;
  valid_from: string | null;
  valid_to: string | null;
  confidence: number | null;
  conflict_set_id: string | null;
  created_at: string;
  slot_key: string | null;
}

function rowToTriple(r: TripleRow): AssertionTriple {
  return {
    assertion_id: r.assertion_id,
    subject: r.subject,
    predicate: r.predicate,
    object: r.object,
    object_literal: r.object_literal,
    valid_from: r.valid_from,
    valid_to: r.valid_to,
    confidence: r.confidence,
    conflict_set_id: r.conflict_set_id,
    // The searchTriples* readers use SELECT *, so this arrives with no query
    // change. `?? null` covers a row read from a database that predates the
    // Packet D migration.
    slot_key: r.slot_key ?? null,
  };
}
