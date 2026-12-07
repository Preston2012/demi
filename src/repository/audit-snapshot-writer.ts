/**
 * S324: the one path that writes an audit snapshot, for both writers.
 *
 * Two writers produce snapshots: the engine's boot timer (src/boot.ts, every
 * AUDIT_SNAPSHOT_INTERVAL_HOURS) and the verify-audit-chain cron
 * (src/cron/verify-audit-chain.ts, hourly from the stone-verify timer). Each
 * used to call createSnapshot and saveSnapshot on every run, so prod's
 * /app/backups held 2,873 full copies of the chain on 2026-10-03, file sizes
 * identical for days because the chain had not moved, and nothing removed one.
 *
 * EVIDENCE IS WRITTEN ON CHANGE. A snapshot is written only when the live
 * chain head differs from the newest snapshot already in the target
 * directory. The head is lastHash together with chainLength: an erasure that
 * removes a tenant's rows below the head leaves lastHash where it was and
 * shortens the chain, and that is a change worth recording. Both formats
 * carry both fields outside the seal, so the comparison needs no store key.
 *
 * The newest file counts only if its signature verifies under one of the keys
 * the target resolver names (the engine's and the cron's share prod's
 * directory). A file that does not parse or verify cannot stop the writer: a
 * snapshot is written, and the result names the file, so a planted or damaged
 * file never silences the record.
 *
 * RETENTION IS ENFORCED BY THE WRITER. After each snapshot it writes, the same
 * call applies src/repository/audit-snapshot-retention.ts to the directory.
 * A run that writes nothing removes nothing, and still names any snapshot file
 * whose name retention cannot classify.
 * An empty chain writes nothing (R29 WB-4: an empty instance never signs an
 * empty payload).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AuditEntry } from '../schema/audit.js';
import { createSnapshot, saveSnapshot, verifySnapshot, type AnyAuditSnapshot } from './audit-log.js';
import type { SnapshotTarget } from './audit-snapshot-targets.js';
import {
  applySnapshotRetention,
  isSnapshotFileName,
  planSnapshotRetention,
  snapshotTimeFromName,
  type SnapshotRetentionPolicy,
  type SnapshotRetentionResult,
} from './audit-snapshot-retention.js';

export type SnapshotWriteReason =
  'empty-chain' | 'unchanged' | 'first-snapshot' | 'chain-moved' | 'newest-unreadable' | 'newest-unverified';

export interface SnapshotWriteResult {
  written: boolean;
  reason: SnapshotWriteReason;
  /** The file written, when one was. */
  path?: string;
  /** The newest snapshot that was in the directory before this call. */
  newest?: string;
  lastHash: string | null;
  chainLength: number;
  /** Present when a snapshot was written: what retention kept, removed and could not classify. */
  retention?: SnapshotRetentionResult;
  /**
   * Snapshot files in the directory whose names carry no time, on every run
   * that reached the directory, written or not. Removal happens only after a
   * write; reporting cannot wait for the chain to move (Codex P2 on #358).
   */
  unclassified: string[];
}

export interface SnapshotWriteOptions {
  /** The store key. With it the entries are sealed; without it the snapshot is chain-only. */
  storeKey?: string | undefined;
  /** Every key a writer of this directory may sign with (erasureSnapshotTargets(...).keys). */
  verifyKeys: readonly string[];
  policy: SnapshotRetentionPolicy;
  now?: Date;
}

/** The newest file in `dir` whose name carries a time, or null. */
function newestSnapshotName(dir: string): string | null {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let best: { name: string; t: number } | null = null;
  for (const name of names) {
    if (!isSnapshotFileName(name)) continue;
    const t = snapshotTimeFromName(name);
    if (t === null) continue;
    if (best === null || t > best.t || (t === best.t && name > best.name)) best = { name, t };
  }
  return best?.name ?? null;
}

export function writeSnapshotIfChanged(
  entries: AuditEntry[],
  target: SnapshotTarget,
  opts: SnapshotWriteOptions,
): SnapshotWriteResult {
  const chainLength = entries.length;
  const lastHash = chainLength > 0 ? entries[chainLength - 1]!.hash : null;
  if (chainLength === 0) return { written: false, reason: 'empty-chain', lastHash, chainLength, unclassified: [] };

  const newest = newestSnapshotName(target.dir);
  let reason: SnapshotWriteReason = 'first-snapshot';
  if (newest !== null) {
    let snapshot: AnyAuditSnapshot | null = null;
    try {
      snapshot = JSON.parse(readFileSync(join(target.dir, newest), 'utf-8')) as AnyAuditSnapshot;
    } catch {
      reason = 'newest-unreadable';
    }
    if (snapshot !== null) {
      const keys = [...new Set([target.key, ...opts.verifyKeys])].filter(Boolean);
      if (!keys.some((k) => verifySnapshot(snapshot, k))) {
        reason = 'newest-unverified';
      } else if (snapshot.lastHash === lastHash && snapshot.chainLength === chainLength) {
        // Nothing is written and nothing is removed, but a file retention
        // cannot classify is still named, so an idle chain does not hide it.
        const { unclassified } = planSnapshotRetention(readdirSync(target.dir), opts.now ?? new Date(), opts.policy);
        return { written: false, reason: 'unchanged', newest, lastHash, chainLength, unclassified };
      } else {
        reason = 'chain-moved';
      }
    }
  }

  const now = opts.now ?? new Date();
  const snapshot = createSnapshot(entries, target.key, { storeKey: opts.storeKey, createdAt: now.toISOString() });
  const path = saveSnapshot(snapshot, target.dir);
  const retention = applySnapshotRetention(target.dir, now, opts.policy);
  return {
    written: true,
    reason,
    path,
    ...(newest !== null ? { newest } : {}),
    lastHash,
    chainLength,
    retention,
    unclassified: retention.unclassified,
  };
}

/** The fields both writers log for a write decision, so their lines read the same. */
export function snapshotWriteLogFields(result: SnapshotWriteResult): Record<string, unknown> {
  return {
    written: result.written,
    reason: result.reason,
    lastHash: result.lastHash,
    chainLength: result.chainLength,
    newest: result.newest ?? null,
    ...(result.path ? { path: result.path } : {}),
    ...(result.retention
      ? {
          retentionKept: result.retention.keep.length,
          retentionRemoved: result.retention.removed.length,
        }
      : {}),
    unclassified: result.unclassified,
  };
}
