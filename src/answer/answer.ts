/**
 * S51, first-class engine answer surface.
 *
 * Today the engine returns memories for upstream injection (dispatch.search).
 * `answerQuery()` adds an opinionated wrapper: search → LLM call → confidence
 * extraction → return `{answer, confidence, search, model}`.
 *
 * Used by `dispatch.answer()` and by the calibration benches (ECE/Brier,
 * recall@K) where confidence-vs-correctness is the metric.
 *
 * Default answer prompt is concise. Caller can override via opts.answerPrompt.
 *
 * S65 Sprint 1: closes what brain #2044 left open. `nowIso` now plumbs through
 * AnswerOpts to dispatch.search. Pinning the engine "now" anchor per
 * conversation eliminates wall-clock leak that would otherwise bust
 * retrieval-cache hits across iteration cycles.
 *
 * S65 prompt-honesty: per-category prompts and answer-model routing are now
 * applied INSIDE the engine, driven by the classified queryType the search
 * stage already computed. Bench runners that previously handcrafted the
 * system prompt (CATEGORY_PROMPTS + ANSWER_PROMPT_SUFFIX env override +
 * router suffix) are now honest by going through dispatch.answer(). Real
 * users get the same per-category prompts and routing as the bench measures.
 * No bench-only prompt construction.
 */

import type { SearchResult } from '../core/dispatch.js';
import type { ConfidenceSource, LogprobToken } from '../llm/confidence.js';
import { getPromptForQuery } from '../inject/prompts.js';
import { promptSuffixForQueryType } from './router.js';
import { routeToCell } from './query-router.js';
import { chainForCell } from '../llm/cells.js';
import { runProviderChainWithConfidence } from '../llm/provider-chain.js';
import { onByDefault } from '../config/flag-defaults.js';
import { capturedText, contentHash } from '../config/content-capture.js';

export interface AnswerResult {
  /** Final answer string (self-report tag stripped if present). */
  answer: string;
  /** Confidence in [0,1]. Default 0.5 on extraction failure (never 1.0). */
  confidence: number;
  /** How confidence was derived. */
  confidenceSource: ConfidenceSource;
  /** The retrieval result that grounded the answer. */
  search: SearchResult;
  /** Model that produced the answer (after fallback chain resolution). */
  model: string;
  /** Optional logprobs for confidence diagnostics. */
  logprobs?: LogprobToken[];
}

export interface AnswerOpts {
  model?: string;
  maxRules?: number;
  maxTokens?: number;
  conversationId?: string;
  userId?: string;
  temperature?: number;
  /**
   * Override the engine's per-category answer prompt. Most callers should
   * leave this unset and let the engine pick a per-queryType prompt via
   * getPromptForQuery(). Only set this when you need to pin a specific
   * prompt (e.g. ablation tests, special-purpose surfaces).
   *
   * S65 prompt-honesty: bench runners MUST NOT set this, bench scores must
   * reflect what production users actually get, and production users get
   * the engine-selected per-category prompt.
   */
  answerPrompt?: string;
  /**
   * S65: per-conversation "now" anchor for bi-temporal filtering, RRF reference,
   * query-expansion's relative-date normalization, freshness scoring, and
   * reranker recency math. Used by bench runners to pin per-conversation
   * wall-clock when seeding historical transcripts; production callers (MCP /
   * REST) leave this undefined to keep server wall-clock behavior. Plumbing
   * the override eliminates wall-clock leak that would bust retrieval-cache
   * hits across iteration cycles. Brain #2044 + Sprint 1 cost mitigation.
   *
   * D3 (S71): nowIso no longer modifies the answer prompt. The
   * `Today is YYYY-MM-DD.` anchor that previously got prepended was a
   * read-time band-aid for relative-date resolution that should happen
   * at write-time (see A3 asOf primitive + D1 Temporal Parse IR).
   * nowIso is still forwarded to dispatch.search for retrieval-side
   * freshness/RRF/reranker wall-clock pinning.
   */
  nowIso?: string;
}

const DEFAULT_MODEL = 'gpt-4.1-mini';
const DEFAULT_MAX_RULES = 65;
const DEFAULT_MAX_TOKENS = 200;

/**
 * Minimal interface this module needs from CoreDispatch. Defined locally to
 * avoid a hard import cycle with src/core/dispatch.ts (the dispatch module
 * imports answerQuery to implement dispatch.answer()).
 */
export interface SearchCapableDispatch {
  search(
    query: string,
    limit?: number,
    conversationId?: string,
    userId?: string,
    nowIso?: string,
  ): Promise<SearchResult>;
}

export async function answerQuery(
  dispatch: SearchCapableDispatch,
  query: string,
  opts: AnswerOpts = {},
): Promise<AnswerResult> {
  const maxRules = opts.maxRules ?? DEFAULT_MAX_RULES;
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const temperature = opts.temperature ?? 0;

  // S65: forward opts.nowIso to dispatch.search so bench runners get the same
  // per-conversation anchor on the answer path that they get on the search
  // path. Production callers leave nowIso undefined → server wall-clock.
  const search = await dispatch.search(query, maxRules, opts.conversationId, opts.userId, opts.nowIso);

  // S65 prompt-honesty: pick the engine's per-category answer prompt based on
  // the queryType the search stage already classified. Real users get the
  // same prompt selection as the bench measures.
  const queryType = search.raw.metadata.queryType;
  const basePrompt = opts.answerPrompt ?? getPromptForQuery(queryType, query);

  // Lock-routing (S77): one routing source of truth. routeToCell maps the
  // queryType (+ coding detection) to a cell; the answer runs the cell's
  // provider chain so it emits cell_primary_used + provider_failover and gets
  // cross-provider failover. Routing is default-OFF as of S77 (ANSWER_ROUTING === 'true').
  // Per-queryType output guidance (COMPLEX_SUFFIX) is preserved via the suffix;
  // the router changes the model, not the suffix.
  //
  // Bench pinning (NON-NEGOTIABLE): a caller-pinned `opts.model` (--answer-model)
  // collapses to a single-element chain with NO failover, bypassing routing, so
  // the unrouted iteration sweep stays valid even with routing default-on.
  const cell = routeToCell(queryType, query);
  const routingOn = process.env.ANSWER_ROUTING === 'true';
  const suffix = routingOn ? promptSuffixForQueryType(queryType) : '';

  let chain: string[];
  let noFallback = false;
  if (opts.model) {
    chain = [opts.model]; // bench pin: single model, no failover
    noFallback = true;
  } else if (routingOn) {
    chain = chainForCell(cell); // routed: the cell's provider chain
  } else {
    chain = [DEFAULT_MODEL]; // routing disabled, unpinned: today's default model
  }
  if (chain.length === 0) chain = [DEFAULT_MODEL]; // never hand the runner an empty chain

  // D3 (S71): "Today is X" answer-time prefix decommissioned. Relative-date
  // resolution belongs at write-time (A3 asOf primitive + D1 Temporal Parse
  // IR), not stitched onto the answer system prompt. The engine still pins
  // wall-clock for retrieval-side scoring via opts.nowIso → dispatch.search.
  const answerPrompt = `${basePrompt}${suffix}`;

  const userMessage = `Context:\n${search.contextText}\n\nQuestion: ${query}`;
  const retrievedFactCount = search.raw.candidates.length;

  const chainResult = await runProviderChainWithConfidence(answerPrompt, userMessage, {
    cell,
    chain,
    noFallback,
    maxTokens,
    temperature,
    query,
    retrievedFactCount,
    // S65 Sprint 1: stable cacheKey for the production answer surface, keyed by
    // queryType so OpenAI prompt-cache hits stack within a category.
    cacheKey: `demiurge:answer:${queryType}:v2`,
  });

  // S86 abstention gate (GO-LIVE product behavior). Below the codebase's own
  // "no real signal" floor (0.5, the same default extractConfidence uses on
  // failure), refuse rather than assert a likely-wrong answer. A wrong fact about
  // the user's own memories is the cardinal trust failure; an honest decline is
  // the correct behavior. Default OFF (flag doctrine); measured ON vs OFF on
  // ece-brier + QA minis before any prod flip. The decline phrasing matches
  // scorecard DECLINE_PATTERNS so it scores as an abstention, not a hallucination.
  const gateOn = process.env.DEMIURGE_ABSTENTION_GATE === 'true';
  const abstainThreshold = Number(process.env.DEMIURGE_ABSTAIN_THRESHOLD ?? '0.5');
  // `<=` not `<`: the threshold names the floor, and the floor refuses. Strict
  // `<` let the exact no-signal value through, which is reachable, since
  // confidenceFromLinguistic lands on 0.50 for an answer carrying a refusal
  // phrase plus vague wording. Keep this in step with `refused()` in
  // src/benchmark/calibration/risk-coverage.ts or the curve stops predicting
  // the gate at every boundary case.
  // S91 audit 0.4: emit the shadow verdict the scorecard has always tried to
  // read. `loadGateVerdicts` (benchmark/scorecard/abstention.ts:62) parses
  // {"tag":"abstention_gate", ...} lines, and NOTHING in the tree produced one,
  // so applyAbstention silently fell back to regex-matching the answer text and
  // shadow mode had never actually run. The gate was unmeasurable on its own
  // path.
  //
  // `wouldAbstain` is computed from the threshold WITHOUT consulting gateOn.
  // That is the point of a shadow log: with the gate off it says what the gate
  // would have caught, which is what makes an A/B possible before a prod flip.
  // Emitting on both branches means a run has one line per question either way.
  emitGateVerdict(query, chainResult.confidence, chainResult.source, abstainThreshold, gateOn, search);

  if (gateOn && chainResult.confidence <= abstainThreshold) {
    const declined: AnswerResult = {
      answer: "I don't have enough information in memory to answer that confidently.",
      confidence: chainResult.confidence,
      confidenceSource: chainResult.source,
      search,
      model: chainResult.model,
    };
    if (chainResult.logprobs) declined.logprobs = chainResult.logprobs;
    return declined;
  }

  const result: AnswerResult = {
    answer: chainResult.text,
    confidence: chainResult.confidence,
    confidenceSource: chainResult.source,
    search,
    model: chainResult.model,
  };
  if (chainResult.logprobs) result.logprobs = chainResult.logprobs;
  return result;
}

/**
 * S91: one JSONL line per answered question, for the abstention shadow log.
 *
 * Format is dictated by the existing consumer, `loadGateVerdicts`
 * (src/benchmark/scorecard/abstention.ts:62-81): it scans each line for the
 * literal `{"tag":"abstention_gate"` and reads `q` and `wouldAbstain`. `q` is
 * the question truncated to 80 characters because `matchVerdict` keys on
 * `question.slice(0, 80)`, and S291 put it behind
 * DEMIURGE_BENCH_CONTENT_CAPTURE: `qHash` is always written, `q` only when a
 * bench arms the flag, because nothing erases this file.
 *
 * Written to stdout rather than through the pino logger on purpose: bench
 * runners capture stdout to a file and pass that path as `--gate-log`, and the
 * logger's level and redaction config would otherwise decide whether the
 * measurement exists. Off unless DEMIURGE_ABSTENTION_SHADOW_LOG=true, so
 * production stdout is unchanged.
 */
export function emitGateVerdict(
  query: string,
  confidence: number,
  source: ConfidenceSource,
  threshold: number,
  gateEnabled: boolean,
  search: SearchResult,
): void {
  // S108: was `!== 'true'`, so this emitter was opt-in and NEITHER HOST
  // set it. PR #255 added topRetrievalScore to this line five days ago,
  // for the measurement W1 is built on, and it has never once fired in
  // production or on dogfood. Declared and inert, the same class as
  // GOLD_EVIDENCE_LOG. Opt out with =false, deliberately.
  if (!onByDefault(process.env.DEMIURGE_ABSTENTION_SHADOW_LOG)) return;
  // S291 / F-007: the recording stays on, the question comes out of it.
  //
  // This line goes to stdout, and in the systemd deployment stdout is appended
  // to engine.log with no rotation and no erasure reaching it, so those 80
  // characters of the user's question were the product writing its users'
  // words to a permanent file by default. matchVerdict in the scorecard
  // joins on `q`, so a bench arms DEMIURGE_BENCH_CONTENT_CAPTURE and gets it;
  // production gets the hash and the verdict, which is what the gate is for.
  const captured = capturedText(query.slice(0, 80));
  const line = JSON.stringify({
    tag: 'abstention_gate',
    qHash: contentHash(query.slice(0, 80)),
    ...(captured === undefined ? {} : { q: captured }),
    wouldAbstain: confidence <= threshold,
    confidence,
    source,
    threshold,
    // Whether the verdict was ACTED on, as opposed to merely recorded. Lets a
    // shadow run and a live run be told apart in the same log.
    enforced: gateEnabled,
    // S107, RECORDING ONLY. F-0006 measured that the top candidate's retrieval
    // score carries refusal signal the confidence scalar does not, and that the
    // parameter-free rank-sum of the two beat confidence alone in 18 of 18
    // comparisons across six arms on LOCOMO. Nothing here acts on that: the
    // verdict above is unchanged, this line only stops discarding the number.
    //
    // Recording it at the gate is what makes the combination measurable on any
    // future run of any bench without a retrieval replay, which is the exact
    // wall F-0007 hit on BEAM.
    //
    // raw.candidates[0].finalScore, NOT rankedCandidates[0].score. The latter
    // is min-max normalized so the top hit is 1.0 on every question by
    // construction (dispatch.ts SearchResult), and a constant cannot rank
    // anything. That is the same defect shape F-0006 found in dated_fraction.
    //
    // null on an empty candidate set, never 0. A missing score is no evidence,
    // and scoring it as the worst possible value would make every thin
    // retrieval look like a refusal candidate.
    topRetrievalScore: search.raw.candidates.length > 0 ? search.raw.candidates[0]!.finalScore : null,
    candidatesEvaluated: search.raw.candidates.length,
  });
  process.stdout.write(line + '\n');
}
