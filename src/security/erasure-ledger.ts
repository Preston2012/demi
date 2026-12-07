/**
 * S291 / F-007: the record that an account was erased, and what it is for.
 *
 * restoreBackup replaces the data directory wholesale, so a bundle written
 * before an account erasure carries that tenant's memories, audit rows and
 * episodes straight back over the erasure. The vault already solved this shape
 * for secrets: a ledger beside the vault file, read before the swap and
 * re-applied after it (`src/security/vault/default-local.ts`). This is the same
 * mechanism for tenants.
 *
 * WHY THE ENTRIES ARE HASHED. A list of everyone who ever asked to be forgotten
 * is itself a record about them, and writing that list in plaintext to answer a
 * deletion request is the wrong trade. An entry is
 * `sha256(salt || userId)` instead, so the file cannot be read as a list of
 * names. Membership can still be tested, but only by somebody who already holds
 * the user id, and the restored store is exactly that: it carries its own
 * `user_id` values, so the boot-time application can hash each one and find the
 * matches without the ledger ever naming anybody.
 *
 * WHY THERE ARE TWO WATER MARKS. Retention is the other half of the trade: an
 * erasure record that lives forever is a permanent record about a person who
 * asked for none. Entries are pruned past a retention horizon, and pruning
 * opens a hole, because a bundle older than a pruned entry would restore that
 * tenant with nothing left to catch it. `pruned` is the newest erasure ever
 * removed by pruning, and a restore from before it refuses rather than
 * resurrecting silently. `latest` is the newest erasure ever recorded and is
 * never pruned, so the marks survive the entries they describe.
 *
 * The files are NOT named `*.tombstones`. collectDeletionsAfter in the backup
 * provider globs that extension and reads every line as a vault ref, so sharing
 * it would report erased tenants as deleted secrets.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { SYSTEM_SCOPE_SQL_MARKER } from '../repository/sqlite/tenant-qualified.js';

/** One erased tenant. `h` is the salted hash of the user id, never the id. */
export interface ErasureLedgerEntry {
  h: string;
  erasedAt: string;
}

/**
 * The marks that outlive the entries. `latest` is the newest erasure ever
 * recorded; `pruned` is the newest one retention has removed, or null when
 * nothing has been pruned yet.
 */
export interface ErasureWaterMarks {
  latest: string | null;
  pruned: string | null;
}

/** Everything the ledger holds, as one value a restore can carry across. */
export interface ErasureLedgerState {
  saltHex: string;
  entries: ErasureLedgerEntry[];
  marks: ErasureWaterMarks;
}

export class ErasureLedgerError extends Error {}

const LEDGER_NAME = 'erasure.ledger';
const SALT_NAME = 'erasure.ledger.salt';
const MARKS_NAME = 'erasure.ledger.marks';
const SALT_BYTES = 32;

/**
 * The directory the ledger lives in for a given store, or null when there is
 * none.
 *
 * `:memory:` has no data directory, and `dirname(':memory:')` is `.`, so a
 * naive call writes the ledger into whatever the process's working directory
 * happens to be. Caught by a test suite that found three of these in the
 * repository root. There is also nothing to protect: an in-memory store cannot
 * be in a backup bundle, so an erasure against it can never be undone by a
 * restore.
 */
export function erasureDataDir(dbPath: string): string | null {
  return dbPath === ':memory:' ? null : dirname(dbPath);
}

export function erasureLedgerPath(dataDir: string): string {
  return join(dataDir, LEDGER_NAME);
}

export function erasureSaltPath(dataDir: string): string {
  return join(dataDir, SALT_NAME);
}

export function erasureMarksPath(dataDir: string): string {
  return join(dataDir, MARKS_NAME);
}

/** The salt, or null when no erasure has ever been recorded here. */
export function readErasureSalt(dataDir: string): string | null {
  const path = erasureSaltPath(dataDir);
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(raw)) {
    throw new ErasureLedgerError(
      `Unreadable erasure salt at ${path}. Every entry in the ledger is hashed under it, ` +
        `so a salt that cannot be read makes the whole ledger unmatchable.`,
    );
  }
  return raw;
}

function ensureErasureSalt(dataDir: string): string {
  const existing = readErasureSalt(dataDir);
  if (existing) return existing;
  mkdirSync(dataDir, { recursive: true });
  const salt = randomBytes(SALT_BYTES).toString('hex');
  writeFileSync(erasureSaltPath(dataDir), salt + '\n', { mode: 0o600 });
  return salt;
}

/** The ledger's entry for a user id, under a given salt. */
export function tenantHash(saltHex: string, userId: string): string {
  return createHash('sha256').update(Buffer.from(saltHex, 'hex')).update(userId, 'utf8').digest('hex');
}

/**
 * Every entry in the ledger.
 *
 * A line that cannot be parsed refuses rather than being skipped, for the same
 * reason the vault refuses one: from a reader's seat a swallowed line and an
 * absent line are indistinguishable, and one of them is an erasure that quietly
 * stopped being enforced.
 */
export function readErasureLedger(dataDir: string): ErasureLedgerEntry[] {
  const path = erasureLedgerPath(dataDir);
  if (!existsSync(path)) return [];

  const entries: ErasureLedgerEntry[] = [];
  const lines = readFileSync(path, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let parsed: ErasureLedgerEntry;
    try {
      parsed = JSON.parse(line) as ErasureLedgerEntry;
    } catch {
      throw new ErasureLedgerError(
        `Unreadable erasure ledger at ${path}:${i + 1}. Refusing to continue rather than ` +
          `lose an erasure: a line that cannot be read is a tenant who asked to be forgotten ` +
          `and would come back on the next restore.`,
      );
    }
    if (typeof parsed.h !== 'string' || typeof parsed.erasedAt !== 'string') {
      throw new ErasureLedgerError(
        `Malformed erasure ledger entry at ${path}:${i + 1}. Expected an object carrying h and erasedAt.`,
      );
    }
    entries.push({ h: parsed.h, erasedAt: parsed.erasedAt });
  }
  return entries;
}

export function readErasureMarks(dataDir: string): ErasureWaterMarks {
  const path = erasureMarksPath(dataDir);
  if (!existsSync(path)) return { latest: null, pruned: null };
  const raw = readFileSync(path, 'utf8').trim();
  if (!raw) return { latest: null, pruned: null };
  let parsed: Partial<ErasureWaterMarks>;
  try {
    parsed = JSON.parse(raw) as Partial<ErasureWaterMarks>;
  } catch {
    throw new ErasureLedgerError(
      `Unreadable erasure water marks at ${path}. These are what catch a restore from before ` +
        `a pruned erasure, so an unreadable one cannot be treated as absent.`,
    );
  }
  return {
    latest: typeof parsed.latest === 'string' ? parsed.latest : null,
    pruned: typeof parsed.pruned === 'string' ? parsed.pruned : null,
  };
}

function writeErasureMarks(dataDir: string, marks: ErasureWaterMarks): void {
  mkdirSync(dataDir, { recursive: true });
  writeAtomic(erasureMarksPath(dataDir), JSON.stringify(marks) + '\n');
}

/**
 * Rewrite through a sibling and a rename, never a truncate in place. A crash
 * partway through an in-place rewrite of this file loses erasures, and an
 * erasure lost on disk is a tenant who comes back.
 */
function writeAtomic(path: string, contents: string): void {
  const tmp = `${path}.tmp-${randomBytes(8).toString('hex')}`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  renameSync(tmp, path);
}

function maxIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

/**
 * Record that a tenant was erased. Called after the cascade commits, because an
 * erasure that rolled back is not one to carry across a restore.
 */
export function recordErasure(dataDir: string, userId: string, now = new Date()): ErasureLedgerEntry {
  const saltHex = ensureErasureSalt(dataDir);
  const entry: ErasureLedgerEntry = { h: tenantHash(saltHex, userId), erasedAt: now.toISOString() };

  appendFileSync(erasureLedgerPath(dataDir), JSON.stringify(entry) + '\n', { mode: 0o600 });

  const marks = readErasureMarks(dataDir);
  writeErasureMarks(dataDir, { latest: maxIso(marks.latest, entry.erasedAt), pruned: marks.pruned });

  return entry;
}

/** The whole ledger as one value, for a restore to read before the swap. */
export function readErasureLedgerState(dataDir: string): ErasureLedgerState | null {
  const saltHex = readErasureSalt(dataDir);
  if (!saltHex) return null;
  return { saltHex, entries: readErasureLedger(dataDir), marks: readErasureMarks(dataDir) };
}

/** Lay a whole state down, for a restore to apply after the swap. */
export function writeErasureLedgerState(dataDir: string, state: ErasureLedgerState): void {
  mkdirSync(dataDir, { recursive: true });
  writeAtomic(erasureSaltPath(dataDir), state.saltHex + '\n');
  writeAtomic(erasureLedgerPath(dataDir), state.entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  writeErasureMarks(dataDir, state.marks);
}

export interface ErasurePruneResult {
  kept: number;
  removed: number;
  /** The newest erasure this prune removed, folded into the pruned mark. */
  prunedThrough: string | null;
}

/**
 * Drop entries older than the retention horizon and move the pruned mark up to
 * cover them. The mark is what keeps the prune honest: the entries go, the
 * statement that erasures happened before this time does not.
 */
export function pruneErasureLedger(dataDir: string, retentionDays: number, now = new Date()): ErasurePruneResult {
  const saltHex = readErasureSalt(dataDir);
  if (!saltHex) return { kept: 0, removed: 0, prunedThrough: null };

  const entries = readErasureLedger(dataDir);
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();

  const kept: ErasureLedgerEntry[] = [];
  let prunedThrough: string | null = null;
  for (const entry of entries) {
    if (entry.erasedAt < cutoff) {
      prunedThrough = maxIso(prunedThrough, entry.erasedAt);
    } else {
      kept.push(entry);
    }
  }

  if (prunedThrough === null) return { kept: kept.length, removed: 0, prunedThrough: null };

  const marks = readErasureMarks(dataDir);
  writeAtomic(erasureLedgerPath(dataDir), kept.map((e) => JSON.stringify(e)).join('\n') + '\n');
  writeErasureMarks(dataDir, { latest: marks.latest, pruned: maxIso(marks.pruned, prunedThrough) });

  return { kept: kept.length, removed: entries.length - kept.length, prunedThrough };
}

/**
 * Which of these user ids the ledger says were erased.
 *
 * The caller supplies the ids, which is the whole point of hashing them: the
 * ledger answers the question without ever being able to ask it.
 */
export function matchErasedTenants(state: ErasureLedgerState, userIds: readonly string[]): string[] {
  if (state.entries.length === 0) return [];
  const hashes = new Set(state.entries.map((e) => e.h));
  return userIds.filter((id) => hashes.has(tenantHash(state.saltHex, id)));
}

/**
 * The minimum a repository has to offer for its erasures to be re-applied.
 * Structural on purpose: this module has no business importing the repository.
 */
export interface ErasureApplyTarget {
  getDatabase(): { prepare(sql: string): { all(): unknown[] } };
  deleteUserCascade(userId: string): Promise<unknown>;
}

export interface ErasureApplyResult {
  /** Entries the ledger held when this ran. */
  ledgerEntries: number;
  /** Tenants found alive in the store and erased again. */
  reErased: number;
  /** Entries retention removed afterwards. */
  pruned: number;
}

/** Minimal logger shape, so this does not depend on the engine's. */
interface ErasureLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * S291 / F-007: apply the ledger to the store, then prune it.
 *
 * This is the ledger's consumer, and it is what the vault does at load time
 * with its own tombstones. The backup provider cannot do it: it holds a data
 * directory and no database handle, so a restore lays the ledger down and the
 * next boot is what makes it mean something.
 *
 * A tenant in the ledger who still has rows is a tenant a restore brought back,
 * so the cascade runs again. A failure propagates and stops the boot, because
 * an engine that could not re-apply an erasure would come up serving the
 * tenant who asked to be forgotten.
 *
 * Nothing here logs a user id. The ids are the one thing the hashing exists to
 * keep out of the record, and a log line is a record.
 */
export async function applyPendingErasures(
  dataDir: string,
  target: ErasureApplyTarget,
  retentionDays: number,
  log?: ErasureLog,
  now = new Date(),
): Promise<ErasureApplyResult> {
  const state = readErasureLedgerState(dataDir);
  if (!state || state.entries.length === 0) {
    return { ledgerEntries: 0, reErased: 0, pruned: 0 };
  }

  // Cross-tenant by intent: the question is which tenants exist at all, so
  // that each one can be tested against the ledger. There is no tenant to
  // scope it to, which is what the marker is for.
  const rows = target
    .getDatabase()
    .prepare(`${SYSTEM_SCOPE_SQL_MARKER} SELECT DISTINCT user_id AS userId FROM memories`)
    .all() as { userId: string | null }[];
  const liveUserIds = rows.map((r) => r.userId).filter((id): id is string => typeof id === 'string');

  const resurrected = matchErasedTenants(state, liveUserIds);
  for (const userId of resurrected) {
    await target.deleteUserCascade(userId);
  }

  if (resurrected.length > 0) {
    log?.warn(
      { tenants: resurrected.length, ledgerEntries: state.entries.length },
      'Erased tenants were present in the store and have been erased again. ' +
        'A restore from before their erasure is the way this happens.',
    );
  }

  const prune = pruneErasureLedger(dataDir, retentionDays, now);
  return { ledgerEntries: state.entries.length, reErased: resurrected.length, pruned: prune.removed };
}
