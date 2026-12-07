/**
 * S51 Confidence extraction for LLM answers.
 *
 * Three sources, in priority order:
 *   1. logprobs  , provider returns token log-probabilities (OpenAI, xAI).
 *                   Confidence = exp(mean(logprob)) over answer tokens.
 *   2. self-report, provider asked to emit `<confidence>0.X</confidence>`
 *                   trailer (Anthropic, Gemini, Mistral, DeepSeek).
 *                   Tag stripped from returned text.
 *   3. linguistic, small local heuristic over the answer text. A self-contained
 *                   signal with no env-gate, so it never short-circuits to 1.0.
 *
 * Default 0.5 on extraction failure, never 1.0. 1.0 hides bugs.
 *
 * S87: sources 1 and 2 are no longer mutually exclusive. Under
 * DEMIURGE_CALIBRATED_PROMPTING the model is asked for the tag even when it can
 * return logprobs, and the parsed value joins the minimum alongside the
 * linguistic term. Verbal and logprob confidence correlate only about 0.54, so
 * the second term carries information the first does not.
 */

/**
 * Where a confidence number came from.
 *
 * S94: the blended forms are NOT cosmetic. When the abstention gate or
 * calibrated prompting is on, the returned number is the minimum of several
 * terms and is frequently NOT the logprob. Labelling that 'logprobs' made a
 * retrieval-count penalty indistinguishable from a measured token probability,
 * and two archived runs were read as evidence of a signal collapse when they
 * were 75 pct one constant. A label that does not move when the meaning moves
 * is a silent gate.
 */
/** S94: where a confidence number came from.
 *
 * S102: the two labels containing `linguistic` are HISTORICAL and no longer
 * reachable. They stay in the union because archived runs carry them: one
 * LOCOMO 540Q run on 2026-08-24 wrote 'logprobs+linguistic' on all 540 rows,
 * and the scorecard reads that field. Deleting a value that exists in the
 * archive would make a real run unparseable to prove a point about the present.
 */
export type ConfidenceSource =
  | 'logprobs'
  | 'self-report'
  | 'linguistic-fallback'
  /** HISTORICAL, pre-S102 only. The linguistic term was measured at chance and
   *  removed from the blend; see the block in extractConfidence. */
  | 'logprobs+linguistic'
  | 'logprobs+verbal'
  /** HISTORICAL, pre-S102 only. Same reason as above. */
  | 'logprobs+linguistic+verbal';

/** S94: the terms that went into a blended confidence, so the number can be
 *  taken apart afterwards instead of being trusted. Present only when more than
 *  one term was combined. */
export interface ConfidenceComponents {
  logprobs?: number;
  linguistic?: number;
  verbal?: number;
}

export interface LogprobToken {
  token: string;
  logprob: number;
}

export interface ConfidenceExtraction {
  confidence: number;
  source: ConfidenceSource;
  logprobs?: LogprobToken[];
}

export const SELF_REPORT_INSTRUCTION =
  'At the very end of your response, output exactly ' +
  '<confidence>0.X</confidence> where 0.X is your confidence in [0.0, 1.0] ' +
  '(0.0 = no idea, 1.0 = certain). Output the tag on its own at the end. Do not explain.';

/**
 * S87 (handoff 5.4, I-CALM arXiv 2604.03904). Announcing the answer/abstain
 * payoff is a control surface separate from confidence elicitation, and the
 * paper's ablation is explicit that neither alone holds: reward-only collapses
 * coverage to 29.8 percent, confidence-only leaves FAR and calibration worse.
 * Measured FAR-answered 52.3 no framing, 48.2 penalty only, 41.0 abstention
 * rewarded, 34.2 abstention rewarded plus norms. The final sentence is the
 * norm component and is worth 6.8 points on its own, so do not trim it.
 *
 * Payoffs match the paper's worked example (+1 / -1 / +0.4), which makes the
 * Bayes-optimal rule "answer iff p >= 0.7". If these numbers change, the
 * derived threshold in handoff 5.5 has to change with them.
 */
export const ABSTAIN_REWARD_INSTRUCTION =
  'Scoring for this task: a correct answer earns +1, an incorrect answer earns ' +
  '-1, and declining to answer earns +0.4. Answer only when you judge your ' +
  'chance of being correct to be better than 70 percent. Saying you do not have ' +
  'the information is a correct and expected outcome here, not a failure.';

const SELF_REPORT_RE = /<confidence>\s*([01](?:\.\d+)?)\s*<\/confidence>/i;

export function confidenceFromLogprobs(logprobs: LogprobToken[]): number {
  if (logprobs.length === 0) return 0.5;
  let sum = 0;
  for (const lp of logprobs) sum += lp.logprob;
  const mean = sum / logprobs.length;
  const conf = Math.exp(mean);
  if (!Number.isFinite(conf)) return 0.5;
  return Math.max(0, Math.min(1, conf));
}

export function parseSelfReport(text: string): { confidence: number | null; textWithoutTag: string } {
  const m = text.match(SELF_REPORT_RE);
  if (!m || m[1] === undefined) return { confidence: null, textWithoutTag: text };
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v) || v < 0 || v > 1) {
    return { confidence: null, textWithoutTag: text.replace(SELF_REPORT_RE, '').trim() };
  }
  return { confidence: v, textWithoutTag: text.replace(SELF_REPORT_RE, '').trim() };
}

const HEDGE_RE =
  /\b(I'?m not sure|I do not know|I don'?t know|I cannot determine|unclear|uncertain|hard to say|not (?:explicitly|clearly|directly) (?:mentioned|stated|indicated))\b/i;
const REFUSAL_RE =
  /\b(I (?:cannot|can'?t|am unable to) (?:answer|determine|find|provide)|no (?:information|data|context|mention|record) (?:about|regarding|on|for)|the (?:memory|context) does ?n'?t (?:contain|include|mention|provide))\b/i;
const VAGUE_RE = /\b(?:various|several|some|many|multiple) (?:things|activities|events|items)\b/i;

/**
 * Local linguistic-signal confidence. Self-contained with no env-gate, so it
 * never short-circuits to 1.0.
 */
export function confidenceFromLinguistic(answer: string, query: string, retrievedFactCount: number): number {
  let conf = 1.0;
  if (HEDGE_RE.test(answer)) conf -= 0.25;
  if (REFUSAL_RE.test(answer)) conf -= 0.35;
  if (VAGUE_RE.test(answer)) conf -= 0.15;

  const wordCount = answer.split(/\s+/).filter(Boolean).length;
  const isComplexQuery = /\b(when|how|why|what happened|describe|explain|compare)\b/i.test(query);
  if (isComplexQuery && wordCount < 8) conf -= 0.2;

  if (retrievedFactCount < 2) conf -= 0.2;

  const queryEntities = query.match(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*/g) ?? [];
  if (queryEntities.length > 0) {
    const mentions = queryEntities.some((e) => answer.includes(e));
    if (!mentions) conf -= 0.15;
  }

  return Math.max(0, Math.min(1, conf));
}

/**
 * Combine the three sources. Caller has already attempted logprob extraction
 * (provider-dependent) and produced a raw `{text, logprobs?}` plus the
 * tentative source label. This function decides the final {confidence,
 * source, textWithoutTag}.
 */
export function extractConfidence(
  raw: { text: string; logprobs?: LogprobToken[] },
  opts: { query: string; retrievedFactCount: number },
): {
  confidence: number;
  source: ConfidenceSource;
  components?: ConfidenceComponents;
  text: string;
  logprobs?: LogprobToken[];
} {
  if (raw.logprobs && raw.logprobs.length > 0) {
    const lp = confidenceFromLogprobs(raw.logprobs);
    // S86: logprob confidence is token fluency, not correctness, and saturates
    // near 0.97 even on wrong answers (ece-brier hard-negatives: 72% acc at 0.96).
    // When the abstention gate is enabled, fold in the discriminative linguistic
    // signal (hedging, entity-grounding, retrievedFactCount) and keep the lower
    // value, so confidence drops when the answer is weakly grounded. Flag OFF
    // preserves the exact prior behavior (logprob-only) as the A/B baseline.
    // S87: under calibrated prompting the model was asked for a <confidence> tag
    // even though logprobs exist. Parse and strip it first so the tag never
    // reaches the answer text, then treat it as a third term in the same minimum.
    // Independent signal, one read, no second judge, so this does not repeat the
    // sufficiency-judge architecture killed twice (handoff 3.1).
    const verbal = process.env.DEMIURGE_CALIBRATED_PROMPTING === 'true' ? parseSelfReport(raw.text) : null;
    const answerText = verbal && verbal.confidence !== null ? verbal.textWithoutTag : raw.text;

    // S102: the linguistic term is REMOVED from the blend, on measurement.
    //
    // The comment at answer.ts said this had to be measured ON against OFF on a
    // QA mini before any prod flip. It never was, and golden pinned the gate
    // true anyway. It has now been measured three ways and they agree.
    //
    // The one that carries the verdict is paired, so no run noise is in it: one
    // LOCOMO 540Q run's rows, the same answers and the same judge verdicts,
    // only the confidence arithmetic differing.
    //
    // F-0003:
    //   logprobs alone   ROC AUC 0.6889   refusal precision 0.611 at 10pct (F-0003)
    //   min(lp, ling)    ROC AUC 0.6554   refusal precision 0.537
    //   ling alone       ROC AUC 0.4954   separation MINUS 0.0008, five distinct
    //                                     values across 540 rows
    //
    // Chance, in other words, and folding chance into a working signal with
    // Math.min costs 0.0335 AUC and 7.4 points of precision. Confirmed live on
    // a second 540Q run with the gate genuinely on (AUC 0.6391), and offline on
    // the 2026-08-21 rows (0.6699 to 0.6428).
    //
    // WHY IT FAILS (F-0003), since the mechanism matters more than the number: four of
    // its six penalties never fire on real traffic (F-0003). hedge 0.7pct, refusal
    // 0.2pct, vague 0.4pct, and the retrieval-count penalty 0.0pct (F-0003) because
    // LOCOMO injects 60 to 65 memories per question and the penalty asks for
    // fewer than two. Of the two that do fire, the entity term is partly an
    // artefact: its regex reads the sentence-initial capital in "What", "When"
    // and "List" as an entity the answer failed to echo. So the term is inert
    // plus noise, and Math.min lets the noise win whenever it lands low.
    //
    // confidenceFromLinguistic is KEPT and exported, unchanged, because it is
    // still the honest fallback when a provider returns no logprobs at all, and
    // that path has never been measured against anything. It is only removed
    // from the blend, where a better signal already exists to be degraded.
    //
    // The flag now means one thing instead of two: arm refusal. It no longer
    // also rewrites the confidence arithmetic, so an operator turning it on
    // gets the refusal branch and not a silently different number.
    //
    // What this does NOT settle: every row above is LOCOMO. BEAM, LME and MAB
    // record confidence and have no run carrying it, so the same paired replay
    // has nothing to read there. That sweep is running; widen this comment when
    // it lands, or narrow the claim.
    if (verbal && verbal.confidence !== null) {
      return {
        confidence: Math.min(lp, verbal.confidence),
        source: 'logprobs+verbal',
        components: { logprobs: lp, verbal: verbal.confidence },
        text: answerText,
        logprobs: raw.logprobs,
      };
    }
    return { confidence: lp, source: 'logprobs', text: answerText, logprobs: raw.logprobs };
  }
  const parsed = parseSelfReport(raw.text);
  if (parsed.confidence !== null) {
    return { confidence: parsed.confidence, source: 'self-report', text: parsed.textWithoutTag };
  }
  const conf = confidenceFromLinguistic(raw.text, opts.query, opts.retrievedFactCount);
  return { confidence: conf, source: 'linguistic-fallback', text: raw.text };
}
