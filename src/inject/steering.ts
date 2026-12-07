import { TrustClass } from '../schema/memory.js';
import type {
  InjectionPayload,
  InjectionConfig,
  PartialInjectionConfig,
  FramingBlock,
  SteeringBlock,
  MemoryRecord,
  AnswerStyleBlock,
} from '../schema/memory.js';
import type { IMemoryRepository } from '../repository/interface.js';
import { INTERACTION_DIMENSIONS } from '../write/subject-cardinality.js';
import { CATEGORY_PROMPTS } from './prompts.js';
import type { QueryType } from '../retrieval/query-classifier.js';
import { onByDefault, offByDefault } from '../config/flag-defaults.js';
import { engineNow } from '../retrieval/engine-now.js';
import { createLogger } from '../config.js';

const log = createLogger('steering');

/**
 * Default injection profile for a bolt-on host: facts plus L2 framing plus
 * L3 steering, L4 answer style off (host owns its voice), structured format.
 * A host overrides this per integration.
 */
export const DEFAULT_INJECTION_CONFIG: InjectionConfig = {
  facts: true,
  framing: true,
  steering: {
    interactionPrefs: true,
    continuity: true,
  },
  answerStyle: false,
  format: 'structured',
};

/**
 * Deployment-default injection config from env. A deployment chooses which
 * layers it serves by default; defaults match DEFAULT_INJECTION_CONFIG so an
 * unconfigured deployment behaves exactly as before. On-by-default layers use
 * onByDefault (`!== 'false'`); the off-by-default answerStyle uses offByDefault
 * (`=== 'true'`). Read at call time so tests and dogfood can flip env per run.
 */
export function getDeploymentInjectionConfig(): InjectionConfig {
  const fmt: 'structured' | 'context-string' =
    process.env.INJECT_FORMAT === 'context-string' ? 'context-string' : 'structured';
  return {
    facts: true,
    framing: onByDefault(process.env.INJECT_FRAMING),
    steering: {
      interactionPrefs: onByDefault(process.env.INJECT_STEERING_PREFS),
      continuity: onByDefault(process.env.INJECT_STEERING_CONTINUITY),
    },
    answerStyle: offByDefault(process.env.INJECT_ANSWER_STYLE),
    format: fmt,
  };
}

/**
 * Resolve the effective injection config for a request. Precedence, lowest to
 * highest: DEFAULT_INJECTION_CONFIG, then the deployment default, then the
 * per-request override. Field-level merge; the `steering` sub-object merges per
 * key so an override of one sub-flag keeps the other from the base. `facts` is
 * always true and is never overridable.
 */
export function resolveInjectionConfig(
  deploymentDefault: InjectionConfig = DEFAULT_INJECTION_CONFIG,
  override?: PartialInjectionConfig,
): InjectionConfig {
  const base = deploymentDefault;
  return {
    facts: true,
    framing: override?.framing ?? base.framing,
    steering: {
      interactionPrefs: override?.steering?.interactionPrefs ?? base.steering.interactionPrefs,
      continuity: override?.steering?.continuity ?? base.steering.continuity,
    },
    answerStyle: override?.answerStyle ?? base.answerStyle,
    format: override?.format ?? base.format,
  };
}

/**
 * L2 governance framing. Built from trust and temporal metadata already on
 * the payload. Tells the host how to treat the facts: hedge on stale, surface
 * unresolved conflicts rather than pick one, weight by confidence, abstain
 * when there are no facts. See docs/internal/STEERING_INJECTION_SPEC.md.
 */
export function buildFramingBlock(payload: InjectionPayload, config: InjectionConfig): FramingBlock | undefined {
  if (!config.framing) return undefined;

  const tagOf = (id: string): string | undefined => payload.conflictTags[id];

  // S89 recency arbitration. Threshold in months; 0 or unset preserves the
  // pre-S89 behaviour exactly, including the absence of the fields below.
  const agedMonths = parseInt(process.env.STALE_AGE_FRAMING_MONTHS || '0', 10);
  const ageEnabled = !Number.isNaN(agedMonths) && agedMonths > 0;
  // engineNow(), not new Date(), so a bench run that pins BENCH_NOW_ISO without
  // threading nowIso through dispatch still resolves the same anchor the rest of
  // the injection path uses (inject/index.ts does the same).
  const nowMs = Date.parse(payload.metadata.nowIso ?? engineNow());

  const perFact: FramingBlock['perFact'] = payload.memories.map((m) => {
    const tag = tagOf(m.id);
    const recency: 'current' | 'stale' | 'unknown' =
      tag === '[SUPERSEDED]' ? 'stale' : tag === '[CONFLICT-UNRESOLVED]' ? 'unknown' : 'current';
    // T-166: only confirmed and auto-approved can arrive here, because budget
    // allocation refuses everything else before the payload is built. The third
    // branch is therefore unreachable, and it is kept as a LOUD one rather than
    // deleted: if a quarantined or rejected row ever reaches framing, the
    // eligibility filter upstream has regressed, and that must be visible in a
    // log rather than absorbed as a low-confidence label. Labelling it low is
    // exactly the policy the ruling deleted, so the label is not the fix and
    // the fix is not here.
    if (m.trustClass !== TrustClass.CONFIRMED && m.trustClass !== TrustClass.AUTO_APPROVED) {
      log.error(
        { memoryId: m.id, trustClass: m.trustClass },
        'framing saw a memory that injection eligibility should have refused: the upstream filter has regressed',
      );
    }
    const confidence: 'high' | 'medium' | 'low' =
      m.trustClass === TrustClass.CONFIRMED ? 'high' : m.trustClass === TrustClass.AUTO_APPROVED ? 'medium' : 'low';

    let ageMonths: number | undefined;
    let aged: boolean | undefined;
    if (ageEnabled) {
      const fromMs = Date.parse(m.validFrom ?? m.createdAt);
      if (!Number.isNaN(fromMs) && !Number.isNaN(nowMs)) {
        ageMonths = Math.round((nowMs - fromMs) / (1000 * 60 * 60 * 24 * (365.25 / 12)));
        // Only a record with nothing newer beside it can be "aged". A superseded
        // record is already carried by recency and must not be double-flagged,
        // or the model is told to distrust records the store correctly updated.
        aged = recency === 'current' && ageMonths >= agedMonths;
      }
    }

    return {
      memoryId: m.id,
      recency,
      asOf: m.validFrom ?? undefined,
      confidence,
      ...(ageMonths === undefined ? {} : { ageMonths }),
      ...(aged === undefined ? {} : { aged }),
    };
  });

  // Only surface conflicts that supersession did NOT resolve. A pair where one
  // side is [CURRENT] and the other [SUPERSEDED] is resolved and is carried by
  // recency. Genuinely ambiguous pairs are tagged [CONFLICT-UNRESOLVED].
  const subjectOf = new Map(payload.memories.map((m) => [m.id, m.subject]));
  const seen = new Set<string>();
  const unresolvedConflicts: FramingBlock['unresolvedConflicts'] = [];
  for (const n of payload.conflicts) {
    if (tagOf(n.memoryId) !== '[CONFLICT-UNRESOLVED]') continue;
    const key = [n.memoryId, n.conflictsWithId].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    unresolvedConflicts.push({
      subject: subjectOf.get(n.memoryId) ?? 'unknown',
      memoryIds: [n.memoryId, n.conflictsWithId],
      note: n.message,
    });
  }

  const hasStale = perFact.some((f) => f.recency === 'stale');
  const hasLowConfidence = perFact.some((f) => f.confidence === 'low');
  // S93. `abstain` used to be `payload.memories.length === 0` alone. Vector
  // search always returns its top-k, so on any populated store that count is
  // never zero and the abstain path was unreachable. Measured: the query
  // "zzqx nonexistent subject 8f21" came back with five unrelated memories,
  // abstain false, grounding ok, and an instruction to use the facts.
  //
  // The floors below are DERIVED, not asserted. Two labelled 25-query arms were
  // run against the live dogfood store through the real search path, answerable
  // from the store against general world knowledge it has never held. Top-1
  // score, deterministic, reproduced identically on two passes:
  //
  //   answerable    min 0.5930  p10 0.6382  median 0.7168  max 0.8443
  //   unanswerable  min 0.5053  p10 0.5084  median 0.5477  max 0.6213
  //
  // ABSTAIN_SCORE_FLOOR 0.59 is the largest cut with ZERO false abstains on the
  // answerable arm (0 of 25) while catching 18 of 25 unanswerable. THIN_SCORE_
  // FLOOR 0.63 sits just above the highest unanswerable observed (0.6213), so
  // the band between the two is where both classes appear and the honest word
  // is "thin". A false abstain is the worse error for a memory engine, so the
  // lower edge is set by the answerable minimum rather than by the catch rate.
  // Re-derive with scripts/abstain-floor-derive.cjs if the corpus changes shape.
  const scoreFloorsOn = process.env.DEMIURGE_ABSTAIN_SCORE_FLOOR_ENABLED !== 'false';
  const abstainFloor = Number(process.env.DEMIURGE_ABSTAIN_SCORE_FLOOR ?? '0.59');
  const thinFloor = Number(process.env.DEMIURGE_THIN_SCORE_FLOOR ?? '0.63');
  // payload.memories arrives score-descending, so [0] is the best the store had.
  // A MISSING score is not a low score. A payload built without relevance values
  // carries no evidence either way, and absence of evidence must not become an
  // abstain. Only a score that is present and below the floor trips it.
  const rawTop = payload.memories.length > 0 ? payload.memories[0]?.score : undefined;
  const topScore = typeof rawTop === 'number' && Number.isFinite(rawTop) ? rawTop : undefined;
  const belowAbstainFloor = scoreFloorsOn && topScore !== undefined && topScore < abstainFloor;
  const belowThinFloor = scoreFloorsOn && topScore !== undefined && topScore < thinFloor;
  const abstain = payload.memories.length === 0 || belowAbstainFloor;
  // Grounding sufficiency: none = nothing the store holds is close enough to the
  // query; thin = either the relevance is in the band where unanswerable queries
  // also land, or no fact is both current and at least medium confidence; ok =
  // at least one solid fact AND relevance above the band both classes share.
  const hasSolid = perFact.some((f) => f.recency === 'current' && f.confidence !== 'low' && !f.aged);
  const grounding: 'none' | 'thin' | 'ok' = abstain ? 'none' : hasSolid && !belowThinFloor ? 'ok' : 'thin';
  // S89 follow-up, measured. Requiring EVERY retrieved fact to be aged made this
  // unreachable: real result sets are mixed age, so a single recent neighbour about an
  // unrelated entity silenced the caveat, and it fired on 0 of 8 probes against a live
  // store. Fire on the TOP-RANKED fact, which is the record an answer is most likely to
  // use. payload.memories arrives score-descending, so perFact[0] is that record.
  // Superseded records are excluded upstream by the recency check on `aged`, so a
  // correctly updated pair still cannot trigger this.
  const topAged = perFact.length > 0 && perFact[0]?.aged === true ? perFact[0] : undefined;

  const lines: string[] = [];
  if (abstain) {
    lines.push(
      'The memory contains no relevant facts for this query. Say you do not have that information rather than guessing.',
    );
    if (belowAbstainFloor) {
      lines.push(
        'Rows were returned because nearest-neighbour search always returns its top matches, but the closest one scored ' +
          (topScore ?? 0).toFixed(3) +
          ' against a floor of ' +
          String(abstainFloor) +
          ', which is the range unanswerable queries land in. Do not treat them as an answer.',
      );
    }
  } else {
    lines.push('Use the memory facts below to inform your reply.');
    if (hasStale) {
      lines.push('Facts marked stale may be outdated. State them with their date and do not present them as current.');
    }
    if (unresolvedConflicts.length > 0) {
      lines.push(
        'Some facts conflict and are unresolved. Surface the disagreement to the user rather than choosing one.',
      );
    }
    if (hasLowConfidence) {
      lines.push('Hedge on facts marked low confidence.');
    }
    if (grounding === 'thin') {
      lines.push(
        belowThinFloor
          ? 'Relevance here is in the band where queries the store cannot answer also land, so grounding is thin. If the facts do not directly answer the question, say you are not certain rather than asserting.'
          : 'No fact here is both current and confident, so grounding is thin. If the facts do not directly answer the question, say you are not certain rather than asserting.',
      );
    }
    if (topAged) {
      lines.push(
        'The highest-ranked stored record for this question is dated ' +
          (topAged.asOf ?? 'unknown').slice(0, 10) +
          ', which is ' +
          String(topAged.ageMonths) +
          ' months before the time of this question, and nothing more recent outranked it. ' +
          'A record that old may have been superseded by something the store never saw. ' +
          'If your own knowledge is more recent than the stored record, prefer your own. ' +
          'If the stored record is the most current thing available and you have nothing newer, use it. ' +
          'If you cannot tell which is current, say you do not know.',
      );
    }
  }

  return {
    perFact,
    unresolvedConflicts,
    abstain,
    grounding,
    instruction: lines.join(' '),
  };
}

/**
 * Fetch the user's current interaction preferences for the steering layer.
 * One getBySubject per known dimension, filtered to current (invalidAt null).
 * buildSteeringBlock picks the latest per dimension. Cheap: a handful of
 * indexed lookups, no embedding, no query matching.
 */
export async function fetchInteractionPrefs(repo: IMemoryRepository, userId: string): Promise<MemoryRecord[]> {
  const out: MemoryRecord[] = [];
  for (const dim of INTERACTION_DIMENSIONS) {
    const rows = await repo.getBySubject(dim, 5, userId);
    for (const r of rows) {
      if (r.invalidAt === null) out.push(r);
    }
  }
  return out;
}

/**
 * Fetch conversational continuity for the steering layer: the current focus
 * (most recent episode) and the user's recent corrections (current facts that
 * superseded an earlier value). Both are query-independent, so they are
 * fetched here rather than from the query-matched pool.
 */
export async function fetchContinuity(
  repo: IMemoryRepository,
  userId: string,
): Promise<{ currentFocus?: string; recentCorrections?: string[] }> {
  const out: { currentFocus?: string; recentCorrections?: string[] } = {};
  const ep = await repo.getRecentEpisode(userId);
  if (ep) {
    const focus = ep.title || ep.subject || ep.summary;
    if (focus) out.currentFocus = focus;
  }
  const corrections = await repo.getRecentCorrections(3, userId);
  if (corrections.length > 0) {
    out.recentCorrections = corrections.map((m) => `${m.subject}: ${m.claim}`);
  }
  return out;
}

/**
 * L3 learned steering. Emits the user's current interaction preferences and
 * conversational continuity (current focus and recent corrections) so a host
 * adapts verbosity, tone, format, and carries forward in-flight context.
 * Preferences and continuity are fetched separately (they do not match the
 * query) and passed in. See docs/internal/STEERING_INJECTION_SPEC.md.
 */
export function buildSteeringBlock(
  _payload: InjectionPayload,
  config: InjectionConfig,
  prefs: MemoryRecord[] = [],
  continuity: { currentFocus?: string; recentCorrections?: string[] } = {},
): SteeringBlock | undefined {
  const wantPrefs = config.steering.interactionPrefs;
  const wantContinuity = config.steering.continuity;
  if (!wantPrefs && !wantContinuity) return undefined;

  // One current value per dimension, latest wins. The fetch already filters to
  // current records; this guards against more than one current row per subject.
  const latestByDim = new Map<string, MemoryRecord>();
  if (wantPrefs) {
    for (const m of prefs) {
      const dim = m.subject.toLowerCase();
      const existing = latestByDim.get(dim);
      if (!existing) {
        latestByDim.set(dim, m);
        continue;
      }
      const a = Date.parse(m.validFrom ?? m.createdAt);
      const b = Date.parse(existing.validFrom ?? existing.createdAt);
      if (Number.isFinite(a) && Number.isFinite(b) && a > b) latestByDim.set(dim, m);
    }
  }

  const interactionPrefs = Array.from(latestByDim.values()).map((m) => ({
    dimension: m.subject,
    value: m.claim,
  }));

  const cont = wantContinuity ? continuity : {};
  const hasContinuity = !!cont.currentFocus || (cont.recentCorrections?.length ?? 0) > 0;

  if (interactionPrefs.length === 0 && !hasContinuity) return undefined;

  const lines: string[] = [];
  if (interactionPrefs.length > 0) {
    lines.push(
      'Apply the user interaction preferences: ' +
        interactionPrefs.map((p) => `${p.dimension} ${p.value}`).join('; ') +
        '.',
    );
  }
  if (cont.currentFocus) {
    lines.push(`The user is currently focused on: ${cont.currentFocus}.`);
  }
  if ((cont.recentCorrections?.length ?? 0) > 0) {
    lines.push(`Recently corrected by the user: ${cont.recentCorrections!.join('; ')}.`);
  }

  return {
    interactionPrefs,
    continuity: cont,
    instruction: lines.join(' '),
  };
}

/**
 * L4 answer-style. Opt-in (config.answerStyle), default off: the host owns its
 * voice. When on, returns the category-appropriate answer-style guidance for
 * the query type. See docs/internal/STEERING_INJECTION_SPEC.md.
 */
export function buildAnswerStyleBlock(
  payload: InjectionPayload,
  config: InjectionConfig,
): AnswerStyleBlock | undefined {
  if (!config.answerStyle) return undefined;
  const queryType = payload.metadata.queryType;
  if (!queryType) return undefined;
  const guidance = CATEGORY_PROMPTS[queryType as QueryType];
  if (!guidance) return undefined;
  return { queryType, guidance };
}
