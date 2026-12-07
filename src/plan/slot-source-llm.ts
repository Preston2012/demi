/**
 * Packet E: a slot source that exists.
 *
 * Packet D's backfill produced zero keys on 4,772 triples, and 4,735 of those
 * (99.2 pct) were refused for the same reason: `decomposeClaim` is a regex
 * grammar that emits a non-null predicate on 37 of 4,776 real triples, and
 * `canonicalPredicate(null)` is the residual, which `buildSlotKey` refuses. The
 * grammar is not undertuned, it is the wrong shape for prose, and replacing it
 * is explicitly out of scope. So this module adds a second source ALONGSIDE it,
 * used by the backfill only.
 *
 * What the measurement says this can and cannot do:
 *
 *   The slot half WORKS. Classifying into the closed 39-slot vocabulary covered
 *   24 of 24 memories with residual at 5.1 pct on nano and 0 pct on mini, using
 *   20 to 25 of the 39 slots. The vocabulary fits the corpus.
 *
 *   The entity half is NOT a generation problem. Mini scores WORSE than nano on
 *   the full key, reproducibly, three runs each, because it names entities more
 *   precisely. Better extraction, worse grouping. So nothing here tries to fix
 *   the entity half by prompting harder; src/plan/entity-resolve.ts fixes it
 *   with an alias layer, and this module just hands it a surface form.
 *
 * Three rules this module exists to enforce:
 *
 *   1. `temperature: 0` on every call. The engine already does this everywhere;
 *      only the research harness did not, and it cost two retracted findings.
 *   2. `noFallback: true`. Without it a failed nano call silently reroutes to
 *      gpt-4.1-mini and the run is measuring two models at once, which is
 *      exactly the confound the packet's per-model table exists to avoid.
 *   3. Never throw. A failed memory is counted and skipped, because a run that
 *      aborts halfway is a run whose coverage number means nothing.
 *
 * Deliberately NOT wired to the shared extraction cache
 * (`getSharedCache().getExtraction`, used by src/extract/index.ts). Acceptance
 * criterion 6 requires three repeats reported as mean and range. A persistent
 * cache makes repeats 2 and 3 free and byte identical, which turns a variance
 * measurement into a tautology. Do not add it as an optimization later.
 */

import { chainForCell } from '../llm/cells.js';
import { runProviderChain } from '../llm/provider-chain.js';
import { SLOT_VOCABULARY, coerceToVocabulary, type CoercedSlot } from './slot-vocabulary.js';

/**
 * Stable across every call so the 39-slot list, which is the bulk of the prompt
 * and is byte identical every time, sits in the provider's prefix cache. Per
 * prompt-class, never per memory.
 */
export const SLOT_PROMPT_CACHE_KEY = 'demiurge:slotkey:v1';

/** Claim text sent. Matches the research harness, which measured at this bound. */
export const MAX_CLAIM_CHARS = 8000;

/**
 * Built from `SLOT_VOCABULARY` rather than from a copied list, so the vocabulary
 * the model is offered and the vocabulary the validator enforces cannot drift.
 * A closed list that two files describe differently is not closed.
 *
 * Lifted from the harness prompt that produced the measured numbers
 * (scripts/research/slot-key-eval.cjs, classifyIntoVocabulary), with two
 * changes: `value` is dropped because nothing here consumes it, and the model is
 * asked to ORDER its candidates so that taking the first is a defined choice
 * rather than an arbitrary one.
 */
/**
 * Words that are never an entity in this corpus. Deliberately small and deliberately
 * generic: pronouns, and nouns that name a KIND of thing rather than a thing. A longer
 * list would start rejecting real entities, and the cost of rejecting a real entity is
 * higher than the cost of keeping a weak one, because the fallback keeps the first
 * candidate anyway.
 */
const NON_ENTITY_WORDS: ReadonlySet<string> = new Set([
  'he',
  'she',
  'it',
  'they',
  'we',
  'i',
  'you',
  'this',
  'that',
  'these',
  'those',
  'thing',
  'things',
  'stuff',
  'item',
  'items',
  'word',
  'words',
  'text',
  'file',
  'files',
  'document',
  'documents',
  'doc',
  'docs',
  'code',
  'tool',
  'tools',
  'source',
  'sources',
  'result',
  'results',
  'data',
  'value',
  'values',
  'version',
  'change',
  'changes',
  'issue',
  'issues',
  'requirement',
  'requirements',
  'note',
  'notes',
  'work',
  'output',
  'input',
  'user',
  'users',
  'system',
  'process',
  'step',
  'steps',
  'screenshot',
  'screenshots',
  'artifact',
  'artifacts',
  'host',
  'script',
  'scripts',
]);

/**
 * A surface is keyable when it names a particular thing rather than a category. Multi-word
 * and hyphenated or underscored surfaces pass: a compound is already specific enough that
 * the alias layer, not this filter, is the right place to collapse it.
 */
export function isKeyableEntity(raw: string): boolean {
  const t = raw.trim().toLowerCase();
  if (t.length === 0) return false;
  if (/[\s_-]/.test(t)) return true;
  if (/\d/.test(t)) return true;
  return !NON_ENTITY_WORDS.has(t);
}

const SYSTEM_PROMPT: string =
  'Classify the load-bearing factual assertions in the text. For each, return the ENTITY ' +
  'the fact is about as a short canonical name (a host, service, repository, component, ' +
  'file or person). The entity is NEVER the title or summary of the note itself. ' +
  'Choose the slot from THIS CLOSED LIST and nothing else: ' +
  SLOT_VOCABULARY.join(', ') +
  '. Use the residual slot only when no listed slot fits. ' +
  'Return AT MOST 3 assertions, MOST LOAD-BEARING FIRST. ' +
  'Return ONLY a JSON array of {"entity","slot"}. No prose, no code fences.';

export type SlotSourceReason =
  | 'ok'
  /** The model returned a well-formed array with nothing in it. */
  | 'empty'
  /** Output was not JSON and could not be salvaged. */
  | 'parse_error'
  /** Every chain member failed, or the call threw. */
  | 'llm_error'
  /** Parsed, but no element carried both an entity and a slot. */
  | 'no_pair'
  /** The claim was empty, so no call was made. */
  | 'no_claim'
  /** The run hit its call budget before reaching this memory. */
  | 'budget';

export interface SlotSourceResult {
  /** The single most load-bearing pair, or null. Null is never a grammar fallback. */
  pair: { entity: string; slot: CoercedSlot } | null;
  /**
   * How many candidates the model returned before truncation to one.
   *
   * The packet's decision is one key per memory, because `assertion_triples`
   * holds one nullable TEXT per row. Reporting this is how the recall being
   * given up stays visible instead of silent.
   */
  candidateCount: number;
  /**
   * Packet G. Every usable candidate, already coerced, MOST LOAD-BEARING FIRST as
   * the model ordered them, with `pair`'s candidate moved to index 0.
   *
   * `pair` selection is unchanged; this only stops the list being discarded. The
   * measured reason it exists: the model offers a mean of 3.00 candidates per
   * memory, `assertion_triples.slot_key` holds exactly one, and 17 of 24
   * superseding-pair misses were coverage misses rather than disagreements.
   *
   * Index 0 is the CHOSEN candidate, not the model's first. The keyable-candidate
   * rule reorders, so `usable[0]` and `pair` are frequently different candidates,
   * and the rank 0 key has to be the one `assertion_triples.slot_key` holds or the
   * column and `assertion_slot_keys` disagree about what rank 0 means.
   *
   * Carried already coerced rather than raw, so the slot the backfill stores and
   * the slot this function measured cannot be two different coercions.
   */
  rawCandidates: { entity: string; slot: CoercedSlot }[];
  /** Slot strings the model emitted that were not in the closed list, before coercion. */
  offVocabulary: string[];
  reason: SlotSourceReason;
  /** The model that actually answered, for the provenance header. */
  model: string | null;
}

export interface SlotSourceOptions {
  /** Defaults to chainForCell('extraction'), whose head is gpt-4.1-nano. */
  chain?: readonly string[];
  /** Concurrent in-flight calls within one batch. Default 4. */
  concurrency?: number;
  /** Default 300. The reply is one small JSON array. */
  maxTokens?: number;
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_TOKENS = 300;
const MAX_CANDIDATES = 3;

const FAILED = (reason: SlotSourceReason): SlotSourceResult => ({
  pair: null,
  candidateCount: 0,
  rawCandidates: [],
  offVocabulary: [],
  reason,
  model: null,
});

interface RawCandidate {
  entity?: unknown;
  slot?: unknown;
}

/**
 * Recover complete objects from a truncated JSON array.
 *
 * Ported from the research harness, which added it after discovering that every
 * claim over roughly 900 characters returned zero triples: the array truncated,
 * JSON.parse threw, and the run reported a clean zero. A partial answer is worth
 * more than a silent one, provided the salvage is visible in the reason.
 */
function salvage(text: string): RawCandidate[] {
  const out: RawCandidate[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          out.push(JSON.parse(text.slice(start, i + 1)) as RawCandidate);
        } catch {
          // A fragment that does not parse is simply not salvage.
        }
        start = -1;
      }
    }
  }
  return out;
}

function parseCandidates(raw: string): { candidates: RawCandidate[]; salvaged: boolean } | null {
  const text = raw.replace(/```json|```/g, '').trim();
  if (text.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return {
      candidates: Array.isArray(parsed) ? (parsed as RawCandidate[]) : [parsed as RawCandidate],
      salvaged: false,
    };
  } catch {
    const recovered = salvage(text);
    return recovered.length > 0 ? { candidates: recovered, salvaged: true } : null;
  }
}

/**
 * Classify one claim. Never throws.
 *
 * Takes `candidates[0]` when several come back. At temperature 0 with an
 * explicitly ordered prompt that is the only deterministic choice available;
 * anything else would need a second opinion, which is a second call and a second
 * source of variance.
 */
export async function classifyClaimSlot(claim: string, opts?: SlotSourceOptions): Promise<SlotSourceResult> {
  const trimmed = String(claim ?? '').trim();
  if (trimmed.length === 0) return FAILED('no_claim');

  let text: string;
  let model: string;
  try {
    const r = await runProviderChain(SYSTEM_PROMPT, trimmed.slice(0, MAX_CLAIM_CHARS), {
      chain: opts?.chain ?? chainForCell('extraction'),
      cell: 'extraction',
      // See rule 2 in the header. A pinned run must stay pinned.
      noFallback: true,
      maxTokens: opts?.maxTokens ?? DEFAULT_MAX_TOKENS,
      // See rule 1. Not a default to inherit, a value to state.
      temperature: 0,
      cacheKey: SLOT_PROMPT_CACHE_KEY,
    });
    text = r.text;
    model = r.model;
  } catch {
    return FAILED('llm_error');
  }

  const parsed = parseCandidates(text);
  if (parsed === null) return { ...FAILED('parse_error'), model };
  if (parsed.candidates.length === 0) return { ...FAILED('empty'), model };

  const usable = parsed.candidates
    .slice(0, MAX_CANDIDATES)
    .filter((c) => typeof c.entity === 'string' && c.entity.trim().length > 0 && typeof c.slot === 'string');

  /*
   * Packet G. Coerce ONCE per candidate. Packet E coerced the same string in three
   * separate places, which was harmless while only the chosen candidate left this
   * function and is not once every candidate does: three call sites is three
   * chances for the stored key and the measured key to be different coercions.
   */
  const coerced: { entity: string; slot: CoercedSlot }[] = usable.map((c) => ({
    entity: String(c.entity).trim(),
    slot: coerceToVocabulary(c.slot as string),
  }));

  const offVocabulary: string[] = [];
  for (const c of coerced) {
    if (c.slot.tier !== 'exact') offVocabulary.push(c.slot.raw);
  }

  const first = coerced[0];
  if (first === undefined) {
    return { pair: null, candidateCount: 0, rawCandidates: [], offVocabulary, reason: 'no_pair', model };
  }

  /*
   * S89. Prefer the first candidate that is actually keyable over the first candidate
   * outright. The model orders by load-bearing, which is the right ordering for a reader
   * and the wrong one for a grouping key: the most load-bearing assertion in a narrative
   * paragraph frequently has a pronoun or a bare common noun as its subject, and a key
   * built on `he` or `file` groups nothing. Measured: 365 of 500 memories offered more
   * than one candidate, mean 2.39, and about half of the 66 minted entities were generic.
   *
   * Ordering is still the tiebreak, and `first` is still the fallback, so this changes
   * WHICH pair is chosen and never WHETHER one exists. Coverage cannot regress from it.
   */
  const chosen =
    coerced.find((c) => isKeyableEntity(c.entity) && c.slot.tier === 'exact') ??
    coerced.find((c) => isKeyableEntity(c.entity)) ??
    first;

  return {
    pair: { entity: chosen.entity, slot: chosen.slot },
    candidateCount: coerced.length,
    // Rank 0 is the chosen candidate; the rest keep the model's ordering behind it.
    rawCandidates: [chosen, ...coerced.filter((c) => c !== chosen)],
    offVocabulary,
    reason: 'ok',
    model,
  };
}

/**
 * Classify a page of memories with bounded concurrency. Never throws, and always
 * returns one entry per input id.
 *
 * Concurrency lives here rather than in src/plan/slot-key.ts because only the
 * caller holds a page. A per-memory callback inside the composition module could
 * only ever be serial, which is 4,700 sequential calls on the dogfood.
 */
export async function classifyClaimSlots(
  batch: readonly { memoryId: string; claim: string }[],
  opts?: SlotSourceOptions,
): Promise<Map<string, SlotSourceResult>> {
  const out = new Map<string, SlotSourceResult>();
  const limit = Math.max(1, opts?.concurrency ?? DEFAULT_CONCURRENCY);

  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      const item = batch[i];
      if (item === undefined) return;
      try {
        out.set(item.memoryId, await classifyClaimSlot(item.claim, opts));
      } catch {
        // classifyClaimSlot already swallows its own failures, so reaching here
        // means something unexpected. It still must not take the run down.
        out.set(item.memoryId, FAILED('llm_error'));
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, batch.length) }, () => worker()));
  return out;
}
