/**
 * Product scorecard, abstention resolution (S78, spec §4, §5 view 7).
 *
 * `abstained` is filled one of two ways (generalizing the prototype):
 *  - SHADOW: from an abstention-gate log (`abstention_gate` JSON lines, field
 *    `wouldAbstain`, matched by the 80-char `q` prefix the gate logs). This is
 *    how the gate's effect is simulated before it ships live.
 *  - LIVE: detect the canonical decline string in `predicted`. The committed
 *    archive carries `predicted` text, so this gives a real abstention read
 *    with no gate log at all.
 *
 * After abstention is set, `wrong` is recomputed (a declined answer is not a
 * hallucination).
 */

import { readFileSync } from 'node:fs';
import type { NormalizedRecord } from './types.js';
import { recomputeWrong } from './normalize.js';

/** Canonical decline phrasings the engine emits when it refuses to answer. Kept
 *  deliberately conservative, a false "abstained" would understate wrong_rate,
 *  so only unambiguous refusals match. */
/**
 * v1, FROZEN. Every abstained/wrong split published before S95 was produced by
 * exactly these seven patterns. Kept so any recount can be run against the
 * version that produced the number it is being compared to.
 */
export const DECLINE_PATTERNS_V1: readonly RegExp[] = [
  /\bI (don't|do not|cannot|can't|am not able to|am unable to)\b.*\b(have|find|provide|answer|determine|know)\b/i,
  /\bno (information|info|record|mention|data)\b.*\b(available|provided|found|about|regarding)\b/i,
  /\bthere is no (information|mention|record|data)\b/i,
  /\b(insufficient|not enough) (information|context|data)\b/i,
  /\bunable to (answer|determine|find)\b/i,
  /^(?:I'm|I am) not sure\.?$/i,
  /\bcannot be (answered|determined) (from|with|based on)\b/i,
];

/**
 * v2 additions, S95. v1 requires the refusal to be first person or to put "no"
 * adjacent to "information", and the engine's most common refusal does neither:
 * "The context does not provide information about X". S91 finding B49 found the
 * same adjacency gap on the runner side, where 45 correct refusals were scored
 * as confident assertions.
 *
 * These are matched against the LEAD CLAUSE only, never the whole answer. The
 * first recount over the archive proved why: applied whole-string they swept up
 * real answers that carry a trailing caveat ("You have been working with
 * Michael since January 10 ... the memory does not indicate ..."), which is an
 * answer, not a refusal. A refusal leads with the refusal.
 */
const DECLINE_LEAD_PATTERNS_V2: readonly RegExp[] = [
  /\b(context|memory|memories|records?|conversations?|information provided)\b[^.]{0,60}?\b(does not|doesn't|do not|don't)\b[^.]{0,30}?\b(provide|specify|contain|mention|include|indicate)\b/i,
  /\bnot (provided|specified|mentioned|available|found) in the (context|provided context|memories|records|conversation)\b/i,
  /\bno (specific|particular|further|additional) (information|details?|data|record)\b/i,
];

/** First sentence of a prediction, capped, because a refusal declines up front
 *  and an answer with a caveat declines at the end. */
function leadClause(predicted: string): string {
  const firstStop = predicted.search(/[.!?](\s|$)/);
  const lead = firstStop === -1 ? predicted : predicted.slice(0, firstStop + 1);
  return lead.slice(0, 200);
}

/**
 * A refusal that keeps talking is a partial answer, not a refusal. The archive
 * recount found 108 beam rows the grader scored CORRECT whose first sentence
 * declines on a detail and whose second supplies the fact the engine did have
 * ("... does not provide specific details about the bias audit. It only states
 * that the audit was initiated on April 30"). Abstained takes precedence over
 * correct in `recomputeOutcome`, so sweeping those in would delete real answers
 * from the accuracy column. v2 therefore requires the whole prediction to be
 * the refusal: one sentence, nothing after it.
 */
function isSingleSentence(predicted: string): boolean {
  const trimmed = predicted.trim();
  if (trimmed.length === 0) return false;
  const stops = trimmed.match(/[.!?](\s|$)/g);
  if (stops === null) return true;
  return stops.length === 1 && /[.!?]$/.test(trimmed);
}

/** A named decline detector. Versioned so a recount can always be run against
 *  the version that produced the number it is compared to. */
export interface DeclineDetector {
  version: string;
  matches(predicted: string): boolean;
}

/** v1, FROZEN: seven patterns, whole string. */
export const DECLINE_V1: DeclineDetector = {
  version: 'v1',
  matches: (p) => DECLINE_PATTERNS_V1.some((re) => re.test(p)),
};

/** v2: everything v1 catches, plus the lead-clause shapes it missed. v2 can
 *  only ADD abstentions, never retract one v1 recorded. */
export const DECLINE_V2: DeclineDetector = {
  version: 'v2',
  matches: (p) =>
    DECLINE_V1.matches(p) || (isSingleSentence(p) && DECLINE_LEAD_PATTERNS_V2.some((re) => re.test(leadClause(p)))),
};

/** The detector the scorecard applies today. Reported on every abstention run
 *  so a moved split is never silent (G-047). */
export const DECLINE_DETECTION_VERSION = DECLINE_V2.version;

export function looksLikeDecline(predicted: string | null, detector: DeclineDetector = DECLINE_V2): boolean {
  if (!predicted) return false;
  return detector.matches(predicted);
}

export type AbstentionSource = 'gate-log' | 'decline-detection' | 'none';

export interface AbstentionApplyResult {
  source: AbstentionSource;
  /** Which decline-pattern set produced the split, when decline-detection ran.
   *  Null under gate-log mode, where no pattern was consulted. */
  decline_version: string | null;
  /** records with no gate verdict matched (gate-log mode only). */
  no_verdict: number;
  /** records whose abstained flag was set true. */
  abstained_total: number;
  /** True when opts.gateLog was supplied, whether or not it yielded anything. */
  gate_log_requested: boolean;
  /**
   * Verdicts parsed from that log. Zero while `gate_log_requested` is true means
   * the requested shadow mode did not happen and decline-detection ran instead.
   * Without this the two cases are indistinguishable in the output, so a run
   * that silently fell back reads exactly like one that never asked.
   */
  gate_log_verdicts: number;
}

interface GateVerdict {
  wouldAbstain: boolean;
}

/** Parse an abstention-gate log into a prefix → verdict map (prototype logic). */
export function loadGateVerdicts(logPath: string): Map<string, GateVerdict> {
  const verdicts = new Map<string, GateVerdict>();
  let text: string;
  try {
    text = readFileSync(logPath, 'utf-8');
  } catch {
    return verdicts;
  }
  // S291: a verdict line whose question was withheld. The join key is the
  // question, so these are unusable, and an empty map sends the caller back to
  // decline-detection without a word about why. That is the failure this
  // counts: a run whose abstention number quietly came from a different method
  // than the one it asked for.
  let withheldQuestions = 0;

  for (const line of text.split('\n')) {
    const i = line.indexOf('{"tag":"abstention_gate"');
    if (i < 0) continue;
    try {
      const d = JSON.parse(line.slice(i)) as { q?: string; wouldAbstain?: boolean };
      if (typeof d.q === 'string') verdicts.set(d.q, { wouldAbstain: d.wouldAbstain === true });
      else withheldQuestions++;
    } catch {
      // skip malformed line
    }
  }

  if (withheldQuestions > 0 && verdicts.size === 0) {
    console.warn(
      `[abstention] ${withheldQuestions} gate verdict(s) in ${logPath} carry no question text, so none ` +
        `can be joined to a row. The engine that wrote them ran without ` +
        `DEMIURGE_BENCH_CONTENT_CAPTURE=true (S291): every bench profile sets it, a bare engine does not.`,
    );
  }

  return verdicts;
}

function matchVerdict(question: string, verdicts: Map<string, GateVerdict>): GateVerdict | null {
  const key = question.slice(0, 80);
  const direct = verdicts.get(key);
  if (direct) return direct;
  const prefix60 = question.slice(0, 60);
  for (const [k, v] of verdicts) {
    if (question.startsWith(k) || k.startsWith(prefix60)) return v;
  }
  return null;
}

export interface AbstentionApplyOptions {
  /** Path to an abstention-gate log (shadow mode). */
  gateLog?: string;
  /** Force decline-string detection even if a gate log is given. */
  useDeclineDetection?: boolean;
}

/**
 * Set `abstained` on every record and recompute `wrong`. Prefers the gate log
 * when supplied; otherwise falls back to decline detection on `predicted`.
 * Returns which source was used and how many questions lacked a verdict.
 */
export function applyAbstention(records: NormalizedRecord[], opts: AbstentionApplyOptions = {}): AbstentionApplyResult {
  let source: AbstentionSource = 'none';
  let noVerdict = 0;
  let abstainedTotal = 0;

  const gateLogRequested = Boolean(opts.gateLog) && !opts.useDeclineDetection;
  const verdicts = gateLogRequested && opts.gateLog ? loadGateVerdicts(opts.gateLog) : null;

  for (const r of records) {
    let abstained = false;
    if (verdicts && verdicts.size > 0) {
      source = 'gate-log';
      const v = matchVerdict(r.question, verdicts);
      if (v === null) noVerdict++;
      else abstained = v.wouldAbstain;
    } else {
      source = 'decline-detection';
      abstained = looksLikeDecline(r.predicted);
    }
    r.abstained = abstained;
    if (abstained) abstainedTotal++;
    recomputeWrong(r);
  }

  if (records.length === 0) source = 'none';
  return {
    source,
    decline_version: source === 'decline-detection' ? DECLINE_DETECTION_VERSION : null,
    no_verdict: noVerdict,
    abstained_total: abstainedTotal,
    gate_log_requested: gateLogRequested,
    gate_log_verdicts: verdicts ? verdicts.size : 0,
  };
}
