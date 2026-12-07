import { createHmac, randomBytes } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  chmodSync,
  chownSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { checkLedgerAgainstHead, computeDeletionHead, parseDeletionHead, type DeletionHead } from './deletion-head.js';
import { createLogger } from '../config.js';

const log = createLogger('memory-tombstone');

/**
 * Per-memory deletion bookkeeping that lives beside the store, not inside it.
 * Nothing here names a memory id or any text in the clear: the ledger holds
 * salted hashes only, so a leaked ledger reveals no deleted content.
 */
export class MemoryTombstoneError extends Error {}

/** The ledger lock could not be taken: another live writer held it for the whole wait. */
export class MemoryLedgerLockError extends MemoryTombstoneError {}

// A dedicated SQLite file used only for its lock; it holds no data. memory-delete.lock* is never bundled.
const LOCK_NAME = 'memory-delete.lock.db';
// The wait is SQLite's busy timeout: synchronous on the calling thread, and spent only while a live process
// holds the lock mid-append. The cap bounds the worst case.
const LOCK_TIMEOUT_MS = 2_000;

/**
 * The lock db is created as the store's owner. The audit cron unit runs as root and can be the first to open
 * the store: a root-owned lock file would leave the server (a service user) unable to open it, and every
 * deletion would fail. A root run therefore hands the file to the owner of the data directory. Best effort:
 * a failure is logged, never fatal.
 */
function ownLockFileLikeStore(dataDir: string, path: string): void {
  try {
    chmodSync(path, 0o600);
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const st = statSync(dataDir);
      if (st.uid !== 0) chownSync(path, st.uid, st.gid);
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'could not set owner or mode on memory-delete.lock.db');
  }
}

/**
 * T-670 rounds 8 and 9. One exclusive cross-process lock for every writer of the ledger, held for the whole
 * append, verify and cut-back sequence. It is an exclusive transaction on a dedicated SQLite file, which
 * SQLite takes as an fcntl lock: the kernel releases it when the holder exits or is killed, so there is no
 * stale lock to judge or reclaim, and a restarted server (PID 1 again in its container, or on a new host
 * name after a recreate) is never mistaken for the holder. A busy lock is waited on for up to the timeout
 * (SQLite's busy timeout), then the writer fails closed with MemoryLedgerLockError: nothing recorded and
 * nothing purged.
 */
function withLedgerLock<T>(dataDir: string, timeoutMs: number, fn: () => T): T {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, LOCK_NAME);
  const db = new Database(path, { timeout: timeoutMs });
  try {
    ownLockFileLikeStore(dataDir, path);
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch (err) {
      if ((err as { code?: string }).code === 'SQLITE_BUSY') {
        throw new MemoryLedgerLockError(
          `memory-delete.ledger is locked by another process (${path}) for longer than ${timeoutMs} ms; ` +
            'the deletion was not recorded and nothing was purged. Retry once that writer is done.',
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

const SALT_NAME = 'memory-delete.salt';
const LEDGER_NAME = 'memory-delete.ledger';
const HEAD_NAME = 'memory-delete.head';
const SALT_PATTERN = /^[0-9a-f]{64}$/;

export interface MemoryDeleteEntry {
  h: string;
  deletedAt: string;
}

export interface MemoryDeleteState {
  saltHex: string;
  entries: MemoryDeleteEntry[];
}

function readSaltFile(path: string): string {
  const salt = readFileSync(path, 'utf8').trim();
  // An unreadable salt is never replaced: a new one would orphan every hash made under the old one.
  if (!SALT_PATTERN.test(salt)) {
    throw new MemoryTombstoneError('memory-delete.salt is malformed; refusing to replace it');
  }
  return salt;
}

function ensureSalt(dir: string): string {
  const path = join(dir, SALT_NAME);
  if (existsSync(path)) return readSaltFile(path);
  mkdirSync(dir, { recursive: true });
  const salt = randomBytes(32).toString('hex');
  try {
    writeFileSync(path, salt + '\n', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return readSaltFile(path);
    throw err;
  }
  return salt;
}

export function loadMemoryDeleteSalt(dbPath: string): string {
  if (dbPath === ':memory:') return randomBytes(32).toString('hex');
  return ensureSalt(dirname(dbPath));
}

export function readMemoryDeleteSalt(dataDir: string): string | null {
  const path = join(dataDir, SALT_NAME);
  if (!existsSync(path)) return null;
  return readSaltFile(path);
}

function hmacHex(saltHex: string, message: string): string {
  return createHmac('sha256', Buffer.from(saltHex, 'hex')).update(message).digest('hex');
}

export function idempotencyKeyHash(saltHex: string, userId: string, key: string): string {
  return hmacHex(saltHex, 'demiurge-idempotency-v1\0' + userId + '\0' + key);
}

export function deletedMemoryHash(saltHex: string, memoryId: string): string {
  return hmacHex(saltHex, 'demiurge-memory-delete-v1\0' + memoryId);
}

function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    // not every platform or filesystem can fsync a directory; the file itself is already synced
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Cut the ledger back to `before`, but only when everything past `before` is a prefix of this call's own line.
 * Anything else there was appended by another writer (a second process opening the store, such as the audit
 * chain cron's purge at open), and cutting it would silently drop a line that writer has already acknowledged;
 * left in place, the fragment makes the read-back refuse instead.
 */
function cutBackOwnBytes(path: string, before: number, own: Buffer): void {
  const size = statSync(path).size;
  if (size <= before || size - before > own.length) return;
  const tail = Buffer.alloc(size - before);
  const rfd = openSync(path, 'r');
  try {
    readSync(rfd, tail, 0, tail.length, before);
  } finally {
    closeSync(rfd);
  }
  if (tail.equals(own.subarray(0, tail.length))) truncateSync(path, before);
}

/**
 * Append one line to the ledger and make it durable, or leave the ledger as it was.
 *
 * A failed or short append (a full disk part way through a line) must not leave a fragment: the next line
 * would land on it and the two would read as one unparseable line, and a ledger that does not parse refuses
 * the store at the next open. So the length before the append is noted, the line is written in full and
 * fsynced, and on any failure the ledger is cut back to that length before the error goes up.
 */
function appendLedgerLine(path: string, line: string): void {
  const existed = existsSync(path);
  const before = existed ? statSync(path).size : 0;
  const buf = Buffer.from(line, 'utf8');
  let fd: number | undefined;
  try {
    fd = openSync(path, 'a', 0o600);
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
    // The first append created the file: make its directory entry durable too (a no-op where the
    // platform cannot fsync a directory).
    if (!existed) fsyncDirectory(dirname(path));
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // the original error is the one to report
      }
      fd = undefined;
    }
    try {
      cutBackOwnBytes(path, before, buf);
    } catch {
      // the original error is the one to report; an unreadable tail is refused at the next open
    }
    throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function recordMemoryDeletion(
  dataDir: string,
  memoryId: string,
  now: Date = new Date(),
  opts: { lockTimeoutMs?: number } = {},
): MemoryDeleteEntry {
  return withLedgerLock(dataDir, opts.lockTimeoutMs ?? LOCK_TIMEOUT_MS, () => recordLocked(dataDir, memoryId, now));
}

function recordLocked(dataDir: string, memoryId: string, now: Date): MemoryDeleteEntry {
  const salt = ensureSalt(dataDir);
  const entry: MemoryDeleteEntry = { h: deletedMemoryHash(salt, memoryId), deletedAt: now.toISOString() };
  appendLedgerLine(join(dataDir, LEDGER_NAME), JSON.stringify(entry) + '\n');
  // The deletion is recorded once its line is down in a ledger that still parses. A ledger that does not
  // parse now (say a fragment of an earlier torn append that this line was joined onto) has not recorded
  // it: that throws, and deleteMemory refuses with nothing purged.
  const state = { saltHex: salt, entries: readMemoryDeleteLedger(dataDir) };
  // T-670: the head follows. Nothing about the head fails a recorded deletion: a head that lags the ledger
  // reads as consistent, and the next deletion or backup brings it up.
  try {
    let verdict: string;
    try {
      const recorded = readRecordedDeletionHead(dataDir);
      verdict = recorded === null ? 'ok' : checkLedgerAgainstHead(state, recorded);
    } catch {
      // An unreadable head is not replaced either.
      verdict = 'malformed';
    }
    if (verdict !== 'ok') {
      // Never rewrite the head from a ledger that contradicts it: that erases the evidence.
      log.error(
        { verdict },
        'memory-delete.ledger contradicts or memory-delete.head is unreadable; head left as it is',
      );
      return entry;
    }
    writeDeletionHead(dataDir, computeDeletionHead(state));
  } catch (err) {
    log.error(
      { err: (err as Error).message },
      'memory-delete.head not updated after a recorded deletion; it lags the ledger, which reads as consistent',
    );
  }
  return entry;
}

export function readMemoryDeleteLedger(dataDir: string): MemoryDeleteEntry[] {
  const path = join(dataDir, LEDGER_NAME);
  if (!existsSync(path)) return [];
  const entries: MemoryDeleteEntry[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    // A skipped line would be a deletion that silently stops being enforced.
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new MemoryTombstoneError('memory-delete.ledger has an unreadable line');
    }
    const e = parsed as Partial<MemoryDeleteEntry> | null;
    if (!e || typeof e.h !== 'string' || !/^[0-9a-f]{64}$/.test(e.h) || typeof e.deletedAt !== 'string') {
      throw new MemoryTombstoneError('memory-delete.ledger has a malformed line');
    }
    entries.push({ h: e.h, deletedAt: e.deletedAt });
  }
  return entries;
}

export function readMemoryDeleteState(dataDir: string): MemoryDeleteState | null {
  const saltHex = readMemoryDeleteSalt(dataDir);
  if (saltHex === null) return null;
  return { saltHex, entries: readMemoryDeleteLedger(dataDir) };
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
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

export function writeMemoryDeleteState(dataDir: string, state: MemoryDeleteState): void {
  mkdirSync(dataDir, { recursive: true });
  atomicWrite(join(dataDir, SALT_NAME), state.saltHex + '\n');
  atomicWrite(join(dataDir, LEDGER_NAME), state.entries.map((e) => JSON.stringify(e) + '\n').join(''));
  writeDeletionHead(dataDir, computeDeletionHead(state));
}

function writeDeletionHead(dataDir: string, head: DeletionHead): void {
  atomicWrite(join(dataDir, HEAD_NAME), JSON.stringify(head) + '\n');
}

/** The head recorded beside the ledger, or null when there is none (a store from before T-670). Never derived. */
export function readRecordedDeletionHead(dataDir: string): DeletionHead | null {
  const path = join(dataDir, HEAD_NAME);
  if (!existsSync(path)) return null;
  try {
    return parseDeletionHead(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    throw new MemoryTombstoneError('memory-delete.head is malformed; refusing to replace it');
  }
}

/**
 * T-670: the deletion head of the store in `dataDir`, computed from its ledger
 * and checked against the head recorded beside it. This is what an operator
 * copies offsite and later supplies to a restore as the newest known head.
 *
 * Null when the directory has no deletion salt. Throws MemoryTombstoneError
 * when the recorded head contradicts the ledger (truncated, reordered or
 * edited); a store with no recorded head (written before T-670) is derived
 * from its ledger, which cannot show a truncation that already happened.
 */
export function currentDeletionHead(dataDir: string): DeletionHead | null {
  const state = readMemoryDeleteState(dataDir);
  if (state === null) return null;
  const recorded = readRecordedDeletionHead(dataDir);
  if (recorded !== null) {
    const verdict = checkLedgerAgainstHead(state, recorded);
    if (verdict !== 'ok') {
      throw new MemoryTombstoneError(`memory-delete.ledger contradicts memory-delete.head (${verdict})`);
    }
  }
  return computeDeletionHead(state);
}

/**
 * Bring the recorded head up to the ledger (a pre-T-670 store gets its first one). Null when there is no salt.
 * The head is computed and written under the ledger lock, the same lock recordLocked writes it under, so a
 * deletion recorded meanwhile cannot be overwritten by an older head. A busy lock fails closed with
 * MemoryLedgerLockError and leaves the head as it was.
 */
export function refreshDeletionHead(dataDir: string, opts: { lockTimeoutMs?: number } = {}): DeletionHead | null {
  if (readMemoryDeleteSalt(dataDir) === null) return null;
  return withLedgerLock(dataDir, opts.lockTimeoutMs ?? LOCK_TIMEOUT_MS, () => {
    // Read inside the lock: a head computed before it was taken could already be behind the ledger.
    const head = currentDeletionHead(dataDir);
    if (head === null) return null;
    const recorded = readRecordedDeletionHead(dataDir);
    if (recorded === null || recorded.count !== head.count || recorded.chain !== head.chain) {
      writeDeletionHead(dataDir, head);
    }
    return head;
  });
}

export function matchDeletedMemories(state: MemoryDeleteState, memoryIds: readonly string[]): string[] {
  if (state.entries.length === 0) return [];
  const hashes = new Set(state.entries.map((e) => e.h));
  return memoryIds.filter((id) => hashes.has(deletedMemoryHash(state.saltHex, id)));
}
