import type { BenchmarkResult, QuestionFixture } from './types.js';
import { callLLM } from '../llm/client.js';

/**
 * Semantic evaluator using LLM judgment.
 *
 * Instead of strict substring matching, asks an LLM whether each
 * required fact is present in the answer. Handles:
 * - Number normalization (8 vs "eight")
 * - Paraphrasing ("physical therapist" vs "PT" vs "physiotherapist")
 * - Implicit answers ("moved for work at Meridian" covers "Meridian")
 *
 * Industry standard: SQuAD, TriviaQA, Natural Questions all use
 * model-based or fuzzy evaluation for exactly these reasons.
 *
 * S65 Sprint 1 (M13): swapped from Anthropic Haiku → engine callLLM with
 * gpt-4o-mini default. Anthropic dropped from default judge surface; still
 * available via fallback chain if explicitly model='claude-...' is requested.
 */

type EvalFn = (actualAnswer: string, fact: string) => Promise<boolean>;

const SEMANTIC_JUDGE_MODEL = 'gpt-4o-mini';

const SEMANTIC_JUDGE_SYSTEM = 'You are a semantic equivalence judge. Reply with YES or NO only.';

/** Any provider key at all. We don't gate on a single provider: the engine
 *  client picks whatever's available via its fallback chain. */
function hasAnyProvider(): boolean {
  return (
    !!process.env.OPENAI_API_KEY ||
    !!process.env.MISTRAL_API_KEY ||
    !!process.env.DEEPSEEK_API_KEY ||
    !!process.env.GOOGLE_API_KEY ||
    !!process.env.XAI_API_KEY ||
    !!process.env.ANTHROPIC_API_KEY
  );
}

/**
 * Create a semantic eval function backed by the engine callLLM client.
 * Returns null only if no provider keys are configured at all.
 *
 * S91 note: this is the COVERAGE judge. It asks "is this fact present", which
 * makes an incomplete answer score identically to a false one. See
 * `createContradictionEvalFn` for the judge that separates them.
 */
export function createSemanticEvalFn(): EvalFn | null {
  if (!hasAnyProvider()) return null;

  return async (actualAnswer: string, fact: string): Promise<boolean> => {
    const prompt = `Does the following answer contain or imply the given fact? Reply with YES or NO only.\n\nAnswer: ${actualAnswer}\n\nFact: ${fact}`;
    const text = (
      await callLLM(SEMANTIC_JUDGE_MODEL, SEMANTIC_JUDGE_SYSTEM, prompt, 5, 0, {
        cacheKey: 'demiurge:semantic-judge:v1',
      })
    )
      .trim()
      .toLowerCase();
    return text.startsWith('yes');
  };
}

/**
 * S91: does the answer ASSERT something the gold facts contradict?
 *
 * This is the judge the product actually needs. The coverage judge above asks
 * "is this fact present", so an answer missing four of five facts scores the
 * same as an answer that states a falsehood. Those are opposite defects with
 * opposite fixes: the first wants better retrieval, the second wants the engine
 * to refuse. A refusal-first product cannot optimize their sum.
 *
 * Deliberately asymmetric: the prompt tells the judge to answer NO when the
 * answer is merely incomplete, vague, or hedged, so the default on an unclear
 * verdict is "not a hallucination". Under-counting contradictions is the safe
 * error for a metric whose whole purpose is to be believed when it is low.
 */
export type ContradictionFn = (
  actualAnswer: string,
  expectedAnswer: string,
  requiredFacts: string[],
) => Promise<boolean>;

const CONTRADICTION_JUDGE_SYSTEM =
  'You are a contradiction judge. You decide only whether an answer asserts something FALSE. Reply with YES or NO only.';

export function createContradictionEvalFn(): ContradictionFn | null {
  if (!hasAnyProvider()) return null;

  return async (actualAnswer: string, expectedAnswer: string, requiredFacts: string[]): Promise<boolean> => {
    const facts = requiredFacts.length > 0 ? requiredFacts.join('\n- ') : expectedAnswer;
    const prompt = `Ground truth for this question:
- ${facts}

Expected answer: ${expectedAnswer}

Given answer: ${actualAnswer}

Does the given answer ASSERT anything that the ground truth contradicts?

Reply YES only if the answer states something factually incompatible with the ground truth (a wrong name, wrong date, wrong number, wrong entity, or a claim the ground truth denies).

Reply NO if the answer is merely incomplete, partial, vague, hedged, or a refusal to answer. Omitting a fact is NOT a contradiction. Saying less than the ground truth is NOT a contradiction.`;

    const text = (
      await callLLM(SEMANTIC_JUDGE_MODEL, CONTRADICTION_JUDGE_SYSTEM, prompt, 5, 0, {
        cacheKey: 'demiurge:contradiction-judge:v1',
      })
    )
      .trim()
      .toLowerCase();
    return text.startsWith('yes');
  };
}

/**
 * Evaluate answer using semantic LLM judgment for each required fact.
 * Falls back to substring matching if semantic eval is unavailable.
 *
 * S91: when `contradictionFn` is supplied, a non-correct answer additionally
 * gets a contradiction verdict, so the scorecard can split incomplete from
 * hallucinated. Omit it and the result carries no verdict, which the scorecard
 * reports as `unclassified` rather than guessing.
 */
export async function evaluateAnswerSemantic(
  question: QuestionFixture,
  actualAnswer: string,
  meta: {
    memoriesInjected: number;
    retrievalTimeMs: number;
    totalTimeMs: number;
    injectedContext?: string;
  },
  evalFn: EvalFn,
  contradictionFn?: ContradictionFn,
): Promise<BenchmarkResult> {
  const factsHit: string[] = [];
  const factsMissed: string[] = [];

  for (const fact of question.requiredFacts) {
    // Try substring first (fast path)
    if (actualAnswer.toLowerCase().includes(fact.toLowerCase())) {
      factsHit.push(fact);
      continue;
    }
    // Semantic fallback for misses
    const present = await evalFn(actualAnswer, fact);
    if (present) {
      factsHit.push(fact);
    } else {
      factsMissed.push(fact);
    }
  }

  const correct = factsMissed.length === 0;
  const totalFacts = question.requiredFacts.length;
  const coverage = totalFacts > 0 ? factsHit.length / totalFacts : correct ? 1 : 0;

  // S91: only non-correct answers need the verdict, so this costs one extra
  // judge call per failure, not per question. A correct answer cannot be a
  // contradiction by construction.
  const contradicted =
    !correct && contradictionFn
      ? await contradictionFn(actualAnswer, question.expectedAnswer, question.requiredFacts)
      : correct
        ? false
        : undefined;

  const result: BenchmarkResult = {
    questionId: question.id,
    question: question.question,
    expectedAnswer: question.expectedAnswer,
    actualAnswer,
    memoriesInjected: meta.memoriesInjected,
    correct,
    factsHit,
    factsMissed,
    coverage,
    retrievalTimeMs: meta.retrievalTimeMs,
    totalTimeMs: meta.totalTimeMs,
    injectedContext: meta.injectedContext,
  };
  if (contradicted !== undefined) result.contradicted = contradicted;
  return result;
}
