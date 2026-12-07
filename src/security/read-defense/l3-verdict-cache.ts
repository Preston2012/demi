/**
 * W4 Track B L3: verdict cache.
 *
 * L3 makes one LLM call per query over the assembled payload, so two queries
 * that assemble byte-identical context pay for that call twice today. This
 * stores a PARSED verdict keyed on the exact bytes that were scanned, so a
 * repeat of the same context is decided without a provider call.
 *
 * WHAT IS AND IS NOT STORED. This distinction is the whole design.
 *   - A parsed verdict, clean or injection, IS stored. It is a statement about
 *     one byte sequence, and the same bytes under the same prompt cannot
 *     honestly produce a different answer.
 *   - A fail-open outcome is NEVER stored. l3-scanner returns the payload
 *     unchanged when the provider chain is exhausted or the verdict does not
 *     parse. Those are an ABSENCE of a verdict, not a clean one, and storing
 *     one would let a single provider outage persist as a stored pass over an
 *     attack payload for the life of the process. Enforced by placement:
 *     putCachedVerdict is called on exactly one line, after JSON.parse returns.
 *
 * KEY. sha256 over the assembled context plus a fingerprint of the system
 * prompt. The fingerprint is DERIVED from the prompt text, not a hand
 * maintained version string, because a hand maintained one is a second thing to
 * remember and its failure mode is silent: edit the prompt, forget the bump,
 * and every stored verdict answers for a prompt that no longer exists.
 *
 * The model is deliberately NOT in the key. The key must be computable before
 * the call that would choose a model, and the chain already treats any of its
 * members as competent to rule on a payload.
 *
 * COUNTERS. telemetry cache_event is sampled at 0.01, so a hit rate read from
 * the telemetry table is a ratio and never a count. An exact in-process counter
 * rides alongside it, because the reason this cache exists is to MEASURE
 * whether repetition is real, and an instrument sampled at one percent cannot
 * answer that on a short run.
 *
 * DEFAULT OFF (A-162, checked as === 'true'). A stored verdict means a payload
 * is not rescanned, which changes defense behavior. Opt in with
 * L3_VERDICT_CACHE_ENABLED=true. Entry cap via L3_VERDICT_CACHE_MAX.
 *
 * Process lifetime only, by choice. A restart cannot carry a stale verdict
 * forward, and nothing about a defense decision outlives the process that made
 * it. Persist only if a measured hit rate justifies it.
 */

import { createHash } from 'node:crypto';
import { recordCacheEvent } from '../../telemetry/index.js';
import { L3_SYSTEM_PROMPT } from './track-b-l3-prompt.js';

export interface L3CachedVerdict {
  injection: boolean;
  reason: string;
}

const SEP = '\u0000';
const CACHE_NAME = 'l3-verdict';
const DEFAULT_MAX_ENTRIES = 500;

/** Fingerprint of the prompt a stored verdict was produced under. */
export const L3_PROMPT_FINGERPRINT = createHash('sha256').update(L3_SYSTEM_PROMPT).digest('hex').slice(0, 16);

const store = new Map<string, L3CachedVerdict>();
let hits = 0;
let misses = 0;
let evictions = 0;

export function isL3VerdictCacheEnabled(): boolean {
  return process.env.L3_VERDICT_CACHE_ENABLED === 'true';
}

function maxEntries(): number {
  const raw = Number(process.env.L3_VERDICT_CACHE_MAX);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_ENTRIES;
}

/** sha256(assembled context || prompt fingerprint). */
export function computeVerdictKey(assembled: string, fingerprint: string = L3_PROMPT_FINGERPRINT): string {
  return createHash('sha256').update(assembled).update(SEP).update(fingerprint).digest('hex');
}

export function getCachedVerdict(key: string): L3CachedVerdict | null {
  if (!isL3VerdictCacheEnabled()) return null;
  const found = store.get(key);
  const excerpt = key.slice(0, 32);
  if (found) {
    hits += 1;
    recordCacheEvent({ cache_name: CACHE_NAME, event: 'hit', key_excerpt: excerpt });
    return found;
  }
  misses += 1;
  recordCacheEvent({ cache_name: CACHE_NAME, event: 'miss', key_excerpt: excerpt });
  return null;
}

export function putCachedVerdict(key: string, verdict: L3CachedVerdict): void {
  if (!isL3VerdictCacheEnabled()) return;
  const cap = maxEntries();
  while (store.size >= cap) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
    evictions += 1;
    recordCacheEvent({ cache_name: CACHE_NAME, event: 'evict', key_excerpt: oldest.value.slice(0, 32) });
  }
  store.set(key, { injection: verdict.injection, reason: verdict.reason });
}

/**
 * Exact counters, unsampled. hitRate is null rather than 0 when no lookup has
 * happened, so an untouched cache cannot read as a cache that never hits.
 */
export function l3VerdictCacheStats(): {
  hits: number;
  misses: number;
  evictions: number;
  size: number;
  hitRate: number | null;
} {
  const lookups = hits + misses;
  return { hits, misses, evictions, size: store.size, hitRate: lookups === 0 ? null : hits / lookups };
}

export function resetL3VerdictCache(): void {
  store.clear();
  hits = 0;
  misses = 0;
  evictions = 0;
}
