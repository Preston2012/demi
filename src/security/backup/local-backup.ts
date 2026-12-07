/**
 * W4.6 default backup provider: local encrypted bundles.
 *
 * Spec: docs/internal/WEDGE_4_6_CLIENT_SURFACE_DESIGN.md section 5.2 - 5.4.
 *
 * Writes an encrypted, compressed tarball of the engine data directory to a
 * local path. The operator pushes the bundle off-host with their own tooling
 * (rclone, rsync), so the engine never holds backup-destination credentials.
 *
 * The DBs are already SQLCipher-encrypted at rest, and the vault JSONL is
 * already PQC-wrapped per entry, so the bundle is doubly opaque. We add a
 * passphrase-derived outer layer anyway so that bundle metadata (filenames,
 * file sizes, config snapshot) is also hidden.
 *
 * Crypto + container, mirroring the recovery bundle approach:
 *   tar(dataDir) -> zstd compress -> AES-256-GCM (scrypt-derived key).
 *
 * File layout (streamed; the auth tag is a trailer because GCM finalizes only
 * after the whole payload is processed):
 *   bytes  0..7    magic "DEMIBAK1"  (trailing digit is the format version)
 *   bytes  8..23   scrypt salt       (16 bytes)
 *   bytes 24..35   GCM iv            (12 bytes)
 *   bytes 36..N-17 ciphertext        (AES-256-GCM of tar+zstd stream)
 *   bytes N-16..N  GCM auth tag      (16 bytes, trailer)
 */

import { spawn } from 'node:child_process';
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  closeSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, type ScryptOptions } from 'node:crypto';
import { createZstdCompress, createZstdDecompress } from 'node:zlib';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import Database from 'better-sqlite3-multiple-ciphers';
import { openCipherDb } from '../../db/cipher-open.js';
import { readErasureLedgerState, writeErasureLedgerState, type ErasureLedgerState } from '../erasure-ledger.js';
import {
  checkLedgerAgainstHead,
  compareToNewest,
  computeDeletionHead,
  parseDeletionHead,
  saltFingerprint,
  type DeletionHead,
} from '../deletion-head.js';
import {
  currentDeletionHead,
  readMemoryDeleteState,
  readRecordedDeletionHead,
  refreshDeletionHead,
  writeMemoryDeleteState,
  type MemoryDeleteEntry,
  type MemoryDeleteState,
} from '../memory-tombstone.js';
import { createLogger } from '../../config.js';
import type {
  BackupBundleRef,
  BackupListing,
  BackupOpts,
  BackupProvider,
  BackupResult,
  RestoreOpts,
  RestoreResult,
} from './types.js';

/** Promise wrapper around scrypt that carries the options overload. */
function scryptAsync(passphrase: string, salt: Buffer, keylen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, keylen, options, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

export const BACKUP_MAGIC = Buffer.from('DEMIBAK1', 'utf8');
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = BACKUP_MAGIC.length + SALT_LEN + IV_LEN;
const SCRYPT_PARAMS = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;

export class BackupRestoreError extends Error {}

/**
 * T-667: a bundle with no deletion salt onto a target with no deletion state. Nothing can say which
 * memories the source deleted after the bundle was written, so the restore refuses, with the target
 * untouched, unless restoreWithoutDeletionState is passed.
 */
export class SaltlessRestoreError extends BackupRestoreError {}

async function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return (await scryptAsync(passphrase, salt, 32, SCRYPT_PARAMS)) as Buffer;
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/**
 * A5: open every store the caller named, in the staged tree, before the swap.
 *
 * GCM proves the bundle is the one that was written, not that the databases
 * inside it open. A store torn by the hot tar, or keyed for another host, would
 * otherwise be laid over the live directory and reported as verified.
 *
 * Symlinks are refused so the check cannot be steered at a file outside the
 * restored tree, and an empty file is refused because it opens as an empty
 * database that passes integrity_check.
 */
function verifyStagedStores(staging: string, stores: readonly string[], key: string | undefined): void {
  const root = realpathSync(staging);
  for (const rel of stores) {
    const full = resolve(staging, rel);
    const inside = relative(staging, full);
    if (isAbsolute(rel) || inside === '' || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) {
      throw new BackupRestoreError(`Refusing to restore: store "${rel}" is not a path inside the data directory.`);
    }
    let regular: boolean;
    try {
      regular = lstatSync(full).isFile();
      if (regular) {
        const real = relative(root, realpathSync(full));
        regular = real !== '' && real !== '..' && !real.startsWith('../') && !isAbsolute(real);
      }
    } catch {
      regular = false;
    }
    if (!regular) {
      throw new BackupRestoreError(`Refusing to restore: the bundle holds no regular file at store "${rel}".`);
    }
    // A store truncated to zero bytes opens as an empty database whose integrity_check reads ok under any
    // key, since there are no pages to authenticate, so it would be laid down and reported as verified.
    if (statSync(full).size === 0) {
      throw new BackupRestoreError(
        `Refusing to restore: store "${rel}" is empty (0 bytes). The target was not touched.`,
      );
    }
    let rows: unknown;
    try {
      const db = openCipherDb(full, key === undefined ? {} : { key });
      try {
        rows = db.pragma('integrity_check');
      } finally {
        db.close();
      }
    } catch (err) {
      throw new BackupRestoreError(
        `Refusing to restore: store "${rel}" did not open (${(err as Error).message}). The target was not touched.`,
      );
    }
    const first = Array.isArray(rows) && rows.length === 1 ? (rows[0] as Record<string, unknown> | null) : null;
    const values = first && typeof first === 'object' ? Object.values(first) : [];
    if (values.length !== 1 || values[0] !== 'ok') {
      throw new BackupRestoreError(
        `Refusing to restore: store "${rel}" failed integrity_check. The target was not touched.`,
      );
    }
  }
}

function parseSuppliedHead(value: unknown): DeletionHead {
  try {
    return parseDeletionHead(value);
  } catch {
    throw new BackupRestoreError('Refusing to restore: newestKnownDeletionHead is malformed.');
  }
}

function isDirNonEmpty(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory() && readdirSync(path).length > 0;
}

/**
 * F-010: a deletion ledger found in the live data directory, and the entries
 * in it that postdate the bundle about to be laid down.
 */
interface PendingDeletions {
  /** Path of the ledger relative to the data directory. */
  relPath: string;
  tombstones: { ref: string; deletedAt: string }[];
}

/**
 * When the bundle was written, from its own filename, falling back to mtime.
 *
 * createBackup names the file after the ISO timestamp with colons swapped for
 * hyphens, so the filename is the authoritative answer and mtime is what is
 * left when a bundle has been copied around.
 */
function bundleCreatedAt(bundle: string): string {
  const name = bundle.split('/').pop() ?? '';
  const stamp = name.replace(/\.demiurge-backup$/, '');
  const restored = stamp.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})\./, '$1:$2:$3.');
  const parsed = Date.parse(restored);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  return statSync(bundle).mtime.toISOString();
}

/**
 * Every `*.tombstones` ledger directly under the data directory, filtered to
 * the deletions that happened after the bundle was written.
 *
 * Found by extension rather than by asking the vault for its path, so a
 * deployment that moved the vault file is still covered and the backup
 * provider does not have to know the vault's configuration.
 *
 * Read errors are deliberately NOT swallowed. A ledger that cannot be read is
 * a set of deletions that cannot be carried across, and a restore that steps
 * over it would resurrect exactly what this exists to keep buried.
 */
function collectDeletionsAfter(dataDir: string, bundleWrittenAt: string): PendingDeletions[] {
  if (!existsSync(dataDir)) return [];
  const out: PendingDeletions[] = [];

  for (const name of readdirSync(dataDir)) {
    if (!name.endsWith('.tombstones')) continue;
    const full = join(dataDir, name);
    if (!statSync(full).isFile()) continue;

    const tombstones: { ref: string; deletedAt: string }[] = [];
    const raw = readFileSync(full, 'utf8');
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line) continue;
      let parsed: { ref: string; deletedAt: string };
      try {
        parsed = JSON.parse(line) as { ref: string; deletedAt: string };
      } catch {
        throw new BackupRestoreError(
          `Refusing to restore: unreadable deletion ledger at ${full}:${i + 1}. ` +
            `A deletion that cannot be read cannot be carried across the restore, ` +
            `and restoring over it would bring the deleted secret back.`,
        );
      }
      if (parsed.deletedAt > bundleWrittenAt) tombstones.push(parsed);
    }

    if (tombstones.length > 0) out.push({ relPath: name, tombstones });
  }

  return out;
}

/**
 * S291 / F-007: the live erasure ledger, and how many of its entries postdate
 * the bundle about to be laid down.
 *
 * Read before the swap for the same reason the vault ledger is: the swap
 * replaces the directory the ledger lives in, so afterwards there is nothing
 * left to ask.
 */
interface PendingErasures {
  state: ErasureLedgerState;
  /** Entries recorded after the bundle was written. */
  afterBundle: number;
}

function collectErasuresAfter(dataDir: string, bundleWrittenAt: string): PendingErasures | null {
  if (!existsSync(dataDir)) return null;
  const state = readErasureLedgerState(dataDir);
  if (!state) return null;
  return { state, afterBundle: state.entries.filter((e) => e.erasedAt > bundleWrittenAt).length };
}

/**
 * T-652: the live per-memory delete ledger and salt, read before the swap for
 * the same reason the erasure ledger is: the swap replaces the directory they
 * live in.
 */
function collectMemoryDeletesAfter(dataDir: string, bundleWrittenAt: string): LiveMemoryDeletes | null {
  if (!existsSync(dataDir)) return null;
  const state = readMemoryDeleteState(dataDir);
  if (!state) return null;
  return {
    state,
    recorded: readRecordedDeletionHead(dataDir),
    afterBundle: state.entries.filter((e) => e.deletedAt > bundleWrittenAt).length,
  };
}

interface LiveMemoryDeletes {
  state: MemoryDeleteState;
  /** T-670: the head recorded beside the live ledger, null for a store from before it. */
  recorded: DeletionHead | null;
  afterBundle: number;
}

/** T-670: the newest head the provider has seen, kept beside the bundles it writes. */
const KEPT_HEAD_PREFIX = 'deletion-head.';
const KEPT_HEAD_SUFFIX = '.newest';

/**
 * Heads are kept per lineage, one file each, named by the lineage's salt fingerprint, so a destination
 * directory shared by several stores (the demiurge-restore CLI's provider destination is the bundle's
 * own directory) never lets one store's backup displace another's record.
 */
function keptHeadPath(destDir: string, saltFp: string): string {
  return join(destDir, `${KEPT_HEAD_PREFIX}${saltFp}${KEPT_HEAD_SUFFIX}`);
}

/** Every head kept beside the bundles, by lineage. A file that cannot be read is null: a barrier, not an absence. */
type KeptHeads = Map<string, DeletionHead | null>;

function readKeptHeads(destDir: string): KeptHeads {
  const out: KeptHeads = new Map();
  if (!existsSync(destDir)) return out;
  for (const name of readdirSync(destDir)) {
    if (!name.startsWith(KEPT_HEAD_PREFIX) || !name.endsWith(KEPT_HEAD_SUFFIX)) continue;
    const fp = name.slice(KEPT_HEAD_PREFIX.length, name.length - KEPT_HEAD_SUFFIX.length);
    if (!/^[0-9a-f]{32}$/.test(fp)) continue;
    try {
      const head = parseDeletionHead(JSON.parse(readFileSync(join(destDir, name), 'utf8')));
      out.set(fp, head.saltFp === fp ? head : null);
    } catch {
      out.set(fp, null);
    }
  }
  return out;
}

function unreadableKeptHead(destDir: string, saltFp: string): BackupRestoreError {
  return new BackupRestoreError(
    `Refusing to restore: ${keptHeadPath(destDir, saltFp)} is unreadable, so the newest known deletion head ` +
      `cannot be established, and an unreadable record is never read as no record. Repair it from the ` +
      `offsite copy of the newest head, or remove it to accept that no kept head is known.`,
  );
}

const KEPT_HEAD_LOCK_NAME = 'deletion-head.lock.db';
const KEPT_HEAD_LOCK_TIMEOUT_MS = 2_000;

/**
 * One exclusive cross-process lock per destination directory, held across the read, compare and rename of a
 * kept head. It is an exclusive SQLite transaction on a data-less file (an fcntl lock the kernel releases when
 * the holder exits), so there is no stale lock to judge. The name does not end in the kept-head suffix, so
 * readKeptHeads never reads it as a head. A busy lock fails closed: the head is left as it was.
 */
function withKeptHeadLock<T>(destDir: string, timeoutMs: number, fn: () => T): T {
  mkdirSync(destDir, { recursive: true });
  const path = join(destDir, KEPT_HEAD_LOCK_NAME);
  const db = new Database(path, { timeout: timeoutMs });
  try {
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch (err) {
      if ((err as { code?: string }).code === 'SQLITE_BUSY') {
        throw new BackupRestoreError(
          `deletion head not kept: ${path} is locked by another backup for longer than ${timeoutMs} ms`,
        );
      }
      throw err;
    }
    try {
      return fn();
    } finally {
      try {
        db.exec('ROLLBACK');
      } catch {
        // nothing was written in the transaction; closing the connection releases the lock either way
      }
    }
  } finally {
    db.close();
  }
}

/**
 * Keep `head` when it is the newest the destination has seen for its lineage and its ledger extends the
 * one kept. An unreadable record is preserved and the update declined: overwriting it would let a stale
 * replica's backup erase the barrier. The kept heads are read, compared and replaced under the destination's
 * lock, so two concurrent backups cannot move a head backwards.
 */
export function keepNewestHead(
  destDir: string,
  head: DeletionHead,
  state: MemoryDeleteState,
  opts: { lockTimeoutMs?: number } = {},
): void {
  withKeptHeadLock(destDir, opts.lockTimeoutMs ?? KEPT_HEAD_LOCK_TIMEOUT_MS, () =>
    keepNewestHeadLocked(destDir, head, state),
  );
}

function keepNewestHeadLocked(destDir: string, head: DeletionHead, state: MemoryDeleteState): void {
  const all = readKeptHeads(destDir);
  if (all.has(head.saltFp)) {
    const kept = all.get(head.saltFp) ?? null;
    if (kept === null) {
      log.warn(
        { file: keptHeadPath(destDir, head.saltFp) },
        'deletion head not kept: the head already kept beside the bundles is unreadable and is left as it is',
      );
      return;
    }
    if (kept.count >= head.count) return;
    // A ledger that does not extend the kept history must not replace it.
    if (compareToNewest(state, kept) !== 'current') {
      log.warn('deletion head not kept: the ledger does not extend the newest head kept beside the bundles');
      return;
    }
  }
  const path = keptHeadPath(destDir, head.saltFp);
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(head) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the write or rename error is the one to report
    }
    throw err;
  }
}

interface HeadInputs {
  /** The head recorded in the bundle's own staged tree, null for a bundle from before T-670. */
  bundleRecorded: DeletionHead | null;
  /** opts.newestKnownDeletionHead. */
  supplied: DeletionHead | null;
  /** The newest head the provider kept beside its bundles, per lineage. */
  kept: KeptHeads;
  /** Where they are kept, for messages. */
  destDir: string;
}

const log = createLogger('backup');

interface MemoryDeletePlan {
  /** The salt and ledger to lay over the restored directory, or null to keep the bundle's own. */
  write: MemoryDeleteState | null;
  afterBundle?: number;
  unverified: boolean;
  /** T-667: why `unverified` is true. Absent when it is false. */
  because?: 'override' | 'saltless-bundle';
  /** T-670: true when the laid-down state was compared against a newest known head. */
  headChecked?: boolean;
  /** T-670: the head of the state laid down. */
  head?: DeletionHead;
}

function checkedPlan(
  merged: MemoryDeleteState,
  live: LiveMemoryDeletes,
  bundleState: MemoryDeleteState | null,
  bundleWrittenAt: string,
  target: string,
  opts: RestoreOpts,
  heads: HeadInputs,
  extraProblems: string[] = [],
): MemoryDeletePlan {
  const entries = merged.entries;
  const fp = saltFingerprint(merged.saltHex);
  const problems: string[] = [...extraProblems];
  if (live.recorded !== null) {
    const v = checkLedgerAgainstHead(live.state, live.recorded);
    if (v !== 'ok') problems.push(`the target's memory-delete.ledger contradicts its memory-delete.head (${v})`);
  }
  if (bundleState !== null && heads.bundleRecorded !== null) {
    const v = checkLedgerAgainstHead(bundleState, heads.bundleRecorded);
    if (v !== 'ok') problems.push(`the bundle's memory-delete.ledger contradicts its memory-delete.head (${v})`);
  }
  if (heads.supplied !== null && heads.supplied.saltFp !== fp) {
    throw new BackupRestoreError(
      'Refusing to restore: newestKnownDeletionHead belongs to another memory deletion lineage than the state this restore would lay down.',
    );
  }
  // Another lineage's kept head says nothing about this one; this lineage's unreadable one is a barrier.
  if (heads.kept.has(fp) && heads.kept.get(fp) === null) throw unreadableKeptHead(heads.destDir, fp);
  const kept = heads.kept.get(fp) ?? null;
  const known: [string, DeletionHead][] = [];
  if (heads.supplied !== null) known.push(['supplied', heads.supplied]);
  if (kept !== null) known.push(['kept beside the bundles', kept]);
  for (const [label, h] of known) {
    const v = compareToNewest(merged, h);
    if (v === 'behind') {
      problems.push(
        `the deletions this restore would lay down number ${entries.length}, but the newest known deletion ` +
          `head records ${h.count} (${label}), so memories deleted since would come back`,
      );
    } else if (v === 'diverged') {
      problems.push(
        `the deletions this restore would lay down do not match the history the newest known deletion head (${label}) records`,
      );
    }
  }
  const result: MemoryDeletePlan = {
    write: merged,
    afterBundle: live.afterBundle,
    unverified: false,
    headChecked: known.length > 0,
    head: computeDeletionHead(merged),
  };
  if (problems.length > 0) {
    if (opts.restoreWithoutDeletionState !== true) {
      throw new BackupRestoreError(
        `Refusing to restore: this bundle was written at ${bundleWrittenAt} and ${problems.join('; and ')}. ` +
          `Bring the target's memory-delete.ledger and memory-delete.head in ${target} up to the source's current ` +
          `ones (copy both from the source, or reconcile the ledger with the source's and remove ` +
          `memory-delete.head so it is rewritten) and run the restore again` +
          (extraProblems.length > 0
            ? `; or restore from a directory that holds only this store's bundles and its own ` +
              `deletion-head.<saltFp>.newest, so another store's head is not read`
            : '') +
          `; or pass restoreWithoutDeletionState to accept that memories deleted since may come back and ` +
          `restore anyway.`,
      );
    }
    log.warn(
      { target, bundleWrittenAt, problems },
      `restoring without current memory deletion state: ${problems.join('; ')}; memories deleted on the ` +
        `source since may come back`,
    );
    result.unverified = true;
    result.because = 'override';
  }
  return result;
}

/**
 * T-667: neither the bundle nor the target has a deletion salt. Nothing in the bundle is hashed, so there
 * is no lineage, no ledger and nothing a head could be compared with: a memory its owner deleted after the
 * bundle was written would come back, and no evidence here could show it. So this refuses, always, with
 * the target untouched. The absence of a head that records deletions is not evidence that none were made
 * (a fresh host has no kept heads at all), so it no longer lets the restore through.
 *
 * The ways past: put the source's current memory-delete.salt, memory-delete.ledger and memory-delete.head
 * in the target, which is then a target with state (its deletions are laid down and purged on the next
 * open); or restoreWithoutDeletionState, which is logged and reported, never as verified.
 */
function saltlessPlan(bundleWrittenAt: string, target: string, opts: RestoreOpts, heads: HeadInputs): MemoryDeletePlan {
  for (const [fp, h] of heads.kept) if (h === null) throw unreadableKeptHead(heads.destDir, fp);
  const evidence: string[] = [];
  if (heads.supplied !== null && heads.supplied.count > 0) {
    evidence.push(`the supplied newestKnownDeletionHead records ${heads.supplied.count} deletions`);
  }
  for (const [fp, h] of heads.kept) {
    if (h !== null && h.count > 0) evidence.push(`${keptHeadPath(heads.destDir, fp)} records ${h.count} deletions`);
  }
  if (opts.restoreWithoutDeletionState !== true) {
    throw new SaltlessRestoreError(
      `Refusing to restore: this bundle was written at ${bundleWrittenAt} and carries no memory deletion state, ` +
        `and the target ${target} holds none, so nothing can establish which memories were deleted on the ` +
        `source after the bundle was written, and they would come back` +
        (evidence.length > 0 ? ` (${evidence.join('; ')}, which cannot be checked against anything)` : '') +
        `. Put the source's current memory-delete.salt, memory-delete.ledger and memory-delete.head in the ` +
        `target and run the restore again` +
        (evidence.length > 0
          ? `; or, when the named head belongs to another store sharing this directory, restore from a ` +
            `directory that holds only this store's bundles and its own deletion-head.<saltFp>.newest`
          : '') +
        `; or pass restoreWithoutDeletionState (--restore-without-deletion-state on the restore CLI) to ` +
        `accept that memories deleted since the bundle may come back, and restore anyway. The target was not touched.`,
    );
  }
  log.warn(
    { target, bundleWrittenAt, evidence },
    `restoring a bundle with no memory deletion state onto a target with none, by restoreWithoutDeletionState` +
      (evidence.length > 0 ? `, against known deletions: ${evidence.join('; ')}` : '') +
      `; nothing was checked, and memories deleted on the source since the bundle may come back`,
  );
  return { write: null, unverified: true, because: 'override' };
}

/**
 * Lay down the longer history when one extends the other; otherwise the bundle's
 * entries, then the live entries it does not already hold, counted with multiplicity, so a line recorded
 * twice is never collapsed below the count a head records.
 */
function mergeHistories(bundle: MemoryDeleteEntry[], live: MemoryDeleteEntry[]): MemoryDeleteEntry[] {
  const key = (e: MemoryDeleteEntry) => `${e.h}\0${e.deletedAt}`;
  const prefixOf = (a: MemoryDeleteEntry[], b: MemoryDeleteEntry[]) =>
    a.length <= b.length && a.every((e, i) => key(e) === key(b[i]!));
  if (prefixOf(bundle, live)) return [...live];
  if (prefixOf(live, bundle)) return [...bundle];
  const left = new Map<string, number>();
  for (const e of bundle) left.set(key(e), (left.get(key(e)) ?? 0) + 1);
  const out = [...bundle];
  for (const e of live) {
    const n = left.get(key(e)) ?? 0;
    if (n > 0) left.set(key(e), n - 1);
    else out.push(e);
  }
  return out;
}

/**
 * T-652: decide, before the swap, what deletion state the restored store gets.
 *
 * The bundle carries the source's salt and ledger as they stood when it was
 * written. Deletions the source made after that live only in the source's own
 * files. The target's state stands in for them only when it is the same
 * lineage, which the salt proves: a target with the bundle's salt is that
 * host or a restore of it, and its ledger is merged over the bundle's. A
 * target with no state (a fresh host) or another salt (another host) cannot
 * say what the source deleted after the bundle, so the restore refuses rather
 * than install a store whose deleted memories would come back. The operator
 * answers by putting the source's current salt and ledger in the target, or by
 * passing restoreWithoutDeletionState, which is logged and named in the result.
 *
 * A bundle with no salt was written before T-652 or from a directory no
 * repository opened. Nothing in it is hashed, so there is no lineage to match
 * it to. T-667: onto a target with no state it refuses unless
 * restoreWithoutDeletionState is passed, whether or not a head records
 * deletions (see saltlessPlan). Beside a target that has state, the target's
 * state goes down and its own lineage is compared with its ledger as usual,
 * and the deletions another lineage's kept head records still refuse it; but
 * nothing ties the bundle to that lineage, so the result is reported as
 * unverified ('saltless-bundle'), never as verified.
 *
 * T-670: a salt proves a lineage, not that the ledger is current, so every
 * known head (the supplied one and each kept one of the lineage) binds the
 * ledger the restore would lay down.
 */
function planMemoryDeletes(
  bundleState: MemoryDeleteState | null,
  live: LiveMemoryDeletes | null,
  bundleWrittenAt: string,
  target: string,
  opts: RestoreOpts,
  heads: HeadInputs,
): MemoryDeletePlan {
  if (bundleState === null) {
    if (live === null) return saltlessPlan(bundleWrittenAt, target, opts, heads);
    // The target's own state goes down, so it answers to the newest known head too. A saltless bundle
    // cannot be tied to the target's lineage, so another lineage's recorded deletions are evidence it
    // cannot verify, as in saltlessPlan.
    const own = saltFingerprint(live.state.saltHex);
    const foreign: string[] = [];
    for (const [fp, h] of heads.kept) {
      if (fp === own) continue;
      if (h === null) throw unreadableKeptHead(heads.destDir, fp);
      if (h.count > 0) {
        foreign.push(
          `${keptHeadPath(heads.destDir, fp)} records ${h.count} deletions of another lineage, which this ` +
            `bundle (it carries no deletion salt) cannot be checked against`,
        );
      }
    }
    const plan = checkedPlan(live.state, live, null, bundleWrittenAt, target, opts, heads, foreign);
    // T-667: the target's deletions are laid down and were checked against every known head, but a bundle
    // with no salt cannot be tied to the target's lineage. If it is another store's, the deletions that
    // store made since are not in this ledger. That is an unchecked restore, and the result says so.
    if (!plan.unverified) {
      log.warn(
        { target, bundleWrittenAt },
        `restoring a bundle with no memory deletion salt onto a target that has deletion state: the target's ` +
          `deletions are kept and applied on the next open, but nothing ties the bundle to that lineage, so ` +
          `the restore is reported as unverified`,
      );
      plan.unverified = true;
      plan.because = 'saltless-bundle';
    }
    return plan;
  }
  if (live !== null && live.state.saltHex === bundleState.saltHex) {
    // Same salt: the same lineage, which says nothing about whether this ledger is current (T-670).
    const entries = mergeHistories(bundleState.entries, live.state.entries);
    return checkedPlan(
      { saltHex: bundleState.saltHex, entries },
      live,
      bundleState,
      bundleWrittenAt,
      target,
      opts,
      heads,
    );
  }
  const why =
    live === null
      ? 'the target holds no memory deletion state'
      : "the target's memory deletion state is another host's (its salt differs)";
  if (opts.restoreWithoutDeletionState === true) {
    log.warn(
      { target, bundleWrittenAt, targetHasDeletionState: live !== null },
      `restoring without the source's memory deletion state: ${why}, so memories deleted on the source ` +
        `after the bundle was written may come back`,
    );
    return { write: null, unverified: true, because: 'override' };
  }
  throw new BackupRestoreError(
    `Refusing to restore: this bundle was written at ${bundleWrittenAt} and carries memory deletion state, ` +
      `but ${why}, so the memories its owners deleted on the source after the bundle cannot be established ` +
      `and would come back. Put the source host's current memory-delete.salt and memory-delete.ledger in ` +
      `${target} (an empty directory, or one already holding the source's salt) and run the restore again, ` +
      `or pass restoreWithoutDeletionState to accept that and restore anyway.`,
  );
}

export class LocalBackupProvider implements BackupProvider {
  readonly providerName = 'local';

  constructor(
    private readonly dataDir: string,
    private readonly destDir: string,
    private readonly passphrase: string,
  ) {}

  async createBackup(opts: BackupOpts): Promise<BackupResult> {
    mkdirSync(this.destDir, { recursive: true });

    const createdAt = new Date().toISOString();
    const bundlePath = join(this.destDir, `${createdAt.replaceAll(':', '-')}.demiurge-backup`);

    // T-670: keep the newest deletion head beside the bundles, and record it in the data directory so the
    // bundle carries it. A ledger that contradicts its head is still backed up (the bundle is the evidence),
    // but is not recorded as the newest head, and the restore will refuse it. The head is computed from the
    // ledger, so a head file that cannot be written does not stop it being kept and returned: the bundle
    // then carries a head that lags its ledger, which reads as consistent.
    let deletionHead: DeletionHead | null = null;
    try {
      deletionHead = currentDeletionHead(this.dataDir);
      const state = readMemoryDeleteState(this.dataDir);
      if (deletionHead !== null && state !== null) keepNewestHead(this.destDir, deletionHead, state);
    } catch (err) {
      log.warn(
        { err: (err as Error).message },
        'deletion head not refreshed for this backup: the ledger and its head disagree or cannot be read',
      );
    }
    if (deletionHead !== null) {
      try {
        refreshDeletionHead(this.dataDir);
      } catch (err) {
        log.error(
          { err: (err as Error).message },
          'memory-delete.head not brought up to the ledger for this backup; the bundle carries a head that lags it',
        );
      }
    }

    const salt = randomBytes(SALT_LEN);
    const iv = randomBytes(IV_LEN);
    const derived = await deriveKey(this.passphrase, salt);

    // Header first (magic + salt + iv), then append the streamed ciphertext.
    const header = Buffer.concat([BACKUP_MAGIC, salt, iv]);
    writeFileSync(bundlePath, header, { mode: 0o600 });

    const excludes: string[] = [];
    // Never recurse into the backup destination if it lives under dataDir.
    const destRel = relative(this.dataDir, this.destDir);
    if (destRel && !destRel.startsWith('..')) excludes.push(`--exclude=./${destRel}`);
    // The ledger writer lock is process state, never part of a bundle.
    excludes.push('--exclude=./memory-delete.lock*');
    if (!opts.includeAuditLog) excludes.push('--exclude=./audit*');
    if (!opts.includeTelemetry) excludes.push('--exclude=./telemetry*');

    const tarProc = spawn('tar', ['-C', this.dataDir, ...excludes, '-cf', '-', '.'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const cipher = createCipheriv('aes-256-gcm', derived, iv);
    const out = createWriteStream(bundlePath, { flags: 'a' });

    await Promise.all([
      pipeline(tarProc.stdout!, createZstdCompress(), cipher, out),
      tarExit(tarProc, 'tar (createBackup)'),
    ]);

    appendFileSync(bundlePath, cipher.getAuthTag());

    return {
      bundleRef: bundlePath,
      sizeBytes: statSync(bundlePath).size,
      createdAt,
      fingerprint: await fileSha256(bundlePath),
      deletionHead,
    };
  }

  async restoreBackup(bundle: BackupBundleRef, opts: RestoreOpts): Promise<RestoreResult> {
    const size = statSync(bundle).size;
    if (size < HEADER_LEN + TAG_LEN) {
      throw new BackupRestoreError(`Bundle too small to be valid: ${bundle}`);
    }

    const { magic, salt, iv } = readHeader(bundle);
    if (!magic.equals(BACKUP_MAGIC)) {
      throw new BackupRestoreError(`Not a Demiurge backup bundle (bad magic): ${bundle}`);
    }
    const tag = readTag(bundle, size);
    const derived = await deriveKey(this.passphrase, salt);

    const target = opts.targetDataDir ?? this.dataDir;
    mkdirSync(dirname(target), { recursive: true });

    // F-010: read the live deletion ledgers BEFORE the swap, because the swap
    // replaces the directory they live in. A bundle written before a deletion
    // carries the pre-deletion vault, so restoring it resurrects the secret
    // unless the deletions that came after are carried across.
    const bundleWrittenAt = bundleCreatedAt(bundle);
    const pending = collectDeletionsAfter(target, bundleWrittenAt);

    // S291 / F-007: the same read, for erased tenants. An unreadable ledger or
    // salt throws out of here, before anything has been touched.
    const erasures = collectErasuresAfter(target, bundleWrittenAt);

    // T-652: an unreadable ledger or salt throws here, before staging.
    const memoryDeletes = collectMemoryDeletesAfter(target, bundleWrittenAt);

    // The one case the entries cannot answer. Retention prunes them, so a
    // bundle older than a pruned erasure has nothing left to re-apply, and
    // restoring it would bring that tenant back with no record that it
    // happened. The pruned mark outlives the entry precisely to catch this.
    const prunedMark = erasures?.state.marks.pruned ?? null;
    if (prunedMark !== null && prunedMark > bundleWrittenAt && opts.restoreErasedTenants !== true) {
      throw new BackupRestoreError(
        `Refusing to restore: this bundle was written at ${bundleWrittenAt}, and an account ` +
          `erasure recorded as late as ${prunedMark} has already been pruned from the erasure ` +
          `ledger, so it cannot be re-applied entry by entry. Restoring would bring that tenant ` +
          `back. Pass restoreErasedTenants to accept that and restore anyway.`,
      );
    }

    // Stage inside the target's parent so the final rename is atomic (same fs).
    const staging = mkdtempSync(join(dirname(target), '.demiurge-restore-'));
    const tarTmp = `${staging}.tar`;

    try {
      const decipher = createDecipheriv('aes-256-gcm', derived, iv);
      decipher.setAuthTag(tag);

      // Decrypt + decompress to a temp archive first, then extract from that
      // file. Feeding tar via its stdin through a pipeline races the child's
      // exit (ERR_STREAM_PREMATURE_CLOSE under concurrent load); writing to a
      // file removes the child-process stream from the pipeline and with it the
      // race. A wrong passphrase surfaces here as a GCM/zstd decode failure.
      try {
        await pipeline(
          createReadStream(bundle, { start: HEADER_LEN, end: size - TAG_LEN - 1 }),
          decipher,
          createZstdDecompress(),
          createWriteStream(tarTmp),
        );
      } catch (err) {
        throw new BackupRestoreError(
          `Restore failed. Wrong passphrase or corrupted bundle (${(err as Error).message}).`,
        );
      }

      try {
        const tarProc = spawn('tar', ['-C', staging, '-xf', tarTmp], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        await tarExit(tarProc, 'tar (restoreBackup)');
      } catch (err) {
        throw new BackupRestoreError(`Restore failed extracting archive (${(err as Error).message}).`);
      }

      // A5: refuse before the swap, so a bad store leaves the target as it was.
      const stores = opts.verifyStores ?? [];
      verifyStagedStores(staging, stores, opts.storeKey);

      // T-652: refuse here, before the swap, when the deletions that postdate
      // the bundle cannot be established. The staged tree holds the bundle's
      // own salt and ledger.
      const memoryDeletePlan = planMemoryDeletes(
        readMemoryDeleteState(staging),
        memoryDeletes,
        bundleWrittenAt,
        target,
        opts,
        {
          bundleRecorded: readRecordedDeletionHead(staging),
          supplied: opts.newestKnownDeletionHead === undefined ? null : parseSuppliedHead(opts.newestKnownDeletionHead),
          kept: readKeptHeads(this.destDir),
          destDir: this.destDir,
        },
      );

      // T-652 (Codex P1 on 89e37ed): every ledger this restore lays down goes into the
      // staged tree BEFORE the swap. Written after it, a failed write (ENOSPC, a
      // read-only ledger) left the restored store live with only the bundle's older
      // entries, so the next open purged nothing deleted since; with force the old
      // directory and its protective ledger were already gone. Written here, a
      // failure throws with the target exactly as it was.
      const laid: Partial<RestoreResult> = {};
      // F-010. Skip what was deleted after the snapshot being recovered from,
      // or say so. The default is to skip: the ledger lines are merged into the
      // restored directory, so the next vault load applies them and the secret
      // stays deleted. Naming them either way is the part that is not optional.
      const refs = pending.flatMap((p) => p.tombstones.map((t) => t.ref));
      if (refs.length > 0) {
        laid.deletionsAfterBundle = refs;
        laid.deletedSecretsRestored = opts.restoreDeletedSecrets === true;
        if (opts.restoreDeletedSecrets !== true) {
          for (const p of pending) {
            const restoredLedger = join(staging, p.relPath);
            mkdirSync(dirname(restoredLedger), { recursive: true });
            appendFileSync(restoredLedger, p.tombstones.map((t) => JSON.stringify(t)).join('\n') + '\n', {
              mode: 0o600,
            });
          }
        }
      }

      // S291 / F-007. The bundle carried its own copy of every file in the data
      // directory, this ledger included, so the restored directory is now
      // holding the ledger as it stood when the bundle was written. Lay the
      // LIVE state back down over it: the bundle's own entries describe
      // erasures already applied to the data inside the bundle, while the live
      // entries are the ones that have not been applied to it yet. Writing the
      // salt with them is what keeps every hash comparable.
      //
      // applyPendingErasures at boot is the consumer, the way the vault's own
      // load is the consumer of the tombstone ledger. This provider holds a
      // data directory and no database handle, so it cannot run the cascade
      // itself.
      if (erasures) {
        laid.tenantsErasedAfterBundle = erasures.afterBundle;
        laid.erasedTenantsRestored = opts.restoreErasedTenants === true;
        if (opts.restoreErasedTenants !== true) {
          writeErasureLedgerState(staging, erasures.state);
        }
      }

      // T-652: no restore option brings back a memory its owner deleted once the
      // deletion is known: the merged salt and ledger go down, and the next open
      // purges what they name. Only restoreWithoutDeletionState keeps the
      // bundle's own, and the result says so.
      if (memoryDeletePlan.write) writeMemoryDeleteState(staging, memoryDeletePlan.write);
      if (memoryDeletePlan.afterBundle !== undefined) laid.memoriesDeletedAfterBundle = memoryDeletePlan.afterBundle;
      if (memoryDeletePlan.unverified) {
        laid.memoryDeletionStateUnverified = true;
        if (memoryDeletePlan.because !== undefined)
          laid.memoryDeletionStateUnverifiedBecause = memoryDeletePlan.because;
      }
      if (memoryDeletePlan.head !== undefined) laid.deletionHead = memoryDeletePlan.head;
      if (memoryDeletePlan.headChecked !== undefined) laid.deletionHeadChecked = memoryDeletePlan.headChecked;

      let previousDataMovedTo: string | undefined;
      if (isDirNonEmpty(target)) {
        if (opts.force) {
          rmSync(target, { recursive: true, force: true });
        } else {
          previousDataMovedTo = `${target}.pre-restore-${Date.now()}`;
          renameSync(target, previousDataMovedTo);
        }
      } else if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }

      renameSync(staging, target);

      const result: RestoreResult = {
        restoredTo: target,
        verified: stores.length > 0,
        verifiedStores: [...stores],
      };
      if (previousDataMovedTo) result.previousDataMovedTo = previousDataMovedTo;

      Object.assign(result, laid);

      return result;
    } finally {
      rmSync(tarTmp, { force: true });
      if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
    }
  }

  async listBackups(): Promise<BackupListing[]> {
    if (!existsSync(this.destDir)) return [];
    const listings: BackupListing[] = [];
    for (const name of readdirSync(this.destDir)) {
      if (!name.endsWith('.demiurge-backup')) continue;
      const path = join(this.destDir, name);
      const stat = statSync(path);
      if (!stat.isFile()) continue;
      listings.push({
        bundleRef: path,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString(),
        fingerprint: await fileSha256(path),
      });
    }
    listings.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return listings;
  }
}

function readHeader(path: string): { magic: Buffer; salt: Buffer; iv: Buffer } {
  const buf = Buffer.alloc(HEADER_LEN);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, HEADER_LEN, 0);
  } finally {
    closeSync(fd);
  }
  const magicEnd = BACKUP_MAGIC.length;
  const saltEnd = magicEnd + SALT_LEN;
  const ivEnd = saltEnd + IV_LEN;
  return {
    magic: buf.subarray(0, magicEnd),
    salt: buf.subarray(magicEnd, saltEnd),
    iv: buf.subarray(saltEnd, ivEnd),
  };
}

function readTag(path: string, size: number): Buffer {
  const buf = Buffer.alloc(TAG_LEN);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, TAG_LEN, size - TAG_LEN);
  } finally {
    closeSync(fd);
  }
  return buf;
}

function tarExit(proc: ReturnType<typeof spawn>, label: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stderr = '';
    proc.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} exited with code ${code}: ${stderr.trim()}`));
    });
  });
}
