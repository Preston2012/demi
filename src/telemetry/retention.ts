/**
 * S324 (T-036): the engine applies its own telemetry retention.
 *
 * config.telemetryRetentionDays (TELEMETRY_RETENTION_DAYS, default 7) was read
 * and nothing applied it. The host job meant to prune, the operator's
 * archive-telemetry.sh, read a host file the containerized engine never
 * wrote, so on prod the live store was neither archived nor pruned from June
 * on. Boot now runs this beside the exhaust retention sweep: once at start,
 * then every 24 hours.
 *
 * Every run logs the rows removed per table, zeros included. A count that
 * reads the same whether the prune worked or never ran is not a measurement,
 * and a file size is exactly that (SQLite reuses freed pages).
 */

import { getStorage } from './storage.js';

interface RetentionLog {
  info(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface TelemetryRetentionResult {
  rowsRemoved: Record<string, number>;
  total: number;
  /** PROD-02: retrievals whose query text the sweep blanked. */
  queryTextCleared: number;
}

/**
 * Prune the telemetry store to `retentionDays`. Returns null, and logs
 * nothing, when telemetry is off. A failure is logged and returned as null,
 * never thrown: retention must not stop the engine.
 */
export async function sweepTelemetryRetention(
  retentionDays: number,
  log: RetentionLog,
  now: Date = new Date(),
): Promise<TelemetryRetentionResult | null> {
  const storage = getStorage();
  if (!storage || !storage.isEnabled()) return null;
  let rowsRemoved: Record<string, number> | null;
  try {
    rowsRemoved = storage.pruneOlderThan(retentionDays, now);
  } catch (err) {
    log.error({ err, retentionDays }, 'Telemetry retention sweep failed');
    // PROD-02: a row prune that failed must not leave the words in place too.
    // The text step still runs, is logged under its own name, and the sweep
    // still reports failure.
    try {
      const queryTextCleared = storage.clearQueryText(now) ?? 0;
      log.info({ queryTextCleared }, 'Telemetry query text cleared after a failed row prune');
    } catch (textErr) {
      log.error({ err: textErr }, 'Telemetry query text sweep failed');
    }
    return null;
  }
  if (rowsRemoved === null) return null;
  try {
    const total = Object.values(rowsRemoved).reduce((a, b) => a + b, 0);
    // PROD-02: the query text goes on its own clock, after the rows that
    // carried it are pruned, and is counted apart from the rows removed.
    const queryTextCleared = storage.clearQueryText(now) ?? 0;
    log.info({ retentionDays, rowsRemoved, total, queryTextCleared }, 'Telemetry retention sweep');
    return { rowsRemoved, total, queryTextCleared };
  } catch (err) {
    log.error({ err, retentionDays }, 'Telemetry retention sweep failed');
    return null;
  }
}
