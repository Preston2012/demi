import { createHash, createHmac } from 'node:crypto';
import type { MemoryDeleteEntry, MemoryDeleteState } from './memory-tombstone.js';

/**
 * T-670: the deletion head.
 *
 * A salt proves two replicas are one lineage; it does not prove either holds
 * every deletion the lineage has made. The head is the missing half: a count
 * of the ledger's entries and a hash chained over them in order. Each entry's
 * link commits to the link before it, so a ledger that lost its tail has a
 * smaller count, and one that was reordered or edited has a different chain
 * at the same count.
 *
 * The head carries no memory id and no text: the entries it chains are
 * already salted hashes, and the lineage is named by a one-way fingerprint of
 * the salt rather than the salt. It is small enough to keep offsite.
 *
 * Heads are comparable only within one lineage, and only along one ledger
 * order. A restore lays down bundle entries first and then the live entries
 * the bundle lacks, which is the live order when the live ledger extends the
 * bundle's; two replicas that deleted different memories independently and
 * were merged in different orders can read as diverged, which errs toward
 * refusing.
 */
export class DeletionHeadError extends Error {}

export interface DeletionHead {
  /** Format version of this record. */
  v: 1;
  /** How many ledger entries the chain covers. Only ever grows within a lineage. */
  count: number;
  /** Lowercase hex chain over the first `count` entries. */
  chain: string;
  /** One-way fingerprint of the salt, naming the lineage the head belongs to. */
  saltFp: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;

export function saltFingerprint(saltHex: string): string {
  return createHash('sha256')
    .update('demiurge-deletion-head-salt-v1\0' + saltHex)
    .digest('hex')
    .slice(0, 32);
}

function genesis(saltHex: string): string {
  return createHmac('sha256', Buffer.from(saltHex, 'hex')).update('demiurge-deletion-head-genesis-v1').digest('hex');
}

function link(prev: string, e: MemoryDeleteEntry): string {
  return createHash('sha256').update(`${prev}\0${e.h}\0${e.deletedAt}`).digest('hex');
}

/** The chain over the first `n` entries (all of them when n is omitted or too large). */
export function chainAt(state: MemoryDeleteState, n: number = state.entries.length): string {
  let chain = genesis(state.saltHex);
  const upto = Math.min(n, state.entries.length);
  for (let i = 0; i < upto; i++) chain = link(chain, state.entries[i]!);
  return chain;
}

export function computeDeletionHead(state: MemoryDeleteState): DeletionHead {
  return {
    v: 1,
    count: state.entries.length,
    chain: chainAt(state),
    saltFp: saltFingerprint(state.saltHex),
  };
}

/** Validate an untrusted value (a file, an offsite copy, a caller's argument) as a head. */
export function parseDeletionHead(value: unknown): DeletionHead {
  const o = value as Partial<DeletionHead> | null;
  if (
    !o ||
    typeof o !== 'object' ||
    o.v !== 1 ||
    typeof o.count !== 'number' ||
    !Number.isSafeInteger(o.count) ||
    o.count < 0 ||
    typeof o.chain !== 'string' ||
    !HEX64.test(o.chain) ||
    typeof o.saltFp !== 'string' ||
    !HEX32.test(o.saltFp)
  ) {
    throw new DeletionHeadError('malformed deletion head');
  }
  return { v: 1, count: o.count, chain: o.chain, saltFp: o.saltFp };
}

export type LedgerIntegrity = 'ok' | 'foreign' | 'truncated' | 'altered';

/**
 * Does the ledger still contain what a head recorded beside it says it held?
 * A ledger that is longer than the head is fine (the head is only refreshed
 * after the append); shorter is truncated, and a different chain over the same
 * prefix is a reordered or edited ledger.
 */
export function checkLedgerAgainstHead(state: MemoryDeleteState, recorded: DeletionHead): LedgerIntegrity {
  if (recorded.saltFp !== saltFingerprint(state.saltHex)) return 'foreign';
  if (state.entries.length < recorded.count) return 'truncated';
  return chainAt(state, recorded.count) === recorded.chain ? 'ok' : 'altered';
}

export type HeadComparison = 'current' | 'behind' | 'diverged' | 'other-lineage';

/** Where a ledger stands against the newest head known for its lineage. */
export function compareToNewest(state: MemoryDeleteState, newest: DeletionHead): HeadComparison {
  if (newest.saltFp !== saltFingerprint(state.saltHex)) return 'other-lineage';
  if (state.entries.length < newest.count) return 'behind';
  return chainAt(state, newest.count) === newest.chain ? 'current' : 'diverged';
}
