/**
 * Packet D: compose the canonical grouping key onto a batch of triples.
 *
 * One module rather than inline code at the write path, because the backfill
 * needs identical logic. Duplicating it would guarantee the two drift, and drift
 * here is invisible: a null column looks exactly like "flag off". Same reason
 * src/plan/backfill.ts exists rather than living inside its CLI.
 *
 * Reads nothing from the environment. The SLOT_KEY_ENABLED check lives at the
 * single write path call site and arrives here as `opts.apply`, which also
 * decides whether entity minting is allowed to write.
 *
 * Nothing in this packet reads the keys this writes.
 *
 * ---------------------------------------------------------------------------
 * Packet E: an alternative slot source, and why it arrives as a RESOLVED VALUE.
 *
 * D's backfill produced zero keys, 99.2 pct of them refused because
 * `decomposeClaim` gave no predicate. Packet E adds a source that does produce
 * one, in the backfill only. It reaches this module as an already-decided
 * `SlotOverride`, never as a callback this module invokes, for four reasons:
 *
 *   1. Granularity already matches. The backfill calls this function once per
 *      MEMORY, and the packet's decision is one LLM call per memory, so a
 *      callback would buy no extra resolution.
 *   2. Batching and concurrency need the whole page, which only the backfill
 *      has. A callback in here could only ever be serial, which is 4,700
 *      sequential calls.
 *   3. src/write/index.ts imports this module on the hot write path. An LLM
 *      import here would drag the provider chain, the cells table and telemetry
 *      into every single write.
 *   4. Composition stays testable with no network and no mocking.
 *
 * The three-state `slotOverride` is load bearing and is NOT a nullable
 * convenience:
 *
 *   undefined  no source ran. Grammar. This is the write path, byte for byte.
 *   an object  every triple in this call takes this pair.
 *   null       a source RAN for this memory and produced nothing usable. The
 *              triples get no key.
 *
 * Collapsing null into undefined would silently fall back to the grammar on an
 * LLM failure, which would contaminate a `--source llm` run with a handful of
 * grammar-sourced keys and make its coverage number unattributable to either
 * source. A degraded run must never read as a clean one.
 */

import type { IMemoryRepository } from '../repository/interface.js';
import type { AssertionTriple } from './types.js';
import { UNRESOLVED_ENTITY, resolveEntity, type ResolvedEntity } from './entity-resolve.js';
import { type CanonicalSlot, OTHER_SLOT, buildSlotKey, canonicalPredicate } from './slot-vocabulary.js';

export interface SlotKeyContext {
  /** Scopes the entity_index support probe. */
  userId?: string;
}

/**
 * Packet E. A slot decided by something other than `triple.predicate`, plus the
 * entity string that decided it names.
 *
 * `slot` is ALREADY validated against SLOT_VOCABULARY by the caller (see
 * coerceToVocabulary). This module does not re-validate, because doing so in two
 * places is how the measured and the stored artifact drift apart.
 */
export interface SlotOverride {
  /** Surface form the source named. Goes through resolveEntity like any subject. */
  entity: string;
  /** Already coerced to the closed vocabulary. */
  slot: CanonicalSlot;
}

export interface SlotKeyOptions {
  /** Whether entity minting and alias writes are allowed to persist. */
  apply: boolean;
  /** Packet E. Undefined on the write path. See the module header for the three states. */
  slotOverride?: SlotOverride | null;
  /** Packet E. Opt in to the head-match stage in resolveEntity. Default false. */
  headMatch?: boolean;
  /** Packet E. Opt in to recording an alias on a successful match. Default false. */
  recordAlias?: boolean;
  /** Packet E. entity_index rows required before minting. Defaults to MIN_INDEX_SUPPORT. */
  mintMinSupport?: number;
  /**
   * Packet G. Further sourced pairs for this same memory, ranks 1..n, in the
   * classifier's order behind `slotOverride`, which is rank 0.
   *
   * Why they arrive here and are not resolved by the caller: this function already
   * holds the per-call entity memo, the resolveEntity option spread and
   * buildSlotKey. A second resolution site in the backfill would be a second
   * resolver for rank 1 than for rank 0, and the failure mode is silent, a
   * multi-key arm that is no longer comparable to its own control.
   *
   * They never touch `triple.slot_key`. The column keeps holding exactly one key,
   * so every existing reader is unaffected and the packet is reversible by
   * ignoring one table.
   *
   * Undefined on the write path, under the grammar source, and with --multi-key
   * off, and undefined means the extra resolution does not happen at all rather
   * than happening and being discarded.
   */
  extraOverrides?: readonly SlotOverride[];
}

/**
 * Why `memorySubject` is deliberately NOT passed to resolveEntity from here.
 *
 * The packet's rule 8 rejects a subject that equals the memory's own `subject`
 * verbatim, on the reasoning that the extractor echoed the title instead of
 * naming an entity. That reasoning holds only when the subject was extracted
 * INDEPENDENTLY of the memory row, which is the acceptance harness's situation.
 *
 * It does not hold here. `decomposeClaim` sets every triple's subject to
 * `normalizeSubject(record.subject)`, so `triple.subject` equals the memory
 * subject BY CONSTRUCTION on every row, at write time and in the backfill alike.
 * Passing it would fire rule 8 universally and drive key coverage to exactly
 * zero, which would then be misread as the vocabulary failing rather than as a
 * tautology firing.
 *
 * The rule still earns its place: `classifyEntitySurface` is called with a
 * memory subject by the acceptance harness, where the comparison is real
 * evidence. And the class the packet actually names,
 * `s77_fixed_cax21_dogfood_prod_demiurge_config`, is killed here regardless by
 * the shape rules (token count, session prefix, sha or date, slug segments),
 * which need no memory subject and run before any query.
 */

/** The residual, for the case where a source ran and produced nothing usable. */
const OTHER: CanonicalSlot = { slot: OTHER_SLOT, confidence: 0 };

export interface SlotKeyAnnotation {
  /** Triples that came out with a non-null key. */
  keyed: number;
  /** Refused because the subject did not resolve to an entity. */
  unresolvedEntity: number;
  /** Refused because the predicate carried no slot meaning. Expect this to dominate. */
  otherSlot: number;
  /** Subset of unresolvedEntity where a title rejection rule fired. Feeds acceptance criterion 4. */
  titleRejected: number;
  /** Entities that a writing run would have minted. Non-zero only on a dry run. */
  wouldMint: number;
  /** Entities actually created. */
  minted: number;
  /**
   * Packet E. Triples whose entity resolved by collapsing onto an existing head
   * entity. This is the recall the packet is buying, separated from recall
   * bought by minting, which is the recall the packet says to distrust.
   */
  headMatched: number;
  /**
   * Packet E. Distinct entity keys resolved in this call, mapped to nothing.
   * The caller aggregates these across memories to compute acceptance criterion
   * 3 (entity reuse), which cannot be derived from any of the counters above:
   * reuse is a property of the whole run, not of one memory.
   */
  entityKeys: string[];

  // --- Packet G -----------------------------------------------------------
  /**
   * One entry per SOURCED candidate, positionally aligned: index 0 is
   * `opts.slotOverride`, index i+1 is `opts.extraOverrides[i]`. The entry is the
   * key that candidate composed, or null where it refused (unresolved entity,
   * residual slot, or confidence below the gate).
   *
   * The INDEX is the rank, and it is aligned-with-holes rather than compacted.
   * Compacting would promote candidate 2 to rank 0 on a memory whose chosen
   * candidate refused, and "rank 0 is the key in the column" would stop being a
   * statable invariant. Deduplication is the storage layer's job, where the
   * primary key enforces it anyway.
   *
   * Empty under the grammar path, where sourced candidates do not exist.
   */
  slotKeys: (string | null)[];
  /** Extra candidates that composed a key. Not a row count: extras are not rows. */
  extraKeyed: number;
  /**
   * Entities minted while resolving an extra candidate. A TRIPWIRE, expected 0
   * on every path: extras pin `mintMinSupport` to the ceiling. Non-zero means the
   * pin leaked and the run is no longer the probe's condition.
   */
  extraMinted: number;
  /** Extra candidates that resolved by collapsing onto an existing head entity. */
  extraHeadMatched: number;
}

/**
 * Annotate `triples` in place with `slot_key`, returning the counters the
 * acceptance gate needs.
 *
 * Expect `otherSlot` to dominate by a wide margin. `decomposeClaim` emits a
 * non-null predicate on 37 of 4,776 real triples (0.8 pct), and this packet
 * deliberately does not add a claim text classifier to widen that, so the honest
 * outcome is a sparsely populated column. Reporting that number is acceptance
 * criterion 5; defending it is not the job.
 *
 * One more reason write time coverage runs BELOW backfill coverage, which is
 * worth knowing before comparing the two numbers: `repo.populateFacets` runs
 * later in addMemory than this hook does, and it is what writes `entity_index`.
 * So on the first memory about a given subject the support probe finds nothing
 * and refuses to mint. The backfill does not have that problem, because by then
 * every memory's facets exist. Treat the BACKFILL number as the authoritative
 * coverage figure.
 */
export async function annotateSlotKeys(
  triples: AssertionTriple[],
  ctx: SlotKeyContext,
  repo: IMemoryRepository,
  opts: SlotKeyOptions,
): Promise<SlotKeyAnnotation> {
  const stats: SlotKeyAnnotation = {
    keyed: 0,
    unresolvedEntity: 0,
    otherSlot: 0,
    titleRejected: 0,
    wouldMint: 0,
    minted: 0,
    headMatched: 0,
    entityKeys: [],
    slotKeys: [],
    extraKeyed: 0,
    extraMinted: 0,
    extraHeadMatched: 0,
  };

  // One claim usually decomposes into several triples sharing a subject, so a
  // per call memo turns N entity lookups into one.
  const resolved = new Map<string, ResolvedEntity>();
  const seenKeys = new Set<string>();

  // Packet E. `undefined` means no source ran, which is the write path and which
  // must reduce to exactly the Packet D expressions below. `null` means a source
  // ran and produced nothing.
  const sourced = opts.slotOverride !== undefined;
  const override = opts.slotOverride ?? null;

  // Packet G. The key rank 0 composed, captured from the loop rather than
  // recomputed: under `sourced` every triple in this call composes the SAME key,
  // because both the slot and the subject come from the override.
  let rank0Key: string | null = null;

  for (const triple of triples) {
    const slot = sourced ? (override?.slot ?? OTHER) : canonicalPredicate(triple.predicate);
    const subject = sourced ? (override?.entity ?? triple.subject) : triple.subject;

    // Resolve even when the slot is residual: the entity half is measured
    // independently (acceptance criterion 4), and skipping the lookup here would
    // make that number unobservable on exactly the rows that dominate.
    let entity = resolved.get(subject);
    if (entity === undefined) {
      entity = await resolveEntity(subject, repo, {
        ...(ctx.userId === undefined ? {} : { userId: ctx.userId }),
        ...(opts.headMatch === undefined ? {} : { headMatch: opts.headMatch }),
        ...(opts.recordAlias === undefined ? {} : { recordAlias: opts.recordAlias }),
        ...(opts.mintMinSupport === undefined ? {} : { mintMinSupport: opts.mintMinSupport }),
        apply: opts.apply,
      });
      resolved.set(subject, entity);
      if (entity.reason === 'rejected_title') stats.titleRejected += 1;
      if (entity.reason === 'not_minted_readonly') stats.wouldMint += 1;
      if (entity.reason === 'head_match') stats.headMatched += 1;
      if (entity.created) stats.minted += 1;
      // Criterion 3's numerator counts entities that RESOLVED, not entities that
      // went on to produce a key. Filtering by the slot half here would let a
      // failure of the vocabulary depress a number that is purely about the
      // entity half, and the packet's failure reading depends on telling those
      // two apart.
      if (entity.entityKey !== UNRESOLVED_ENTITY && !seenKeys.has(entity.entityKey)) {
        seenKeys.add(entity.entityKey);
        stats.entityKeys.push(entity.entityKey);
      }
    }

    const key = buildSlotKey(entity.entityKey, slot);
    triple.slot_key = key;
    rank0Key = key;

    if (key !== null) {
      stats.keyed += 1;
    } else if (slot.slot === OTHER_SLOT) {
      stats.otherSlot += 1;
    } else {
      stats.unresolvedEntity += 1;
    }
  }

  /*
   * Packet G. Rank 1..n, resolved through the SAME resolveEntity and the SAME
   * buildSlotKey as rank 0, sharing the memo above so an extra naming the subject
   * rank 0 already named costs no second lookup.
   *
   * Two deliberate asymmetries with rank 0, both load bearing:
   *
   *   mintMinSupport is PINNED to the ceiling, so an extra naming a surface the
   *   registry does not hold stays unresolved and gets no key. The probe that
   *   decided this packet resolved against the registry Packet F already built and
   *   minted nothing; a run whose extras mint is measuring something else. Rank 0's
   *   mint behaviour is untouched, so the control is untouched.
   *
   *   recordAlias is NOT forwarded. The backfill passes --record-alias with apply
   *   on, so without this every matching extra would write an entity_aliases row and
   *   mutate the very registry the multi-key arm is measured against, in a way the
   *   k=1 control does not. Extras still resolve identically; they just do not get a
   *   cheap second hit next time.
   *
   * The counters above are NOT touched here. `keyed`, `otherSlot` and
   * `unresolvedEntity` are per-ROW counters whose denominator is rows scanned, and
   * an extra candidate is not a row; `entityKeys`, `minted` and the rest stay
   * rank-0 only so a --multi-key run's summary is still directly comparable to the
   * run without it. A control that silently absorbs the treatment arm is not a
   * control.
   */
  if (sourced) {
    stats.slotKeys.push(rank0Key);
    for (const extra of opts.extraOverrides ?? []) {
      let entity = resolved.get(extra.entity);
      if (entity === undefined) {
        entity = await resolveEntity(extra.entity, repo, {
          ...(ctx.userId === undefined ? {} : { userId: ctx.userId }),
          ...(opts.headMatch === undefined ? {} : { headMatch: opts.headMatch }),
          mintMinSupport: Number.MAX_SAFE_INTEGER,
          apply: opts.apply,
        });
        resolved.set(extra.entity, entity);
        if (entity.reason === 'head_match') stats.extraHeadMatched += 1;
        if (entity.created) stats.extraMinted += 1;
      }
      const extraKey = buildSlotKey(entity.entityKey, extra.slot);
      if (extraKey !== null) stats.extraKeyed += 1;
      stats.slotKeys.push(extraKey);
    }
  }

  return stats;
}
