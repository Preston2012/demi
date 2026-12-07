/**
 * What was retrieved, and on what score. One definition, three runners.
 *
 * WHY A SHARED FUNCTION AND NOT THREE COPIES. PR #255 exists because the LOCOMO
 * runner recorded its retrieval config and the BEAM runner did not, so two BEAM
 * runs at different configurations wrote indistinguishable artefacts and the
 * structural replay refused to anchor to any of them. That divergence came from
 * copying a block instead of sharing one. Copying this block three times would
 * reproduce the same defect on the same file, so it is imported rather than
 * pasted, and a fourth runner gets it by calling one function.
 *
 * WHY IT IS RECORDED AT ALL. Measured at S108: of 498 archived runs across 24
 * benches, zero record a per-question retrieval score, zero record the candidate
 * set, zero record the injected claims. That is 40,852 usable post-cheat LOCOMO
 * question rows which cannot answer the rank-sum, the recall-at-k curve or the
 * token receipt, and every further run made without these fields throws the same
 * three answers away again.
 *
 * WHY IT IS SMALL. An id, the score the memory came in on, and a character
 * count. Full claim text multiplies artefact size and lives behind
 * GOLD_EVIDENCE_LOG. The character count is here rather than only the id because
 * a token receipt needs lengths, and resolving ids against the store afterwards
 * reads a store that has since changed, which is the thing that changed.
 */

export interface RetrievalCapture {
  /** How many memories reached the prompt. */
  memories_injected: number;
  /**
   * The top candidate's unnormalised final score, or null on an empty set.
   *
   * raw.candidates[0].finalScore, NOT rankedCandidates[0].score. The latter is
   * min-max normalised so the top hit is 1.0 on every question by construction,
   * and a constant cannot rank anything. That is the defect shape F-0006 found
   * in dated_fraction.
   *
   * null on an empty candidate set, never 0. A missing score is no evidence, and
   * scoring it as the worst possible value would make every thin retrieval look
   * like a refusal candidate.
   */
  top_retrieval_score: number | null;
  candidates_evaluated: number;
  injected: Array<{ id: string; score: number; chars: number }>;
}

/** Minimal shape this needs from a SearchResult, so callers stay decoupled. */
interface CapturableSearch {
  payload: { memories: Array<{ id: string; score: number; claim: string }> };
  raw: { candidates: Array<{ finalScore: number }> };
}

export function captureRetrieval(search: CapturableSearch): RetrievalCapture {
  const cands = search.raw?.candidates ?? [];
  const mems = search.payload?.memories ?? [];
  return {
    memories_injected: mems.length,
    top_retrieval_score: cands.length > 0 ? cands[0]!.finalScore : null,
    candidates_evaluated: cands.length,
    injected: mems.map((m) => ({
      id: m.id,
      score: m.score,
      chars: (m.claim ?? '').length,
    })),
  };
}

/**
 * The shape for a row that answered nothing: a skipped question, an excluded
 * category, a seeding failure.
 *
 * Empty, never absent. S95 already had to fix exactly this on the LOCOMO runner:
 * two paths omitted fields entirely, nothing under scripts/ was type checked, so
 * the ragged shape never failed a build. An absent field and an empty one mean
 * different things and only one of them is true here.
 */
export function emptyCapture(): RetrievalCapture {
  return {
    memories_injected: 0,
    top_retrieval_score: null,
    candidates_evaluated: 0,
    injected: [],
  };
}
