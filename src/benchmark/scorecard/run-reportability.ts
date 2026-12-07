/**
 * Is a run REPORTABLE, or is it a harness failure wearing a score?
 *
 * S102. Five of 70 archived LOCOMO runs score exactly 0.000 across 296 scored
 * questions each. They are not measurements. They are the seeder partition
 * mismatch that bench-locomo.sh's own header describes: the legacy seeder wrote
 * with no user_id, the runner read userId=locomo-conv-N, retrieval returned
 * nothing, every answer was wrong. All five sat inside one fingerprint group
 * alongside a single working run at 47.6 percent, and VARIANCE.md reported the F-0005
 * group as 7.9 percent plus or minus 19.4pp (F-0005).
 *
 * START_HERE calls VARIANCE.md the noise floor, and every regression verdict is
 * measured against it. A sigma assembled from five failures makes a real
 * regression in that cell invisible.
 *
 * This is promoted rule A-193 applied to a surface it was never wired into: an
 * error is not a wrong answer. The S101 verifier work already does the same
 * thing one layer up, printing NOT REPORTABLE for an arm above five percent
 * errors.
 *
 * TWO SIGNALS, and the order matters:
 *
 *   1. ZERO RETRIEVAL. Every question in the run retrieved nothing. This is the
 *      CAUSE, and it is unambiguous: an engine that returns no memories at all
 *      for hundreds of consecutive questions is broken, not unlucky. Requires
 *      retrieved_count, added in the same change.
 *
 *   2. ZERO CORRECT over a meaningful number of questions. This is the SYMPTOM,
 *      and it is weaker, because a genuinely catastrophic engine would also
 *      trip it and that IS a result worth seeing. It is kept because the
 *      archived runs predate retrieved_count and would otherwise stay invisible,
 *      and because a run that answers nothing correctly cannot inform a noise
 *      floor either way.
 *
 * Nothing here is silent. An excluded run is reported with its reason and
 * counted, so a reader sees what was dropped rather than a quietly smaller n.
 * If EVERY run in a group is excluded, the group reports sigma unknown with the
 * reason, never sigma zero.
 */
import type { NormalizedRecord } from './types.js';

/** Below this, "zero correct" says more about the sample than the engine. */
export const MIN_QUESTIONS_FOR_ZERO_CORRECT = 30;

export interface RunVerdict {
  reportable: boolean;
  reason: string | null;
}

/**
 * Judge one run, which is one source file's worth of records.
 */
export function judgeRun(run: NormalizedRecord[]): RunVerdict {
  if (run.length === 0) return { reportable: false, reason: 'no records' };

  // Signal 1: the cause. Only meaningful where the bench recorded a count at
  // all; absent is "the bench did not say" and must never be read as zero.
  //
  // S102: this first deployed as `!== null`, which is exactly the mistake the
  // field was added to prevent. A record built without the key at all has it
  // UNDEFINED, not null, so every such run passed the "all counted" test and
  // then passed the "all zero" test via `?? 0`, and the whole scorecard variance
  // suite went red because every fixture run was judged a harness failure. `!=
  // null` covers both absences. Writing a doc comment about absent-is-not-zero
  // and then coding one of the two absences is worth remembering.
  const counted = run.filter((r) => r.retrieved_count != null);
  if (counted.length === run.length && counted.every((r) => r.retrieved_count === 0)) {
    return {
      reportable: false,
      reason: `zero retrieval on all ${run.length} questions: the engine returned no memories at all, which is a harness failure and not a score`,
    };
  }

  // Signal 2: the symptom.
  const correct = run.filter((r) => r.outcome === 'correct').length;
  if (correct === 0 && run.length >= MIN_QUESTIONS_FOR_ZERO_CORRECT) {
    return {
      reportable: false,
      reason: `zero correct across ${run.length} scored questions: cannot inform a noise floor whatever the cause`,
    };
  }

  return { reportable: true, reason: null };
}
