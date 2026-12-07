/**
 * Wedge 3: cache-key derivation for the materializations table.
 *
 * Contract (design §3.2, plus the tenant):
 *   cache_key = sha256(
 *     user_id,
 *     "<conv_id>:<seq_start>:<seq_end>",
 *     policy_id,
 *     asof_anchor_truncated_to_minute,
 *   )
 *
 * Same minute → same key (two ingests in the same minute share work).
 * Different policy or different STONE window → different key (A/B native).
 *
 * WHY THE TENANT IS IN THE KEY. It was not, and the value was in scope at the
 * only call site: materialize() passes opts.userId to the adjudicator and to
 * fetchPriorMemoriesForSubject two frames down. Without it, two tenants whose
 * conversation ids collide in the same minute under the same policy share one
 * entry, and the second one to ask gets the first one's stored assertions back
 * as a cache hit. A cache that is keyed by everything except who is asking
 * answers the wrong person confidently.
 *
 * An absent userId keys as the empty string rather than as 'system'. Sharing a
 * cache entry with the system partition is the same defect wearing a default.
 *
 * Mirrors the length-prefix separator pattern from src/cache/cache-store.ts
 * to avoid trivial concatenation collisions (e.g. "ab|c" vs "a|bc").
 */

import { createHash } from 'node:crypto';

const SEP = '\x1f';

export interface CacheKeyInput {
  conversationId: string;
  seqStart: number;
  seqEnd: number;
  policyId: string;
  asOf: string;
  userId: string | undefined;
}

export function computeCacheKey(input: CacheKeyInput): string {
  const window = `${input.conversationId}:${input.seqStart}:${input.seqEnd}`;
  const minute = truncateToMinute(input.asOf);
  const h = createHash('sha256');
  h.update(input.userId ?? '');
  h.update(SEP);
  h.update(window);
  h.update(SEP);
  h.update(input.policyId);
  h.update(SEP);
  h.update(minute);
  return h.digest('hex');
}

/**
 * Truncate an ISO8601 timestamp to minute resolution.
 *
 * "2026-05-18T12:34:56.789Z" -> "2026-05-18T12:34:00.000Z"
 *
 * Uses minute floor (not rounding) so 12:34:59.999 and 12:34:00.000 collapse
 * to the same key, but 12:35:00.000 starts a fresh row. See packet §3 test
 * cases "minute truncation pair" and "minute truncation distinct".
 */
export function truncateToMinute(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Materializer: invalid asOf timestamp "${iso}"`);
  }
  d.setUTCSeconds(0, 0);
  return d.toISOString();
}
