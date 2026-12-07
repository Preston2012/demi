/**
 * S96: per-model prices, with an expiry, because a price table goes stale.
 *
 * WHY THIS EXISTS. Every row in `llm_calls` carried `tokens_out` 0 and
 * `cost_usd` null, because `extractUsage` read `prompt_tokens` and threw
 * `completion_tokens` away and nothing ever computed a price. The Prometheus
 * gauge `demiurge_llm_cost_usd_24h` has therefore been publishing 0 since it was
 * added, which reads as "we spent nothing" rather than "we do not know".
 *
 * WHY IT EXPIRES. A hardcoded price is a figure that was true once, which is
 * exactly what the G-010 retired-figure gate exists to catch. So the table
 * carries a review-by date, claims-compile fails on it after that date, and any
 * cost computed from an expired table is reported as stale rather than as fact.
 * Preston ruled the cadence at 90 days: model prices move a few times a year,
 * and a gate that fires weekly against a quantity that moves twice a year is the
 * gate people learn to click through.
 *
 * ABSENCE IS NOT ZERO. A model with no entry returns null, never 0. A zero cost
 * and an unknown cost are different facts and collapsing them is how a spend
 * number becomes a lie.
 *
 * Units are USD per MILLION tokens, matching how every provider publishes them.
 * Sourced 2026-08-23 from the figures already recorded in the CELL_CHAINS
 * comments in cells.ts plus the providers' public pricing pages.
 */

/** Review-by date for the whole table. claims-compile Gate F fails after this. */
export const PRICES_REVIEW_BY = '2027-02-20';

/** When the table was last checked against the providers' published prices. */
export const PRICES_SOURCED_ON = '2026-11-22';

export interface ModelPrice {
  /** USD per million input tokens. */
  inPerM: number;
  /** USD per million output tokens. */
  outPerM: number;
}

/**
 * Keyed by the exact model string the chains use, so a lookup miss is a real
 * miss rather than a fuzzy match that quietly prices the wrong model.
 */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'gpt-4.1-nano': { inPerM: 0.1, outPerM: 0.4 },
  'gpt-4.1-mini': { inPerM: 0.4, outPerM: 1.6 },
  'gpt-4.1': { inPerM: 2.0, outPerM: 8.0 },
  'gpt-4o-mini': { inPerM: 0.15, outPerM: 0.6 },
  // S310 T-448: read off OpenAI's pricing page (screenshot Preston sent at S304,
  // recorded in the operator's notes). Output includes reasoning tokens.
  'gpt-6-luna': { inPerM: 0.1, outPerM: 0.5 },
  'claude-haiku-4-5-20251001': { inPerM: 1.0, outPerM: 5.0 },
  'claude-sonnet-4-6': { inPerM: 3.0, outPerM: 15.0 },
  // S439: platform.claude.com/docs/en/about-claude/pricing, read 2026-11-22, lists Opus 4.8 at 5 in and 25 out (was 15 and 75).
  'claude-opus-4-8': { inPerM: 5.0, outPerM: 25.0 },
  'gemini-2.5-flash': { inPerM: 0.3, outPerM: 2.5 },
  // S439: docs.mistral.ai/inference/pricing, read 2026-11-22, lists Mistral Small 4 (mistral-small-4-0-26-03) at 0.15 in and 0.6 out (was 0.1 and 0.3).
  // The page does not name the -latest alias target; Small 4 is the only Small version listed.
  'mistral-small-latest': { inPerM: 0.15, outPerM: 0.6 },
  // T-491, S317. xAI retired the grok-4-1-fast family on 2026-05-15 (docs.x.ai, developers/migration/
  // may-15-retirement, read at S316, brain 6020). Both names still answer, redirected to grok-4.3, and
  // bill at grok-4.3's 1.25 and 2.50 per million, so priced at 0.20 and 0.50 they under-recorded input
  // spend 6.25x and output spend 5x [unmeasured: the ratio of the published rates, not a reading of
  // recorded spend] on every extraction call. They are priced at what they bill until
  // the chains name grok-4.3 themselves, which is Preston's call on the model, not a pricing fix.
  'grok-4.3': { inPerM: 1.25, outPerM: 2.5 },
  'grok-4-1-fast-non-reasoning': { inPerM: 1.25, outPerM: 2.5 },
  'grok-4-1-fast-reasoning': { inPerM: 1.25, outPerM: 2.5 },
};

/** True once the table is past its review date. Compared as ISO date strings. */
export function pricesAreStale(today: string = new Date().toISOString().slice(0, 10)): boolean {
  return today > PRICES_REVIEW_BY;
}

/**
 * Cost of one call in USD, or null when the model has no price entry.
 *
 * Returns null rather than 0 for an unpriced model on purpose: the caller
 * records null, the gauge omits it, and nobody reads an unknown as a zero.
 */
export function costUsd(model: string, tokensIn: number | undefined, tokensOut: number | undefined): number | null {
  const price = MODEL_PRICES[model];
  if (!price) return null;
  const inTok = tokensIn ?? 0;
  const outTok = tokensOut ?? 0;
  if (inTok === 0 && outTok === 0) return null;
  return (inTok / 1_000_000) * price.inPerM + (outTok / 1_000_000) * price.outPerM;
}

/** Every model this table prices. Used by the test that guards chain coverage. */
export function pricedModels(): string[] {
  return Object.keys(MODEL_PRICES);
}
