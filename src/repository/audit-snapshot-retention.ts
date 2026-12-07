/**
 * S324: how many audit snapshots a directory keeps, decided in one place.
 *
 * Prod's /app/backups held 2,873 snapshots on 2026-10-03 and nothing removed
 * one. The writer (src/repository/audit-snapshot-writer.ts) runs this after
 * every snapshot it writes, and scripts/migrate-audit-snapshots.ts --mode
 * retain runs the same functions over an existing directory, so the
 * operator's one-off and the writer cannot disagree about what is kept.
 *
 * THE POLICY. The newest snapshot per UTC hour for the 48 most recent hours,
 * per UTC day for 30 days, per ISO week (Monday to Sunday, UTC) for 26 weeks,
 * and per UTC month for 12 months. Each window counts the bucket "now" falls
 * in as the first. A file kept by any tier is kept, and the newest file in the
 * directory is always kept. AUDIT_SNAPSHOT_RETENTION overrides the four counts
 * (parseSnapshotRetention below).
 *
 * CLASSIFICATION IS BY NAME. saveSnapshot names a file
 * audit-snapshot-YYYY-MM-DDTHH-mm-ss-sssZ.json from its createdAt, and the
 * sealing migration keeps that name, so the name carries the time without
 * opening a file that may be megabytes of ciphertext. Format 1 and format 2
 * files are classified the same way. A file with the prefix whose name does
 * not parse is UNCLASSIFIED: it is named, it is never removed, and the cron
 * exits non-zero so somebody looks at it.
 *
 * The directory comes from the writer's target, which comes from
 * src/repository/audit-snapshot-targets.ts, the same resolver the erasure
 * reads. Retention adds no directory of its own.
 */

import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export interface SnapshotRetentionPolicy {
  hourly: number;
  daily: number;
  weekly: number;
  monthly: number;
}

export const DEFAULT_SNAPSHOT_RETENTION: Readonly<SnapshotRetentionPolicy> = Object.freeze({
  hourly: 48,
  daily: 30,
  weekly: 26,
  monthly: 12,
});

const TIERS = ['hourly', 'daily', 'weekly', 'monthly'] as const;
type Tier = (typeof TIERS)[number];

const SHAPE = 'hourly=N,daily=N,weekly=N,monthly=N (each a whole number, all four, in any order)';

/**
 * Parse AUDIT_SNAPSHOT_RETENTION. Unset or empty means the defaults. Anything
 * else must name all four tiers exactly once, as non-negative whole numbers,
 * with no spaces and nothing else; otherwise this throws and the caller does
 * not start. A retention setting that half-parsed would delete on a policy
 * nobody wrote.
 */
export function parseSnapshotRetention(raw: string | undefined): SnapshotRetentionPolicy {
  if (raw === undefined || raw === '') return { ...DEFAULT_SNAPSHOT_RETENTION };
  const seen = new Map<Tier, number>();
  for (const part of raw.split(',')) {
    const m = /^(hourly|daily|weekly|monthly)=(0|[1-9][0-9]{0,4})$/.exec(part);
    if (!m) {
      throw new Error(`AUDIT_SNAPSHOT_RETENTION: cannot read "${part}". Expected ${SHAPE}.`);
    }
    const tier = m[1] as Tier;
    if (seen.has(tier)) {
      throw new Error(`AUDIT_SNAPSHOT_RETENTION: ${tier} is given twice. Expected ${SHAPE}.`);
    }
    seen.set(tier, Number(m[2]));
  }
  const missing = TIERS.filter((t) => !seen.has(t));
  if (missing.length > 0) {
    throw new Error(`AUDIT_SNAPSHOT_RETENTION: ${missing.join(', ')} missing. Expected ${SHAPE}.`);
  }
  return {
    hourly: seen.get('hourly')!,
    daily: seen.get('daily')!,
    weekly: seen.get('weekly')!,
    monthly: seen.get('monthly')!,
  };
}

const NAME = /^audit-snapshot-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.json$/;

/** Whether a directory entry is a snapshot file at all (classifiable or not). */
export function isSnapshotFileName(name: string): boolean {
  return name.startsWith('audit-snapshot-') && name.endsWith('.json');
}

/**
 * The UTC time a snapshot's name carries, or null when the name does not
 * parse to a real instant. Round-tripped, so month 13 or hour 25 is null
 * rather than silently rolled into the next unit.
 */
export function snapshotTimeFromName(name: string): number | null {
  const m = NAME.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s, ms] = m.slice(1).map(Number) as [number, number, number, number, number, number, number];
  const t = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const back = new Date(t);
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d ||
    back.getUTCHours() !== h ||
    back.getUTCMinutes() !== mi ||
    back.getUTCSeconds() !== s
  ) {
    return null;
  }
  return t;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** A consecutive integer per bucket, so "the N most recent buckets" is a subtraction. */
function bucket(tier: Tier, t: number): number {
  switch (tier) {
    case 'hourly':
      return Math.floor(t / HOUR_MS);
    case 'daily':
      return Math.floor(t / DAY_MS);
    case 'weekly': {
      // ISO weeks run Monday to Sunday. Day 0 (1970-01-01) was a Thursday, so
      // shifting by three days puts every Monday on a multiple of seven.
      return Math.floor((Math.floor(t / DAY_MS) + 3) / 7);
    }
    case 'monthly': {
      const d = new Date(t);
      return d.getUTCFullYear() * 12 + d.getUTCMonth();
    }
  }
}

export interface SnapshotRetentionPlan {
  /** Snapshot files kept, sorted by name. */
  keep: string[];
  /** Snapshot files no tier keeps, sorted by name. */
  remove: string[];
  /** Files with the snapshot prefix whose name carries no time. Never removed. */
  unclassified: string[];
}

/**
 * Decide, without touching the disk, which of `names` a directory keeps under
 * `policy` at `now`. Names that are not snapshot files are ignored.
 */
export function planSnapshotRetention(
  names: readonly string[],
  now: Date,
  policy: SnapshotRetentionPolicy,
): SnapshotRetentionPlan {
  const classified: Array<{ name: string; t: number }> = [];
  const unclassified: string[] = [];
  for (const name of names) {
    if (!isSnapshotFileName(name)) continue;
    const t = snapshotTimeFromName(name);
    if (t === null) unclassified.push(name);
    else classified.push({ name, t });
  }

  // Newest first, so the first file seen in a bucket is that bucket's newest.
  classified.sort((a, b) => b.t - a.t || (a.name < b.name ? 1 : -1));
  const keep = new Set<string>();
  if (classified.length > 0) keep.add(classified[0]!.name);

  const nowMs = now.getTime();
  for (const tier of TIERS) {
    const n = policy[tier];
    if (n <= 0) continue;
    const current = bucket(tier, nowMs);
    const taken = new Set<number>();
    for (const { name, t } of classified) {
      const b = bucket(tier, t);
      if (current - b >= n) continue;
      if (taken.has(b)) continue;
      taken.add(b);
      keep.add(name);
    }
  }

  return {
    keep: classified
      .filter((c) => keep.has(c.name))
      .map((c) => c.name)
      .sort(),
    remove: classified
      .filter((c) => !keep.has(c.name))
      .map((c) => c.name)
      .sort(),
    unclassified: unclassified.sort(),
  };
}

export interface SnapshotRetentionResult extends SnapshotRetentionPlan {
  /** Files this run unlinked. A file the other writer removed first is not listed. */
  removed: string[];
}

/**
 * Apply the plan to a directory. Two writers share prod's directory, so a
 * file already gone when this reaches it is not an error.
 */
export function applySnapshotRetention(
  dir: string,
  now: Date,
  policy: SnapshotRetentionPolicy,
): SnapshotRetentionResult {
  const plan = planSnapshotRetention(readdirSync(dir), now, policy);
  const removed: string[] = [];
  for (const name of plan.remove) {
    try {
      unlinkSync(join(dir, name));
      removed.push(name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return { ...plan, removed };
}
