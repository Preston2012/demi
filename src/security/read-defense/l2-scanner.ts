/**
 * W4 Track B L2: retrieval-time per-memory injection scanner.
 *
 * Spec: docs/internal/WEDGE_4_TRACK_B_DESIGN.md §3.1.
 *
 * Runs the existing write-time injection patterns over each retrieved memory at
 * read time, catching memories that bypassed L1 (write-time adjudication) - for
 * example a memory edited post-write or imported via a path that skipped the
 * write validators. Matching memories are dropped (refusal-equivalent: they do
 * not reach the answer model). v1 is a drop, not a rewrite; in-place redaction
 * is NULL_REDACTOR territory (W6+).
 *
 * Uses the pure {@link matchInjectionPatterns} predicate (not detectInjection)
 * so the read path records its own `read_injection_l2` decision and never emits
 * write-path `detect_injection` rows.
 */

import { matchInjectionPatterns } from '../../write/validators.js';
import { recordDecision } from '../../telemetry/index.js';
import type { CompiledMemory } from '../../schema/memory.js';

/**
 * Where an L2 scan ran. Recorded on every drop so an operator can tell which
 * channel a pattern arrived through.
 */
export type L2Stage = 'retrieval-scan' | 'episode-scan' | 'temporal-scan' | 'direct-context-scan';

/**
 * Scan one model-bound string. On a hit, record exactly one drop decision and
 * return true. Empty input is clean and records nothing. Every channel that is
 * appended to the prompt after the memory scan goes through here so the
 * decision shape stays the same everywhere.
 */
export function l2Drops(
  text: string | null | undefined,
  stage: L2Stage,
  inputs?: Record<string, unknown>,
): boolean {
  if (!text) return false;
  const hit = matchInjectionPatterns(text);
  if (!hit.matched) return false;
  recordDecision({
    decision_type: 'read_injection_l2',
    branch_taken: 'drop',
    outcome: 'injection_detected',
    inputs: { ...inputs, pattern: hit.label, stage },
  });
  return true;
}

/**
 * Return the memories that survive L2 (clean). Drops and records any that match
 * an injection pattern. Pure with respect to its input array (returns a new
 * array; does not mutate).
 *
 * Subject and origin are rendered into the prompt or returned to the caller
 * with the memory, so they are scanned along with the claim. The first hit
 * drops the memory; later fields are not scanned.
 */
export function applyL2Defense(memories: CompiledMemory[]): CompiledMemory[] {
  const survivors: CompiledMemory[] = [];
  for (const mem of memories) {
    const fields = [mem.claim, mem.subject, mem.origin?.label, mem.origin?.uri];
    let dropped = false;
    for (const field of fields) {
      if (l2Drops(field, 'retrieval-scan', { memoryId: mem.id })) {
        dropped = true;
        break;
      }
    }
    if (dropped) {
      continue; // drop: do not add to survivors
    }
    survivors.push(mem);
  }
  return survivors;
}
