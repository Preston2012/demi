/**
 * Wedge 1.5 Phase 1: telemetry storage layer.
 *
 * Ring-buffer event writer with async batch flush. Hot path adds ~1μs
 * (push to ring buffer), not 100μs (synchronous DB insert).
 *
 * Lifecycle:
 *   1. enqueue(event), hot path, lock-free push to ring buffer
 *   2. Background timer flushes every flushIntervalMs OR when ring is half-full
 *   3. flush(), drains ring, batches by table, single transaction per flush
 *   4. close(), final flush, stop timer, close DB
 *
 * When TELEMETRY_ENABLED=false, no DB is opened and no buffer is allocated.
 * Every enqueue call is a no-op. Zero overhead.
 */

import type Database from 'better-sqlite3-multiple-ciphers';
import { openCipherDb } from '../db/cipher-open.js';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { TelemetryEvent } from './types.js';
import { clearQueryText, pruneOldEvents, runTelemetryMigrations } from './migrations.js';
import { contentCaptureArmed } from '../config/content-capture.js';
import { boundDeep, SINK_BODY_MAX_CHARS } from './bound-text.js';

/** Storage configuration. */
export interface StorageConfig {
  dbPath: string;
  enabled: boolean;
  flushIntervalMs: number;
  ringBufferSize: number;
  /**
   * W4.5: when set (64-char hex), the telemetry DB is opened with SQLCipher
   * pragmas matching the memory repo's S50 dialect. Sourced from the same
   * `config.dbEncryptionKey` the memory repo uses; the boot wiring passes it
   * through when VAULT_DB_ENCRYPTION_ENABLED=true.
   */
  dbEncryptionKey?: string;
}

/**
 * TelemetryStorage owns the SQLite handle and the ring buffer.
 * Single instance per process. Acquired via getStorage().
 */
export class TelemetryStorage {
  private db: Database.Database | null = null;
  private buffer: TelemetryEvent[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private config: StorageConfig;
  private flushing = false;
  private droppedCount = 0;
  private insertFailures: Record<string, number> = {};
  private loggedKinds: Set<string> = new Set();

  // Prepared statements (built lazily on first flush after migrations).
  private stmts: Record<string, Database.Statement> | null = null;

  constructor(config: StorageConfig) {
    this.config = config;
    if (config.enabled) {
      this.open();
    }
  }

  /** Open the DB, run migrations, start the flush timer. */
  private open(): void {
    if (this.db) return;
    // Ensure parent directory exists.
    try {
      mkdirSync(dirname(this.config.dbPath), { recursive: true });
    } catch {
      // dir exists or no permission; let Database open() report
    }
    // W4.5: SQLCipher pragmas BEFORE any other pragma or DDL, matching the
    // memory repo. :memory: telemetry DBs ignore encryption. S102: the dialect
    // moved into openCipherDb so this file and the repo cannot drift apart,
    // which is exactly how two wrong diagnoses happened in one afternoon.
    this.db = openCipherDb(this.config.dbPath, {
      key: this.config.dbPath === ':memory:' ? undefined : this.config.dbEncryptionKey,
    });
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    // MSP-3 (F-007): a DELETE leaves the row's bytes readable in the freed
    // page until something overwrites them, so a grep of this file after an
    // erasure still finds the content. This zeroes freed content as it is
    // freed. It costs write amplification, which is affordable here: this is a
    // low-write append-only store, and it is the one holding a second copy of
    // the tenant's questions and the claim text retrieved for them.
    this.db.pragma('secure_delete = ON');
    runTelemetryMigrations(this.db);
    this.prepareStatements();
    this.flushTimer = setInterval(() => {
      this.flush().catch(() => {
        // Swallow flush errors to keep telemetry from breaking the engine.
        // Real errors are logged in flush() itself.
      });
    }, this.config.flushIntervalMs);
    // Allow Node to exit even if flushTimer is pending.
    this.flushTimer.unref();
  }

  /** Build prepared INSERT statements for each event table. */
  private prepareStatements(): void {
    if (!this.db) return;
    this.stmts = {
      trace: this.db.prepare(`
        INSERT OR REPLACE INTO traces
        (trace_id, entry, started_at, ended_at, duration_ms, status, user_id, conversation_id, request_size_bytes, response_size_bytes, error_type, tags)
        VALUES (@trace_id, @entry, @started_at, @ended_at, @duration_ms, @status, @user_id, @conversation_id, @request_size_bytes, @response_size_bytes, @error_type, @tags)
      `),
      span: this.db.prepare(`
        INSERT OR REPLACE INTO spans
        (span_id, trace_id, parent_span_id, name, started_at, duration_ms, tags)
        VALUES (@span_id, @trace_id, @parent_span_id, @name, @started_at, @duration_ms, @tags)
      `),
      decision: this.db.prepare(`
        INSERT OR REPLACE INTO decisions
        (decision_id, trace_id, span_id, decision_type, branch_taken, inputs_json, confidence, outcome, duration_ms, created_at)
        VALUES (@decision_id, @trace_id, @span_id, @decision_type, @branch_taken, @inputs_json, @confidence, @outcome, @duration_ms, @created_at)
      `),
      conflict: this.db.prepare(`
        INSERT OR REPLACE INTO conflicts
        (conflict_set_id, trace_id, member_ids_json, resolution, asof, surfaced, created_at)
        VALUES (@conflict_set_id, @trace_id, @member_ids_json, @resolution, @asof, @surfaced, @created_at)
      `),
      refusal: this.db.prepare(`
        INSERT OR REPLACE INTO refusals
        (refusal_id, trace_id, refusal_type, reason, evidence_json, calibration_score, created_at)
        VALUES (@refusal_id, @trace_id, @refusal_type, @reason, @evidence_json, @calibration_score, @created_at)
      `),
      llm_call: this.db.prepare(`
        INSERT OR REPLACE INTO llm_calls
        (call_id, trace_id, span_id, provider, model, tokens_in, tokens_out, cost_usd, latency_ms, cache_hit, retry_count, status, created_at)
        VALUES (@call_id, @trace_id, @span_id, @provider, @model, @tokens_in, @tokens_out, @cost_usd, @latency_ms, @cache_hit, @retry_count, @status, @created_at)
      `),
      cache_event: this.db.prepare(`
        INSERT OR REPLACE INTO cache_events
        (event_id, trace_id, cache_name, event, key_excerpt, created_at)
        VALUES (@event_id, @trace_id, @cache_name, @event, @key_excerpt, @created_at)
      `),
      auth_event: this.db.prepare(`
        INSERT OR REPLACE INTO auth_events
        (auth_id, trace_id, event, user_id, endpoint, reason, ip_excerpt, created_at)
        VALUES (@auth_id, @trace_id, @event, @user_id, @endpoint, @reason, @ip_excerpt, @created_at)
      `),
      rate_limit_event: this.db.prepare(`
        INSERT OR REPLACE INTO rate_limit_events
        (rl_id, trace_id, user_id, endpoint, action, current_count, limit_value, created_at)
        VALUES (@rl_id, @trace_id, @user_id, @endpoint, @action, @current_count, @limit_value, @created_at)
      `),
      error: this.db.prepare(`
        INSERT OR REPLACE INTO errors
        (error_id, trace_id, span_id, error_type, message, stack_trace, endpoint, user_id, tags, created_at)
        VALUES (@error_id, @trace_id, @span_id, @error_type, @message, @stack_trace, @endpoint, @user_id, @tags, @created_at)
      `),
      deprecation: this.db.prepare(`
        INSERT OR REPLACE INTO deprecation_events
        (dep_id, trace_id, event_type, target, source_file, created_at)
        VALUES (@dep_id, @trace_id, @event_type, @target, @source_file, @created_at)
      `),
      body: this.db.prepare(`
        INSERT OR REPLACE INTO bodies
        (body_id, trace_id, kind, body_json, truncated, created_at)
        VALUES (@body_id, @trace_id, @kind, @body_json, @truncated, @created_at)
      `),
      // B1a: retrieval + injection capture for the weight tuner.
      retrieval: this.db.prepare(`
        INSERT OR REPLACE INTO retrievals
        (retrieval_id, trace_id, query, query_sha, query_type, user_id, conversation_id,
         candidates_json, candidates_total, weights_json, fusion_mode, duration_ms, created_at)
        VALUES (@retrieval_id, @trace_id, @query, @query_sha, @query_type, @user_id, @conversation_id,
                @candidates_json, @candidates_total, @weights_json, @fusion_mode, @duration_ms, @created_at)
      `),
      injection: this.db.prepare(`
        INSERT OR REPLACE INTO injections
        (injection_id, trace_id, retrieval_id, injected_ids_json, injected_count,
         injected_token_estimate, budget_dropped, requested_limit, truncated, created_at)
        VALUES (@injection_id, @trace_id, @retrieval_id, @injected_ids_json, @injected_count,
                @injected_token_estimate, @budget_dropped, @requested_limit, @truncated, @created_at)
      `),
    };
  }

  /**
   * Push an event to the ring buffer. Hot path. No I/O.
   *
   * If the buffer is full, increment droppedCount and discard. We choose
   * loss-of-newest over loss-of-oldest because dropping arrivals is cheaper
   * and the lost events are most likely to be redundant (same trace as
   * earlier buffered events).
   */
  enqueue(event: TelemetryEvent): void {
    if (!this.config.enabled || !this.db) return;
    if (this.buffer.length >= this.config.ringBufferSize) {
      this.droppedCount++;
      return;
    }
    // PR 399 (Opus check H2): every string a caller can steer is bounded where
    // it is written, so no event grows with what a credential sent. A captured
    // body is already cut at 16,384 characters by recordBody.
    const bounded = (
      event.kind === 'body'
        ? { kind: event.kind, payload: boundDeep(event.payload, SINK_BODY_MAX_CHARS) }
        : boundDeep(event)
    ) as TelemetryEvent;
    this.buffer.push(bounded);
    // Eager flush when half-full to bound write latency on busy hosts.
    if (this.buffer.length >= this.config.ringBufferSize / 2) {
      // Don't await; fire-and-forget.
      this.flush().catch(() => undefined);
    }
  }

  /**
   * Drain the ring buffer and batch-insert into telemetry.db.
   * Single transaction per flush. Reentrancy-safe (early return if a flush
   * is already in flight).
   */
  async flush(): Promise<void> {
    this.flushSync();
  }

  /**
   * The flush body. Synchronous, because better-sqlite3 is: S324's prune
   * drains the buffer and deletes in the same tick, so a row enqueued before
   * the prune cannot be written after it.
   */
  private flushSync(): void {
    if (this.flushing) return;
    if (!this.db || !this.stmts) return;
    if (this.buffer.length === 0) return;

    this.flushing = true;
    try {
      // Snapshot + clear so new arrivals don't block this flush.
      const batch = this.buffer;
      this.buffer = [];

      const tx = this.db.transaction(() => {
        for (const event of batch) {
          try {
            const stmt = this.stmts![event.kind];
            if (!stmt) continue;
            // Normalize boolean to 0/1 for SQLite columns.
            const row = normalizeForSqlite(event.payload as unknown as Record<string, unknown>);
            // The payload interfaces mark several columns optional (trace_id,
            // user_id, reason, ip_excerpt and friends), but a named-parameter
            // INSERT binds every column it declares, so an omitted key throws
            // "Missing named parameter" and the whole row is dropped. The type
            // and the binder disagreed, and the binder is the side that has to
            // give: absence is legal by the contract the callers were written
            // against. normalizeForSqlite only maps undefined VALUES, it cannot
            // see a key that is not there.
            for (const name of declaredParams(stmt)) {
              if (!(name in row)) row[name] = null;
            }
            stmt.run(row);
          } catch (err) {
            // Telemetry must never crash the engine, but Phase 2 burned a
            // day on a silently-swallowed insert error. Track per-kind
            // failure counts and emit ONE warn per kind so the next
            // schema/payload mismatch is loud.
            this.insertFailures[event.kind] = (this.insertFailures[event.kind] ?? 0) + 1;
            if (!this.loggedKinds.has(event.kind)) {
              this.loggedKinds.add(event.kind);
              const msg = err instanceof Error ? err.message : String(err);
              // eslint-disable-next-line no-console
              console.warn(`[telemetry] insert failure (kind=${event.kind}): ${msg}`);
            }
          }
        }
      });
      tx();
    } finally {
      this.flushing = false;
    }
  }

  /** Number of dropped events (ring buffer overflow). For health checks. */
  getDroppedCount(): number {
    return this.droppedCount;
  }

  /** Per-kind insert failure counts. Surfaces silent-swallow scenarios. */
  getInsertFailures(): Record<string, number> {
    return { ...this.insertFailures };
  }

  /** Number of events currently buffered (not yet flushed). */
  getBufferSize(): number {
    return this.buffer.length;
  }

  /** Is telemetry actively writing? */
  /**
   * B6: a second handle on this store, opened under the same key. The admin
   * routes, the telemetry CLI and the retention prune read and prune the file
   * through their own handle; they used to open it with a bare driver and no
   * key, so on a keyed deployment every read came back as "file is not a
   * database". The key stays inside this class.
   */
  openSecondaryHandle(opts: { readonly: boolean }): Database.Database | null {
    if (!this.config.enabled || this.config.dbPath === ':memory:') return null;
    if (opts.readonly && !existsSync(this.config.dbPath)) return null;
    return openCipherDb(this.config.dbPath, { key: this.config.dbEncryptionKey, readonly: opts.readonly });
  }

  isEnabled(): boolean {
    return this.config.enabled && this.db !== null;
  }

  /** DB path for read-only query connections. Phase 3 query layer uses this. */
  getDbPath(): string | null {
    if (!this.config.enabled) return null;
    return this.config.dbPath;
  }

  /**
   * S324 (T-036): retention, on this store's own handle.
   *
   * The handle matters. This one carries secure_delete = ON, so content
   * freed by the delete is zeroed as it is freed; the secondary handle the
   * operator's prune used to open does not. The buffer is flushed first, in
   * the same tick, so nothing enqueued before the prune lands after it.
   * pruneOldEvents is the one table list. No VACUUM: this runs on a live
   * store every day, and freed pages are reused.
   *
   * Returns rows removed per table, or null when telemetry is off and there
   * is no store to prune.
   */
  pruneOlderThan(retentionDays: number, now: Date = new Date()): Record<string, number> | null {
    if (!this.isEnabled() || this.db === null) return null;
    this.flushSync();
    return pruneOldEvents(this.db, retentionDays, now);
  }

  /**
   * PROD-02: blank the query text the store may no longer hold (see
   * clearQueryText), on this handle so secure_delete applies. Returns the
   * rows blanked, or null when telemetry is off.
   *
   * When at least one row was blanked the file is rewritten from its live
   * rows, because blanking the column does not take the words out of the
   * file. Measured on this store's own handle, secure_delete on: after the
   * UPDATE and a checkpoint the old text was still in telemetry.db, in page
   * space a rebalance left behind, and after a VACUUM it stayed there until
   * the WAL was checkpointed again. So: checkpoint, VACUUM, checkpoint. It
   * runs only when words were actually removed, which with capture off is the
   * first sweep after the upgrade and never again.
   */
  clearQueryText(now: Date = new Date()): number | null {
    if (!this.isEnabled() || this.db === null) return null;
    this.flushSync();
    const cleared = clearQueryText(this.db, contentCaptureArmed(), now);
    if (cleared > 0) {
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)');
        this.db.exec('VACUUM');
        this.db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // A rewrite that cannot run (a reader holding the store, a full disk)
        // leaves the column blank and the old bytes in unallocated space,
        // where no query reads them. Best-effort, like the erasure's own.
      }
    }
    return cleared;
  }

  /**
   * MSP-3 (F-007): erase one tenant's telemetry.
   *
   * This database is a second store that deleteUserCascade never opens, and it
   * held a queryable copy of the tenant's content that survived every erasure:
   * retrievals.query was the user's question verbatim (since PROD-02 only when
   * diagnostics capture is armed), retrievals.candidates_json
   * carries a claim_excerpt per candidate, and bodies.body_json holds request
   * and response bodies. A delete that leaves those behind has not deleted the
   * content, and MSP-3 is a public claim about the content.
   *
   * Every table carries trace_id and traces carries user_id, so the tenant's
   * trace set is the join. The tables that also carry user_id get a direct
   * predicate as well, which catches rows whose trace row retention already
   * pruned.
   *
   * Buffered events are flushed first: an erasure that runs while the tenant's
   * last few rows are still in the ring buffer would delete around them and
   * then write them to disk.
   *
   * Returns per-table counts rather than a boolean, because a caller told
   * "done" cannot tell a complete erasure from one that found nothing.
   */
  async deleteUserTelemetry(userId: string): Promise<{ table: string; rows: number }[]> {
    if (!this.isEnabled() || this.db === null) return [];
    await this.flush();
    const db = this.db;

    const TRACE_JOINED = [
      'spans',
      'decisions',
      'conflicts',
      'refusals',
      'llm_calls',
      'cache_events',
      'deprecation_events',
      'bodies',
      'injections',
      'auth_events',
      'rate_limit_events',
      'errors',
      'retrievals',
    ] as const;
    // Tables carrying the tenant directly. Deleted after the trace-joined pass
    // and before traces itself, so a row whose trace is already gone still goes.
    const USER_SCOPED = ['auth_events', 'rate_limit_events', 'errors', 'retrievals'] as const;

    const counts: { table: string; rows: number }[] = [];
    const bump = (table: string, rows: number): void => {
      if (rows === 0) return;
      const existing = counts.find((c) => c.table === table);
      if (existing) existing.rows += rows;
      else counts.push({ table, rows });
    };

    const run = (sql: string, params: unknown[]): number => {
      try {
        return Number(db.prepare(sql).run(...params).changes ?? 0);
      } catch (err) {
        // Same leniency the memory cascade uses: an optional or older table
        // that is absent must not break the erasure.
        if (err instanceof Error && err.message.includes('no such table')) return 0;
        throw err;
      }
    };

    const txn = db.transaction(() => {
      for (const table of TRACE_JOINED) {
        bump(
          table,
          run(`DELETE FROM ${table} WHERE trace_id IN (SELECT trace_id FROM traces WHERE user_id = ?)`, [userId]),
        );
      }
      for (const table of USER_SCOPED) {
        bump(table, run(`DELETE FROM ${table} WHERE user_id = ?`, [userId]));
      }
      bump('traces', run(`DELETE FROM traces WHERE user_id = ?`, [userId]));
    });
    txn();

    // secure_delete zeroes pages freed from here on, but it cannot reach pages
    // freed before it was set, and a WAL still holds the pre-delete image of
    // every page it touched. VACUUM rewrites the file from the live rows only,
    // which is what makes the grep in the F-007 test a real check rather than
    // a check of the row count. Outside the transaction: SQLite refuses it
    // inside one.
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
      db.exec('VACUUM');
    } catch {
      // A vacuum that cannot run leaves the rows deleted and the pages
      // readable. Best-effort rather than fatal, and countUserTelemetry is
      // what decides whether the erasure is reportable as complete.
    }

    return counts;
  }

  /**
   * MSP-3 (F-007): count what survived deleteUserTelemetry, for the read-back
   * the memory cascade already does. Separate from the delete for the same
   * reason: run() swallows a missing table so an optional one cannot break an
   * erasure, and that leniency is right for deleting and wrong for proving.
   */
  countUserTelemetry(userId: string): number {
    if (!this.isEnabled() || this.db === null) return 0;
    const db = this.db;
    let total = 0;
    for (const sql of [
      `SELECT COUNT(*) AS n FROM traces WHERE user_id = ?`,
      `SELECT COUNT(*) AS n FROM retrievals WHERE user_id = ?`,
      `SELECT COUNT(*) AS n FROM bodies WHERE trace_id IN (SELECT trace_id FROM traces WHERE user_id = ?)`,
    ]) {
      try {
        total += Number((db.prepare(sql).get(userId) as { n: number } | undefined)?.n ?? 0);
      } catch (err) {
        if (err instanceof Error && err.message.includes('no such table')) continue;
        throw err;
      }
    }
    return total;
  }

  /** Final flush + close. Idempotent. */
  close(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.db) {
      try {
        this.flush().catch(() => undefined);
        this.db.close();
      } catch {
        // closing best-effort
      }
      this.db = null;
    }
  }
}

/**
 * Convert a TS payload to a SQLite-binding-friendly row.
 * - Boolean → 0/1
 * - undefined → null (better-sqlite3 expects null for NULL columns)
 * - Tags object → JSON string
 */
/**
 * The named parameters a prepared statement declares, cached per statement.
 *
 * Derived from the statement's own SQL rather than from a hand-kept list, so a
 * column added to an INSERT is covered the moment it is added and cannot drift
 * out of sync with a duplicate list somewhere else.
 */
const PARAM_CACHE = new WeakMap<object, string[]>();
function declaredParams(stmt: { source: string }): string[] {
  const hit = PARAM_CACHE.get(stmt);
  if (hit) return hit;
  const names = [...new Set([...stmt.source.matchAll(/@([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]!))];
  PARAM_CACHE.set(stmt, names);
  return names;
}

function normalizeForSqlite(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v === undefined) {
      out[k] = null;
    } else if (typeof v === 'boolean') {
      out[k] = v ? 1 : 0;
    } else if (k === 'tags' && typeof v === 'object' && v !== null) {
      out[k] = JSON.stringify(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Singleton storage instance management.
// ---------------------------------------------------------------------------

let _storage: TelemetryStorage | null = null;

/**
 * Initialize the singleton storage. Called once at process startup
 * from the public telemetry entry point. Idempotent.
 */
export function initStorage(config: StorageConfig): TelemetryStorage {
  if (_storage) return _storage;
  _storage = new TelemetryStorage(config);
  return _storage;
}

/** Return the singleton storage, or null if uninitialized. */
export function getStorage(): TelemetryStorage | null {
  return _storage;
}

/** Reset the singleton (test-only). */
export function resetStorage(): void {
  if (_storage) {
    _storage.close();
  }
  _storage = null;
}

/** Generate a UUIDv4. Helper for callers that don't want to import crypto. */
export function newUuid(): string {
  return randomUUID();
}
