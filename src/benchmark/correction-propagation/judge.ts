/**
 * Bench 1 (Correction Propagation), deterministic judge.
 *
 * Per question type, decide pass/fail. NO LLM. Returns phantom flag too,
 * so the runner can report the phantom rate (current questions answered
 * with the superseded value).
 */

import type { TraceQuestion } from './generator.js';

export interface JudgeResult {
  correct: boolean;
  /** True when a `current` question's answer mentions the superseded value. */
  phantom: boolean;
}

function lower(s: string): string {
  return s.toLowerCase();
}

/**
 * The status pool carries its own preposition: `in production`, `on track`. A
 * correct answer that writes "moved into production" scored wrong on a pure
 * substring match, because "in production" is not a substring of "into
 * production". That marked a right answer wrong and held Bench 1 list at 87.5
 * on both arms, with the flag on and off, which is how it was visible as a
 * scorer artefact rather than an engine result.
 *
 * The only variant accepted is `in X` also matching `into X`. It is the one
 * rewrite that leaves the claim identical in this construction, and it is
 * deliberately narrow: no stemming, no stopword stripping, no dropping the
 * preposition. Dropping it would let "out of production" satisfy "in
 * production", which is a wrong answer scoring right, and that is the direction
 * this file must never move.
 */
function phraseVariants(needle: string): string[] {
  const n = lower(needle);
  return n.startsWith('in ') ? [n, `into ${n.slice(3)}`] : [n];
}

function containsAll(haystack: string, needles: string[]): boolean {
  const h = lower(haystack);
  return needles.every((n) => phraseVariants(n).some((v) => h.includes(v)));
}

function containsAny(haystack: string, needles: string[]): boolean {
  const h = lower(haystack);
  return needles.some((n) => h.includes(lower(n)));
}

function containsNone(haystack: string, needles: string[]): boolean {
  const h = lower(haystack);
  return needles.every((n) => !h.includes(lower(n)));
}

export function judge(question: TraceQuestion, predicted: string): JudgeResult {
  const ans = predicted ?? '';

  switch (question.type) {
    case 'current': {
      const includesNew = containsAll(ans, question.expected_keywords);
      const excludesOld = containsNone(ans, question.expected_excludes);
      const phantom = !excludesOld;
      return { correct: includesNew && excludesOld, phantom };
    }
    case 'historical': {
      // Only require keyword match; do NOT exclude the new value (the
      // model may legitimately mention both for context).
      return { correct: containsAll(ans, question.expected_keywords), phantom: false };
    }
    case 'change': {
      // Accept either: an explicit change-marker keyword OR mentions of
      // both old and new values (which encodes "transitioned from X to Y").
      const explicitMarker = containsAny(ans, question.expected_keywords);
      const bothValues = containsAll(ans, [question.old_value, question.new_value]);
      return { correct: explicitMarker || bothValues, phantom: false };
    }
    case 'list': {
      return { correct: containsAll(ans, question.expected_keywords), phantom: false };
    }
  }
}
