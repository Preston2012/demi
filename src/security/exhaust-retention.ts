/**
 * S291 / F-007: a retention sweep over the exhaust files the engine writes
 * beside its backups.
 *
 * `docs/erasure-reach.md` ruled on the shape of this before the code existed:
 * these are bench artifacts, a scrubber over them would be a scrubber over
 * files the engine does not own the lifecycle of, and the honest fix is a
 * retention policy on the directory rather than a delete path that pretends to
 * know where the operator piped stdout. This is that policy, executable.
 *
 * It removes by AGE and never by tenant, which is the whole distinction. These
 * files carry no `user_id` and never did, so a per-tenant erasure cannot reach
 * them and this does not pretend to. What it does is stop them accumulating
 * forever, and S291 took the other half: the content itself now needs
 * DEMIURGE_BENCH_CONTENT_CAPTURE, so what a swept file held was a hash and a
 * score rather than somebody's question.
 *
 * Reporting copies purgeSnapshotsForUser: what was removed, what was
 * deliberately left, and how many were examined. A boolean would not let a
 * caller tell a sweep that found nothing from one that could not read the
 * directory.
 */

import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Files this sweep owns. Every one is append-only, sits in the configured backup path, and is
 * written by the engine rather than by the operator's tooling.
 *
 * The abstention gate log is NOT here and cannot be: it goes to stdout, so
 * where it comes to rest is whatever the bench runner or the unit file
 * redirected it to. That one is rotation in the deployment, which
 * `systemd/demiurge.logrotate` now carries.
 */
const EXHAUST_PATTERNS: readonly RegExp[] = [
  /^thompson-shadow\.jsonl(\.bak)?$/,
  /^adjudication-telemetry\.\d{4}-\d{2}-\d{2}\.jsonl$/,
];

export interface ExhaustSweepResult {
  /** Files removed for being older than the horizon. */
  removed: string[];
  /** Files left in place because they are still inside it. */
  kept: string[];
  /** Files examined, which is exhaust files and not everything in the dir. */
  examined: number;
}

export function isExhaustArtifact(name: string): boolean {
  return EXHAUST_PATTERNS.some((re) => re.test(name));
}

/**
 * Remove exhaust artifacts last modified before the retention horizon.
 *
 * Age is read from mtime rather than from the date in the filename: the
 * thompson log carries no date at all, and a file the engine is still
 * appending to is not old however old its name looks.
 */
export function pruneExhaustArtifacts(dir: string, retentionDays: number, now = new Date()): ExhaustSweepResult {
  const result: ExhaustSweepResult = { removed: [], kept: [], examined: 0 };
  if (!existsSync(dir)) return result;

  const cutoff = now.getTime() - retentionDays * 86_400_000;

  for (const name of readdirSync(dir)) {
    if (!isExhaustArtifact(name)) continue;
    const path = join(dir, name);

    let mtimeMs: number;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) continue;
      mtimeMs = stat.mtimeMs;
    } catch {
      // Vanished between the listing and the stat, which is what a concurrent
      // sweep or a rotation looks like. Nothing to remove and nothing to say.
      continue;
    }

    result.examined++;
    if (mtimeMs >= cutoff) {
      result.kept.push(name);
      continue;
    }

    try {
      unlinkSync(path);
      result.removed.push(name);
    } catch {
      // A file that cannot be removed is reported as kept rather than as
      // removed. Claiming a deletion that did not happen is the failure mode
      // this whole packet exists to close.
      result.kept.push(name);
    }
  }

  return result;
}
