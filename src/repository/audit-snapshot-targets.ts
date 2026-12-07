/**
 * B6: where audit snapshots are written and under which key, in one place.
 *
 * Two writers produce snapshots and each resolved its own target:
 *
 *   - the engine timer in src/boot.ts: SNAPSHOT_KEY into BACKUP_PATH
 *   - the hourly cron in src/cron/verify-audit-chain.ts:
 *     AUDIT_SNAPSHOT_KEY ?? SNAPSHOT_KEY into AUDIT_SNAPSHOT_DIR ?? BACKUP_PATH
 *
 * The erasure in src/core/dispatch.ts purged with SNAPSHOT_KEY and
 * BACKUP_PATH only. On a host that set the AUDIT_SNAPSHOT_* pair, which
 * docs/security/AUDIT_CHAIN_VERIFICATION.md tells the operator to do, every
 * cron snapshot was either never looked at or reported unverified, and a
 * deleted tenant's audit trail stayed in all of them.
 *
 * So the writers take their target from here, and the erasure takes the
 * union of the same two functions. A third writer adds a function here and to
 * the union, which is the point: the erasure cannot be left behind by a
 * writer it does not know about.
 */

export interface SnapshotTarget {
  dir: string;
  key: string;
}

interface SnapshotConfig {
  snapshotKey?: string | undefined;
  backupPath: string;
}

type Env = Record<string, string | undefined>;

/** The engine timer's target, or null when it is not armed. */
export function engineSnapshotTarget(config: SnapshotConfig): SnapshotTarget | null {
  return config.snapshotKey ? { dir: config.backupPath, key: config.snapshotKey } : null;
}

/** The verify-audit-chain cron's target, or null when it writes no snapshot. */
export function cronSnapshotTarget(config: SnapshotConfig, env: Env = process.env): SnapshotTarget | null {
  const key = env.AUDIT_SNAPSHOT_KEY ?? config.snapshotKey;
  const dir = env.AUDIT_SNAPSHOT_DIR ?? config.backupPath;
  return key ? { dir, key } : null;
}

/**
 * Every directory a writer may have put a snapshot in, and every key it may
 * have signed one with. The engine's directory comes first, so the purge
 * report names files there bare, as it always has.
 */
export function erasureSnapshotTargets(
  config: SnapshotConfig,
  env: Env = process.env,
): { dirs: string[]; keys: string[] } {
  const targets = [engineSnapshotTarget(config), cronSnapshotTarget(config, env)].filter(
    (t): t is SnapshotTarget => t !== null,
  );
  return {
    dirs: [...new Set([config.backupPath, ...targets.map((t) => t.dir)])],
    keys: [...new Set(targets.map((t) => t.key))],
  };
}
