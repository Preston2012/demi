import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { chmodSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import type { AuditEntry } from '../schema/audit.js';
import { AuditIntegrityError } from '../errors.js';
import { openContent, sealContent, tenantTag, type SealedContent } from '../security/egress.js';

/**
 * Audit log verification and snapshot utilities.
 *
 * The hash chain works as follows:
 * - Legacy hashes cover memoryId, action, details, timestamp, and previousHash
 * - v2 hashes also bind the audit row id and userId
 * - First entry has previousHash = null
 * - Verification walks the chain and recomputes each hash
 * - Any mismatch = tamper detected
 *
 * Snapshots:
 * - Periodic HMAC-signed copies of the full audit log
 * - Entries sealed under the store key (B6), or chain links only when the
 *   store has no key; never plaintext
 * - Stored off-box (backup volume), mode 0600
 * - Signature uses a separate snapshot key (not the auth token)
 * - Enables detection of both individual entry and bulk tampering
 */

// --- Hash computation (must match SqliteMemoryRepository.computeAuditHash) ---

const AUDIT_HASH_V2_PREFIX = 'v2:';

/**
 * F-013 cutover. `system_metadata` holds the highest `audit_log` rowid that
 * existed when the v2 hash scheme took effect on this database. Rows at or
 * below it predate the cutover and verify under the scheme they were written
 * with. Rows above it must carry a v2 hash, which binds the audit row's own id
 * and the tenant it belongs to.
 *
 * rowid is assigned by SQLite rather than by the inserting statement, so an
 * ordinary append cannot claim to predate the cutover.
 */
export const HASH_SCHEME_CUTOVER_KEY = 'audit_hash_v2_cutover_rowid';

/** True when a stored hash was written under the identity-binding scheme. */
export function isV2Hash(hash: string): boolean {
  return hash.startsWith(AUDIT_HASH_V2_PREFIX);
}

type HashableAuditEntry = {
  id?: string;
  userId?: string | null;
  memoryId: string | null;
  action: string;
  details: string | null;
  timestamp: string;
};

function computeLegacyEntryHash(
  entry: Pick<HashableAuditEntry, 'memoryId' | 'action' | 'details' | 'timestamp'>,
  previousHash: string | null,
): string {
  const payload = JSON.stringify({
    memoryId: entry.memoryId,
    action: entry.action,
    details: entry.details,
    timestamp: entry.timestamp,
    previousHash,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function computeEntryHash(entry: HashableAuditEntry, previousHash: string | null): string {
  // Existing callers that do not have identity fields are legacy fixtures and
  // migrations. New repository writes always provide both fields and emit v2.
  if (entry.id === undefined || entry.userId === undefined) {
    return computeLegacyEntryHash(entry, previousHash);
  }

  const payload = JSON.stringify({
    id: entry.id,
    userId: entry.userId,
    memoryId: entry.memoryId,
    action: entry.action,
    details: entry.details,
    timestamp: entry.timestamp,
    previousHash,
  });
  return `${AUDIT_HASH_V2_PREFIX}${createHash('sha256').update(payload).digest('hex')}`;
}

function recomputeStoredEntryHash(entry: AuditEntry): string {
  if (entry.hash.startsWith(AUDIT_HASH_V2_PREFIX)) {
    return computeEntryHash(entry, entry.previousHash);
  }
  return computeLegacyEntryHash(entry, entry.previousHash);
}

// --- Chain verification ---

export interface VerificationResult {
  valid: boolean;
  entriesChecked: number;
  firstInvalidEntry: string | null;
  error: string | null;
  /**
   * F-013: how many of the entries handed in carry a pre-v2 hash. Those rows
   * bind neither the audit row id nor the tenant, so a caller that reports
   * "chain verified" is entitled to know how much of it verified under the
   * weaker scheme. They are counted and never rewritten: rehashing an old row
   * would assert something nobody witnessed.
   */
  legacySchemeEntries?: number;
}

/**
 * Verify the integrity of an ordered audit log chain.
 * Entries MUST be in insertion order (ascending by timestamp/rowid).
 *
 * Checks:
 * 1. First entry has previousHash = null
 * 2. Each entry's hash matches recomputed hash
 * 3. Each entry's previousHash matches prior entry's hash
 */
export function verifyChain(entries: AuditEntry[]): VerificationResult {
  if (entries.length === 0) {
    return { valid: true, entriesChecked: 0, firstInvalidEntry: null, error: null };
  }

  // First entry must have null previousHash
  const first = entries[0]!;
  if (first.previousHash !== null) {
    return {
      valid: false,
      entriesChecked: 1,
      firstInvalidEntry: first.id,
      error: `First entry has non-null previousHash: ${first.previousHash}`,
    };
  }

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;

    // Recompute hash using the stored row's hash version.
    const expectedHash = recomputeStoredEntryHash(entry);

    if (entry.hash !== expectedHash) {
      return {
        valid: false,
        entriesChecked: i + 1,
        firstInvalidEntry: entry.id,
        error: `Hash mismatch at entry ${entry.id}. Expected: ${expectedHash}, got: ${entry.hash}`,
      };
    }

    // Check chain linkage (entry i+1's previousHash must equal entry i's hash)
    if (i < entries.length - 1) {
      const next = entries[i + 1]!;
      if (next.previousHash !== entry.hash) {
        return {
          valid: false,
          entriesChecked: i + 2,
          firstInvalidEntry: next.id,
          error: `Chain break at entry ${next.id}. previousHash doesn't match prior entry hash.`,
        };
      }
    }
  }

  return { valid: true, entriesChecked: entries.length, firstInvalidEntry: null, error: null };
}

/**
 * Verify chain and throw on failure. Use in critical paths.
 */
export function verifyChainOrThrow(entries: AuditEntry[]): void {
  const result = verifyChain(entries);
  if (!result.valid) {
    throw new AuditIntegrityError(
      result.firstInvalidEntry || 'unknown',
      result.error || 'Unknown audit integrity error',
    );
  }
}

// --- R29 WB-3: epoch-aware verification ---

/** Audit action literal for the one-time chain-epoch migration marker. */
export const CHAIN_EPOCH_ACTION = 'chain-epoch-migrated';

export interface EpochVerificationResult extends VerificationResult {
  /** Which segment failed: 'legacy-global', 'epoch', 'hash-scheme', `user=<id>`, or null when valid. */
  scope: string | null;
}

/**
 * Verify a single linear hash chain, tolerating dangling references that are
 * covered by a deletion tombstone. A dangling reference is a previousHash
 * (the first entry's, or one that does not match the immediately-prior entry)
 * pointing at a hash not present in `entries`. It passes ONLY when that hash
 * is in `tombstones`, i.e. the predecessor rows were intentionally deleted and
 * recorded in the manifest. Otherwise a missing predecessor is a break.
 */
function verifyLinearChain(entries: AuditEntry[], tombstones: ReadonlySet<string>): VerificationResult {
  if (entries.length === 0) {
    return { valid: true, entriesChecked: 0, firstInvalidEntry: null, error: null };
  }

  const present = new Set(entries.map((e) => e.hash));

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const expectedHash = recomputeStoredEntryHash(entry);
    if (entry.hash !== expectedHash) {
      return {
        valid: false,
        entriesChecked: i + 1,
        firstInvalidEntry: entry.id,
        error: `Hash mismatch at entry ${entry.id}. Expected: ${expectedHash}, got: ${entry.hash}`,
      };
    }

    const prevHash = entry.previousHash;
    if (i === 0) {
      // First entry: null (genuine chain start) or a tombstoned head
      // (predecessors intentionally deleted) are both acceptable.
      if (prevHash !== null && !tombstones.has(prevHash)) {
        return {
          valid: false,
          entriesChecked: 1,
          firstInvalidEntry: entry.id,
          error: `First entry ${entry.id} has dangling previousHash ${prevHash} not covered by a deletion tombstone`,
        };
      }
    } else {
      const prior = entries[i - 1]!;
      if (prevHash !== prior.hash) {
        // Not linked to the prior entry. Acceptable only if the referenced
        // predecessor was intentionally deleted (tombstoned) and is genuinely
        // absent from the chain.
        const tolerated = prevHash !== null && tombstones.has(prevHash) && !present.has(prevHash);
        if (!tolerated) {
          return {
            valid: false,
            entriesChecked: i + 1,
            firstInvalidEntry: entry.id,
            error: `Chain break at entry ${entry.id}. previousHash doesn't match prior entry hash and is not a tombstoned deletion.`,
          };
        }
      }
    }
  }

  return { valid: true, entriesChecked: entries.length, firstInvalidEntry: null, error: null };
}

/** F-013: how many entries carry a hash written before identity binding. */
function countLegacyScheme(entries: AuditEntry[]): number {
  let n = 0;
  for (const e of entries) if (!isV2Hash(e.hash)) n++;
  return n;
}

/**
 * F-013: refuse a row written after the cutover that carries a pre-v2 hash.
 *
 * Verification picks its algorithm from the stored hash's own prefix, so
 * without this check a writer that reaches audit_log outside the repository
 * opts out of identity binding simply by writing a legacy-format hash, and the
 * chain still reports valid. The property was available rather than enforced.
 *
 * Rows at or below the cutover are left exactly as they are. They verify under
 * the scheme they were written with and are counted in `legacySchemeEntries`,
 * which is the whole of "marked as such rather than rehashed": a row nobody
 * witnessed being rewritten does not get rewritten here.
 *
 * Returns null when there is nothing to refuse.
 */
function verifyHashScheme(entries: AuditEntry[], cutoverRowid: number | undefined): EpochVerificationResult | null {
  if (cutoverRowid === undefined) return null;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    // A row with no rowid cannot be placed against the cutover. That is the
    // snapshot and hand-built case, and guessing either way would be worse
    // than declining to rule.
    if (entry.rowid === undefined || entry.rowid <= cutoverRowid) continue;
    if (isV2Hash(entry.hash)) continue;

    return {
      valid: false,
      entriesChecked: i + 1,
      firstInvalidEntry: entry.id,
      error:
        `Entry ${entry.id} was written after the v2 hash cutover ` +
        `(rowid ${entry.rowid} > ${cutoverRowid}) but carries a pre-v2 hash, ` +
        `which binds neither the audit row id nor the tenant.`,
      scope: 'hash-scheme',
      legacySchemeEntries: countLegacyScheme(entries),
    };
  }

  return null;
}

/** Group entries by userId (null/undefined → 'system') and verify each chain. */
function verifyPerUser(entries: AuditEntry[], tombstones: ReadonlySet<string>): EpochVerificationResult {
  const byUser = new Map<string, AuditEntry[]>();
  for (const e of entries) {
    const key = e.userId ?? 'system';
    let bucket = byUser.get(key);
    if (!bucket) {
      bucket = [];
      byUser.set(key, bucket);
    }
    bucket.push(e);
  }

  let totalChecked = 0;
  for (const [userId, userEntries] of byUser) {
    const result = verifyLinearChain(userEntries, tombstones);
    totalChecked += result.entriesChecked;
    if (!result.valid) {
      return { ...result, entriesChecked: totalChecked, scope: `user=${userId}` };
    }
  }
  return { valid: true, entriesChecked: totalChecked, firstInvalidEntry: null, error: null, scope: null };
}

/**
 * R29 WB-3: epoch-aware audit-chain verification.
 *
 * Entries MUST be in global insertion (rowid) order. Behaviour:
 *  - No epoch marker (fresh DB / pre-WB DB): verify per-user chains, exactly
 *    as the S2 verifier did. This keeps single-tenant and post-WB-only data
 *    working with no special casing.
 *  - One epoch marker: validate the marker itself is hash-chained (its own
 *    hash recomputes and it links to the legacy global head), verify the
 *    pre-epoch segment as one GLOBAL chain, and verify the post-epoch segment
 *    PER USER. The marker is the unforgeable boundary between the two eras.
 *  - More than one marker: fail (an extra marker means the boundary was
 *    forged or the DB is corrupt).
 *
 * Dangling references created by intentional deletions (a user delete, or the
 * pre-epoch legacy wipe) are tolerated only when the referenced head is in the
 * tombstone manifest (`tombstonedHashes`).
 */
export function verifyEpochAwareChain(
  entries: AuditEntry[],
  options: { tombstonedHashes?: ReadonlySet<string>; hashSchemeCutoverRowid?: number } = {},
): EpochVerificationResult {
  const tombstones = options.tombstonedHashes ?? new Set<string>();
  const legacySchemeEntries = countLegacyScheme(entries);

  const epochIdxs: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.action === CHAIN_EPOCH_ACTION) epochIdxs.push(i);
  }

  // The boundary is checked first. How many eras this chain claims to have is
  // a statement about the whole chain, and it should be the reported finding
  // even when the forged marker also happens to carry an old-scheme hash.
  if (epochIdxs.length > 1) {
    return {
      valid: false,
      entriesChecked: entries.length,
      firstInvalidEntry: entries[epochIdxs[1]!]!.id,
      error: `Multiple epoch markers (${epochIdxs.length}); chain boundary is ambiguous or forged.`,
      scope: 'epoch',
      legacySchemeEntries,
    };
  }

  // F-013. Ahead of the linkage walk, because a row that opted out of identity
  // binding is a finding whether or not its links happen to line up. Skipped
  // entirely when the caller passes no cutover: snapshots and hand-built chains
  // carry no rowid, and a check with nothing to place a row against would
  // refuse rows it cannot actually rule on.
  const schemeResult = verifyHashScheme(entries, options.hashSchemeCutoverRowid);
  if (schemeResult) return schemeResult;

  if (epochIdxs.length === 0) {
    return { ...verifyPerUser(entries, tombstones), legacySchemeEntries };
  }

  const epochIdx = epochIdxs[0]!;
  const epoch = entries[epochIdx]!;

  // 1. The marker's own hash must recompute (no relabeling its metadata).
  const expectedEpochHash = recomputeStoredEntryHash(epoch);
  if (epoch.hash !== expectedEpochHash) {
    return {
      valid: false,
      entriesChecked: epochIdx + 1,
      firstInvalidEntry: epoch.id,
      error: 'Epoch marker hash mismatch (epoch metadata tampered).',
      scope: 'epoch',
      legacySchemeEntries,
    };
  }

  // 2. Pre-epoch segment is one global chain.
  const pre = entries.slice(0, epochIdx);
  const preResult = verifyLinearChain(pre, tombstones);
  if (!preResult.valid) {
    return { ...preResult, scope: 'legacy-global', legacySchemeEntries };
  }

  // 3. The marker must chain to the legacy global head (or, if the legacy
  //    segment was intentionally wiped, to a tombstoned head).
  if (pre.length > 0) {
    const legacyHead = pre[pre.length - 1]!.hash;
    // A partial wipe can remove the legacy tail including the row the marker
    // chained to; tolerate it only when the marker predecessor hash is
    // covered by a deletion tombstone (same rule as verifyLinearChain gaps).
    const tolerated = epoch.previousHash !== null && tombstones.has(epoch.previousHash);
    if (epoch.previousHash !== legacyHead && !tolerated) {
      return {
        valid: false,
        entriesChecked: epochIdx + 1,
        firstInvalidEntry: epoch.id,
        error: 'Epoch marker does not chain to the legacy global head.',
        scope: 'epoch',
        legacySchemeEntries,
      };
    }
  } else if (epoch.previousHash !== null && !tombstones.has(epoch.previousHash)) {
    return {
      valid: false,
      entriesChecked: 1,
      firstInvalidEntry: epoch.id,
      error: `Epoch marker dangles: legacy head ${epoch.previousHash} absent and not covered by a deletion tombstone.`,
      scope: 'epoch',
      legacySchemeEntries,
    };
  }

  // 4. Post-epoch segment is per-user.
  const post = entries.slice(epochIdx + 1);
  const postResult = verifyPerUser(post, tombstones);
  if (!postResult.valid) {
    return {
      ...postResult,
      entriesChecked: epochIdx + 1 + postResult.entriesChecked,
      legacySchemeEntries,
    };
  }

  return {
    valid: true,
    entriesChecked: entries.length,
    firstInvalidEntry: null,
    error: null,
    scope: null,
    legacySchemeEntries,
  };
}

// --- Snapshot signing ---
//
// B6 / A4d. A snapshot used to be the whole audit log as plaintext JSON,
// `details` included, HMAC-signed and written at the umask's mode beside a
// store that SQLCipher protects. Format 2 keeps the signature and moves the
// entries behind the store key:
//
//   - sealed: the entries array sealed by src/security/egress.ts under a
//     subkey of the store key. The holder of the store key gets back exactly
//     what was snapshotted; nobody else gets a word of it.
//   - chainOnly: when no store key exists (an unkeyed, non-production store),
//     each entry's hash, previous hash, timestamp and action, and nothing a
//     user wrote. Truncation and rollback are still detectable against it.
//
// The HMAC covers the whole body, ciphertext included, so a sealed snapshot
// altered after signing does not verify. `tenants` carries a keyed tag per
// tenant whose rows are inside, so an erasure can find the files that hold a
// tenant without opening any of them. Files are written 0600.
//
// Format 1 files (plaintext, written before B6) are still read and verified,
// so the erasure keeps reaching them and scripts/migrate-audit-snapshots.ts
// can seal or purge them.

/** Format 1, written before B6: plaintext entries. Read, never written. */
export interface LegacyAuditSnapshot {
  entries: AuditEntry[];
  chainLength: number;
  lastHash: string | null;
  createdAt: string;
  signature: string;
}

export const SNAPSHOT_FORMAT = 'demiurge-audit-snapshot/2';

/** What a chain-only snapshot keeps of each entry: the links, no content. */
export interface SnapshotChainLink {
  hash: string;
  previousHash: string | null;
  timestamp: string;
  action: string;
}

export type SnapshotBody = { sealed: SealedContent } | { chainOnly: SnapshotChainLink[] };

export interface AuditSnapshot {
  format: typeof SNAPSHOT_FORMAT;
  createdAt: string;
  chainLength: number;
  lastHash: string | null;
  /** tenantTag(snapshotKey, userId) for every tenant with rows inside, sorted. */
  tenants: string[];
  body: SnapshotBody;
  signature: string;
}

export type AnyAuditSnapshot = AuditSnapshot | LegacyAuditSnapshot;

export function isLegacySnapshot(snapshot: AnyAuditSnapshot): snapshot is LegacyAuditSnapshot {
  return (
    (snapshot as AuditSnapshot).format !== SNAPSHOT_FORMAT && Array.isArray((snapshot as LegacyAuditSnapshot).entries)
  );
}

function entryTenant(entry: AuditEntry): string {
  return entry.userId ?? 'system';
}

function signV2(snapshot: Omit<AuditSnapshot, 'signature'>, snapshotKey: string): string {
  const payload = JSON.stringify({
    format: snapshot.format,
    createdAt: snapshot.createdAt,
    chainLength: snapshot.chainLength,
    lastHash: snapshot.lastHash,
    tenants: snapshot.tenants,
    body: snapshot.body,
  });
  return createHmac('sha256', snapshotKey).update(payload).digest('hex');
}

function signLegacy(snapshot: LegacyAuditSnapshot, snapshotKey: string): string {
  const payload = JSON.stringify({
    entries: snapshot.entries,
    chainLength: snapshot.chainLength,
    lastHash: snapshot.lastHash,
    createdAt: snapshot.createdAt,
  });
  return createHmac('sha256', snapshotKey).update(payload).digest('hex');
}

/**
 * Create a signed snapshot of the audit log.
 *
 * `storeKey` is the store's own key (config.dbEncryptionKey after boot has
 * resolved it). With it the entries are sealed; without it the snapshot is
 * chain-only. Either way no user's words are written in the clear.
 */
export function createSnapshot(
  entries: AuditEntry[],
  snapshotKey: string,
  opts: { storeKey?: string | undefined; createdAt?: string } = {},
): AuditSnapshot {
  const lastHash = entries.length > 0 ? entries[entries.length - 1]!.hash : null;
  const createdAt = opts.createdAt ?? new Date().toISOString();
  const tenants = [...new Set(entries.map((e) => tenantTag(snapshotKey, entryTenant(e))))].sort();
  const body: SnapshotBody = opts.storeKey
    ? { sealed: sealContent(JSON.stringify(entries), opts.storeKey, 'audit-snapshot') }
    : {
        chainOnly: entries.map((e) => ({
          hash: e.hash,
          previousHash: e.previousHash,
          timestamp: e.timestamp,
          action: e.action,
        })),
      };
  const unsigned = {
    format: SNAPSHOT_FORMAT,
    createdAt,
    chainLength: entries.length,
    lastHash,
    tenants,
    body,
  } as const;
  return { ...unsigned, signature: signV2(unsigned, snapshotKey) };
}

/**
 * Verify a snapshot's HMAC signature. Reads format 2 and format 1.
 */
export function verifySnapshot(snapshot: AnyAuditSnapshot, snapshotKey: string): boolean {
  let expectedSig: string;
  try {
    expectedSig = isLegacySnapshot(snapshot) ? signLegacy(snapshot, snapshotKey) : signV2(snapshot, snapshotKey);
  } catch {
    return false;
  }

  // Timing-safe comparison to prevent timing attacks
  try {
    return timingSafeEqual(Buffer.from(snapshot.signature, 'hex'), Buffer.from(expectedSig, 'hex'));
  } catch {
    return false;
  }
}

/**
 * The entries a snapshot holds, for the holder of the store key.
 *
 * Format 1 returns its plaintext entries. A sealed format 2 snapshot is
 * opened under the store key, and throws if the key is wrong or the
 * ciphertext was altered. A chain-only snapshot returns null: it never held
 * the entries. Verify the signature first (loadAndVerifySnapshot does).
 */
export function openSnapshot(snapshot: AnyAuditSnapshot, storeKey: string | undefined): AuditEntry[] | null {
  if (isLegacySnapshot(snapshot)) return snapshot.entries;
  if (!('sealed' in snapshot.body)) return null;
  if (!storeKey) {
    throw new AuditIntegrityError('snapshot', 'Snapshot is sealed and no store key was supplied to open it');
  }
  return JSON.parse(openContent(snapshot.body.sealed, storeKey, 'audit-snapshot')) as AuditEntry[];
}

/**
 * Save snapshot to disk as signed JSON, readable by its owner only.
 */
export function saveSnapshot(snapshot: AuditSnapshot, backupDir: string): string {
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const filename = `audit-snapshot-${snapshot.createdAt.replace(/[:.]/g, '-')}.json`;
  const filepath = join(backupDir, filename);
  writeFileSync(filepath, JSON.stringify(snapshot, null, 2), { encoding: 'utf-8', mode: 0o600 });
  // The mode above applies only when the file is created. Set it again so a
  // name that already existed does not keep a wider mode.
  chmodSync(filepath, 0o600);
  return filepath;
}

/**
 * Load and verify a snapshot from disk, either format.
 * Returns null if file doesn't exist.
 * Throws AuditIntegrityError if signature is invalid.
 */
export function loadAndVerifySnapshot(filepath: string, snapshotKey: string): AnyAuditSnapshot | null {
  if (!existsSync(filepath)) return null;

  const raw = readFileSync(filepath, 'utf-8');
  const snapshot = JSON.parse(raw) as AnyAuditSnapshot;

  if (!verifySnapshot(snapshot, snapshotKey)) {
    throw new AuditIntegrityError('snapshot', `Snapshot signature verification failed: ${filepath}`);
  }

  return snapshot;
}

/** What a snapshot purge did, and which files it kept on purpose. */
export interface SnapshotPurgeResult {
  /**
   * Snapshot files removed because they carried rows for this tenant. A file
   * in the first directory scanned is named bare, as it always was; a file in
   * any other directory carries its directory, so the report says where.
   */
  removed: string[];
  /** Files kept in place because their signature did not verify under any key. */
  unverified: string[];
  /** Snapshot files examined. */
  examined: number;
}

/** The key a snapshot verifies under, or null. */
function verifyingKey(snapshot: AnyAuditSnapshot, keys: readonly string[]): string | null {
  for (const key of keys) if (verifySnapshot(snapshot, key)) return key;
  return null;
}

function carriesTenant(snapshot: AnyAuditSnapshot, userId: string, key: string): boolean {
  if (isLegacySnapshot(snapshot)) return snapshot.entries.some((e) => entryTenant(e) === userId);
  return snapshot.tenants.includes(tenantTag(key, userId));
}

/**
 * MSP-3 (F-007): remove the audit snapshots that carry one tenant's rows.
 *
 * The engine writes a snapshot of EVERY user's audit rows on a timer and the
 * verify-audit-chain cron writes more, each to its own directory under its
 * own key (src/repository/audit-snapshot-targets.ts names both). Nothing
 * pruned them on erasure until F-007, and until B6 the erasure scanned only
 * the engine's directory under the engine's key, so the cron's files
 * survived it. Pass every directory and every key a writer may use.
 *
 * The file is removed rather than edited. A snapshot is HMAC-signed over its
 * whole body, so editing one tenant out of it breaks the signature the file
 * exists to carry, and a file whose signature no longer covers its contents
 * is worse than no file: it reads as proof. A format 2 file names its
 * tenants by keyed tag, so this finds the tenant without opening the seal.
 *
 * A snapshot whose signature does not verify under any key is kept in place
 * and NAMED. It is either corrupt or tampered, and deleting it would destroy the
 * evidence of that. The caller decides what to do about it; this function
 * refuses to make it disappear quietly.
 */
export function purgeSnapshotsForUser(
  backupDirs: string | readonly string[],
  userId: string,
  snapshotKeys: string | readonly string[],
): SnapshotPurgeResult {
  const result: SnapshotPurgeResult = { removed: [], unverified: [], examined: 0 };
  const dirs = [...new Set(typeof backupDirs === 'string' ? [backupDirs] : backupDirs)];
  const keys = [...new Set(typeof snapshotKeys === 'string' ? [snapshotKeys] : snapshotKeys)].filter(Boolean);

  dirs.forEach((backupDir, dirIndex) => {
    if (!existsSync(backupDir)) return;
    const label = (name: string) => (dirIndex === 0 ? name : join(backupDir, name));

    for (const name of readdirSync(backupDir)) {
      if (!name.startsWith('audit-snapshot-') || !name.endsWith('.json')) continue;
      const filepath = join(backupDir, name);
      result.examined++;

      let snapshot: AnyAuditSnapshot;
      try {
        snapshot = JSON.parse(readFileSync(filepath, 'utf-8')) as AnyAuditSnapshot;
      } catch {
        // Unparseable is a form of unverified: it cannot be shown to be free of
        // this tenant's rows, and it cannot be shown to be tampered either.
        result.unverified.push(label(name));
        continue;
      }

      const key = verifyingKey(snapshot, keys);
      if (key === null) {
        result.unverified.push(label(name));
        continue;
      }

      if (!carriesTenant(snapshot, userId, key)) continue;

      unlinkSync(filepath);
      result.removed.push(label(name));
    }
  });

  return result;
}
