/**
 * W4.6 backup surface interface contracts.
 *
 * Spec: docs/internal/WEDGE_4_6_CLIENT_SURFACE_DESIGN.md section 5.1.
 *
 * A {@link BackupProvider} produces and consumes encrypted backup bundles of
 * all engine state. Bundles are opaque without the recovery passphrase, so a
 * bundle is safe to write anywhere (S3, R2, Backblaze, iCloud, USB stick).
 * The default {@link LocalBackupProvider} writes to a local path; the operator
 * transports it off-host with their own tooling (rclone, rsync). The engine
 * therefore never holds backup-destination credentials.
 */

import type { DeletionHead } from '../deletion-head.js';

/** Where a backup is written. v1 implements 'local'; others are operator-side. */
export type BackupDestination = 'local' | 's3' | 'r2' | 'backblaze' | 'icloud' | 'custom';

export interface BackupProvider {
  /** Stable identifier for the provider implementation, e.g. 'local'. */
  readonly providerName: string;

  /**
   * Produce an encrypted backup bundle of all engine state. The bundle is
   * opaque without the recovery passphrase, so it is safe to write anywhere
   * (S3, R2, Backblaze, iCloud, USB stick).
   */
  createBackup(opts: BackupOpts): Promise<BackupResult>;

  /** Restore from a bundle. Requires the recovery passphrase. */
  restoreBackup(bundle: BackupBundleRef, opts: RestoreOpts): Promise<RestoreResult>;

  /**
   * List existing backups at the destination, with metadata, without
   * decrypting them.
   */
  listBackups(): Promise<BackupListing[]>;
}

export interface BackupOpts {
  /** Destination class. v1 LocalBackupProvider only honors 'local'. */
  destination: BackupDestination;
  /** Provider-specific destination configuration (bucket, path, etc). */
  destinationConfig: Record<string, unknown>;
  /** Include the hash-chained audit DB in the bundle. */
  includeAuditLog: boolean;
  /** Include the telemetry DB in the bundle. */
  includeTelemetry: boolean;
}

export interface BackupResult {
  /** Opaque reference to the written bundle (a path for LocalBackupProvider). */
  bundleRef: string;
  /** Total size of the encrypted bundle on disk. */
  sizeBytes: number;
  /** ISO-8601 timestamp the bundle was created. */
  createdAt: string;
  /** SHA-256 of the encrypted bundle file, as lowercase hex. */
  fingerprint: string;
  /**
   * T-670: the deletion head recorded in this bundle, or null when the data
   * directory held no deletion salt. Keep the newest one offsite and supply it
   * to a later restore as `newestKnownDeletionHead`.
   */
  deletionHead?: DeletionHead | null;
}

/** Reference to an existing bundle. For LocalBackupProvider this is a path. */
export type BackupBundleRef = string;

export interface RestoreOpts {
  /** Where to restore engine state to. Defaults to the provider's dataDir. */
  targetDataDir?: string;
  /** Overwrite a non-empty target without first moving it aside. */
  force?: boolean;
  /**
   * F-010: bring back secrets that were deleted AFTER this bundle was written.
   *
   * A restore replaces the data directory wholesale, so a bundle taken before
   * a deletion resurrects the deleted secret. By default the restore skips
   * them: the live tombstone ledger is carried forward into the restored
   * directory, so a deletion that happened after the bundle stays a deletion.
   * Undoing an erasure is not something a recovery should do by accident.
   *
   * Set this when the operator means to recover the pre-deletion state. It is
   * a decision they are entitled to make; it is not one to make for them, and
   * either way the refs are named in the result.
   */
  restoreDeletedSecrets?: boolean;
  /**
   * S291 / F-007: restore a tenant whose account was erased after this bundle
   * was written, instead of re-applying the erasure.
   *
   * The same decision as `restoreDeletedSecrets` and the same default. A
   * restore carries the erasure forward, so the tenant who asked to be
   * forgotten stays forgotten; set this when the operator means to recover the
   * pre-erasure state and knows that is what they are doing.
   *
   * It is also the only way past a refusal. A bundle written before an erasure
   * that retention has already pruned cannot be re-applied entry by entry,
   * because the entry is gone, so the restore refuses rather than resurrecting
   * the tenant silently. This is the operator saying they accept that.
   */
  restoreErasedTenants?: boolean;
  /**
   * T-652: restore a bundle that carries memory deletion state into a target
   * that cannot vouch for the source's later deletions: one with no
   * memory-delete.salt (a fresh host) or with another host's salt.
   *
   * Without it such a restore refuses, because the memories the source's
   * owners deleted after the bundle was written would come back. The usual
   * answer is to put the source's current memory-delete.salt and
   * memory-delete.ledger in the target first. This is for when they are gone,
   * as when the source host is lost: the bundle's own deletion state is kept,
   * a warning is logged, and `memoryDeletionStateUnverified` is set.
   *
   * T-670: it is also the way past a stale or inconsistent ledger. A target
   * (or bundle) that shares the bundle's salt is refused when the deletions it
   * holds are behind the newest known deletion head (see
   * `newestKnownDeletionHead`), or when its ledger contradicts the head
   * recorded beside it (truncated, reordered or edited). With this option the
   * restore goes ahead, lays down the merged ledger it has, logs a warning and
   * sets `memoryDeletionStateUnverified`: memories deleted since may come back.
   *
   * T-667: it is also the only way to restore a bundle that carries no
   * deletion salt (written before T-652, or from a directory no repository
   * opened) onto a target that holds no deletion state. That restore refuses
   * with SaltlessRestoreError, because nothing can establish what the source
   * deleted after the bundle. The usual answer is the same: put the source's
   * current memory-delete.salt, memory-delete.ledger and memory-delete.head
   * in the target first. With this option nothing is checked, a warning is
   * logged, and the result reads `memoryDeletionStateUnverified: true` with
   * `memoryDeletionStateUnverifiedBecause: 'override'`.
   */
  restoreWithoutDeletionState?: boolean;
  /**
   * T-670: the newest deletion head the operator knows for the source's
   * lineage, normally the offsite copy (the head a backup returned, or the
   * output of currentDeletionHead on the source, read back and parsed).
   *
   * A same-salt target proves only a lineage, not that its ledger is current.
   * When this head records more deletions than the ledger the restore would
   * lay down (or a different history), the restore refuses. Every known head
   * binds: this one and the newest head the provider kept beside its bundles
   * are each compared, so supplying a head only adds evidence and never clears
   * a refusal. The ways forward are to bring the target's ledger and head up to
   * the source's, or `restoreWithoutDeletionState`. A head of another lineage
   * is an error.
   */
  newestKnownDeletionHead?: DeletionHead;
  /**
   * A5: stores to open and check in the staged tree before the swap, as paths
   * relative to the data directory (for example 'demiurge.db'). GCM proves the
   * bundle is the one that was written, not that the databases inside it open.
   */
  verifyStores?: string[];
  /** A5: the 64-hex key the named stores open under; omit for plaintext stores. */
  storeKey?: string;
}

export interface RestoreResult {
  /** Directory the bundle was restored into. */
  restoredTo: string;
  /**
   * F-010: refs the live vault had deleted after this bundle was written.
   *
   * By default these deletions were carried forward, so the secrets did NOT
   * come back. With `restoreDeletedSecrets` they did. `deletedSecretsRestored`
   * says which of the two happened, so a caller never has to infer it.
   */
  deletionsAfterBundle?: string[];
  /** F-010: true when `restoreDeletedSecrets` brought the refs above back. */
  deletedSecretsRestored?: boolean;
  /**
   * S291 / F-007: how many tenants the live ledger had erased after this
   * bundle was written.
   *
   * A count rather than a list. The entries are salted hashes precisely so the
   * engine never holds a readable list of who asked to be forgotten, and
   * handing that list back out through a result object would rebuild it.
   */
  tenantsErasedAfterBundle?: number;
  /** S291: true when `restoreErasedTenants` brought those tenants back. */
  erasedTenantsRestored?: boolean;
  /**
   * T-652: how many memories their owners deleted after this bundle was
   * written.
   *
   * A count only, like `tenantsErasedAfterBundle`. The live deletion ledger is
   * merged into the restored directory when its salt is the bundle's, and the
   * next open purges those memories before anything is served.
   */
  memoriesDeletedAfterBundle?: number;
  /**
   * T-652: true when `restoreWithoutDeletionState` let a restore through whose
   * target could not establish the source's deletions after the bundle.
   *
   * T-667: also true whenever the bundle carries no deletion salt, because
   * nothing then ties the bundle to the deletion state laid down. Absent only
   * when the bundle's lineage was proven by its salt and the ledger laid down
   * passed every check. A restore that checked nothing never reads as verified.
   */
  memoryDeletionStateUnverified?: boolean;
  /**
   * T-667: why `memoryDeletionStateUnverified` is true.
   *
   * 'override': `restoreWithoutDeletionState` is what let the restore through;
   * memories deleted on the source since the bundle may have come back.
   * 'saltless-bundle': the bundle carries no deletion salt and the target's
   * own deletion state was kept and laid down. The target's deletions hold; a
   * deletion made only on some other store the bundle came from is not known.
   */
  memoryDeletionStateUnverifiedBecause?: 'override' | 'saltless-bundle';
  /**
   * T-670: true when the restored deletion state was compared against a newest
   * known deletion head (supplied or kept by the provider). False means no
   * head was known to compare against, so currency rested on the salt alone.
   */
  deletionHeadChecked?: boolean;
  /** T-670: the deletion head of the state the restore laid down, for the operator to keep offsite. */
  deletionHead?: DeletionHead;
  /**
   * A5: true only when verifyStores named at least one store and every one
   * opened and passed integrity_check before the swap; false when none was
   * named. A wrong passphrase still throws before this.
   */
  verified: boolean;
  /** A5: the stores that were opened and checked, in the order given; empty when none. */
  verifiedStores: string[];
  /** If existing data was moved aside rather than overwritten, where it went. */
  previousDataMovedTo?: string;
}

export interface BackupListing {
  /** Opaque reference (a path for LocalBackupProvider). */
  bundleRef: string;
  /** Encrypted bundle size on disk. */
  sizeBytes: number;
  /** ISO-8601 creation time (parsed from the bundle filename when possible). */
  createdAt: string;
  /** SHA-256 of the encrypted bundle file, as lowercase hex. */
  fingerprint: string;
}
