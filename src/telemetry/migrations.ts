/**
 * Wedge 1.5 Phase 1: telemetry.db schema migrations.
 *
 * Separate SQLite file from the main memory DB. Append-heavy workload,
 * so a separate file means zero contention with memory reads.
 *
 * Migrations are linear, no rollback. Each run is idempotent (CREATE TABLE
 * IF NOT EXISTS, ALTER TABLE inside pragma checks). Safe to run on every
 * boot of the telemetry storage layer.
 */

import type Database from 'better-sqlite3-multiple-ciphers';

/**
 * Run all telemetry schema migrations on the given database handle.
 *
 * Phase 1 v1: creates the 12 tables that Phase 2 will populate.
 *   - traces, spans (request/operation trees)
 *   - decisions (branching choices)
 *   - conflicts, refusals (Adjudicator-precursor surfaces)
 *   - llm_calls, cache_events (cost + perf)
 *   - auth_events, rate_limit_events (security)
 *   - errors (unhandled + caught-notable)
 *   - deprecation_events (env reads, flag toggles, migration runs)
 *   - bodies (sampled request/response capture)
 */
export function runTelemetryMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS traces (
      trace_id TEXT PRIMARY KEY,
      entry TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      duration_ms INTEGER,
      status TEXT,
      user_id TEXT,
      conversation_id TEXT,
      request_size_bytes INTEGER,
      response_size_bytes INTEGER,
      error_type TEXT,
      tags TEXT
    );

    CREATE TABLE IF NOT EXISTS spans (
      span_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      parent_span_id TEXT,
      name TEXT NOT NULL,
      started_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      tags TEXT
    );

    CREATE TABLE IF NOT EXISTS decisions (
      decision_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      span_id TEXT,
      decision_type TEXT NOT NULL,
      branch_taken TEXT NOT NULL,
      inputs_json TEXT,
      confidence REAL,
      outcome TEXT,
      duration_ms INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conflicts (
      conflict_set_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      member_ids_json TEXT NOT NULL,
      resolution TEXT NOT NULL,
      asof TEXT,
      surfaced INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refusals (
      refusal_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      refusal_type TEXT NOT NULL,
      reason TEXT NOT NULL,
      evidence_json TEXT,
      calibration_score REAL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS llm_calls (
      call_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      span_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      tokens_in INTEGER,
      tokens_out INTEGER,
      cost_usd REAL,
      latency_ms INTEGER,
      cache_hit INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cache_events (
      event_id TEXT PRIMARY KEY,
      trace_id TEXT,
      cache_name TEXT NOT NULL,
      event TEXT NOT NULL,
      key_excerpt TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_events (
      auth_id TEXT PRIMARY KEY,
      trace_id TEXT,
      event TEXT NOT NULL,
      user_id TEXT,
      endpoint TEXT,
      reason TEXT,
      ip_excerpt TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rate_limit_events (
      rl_id TEXT PRIMARY KEY,
      trace_id TEXT,
      user_id TEXT NOT NULL,
      endpoint TEXT,
      action TEXT NOT NULL,
      current_count INTEGER,
      limit_value INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS errors (
      error_id TEXT PRIMARY KEY,
      trace_id TEXT,
      span_id TEXT,
      error_type TEXT NOT NULL,
      message TEXT,
      stack_trace TEXT,
      endpoint TEXT,
      user_id TEXT,
      tags TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deprecation_events (
      dep_id TEXT PRIMARY KEY,
      trace_id TEXT,
      event_type TEXT NOT NULL,
      target TEXT NOT NULL,
      source_file TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bodies (
      body_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      body_json TEXT NOT NULL,
      truncated INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    -- B1a: per-retrieval event for the offline weight tuner.
    CREATE TABLE IF NOT EXISTS retrievals (
      retrieval_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      query TEXT NOT NULL,
      query_sha TEXT NOT NULL,
      query_type TEXT NOT NULL,
      user_id TEXT NOT NULL,
      conversation_id TEXT,
      candidates_json TEXT NOT NULL,
      candidates_total INTEGER NOT NULL,
      weights_json TEXT NOT NULL,
      -- Packet H T0.4: which fusion mode actually ranked these candidates.
      -- weights_json alone described a scoring path that may not have run.
      fusion_mode TEXT,
      duration_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    -- B1a: per-injection event. FK retrieval_id back-links to the
    -- retrieval that produced these candidates.
    CREATE TABLE IF NOT EXISTS injections (
      injection_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      retrieval_id TEXT NOT NULL,
      injected_ids_json TEXT NOT NULL,
      injected_count INTEGER NOT NULL,
      injected_token_estimate INTEGER,
      budget_dropped INTEGER NOT NULL DEFAULT 0,
      -- Packet H T0.5: what the caller asked for, and whether it got less.
      -- budget_dropped counts compiler drops, which is not the same question.
      requested_limit INTEGER,
      truncated INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    -- Indices for time-based queries (CLI + admin REST)
    CREATE INDEX IF NOT EXISTS idx_traces_started ON traces(started_at);
    CREATE INDEX IF NOT EXISTS idx_traces_user ON traces(user_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_spans_trace ON spans(trace_id);
    CREATE INDEX IF NOT EXISTS idx_decisions_type ON decisions(decision_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_decisions_trace ON decisions(trace_id);
    CREATE INDEX IF NOT EXISTS idx_conflicts_trace ON conflicts(trace_id);
    CREATE INDEX IF NOT EXISTS idx_refusals_trace ON refusals(trace_id);
    CREATE INDEX IF NOT EXISTS idx_llm_calls_created ON llm_calls(created_at);
    CREATE INDEX IF NOT EXISTS idx_llm_calls_trace ON llm_calls(trace_id);
    CREATE INDEX IF NOT EXISTS idx_cache_events_name ON cache_events(cache_name, created_at);
    CREATE INDEX IF NOT EXISTS idx_auth_events_event ON auth_events(event, created_at);
    CREATE INDEX IF NOT EXISTS idx_rate_limit_user ON rate_limit_events(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_errors_type ON errors(error_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_deprecations_type ON deprecation_events(event_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_bodies_trace ON bodies(trace_id);
    CREATE INDEX IF NOT EXISTS idx_retrievals_conv ON retrievals(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_retrievals_qtype ON retrievals(query_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_retrievals_qsha ON retrievals(query_sha);
    CREATE INDEX IF NOT EXISTS idx_injections_retrieval ON injections(retrieval_id);
  `);

  addMissingColumns(db);
}

/**
 * Packet H: additive column migration for telemetry DBs that already exist.
 *
 * Every statement above is CREATE ... IF NOT EXISTS, which is idempotent for a
 * fresh file and a no-op for an existing one -- including when the existing
 * table is missing a column the CREATE now declares. The live telemetry DB is
 * 35.9 MB and predates these columns, so without an explicit ALTER the new
 * fields would exist only in tests and every production INSERT would fail on an
 * unknown column. Mirrors the pragma-guarded pattern the memory DB already uses
 * (src/repository/sqlite/migrations.ts).
 *
 * Adding a column here is safe and repeatable; removing one is not supported.
 */
function addMissingColumns(db: Database.Database): void {
  const additions: Array<{ table: string; column: string; ddl: string }> = [
    { table: 'retrievals', column: 'fusion_mode', ddl: 'ALTER TABLE retrievals ADD COLUMN fusion_mode TEXT' },
    {
      table: 'injections',
      column: 'requested_limit',
      ddl: 'ALTER TABLE injections ADD COLUMN requested_limit INTEGER',
    },
    {
      table: 'injections',
      column: 'truncated',
      ddl: 'ALTER TABLE injections ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0',
    },
  ];

  for (const { table, column, ddl } of additions) {
    const columns = db.pragma(`table_info(${table})`) as { name: string }[];
    if (!columns.some((c) => c.name === column)) {
      db.exec(ddl);
    }
  }
}

/**
 * Prune events older than `retentionDays`, and return the rows removed per
 * table. Idempotent; safe to call repeatedly.
 *
 * S324 (T-036): this is the one table list. The engine runs it from boot
 * through TelemetryStorage.pruneOlderThan (src/telemetry/retention.ts), the
 * operator's prune (CLI prune-old, POST /admin/telemetry/prune) runs it the
 * same way, and the CAX21 ops script calls it directly. It used to have no
 * caller, while the operator's prune kept its own list that left out
 * retrievals and injections, the tables holding the user's question and the
 * claim excerpts.
 *
 * Counts are rows, not bytes: SQLite keeps freed pages for reuse, so a file
 * size reads the same after a full prune and after one that deleted nothing
 * (noted in the operator's archive script).
 *
 * Children go first, by their parent's age and by their own, so a child whose
 * parent is already gone still ages out. One transaction: a failure deletes
 * nothing. A table an older store does not have counts as zero.
 */
export function pruneOldEvents(
  db: Database.Database,
  retentionDays: number,
  now: Date = new Date(),
): Record<string, number> {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();

  // A6: the cutoff is bound, never interpolated. Child-first order.
  const steps: Array<[string, string]> = [
    [
      'spans',
      `DELETE FROM spans WHERE started_at < @cutoff OR trace_id IN (SELECT trace_id FROM traces WHERE started_at < @cutoff)`,
    ],
    // B1a: injections reference retrievals.
    [
      'injections',
      `DELETE FROM injections WHERE created_at < @cutoff OR retrieval_id IN (SELECT retrieval_id FROM retrievals WHERE created_at < @cutoff)`,
    ],
    ['retrievals', `DELETE FROM retrievals WHERE created_at < @cutoff`],
    ['decisions', `DELETE FROM decisions WHERE created_at < @cutoff`],
    ['conflicts', `DELETE FROM conflicts WHERE created_at < @cutoff`],
    ['refusals', `DELETE FROM refusals WHERE created_at < @cutoff`],
    ['llm_calls', `DELETE FROM llm_calls WHERE created_at < @cutoff`],
    ['cache_events', `DELETE FROM cache_events WHERE created_at < @cutoff`],
    ['auth_events', `DELETE FROM auth_events WHERE created_at < @cutoff`],
    ['rate_limit_events', `DELETE FROM rate_limit_events WHERE created_at < @cutoff`],
    ['errors', `DELETE FROM errors WHERE created_at < @cutoff`],
    ['deprecation_events', `DELETE FROM deprecation_events WHERE created_at < @cutoff`],
    ['bodies', `DELETE FROM bodies WHERE created_at < @cutoff`],
    ['traces', `DELETE FROM traces WHERE started_at < @cutoff`],
  ];

  const removed: Record<string, number> = {};
  db.transaction(() => {
    for (const [table, sql] of steps) {
      try {
        removed[table] = Number(db.prepare(sql).run({ cutoff }).changes ?? 0);
      } catch (err) {
        if (err instanceof Error && err.message.includes('no such table')) {
          removed[table] = 0;
          continue;
        }
        throw err;
      }
    }
  })();
  return removed;
}

/**
 * PROD-02: how long a retrieval's query text may stay in the store when
 * diagnostics capture wrote it. Fixed, not telemetryRetentionDays: an operator
 * who keeps telemetry for 90 days keeps the rows, not the words.
 */
export const QUERY_TEXT_RETENTION_DAYS = 7;

/**
 * PROD-02: blank retrievals.query on rows that may no longer carry it, and
 * return how many were blanked. With capture armed that is every row older
 * than QUERY_TEXT_RETENTION_DAYS; with capture off it is every row, which is
 * what clears the text the engine wrote before PROD-02 on the first sweep
 * after the upgrade. Only the column is touched: the row, its query_sha and
 * its candidates stay for the weight tuner until the ordinary retention
 * removes them. A store without the table counts as zero.
 */
export function clearQueryText(db: Database.Database, captureArmed: boolean, now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - QUERY_TEXT_RETENTION_DAYS * 86_400_000).toISOString();
  try {
    return Number(
      db
        .prepare(`UPDATE retrievals SET query = '' WHERE query <> '' AND (@armed = 0 OR created_at < @cutoff)`)
        .run({ armed: captureArmed ? 1 : 0, cutoff }).changes ?? 0,
    );
  } catch (err) {
    if (err instanceof Error && err.message.includes('no such table')) return 0;
    throw err;
  }
}
