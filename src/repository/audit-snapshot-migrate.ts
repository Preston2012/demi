/**
 * B6: seal or purge the audit snapshots written in plaintext before B6.
 *
 * Every format 1 snapshot on disk is a plaintext copy of every tenant's audit
 * rows, details included. The engine stopped writing them at B6; this is what
 * deals with the ones already there. scripts/migrate-audit-snapshots.ts is the
 * command line over it, so the test and the operator run the same code.
 *
 * SEAL rewrites a format 1 file as format 2: the same entries, sealed under
 * the store key, signed with the key the original verified under, with the
 * original createdAt and therefore the original filename. PURGE removes format
 * 1 files instead, for an operator who would rather not keep them.
 *
 * RE-SEAL is the store key rotation half (Codex P1 on #354). Given the old
 * store key as well, a sealed format 2 file that opens under the old key is
 * rewritten under the current one, with the same read-back proof. Without it,
 * retiring the old key would leave every sealed snapshot unreadable.
 * docs/security/key-rotation.md runs this before the old key is retired.
 *
 * What it refuses to do, in the order it matters:
 *   - It never re-signs a file it could not verify. Re-signing would turn a
 *     corrupt or tampered file into one that reads as proof. Those are named
 *     and kept as they are.
 *   - It never removes or replaces a source before the sealed replacement has
 *     been read back from disk, verified, opened, and found to hold exactly
 *     the entries the original held.
 *   - It writes nothing unless `apply` is set.
 *   - Format 2 files already under the current key are skipped, so running it
 *     twice changes nothing. A sealed file that opens under neither key is
 *     named and kept as it is.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { join } from 'node:path';

import {
  createSnapshot,
  isLegacySnapshot,
  openSnapshot,
  verifySnapshot,
  type AnyAuditSnapshot,
  type AuditSnapshot,
} from './audit-log.js';
import type { AuditEntry } from '../schema/audit.js';

export interface SnapshotMigrationOptions {
  /** The directory holding the snapshots. */
  srcDir: string;
  /** Write sealed copies here and leave srcDir untouched. Must be empty or absent. */
  outDir?: string;
  /** Replace the files in srcDir. Exclusive with outDir. */
  inPlace?: boolean;
  mode: 'seal' | 'purge';
  /** Every key a writer may have signed with (SNAPSHOT_KEY, AUDIT_SNAPSHOT_KEY). */
  snapshotKeys: readonly string[];
  /** The store key. Required to seal. */
  storeKey?: string | undefined;
  /** The store key before a rotation. Sealed format 2 files under it are re-sealed under storeKey. */
  oldStoreKey?: string | undefined;
  /** False is a dry run: the report says what would happen and nothing is written. */
  apply: boolean;
}

export interface SnapshotMigrationReport {
  examined: number;
  /** Format 2 files, already sealed or chain-only, skipped. */
  alreadyFormat2: string[];
  /** Files that do not verify under any key given, or do not parse. Kept as they are. */
  unverified: string[];
  /** Format 1 files sealed (or, on a dry run, that would be). */
  sealed: string[];
  /** Format 2 files re-sealed from the old store key to the current one (or that would be). */
  resealed: string[];
  /** Format 1 files removed (or, on a dry run, that would be). */
  purged: string[];
  /** Files whose sealed replacement did not read back identical. The source is untouched. */
  failed: Array<{ file: string; reason: string }>;
}

function verifyingKey(snapshot: AnyAuditSnapshot, keys: readonly string[]): string | null {
  for (const key of keys) if (verifySnapshot(snapshot, key)) return key;
  return null;
}

export function migrateAuditSnapshots(opts: SnapshotMigrationOptions): SnapshotMigrationReport {
  if (opts.outDir && opts.inPlace) throw new Error('migrateAuditSnapshots: outDir and inPlace are exclusive');
  if (opts.apply && !opts.outDir && !opts.inPlace) {
    throw new Error('migrateAuditSnapshots: apply needs outDir or inPlace');
  }
  if (opts.mode === 'purge' && opts.outDir) {
    throw new Error('migrateAuditSnapshots: purge removes files, so it runs in place only');
  }
  if (opts.mode === 'seal' && !opts.storeKey) {
    throw new Error('migrateAuditSnapshots: sealing needs the store key');
  }
  if (opts.apply && opts.outDir) {
    if (existsSync(opts.outDir) && readdirSync(opts.outDir).length > 0) {
      throw new Error(`migrateAuditSnapshots: the output directory is not empty: ${opts.outDir}`);
    }
    mkdirSync(opts.outDir, { recursive: true, mode: 0o700 });
  }

  const report: SnapshotMigrationReport = {
    examined: 0,
    alreadyFormat2: [],
    unverified: [],
    sealed: [],
    resealed: [],
    purged: [],
    failed: [],
  };
  const keys = [...new Set(opts.snapshotKeys)].filter(Boolean);

  const names = readdirSync(opts.srcDir)
    .filter((n) => n.startsWith('audit-snapshot-') && n.endsWith('.json'))
    .sort();

  for (const name of names) {
    const src = join(opts.srcDir, name);
    report.examined++;

    let snapshot: AnyAuditSnapshot;
    try {
      snapshot = JSON.parse(readFileSync(src, 'utf-8')) as AnyAuditSnapshot;
    } catch {
      report.unverified.push(name);
      continue;
    }

    const key = verifyingKey(snapshot, keys);
    if (key === null) {
      report.unverified.push(name);
      continue;
    }
    if (!isLegacySnapshot(snapshot)) {
      const outcome = opts.mode === 'seal' && opts.oldStoreKey ? resealCandidate(snapshot, opts) : 'skip';
      if (outcome === 'skip') {
        report.alreadyFormat2.push(name);
      } else if (typeof outcome === 'string') {
        report.failed.push({ file: name, reason: outcome });
      } else if (!opts.apply) {
        report.resealed.push(name);
      } else {
        const written = writeSealed(outcome, snapshot, key, opts.storeKey!, opts.outDir ?? opts.srcDir, name);
        if (written === null) report.resealed.push(name);
        else report.failed.push({ file: name, reason: written });
      }
      continue;
    }

    if (opts.mode === 'purge') {
      if (opts.apply) unlinkSync(src);
      report.purged.push(name);
      continue;
    }

    if (!opts.apply) {
      report.sealed.push(name);
      continue;
    }

    const outcome = writeSealed(snapshot.entries, snapshot, key, opts.storeKey!, opts.outDir ?? opts.srcDir, name);
    if (outcome === null) report.sealed.push(name);
    else report.failed.push({ file: name, reason: outcome });
  }

  return report;
}

/**
 * What a format 2 file needs on a rotation: 'skip' when there is nothing to
 * re-seal (chain-only, or already under the current key), its entries when it
 * opens under the old key, or why it opens under neither.
 */
function resealCandidate(snapshot: AuditSnapshot, opts: SnapshotMigrationOptions): AuditEntry[] | 'skip' | string {
  if (!('sealed' in snapshot.body)) return 'skip';
  try {
    openSnapshot(snapshot, opts.storeKey);
    return 'skip';
  } catch {
    // Not under the current key: try the old one.
  }
  try {
    return openSnapshot(snapshot, opts.oldStoreKey) ?? 'skip';
  } catch {
    return 'sealed, and opens under neither the current nor the old store key';
  }
}

/**
 * Write the sealed replacement beside its target under a temporary name, read
 * it back, and only then move it onto the target name. Returns null on
 * success, or why it stopped; on failure the temporary file is removed and
 * the source is as it was.
 */
function writeSealed(
  entries: AuditEntry[],
  original: AnyAuditSnapshot,
  key: string,
  storeKey: string,
  dir: string,
  name: string,
): string | null {
  const sealed = createSnapshot(entries, key, { storeKey, createdAt: original.createdAt });
  if (sealed.chainLength !== original.chainLength || sealed.lastHash !== original.lastHash) {
    return 'the original chainLength or lastHash does not match its own entries';
  }

  const target = join(dir, name);
  const temp = join(dir, `.${name}.sealing`);
  writeFileSync(temp, JSON.stringify(sealed, null, 2), { encoding: 'utf-8', mode: 0o600 });
  chmodSync(temp, 0o600);

  try {
    const back = JSON.parse(readFileSync(temp, 'utf-8')) as AnyAuditSnapshot;
    if (!verifySnapshot(back, key)) throw new Error('the sealed copy does not verify');
    const opened = openSnapshot(back, storeKey);
    if (JSON.stringify(opened) !== JSON.stringify(entries)) {
      throw new Error('the sealed copy does not open to the original entries');
    }
  } catch (err) {
    unlinkSync(temp);
    return (err as Error).message;
  }

  renameSync(temp, target);
  return null;
}
