/**
 * Wedge 1.5 Phase 4: STONE audit-chain integrity cron entry point.
 *
 * Loads the configured DB, walks the audit log via verifyChain(), and:
 *   - exits 0 on clean chain. When AUDIT_SNAPSHOT_KEY or SNAPSHOT_KEY is set
 *     it also writes an HMAC-signed snapshot, sealed under the store key, but
 *     only when the chain head moved since the newest snapshot in the
 *     directory, then applies the retention policy there (S324,
 *     src/repository/audit-snapshot-writer.ts)
 *   - exits 2 on integrity failure, after firing an audit_chain_failure
 *     webhook with the live verifyChain() result fields
 *   - exits 3 on unhandled crash inside main()
 *   - exits 4 when the chain is clean and the snapshot step ran, written or
 *     not, but found snapshot files whose names retention cannot classify.
 *     They are named in the log and kept; somebody has to look at them.
 *
 * Engine isolation: this module imports DOWN into src/repository,
 * src/security, src/config, it is never imported by the engine.
 * The Phase 3 invariant grep verifies this before commit.
 *
 * Designed to run from systemd (scripts/stone-verify-cron.{service,timer}),
 * or any periodic invoker, via the bash wrapper at
 * scripts/stone-verify-cron.sh.
 */

import { loadConfig, createLogger } from '../config.js';
import { SqliteMemoryRepository } from '../repository/sqlite/index.js';
import { verifyEpochAwareChain } from '../repository/audit-log.js';
import { cronSnapshotTarget, erasureSnapshotTargets } from '../repository/audit-snapshot-targets.js';
import { DEFAULT_SNAPSHOT_RETENTION, type SnapshotRetentionPolicy } from '../repository/audit-snapshot-retention.js';
import { snapshotWriteLogFields, writeSnapshotIfChanged } from '../repository/audit-snapshot-writer.js';
import { fireWebhook } from '../security/alert-webhook.js';

const log = createLogger('cron/verify-audit-chain');

export interface VerifyCronResult {
  exitCode: number;
  entriesChecked: number;
  valid: boolean;
  firstInvalidEntry: string | null;
  error: string | null;
  /** The snapshot written by this run. Absent when the chain had not moved. */
  snapshotPath?: string;
  /** S324: whether the snapshot step wrote a file. Absent when no snapshot key is set. */
  snapshotWritten?: boolean;
  /** S324: snapshot files retention could not classify, named and kept. */
  unclassifiedSnapshots?: string[];
  /**
   * F-013: how many of the verified rows carry a pre-v2 hash, which binds
   * neither the audit row id nor the tenant. "Chain verified clean" is a
   * weaker sentence for those rows than for the rest, and an operator reading
   * this result is entitled to the number rather than the impression.
   */
  legacySchemeEntries?: number;
}

/**
 * Pure-result variant: returns the structured result without calling
 * process.exit. Tests use this entry point; the CLI / cron uses main().
 */
export async function runVerifyAuditChain(
  repo: Pick<SqliteMemoryRepository, 'getAllAuditEntries' | 'getAuditTombstoneHashes'> &
    Partial<Pick<SqliteMemoryRepository, 'getHashSchemeCutoverRowid'>>,
  options: {
    snapshotKey?: string | undefined;
    snapshotDir?: string;
    storeKey?: string | undefined;
    /** Every key a writer of the directory signs with. Defaults to snapshotKey alone. */
    verifyKeys?: readonly string[];
    retention?: SnapshotRetentionPolicy;
    now?: Date;
  } = {},
): Promise<VerifyCronResult> {
  const entries = await repo.getAllAuditEntries();

  // R29 WB-3: epoch-aware verification. Pre-epoch rows are checked as one
  // global chain, post-epoch rows per user; with no epoch marker this reduces
  // to the S2 per-user check. Dangling references from intentional deletions
  // are tolerated only when covered by the tombstone manifest.
  const tombstonedHashes = repo.getAuditTombstoneHashes ? await repo.getAuditTombstoneHashes() : new Set<string>();

  // F-013: a row written after the cutover must bind the audit row id and the
  // tenant. Left undefined on a store that cannot answer, because a check with
  // nothing to place a row against would refuse rows it cannot rule on.
  const cutover = repo.getHashSchemeCutoverRowid ? await repo.getHashSchemeCutoverRowid() : null;
  const result = verifyEpochAwareChain(entries, {
    tombstonedHashes,
    ...(cutover === null ? {} : { hashSchemeCutoverRowid: cutover }),
  });

  if (!result.valid) {
    const scope = result.scope ?? 'unknown';
    // Preserve the existing webhook contract: user_id carries the bare user
    // id for a per-user failure; for the global/epoch segments it carries the
    // segment name ('legacy-global', 'epoch').
    const webhookUserId = scope.startsWith('user=') ? scope.slice('user='.length) : scope;
    log.error({ scope, result }, 'AUDIT CHAIN INTEGRITY FAILURE');
    await fireWebhook('audit_chain_failure', {
      severity: 'critical',
      user_id: webhookUserId,
      entries_checked: result.entriesChecked,
      first_invalid_entry: result.firstInvalidEntry,
      reason: result.error,
    });
    return {
      exitCode: 2,
      entriesChecked: result.entriesChecked,
      valid: false,
      firstInvalidEntry: result.firstInvalidEntry,
      error: `${scope}: ${result.error}`,
    };
  }

  let snapshotPath: string | undefined;
  let snapshotWritten: boolean | undefined;
  let unclassifiedSnapshots: string[] = [];
  if (options.snapshotKey) {
    // B6: sealed under the store key when one is supplied, chain-only when
    // not. Never the plaintext entries. S324: written only when the chain
    // moved, with retention applied by the same call.
    const backupDir = options.snapshotDir ?? './data/audit-snapshots';
    const written = writeSnapshotIfChanged(
      entries,
      { dir: backupDir, key: options.snapshotKey },
      {
        storeKey: options.storeKey,
        verifyKeys: options.verifyKeys ?? [options.snapshotKey],
        policy: options.retention ?? DEFAULT_SNAPSHOT_RETENTION,
        ...(options.now ? { now: options.now } : {}),
      },
    );
    snapshotPath = written.path;
    snapshotWritten = written.written;
    unclassifiedSnapshots = written.unclassified;
    log.info(
      { backupDir, ...snapshotWriteLogFields(written) },
      written.written ? 'audit snapshot written' : 'audit snapshot not written',
    );
    if (unclassifiedSnapshots.length > 0) {
      log.error(
        { backupDir, unclassified: unclassifiedSnapshots },
        'audit snapshot retention kept files whose names it cannot classify',
      );
    }
  }

  const legacySchemeEntries = result.legacySchemeEntries ?? 0;
  log.info({ entries: entries.length, legacySchemeEntries }, 'audit chain verified clean (epoch-aware)');
  return {
    exitCode: unclassifiedSnapshots.length > 0 ? 4 : 0,
    entriesChecked: result.entriesChecked,
    valid: true,
    firstInvalidEntry: null,
    error: null,
    snapshotPath,
    ...(snapshotWritten !== undefined ? { snapshotWritten } : {}),
    ...(unclassifiedSnapshots.length > 0 ? { unclassifiedSnapshots } : {}),
    legacySchemeEntries,
  };
}

export async function main(): Promise<number> {
  const config = loadConfig();
  const repo = new SqliteMemoryRepository(config);
  await repo.initialize();

  try {
    // B6: the target comes from the same resolver the erasure reads, so a
    // snapshot this writes is one the erasure can find.
    const target = cronSnapshotTarget(config);
    const result = await runVerifyAuditChain(
      repo,
      target
        ? {
            snapshotKey: target.key,
            snapshotDir: target.dir,
            storeKey: config.dbEncryptionKey,
            verifyKeys: erasureSnapshotTargets(config).keys,
            retention: config.auditSnapshotRetention,
          }
        : {},
    );
    return result.exitCode;
  } finally {
    await repo.close();
  }
}

// Run as script when invoked directly (dist/cron/verify-audit-chain.js).
// The systemd unit / bash wrapper executes this path.
const isDirectInvocation =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('verify-audit-chain.js') || process.argv[1].endsWith('verify-audit-chain.ts'));

if (isDirectInvocation) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      log.fatal({ err: err instanceof Error ? err.message : String(err) }, 'verify-audit-chain crashed');
      process.exit(3);
    });
}
