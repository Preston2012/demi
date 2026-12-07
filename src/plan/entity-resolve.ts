/**
 * Packet D: entity resolution for the canonical grouping key.
 *
 * The left half of `assertion_triples.slot_key`. The right half is
 * src/plan/slot-vocabulary.ts, which explains the problem both halves serve.
 *
 * The measured failure this fixes: the LLM extractor frequently emits the
 * MEMORY'S OWN TITLE as the subject, for example
 * `s77_fixed_cax21_dogfood_prod_demiurge_config`. A title is not an entity, so
 * every memory mints its own singleton and nothing is ever comparable to anything
 * else. Rejecting titles is therefore not a tidiness rule, it is the whole point.
 *
 * Three deliberate departures from the packet text, each load bearing:
 *
 *   1. The packet resolves "against entity_index first, then aliases". That is
 *      backwards and would defeat the title rule. `entity_index` has columns
 *      (entity_text, memory_id, is_primary, user_id, created_at) and NO
 *      entity_id, so it cannot map a surface form to an entity: it is evidence,
 *      not a mapping. Worse, it is populated from `record.subject`
 *      (src/write/facets.ts), so the titles we want rejected are exactly the
 *      strings it contains, and an index-first order would resolve
 *      `s77_fixed_cax21_...` on a hit. Correct order: title rules first (pure, no
 *      I/O), then entity_aliases, then entities, then entity_index as a MINT GATE
 *      only.
 *   2. `resolveEntity(raw, repo)` cannot implement the packet's own rule "or one
 *      that matches the memory's own subject field verbatim", because a two
 *      argument signature never receives the memory. An optional third parameter
 *      carries it; two argument calls stay legal.
 *   3. The key's left half is `entities.canonical_key` (a slug), not
 *      `entities.id` (a randomUUID). A UUID left half is opaque in a diff and,
 *      decisively, is not comparable to what the acceptance harness computes,
 *      whose key space is `norm(subject) + '::' + norm(predicate)`. The UUID is
 *      still returned in `entityId` for a future foreign key.
 *
 * Writes are opt in. `apply` defaults to false, so this module is strictly read
 * only unless a caller explicitly asks to mint. That keeps it free of any env
 * dependency: the SLOT_KEY_ENABLED check lives at the single write path call
 * site and is passed down, matching the `--apply` idiom of
 * scripts/migrate-assertion-triples.ts.
 *
 * ---------------------------------------------------------------------------
 * Packet E: the recall half.
 *
 * D built this correctly and it produced zero keys on 4,772 triples. 37 of those
 * rows had a predicate and still failed HERE. The measurement that explains it:
 * a BETTER extractor scores WORSE on the full key, reproducibly, three runs each,
 * because it names entities more precisely. `cax21_dogfood`, `cax21_environment`
 * and `cax21_ssh` where a cheaper model says `cax21`. 69 distinct entities across
 * 78 triples with 7 reused. Precision with no alias layer means two memories
 * about one host never collide, and no model swap fixes that.
 *
 * Four changes, in dependency order. The first is a defect fix and the other
 * three are inert without it:
 *
 *   (a) An alias or canonical hit now returns the MATCHED entity's
 *       `canonical_key`. It used to return the canonical key derived from the
 *       INCOMING surface, which meant a successful alias hit composed its key out
 *       of the very string the alias existed to replace. The alias layer could
 *       not group anything, no matter how well it was populated.
 *   (b) `recordAlias`: on a successful match, write the incoming surface into
 *       `entity_aliases` pointing at the matched entity, so the second sighting
 *       is a cheap exact hit.
 *   (c) `headMatch`: after an exact miss and BEFORE the mint gate, collapse
 *       `cax21_dogfood` onto an ALREADY EXISTING `cax21`.
 *   (d) `seedEntitiesFromIndex`: both registry tables hold zero rows against
 *       36,449 in `entity_index`, so the aliaser has nothing to hit on a cold
 *       store and the first N resolutions all miss.
 *
 * (b) and (c) default to FALSE. src/write/index.ts calls resolveEntity through
 * annotateSlotKeys under SLOT_KEY_ENABLED and passes neither, so the write path
 * behaves exactly as it did in Packet D. The packet is backfill only, and that
 * has to be enforced by the defaults rather than assumed. It is also what makes
 * criterion 5's ablation a single flag instead of a revert.
 */

import { randomUUID as uuid } from 'node:crypto';
import type { IMemoryRepository } from '../repository/interface.js';
import { UNRESOLVED_ENTITY } from './slot-vocabulary.js';

/**
 * Sentinel for a subject that must not become an entity. Never composes a key.
 * Declared in slot-vocabulary.ts so `buildSlotKey` can refuse it without
 * depending on this module; re-exported here because this is where callers
 * expect to find it.
 */
export { UNRESOLVED_ENTITY };

/**
 * Above this many tokens a subject is a title, not an entity name.
 * `s77_fixed_cax21_dogfood_prod_demiurge_config` is 7.
 */
export const MAX_ENTITY_TOKENS = 4;

/** Longest plausible entity surface form, in characters. */
export const MAX_ENTITY_CHARS = 64;

/**
 * Minimum number of `entity_index` rows carrying a surface form before we are
 * willing to mint an entity for it. Minting on every unseen string would
 * reproduce the 328-distinct-predicates pathology in the entity half, which is
 * the exact failure this packet exists to escape.
 */
export const MIN_INDEX_SUPPORT = 1;

/**
 * Packet E (c). A surface may collapse onto its head segment only while it has
 * at most this many underscore segments. `cax21_dogfood` (2) collapses onto
 * `cax21`; `cax21_dogfood_prod` (3) does not, and is already rejected outright
 * by shape rule 6 as a title.
 */
export const MAX_HEAD_MATCH_SEGMENTS = 2;

/**
 * Packet E (c). Shortest head segment that may carry an identity. Two characters
 * is an abbreviation or a typo, and collapsing onto one would merge unrelated
 * entities, which is the acceptance criterion 5 failure mode.
 */
export const MIN_HEAD_CHARS = 3;

/**
 * Packet E (d). Default `entity_index` support required to SEED an entity,
 * deliberately above MIN_INDEX_SUPPORT.
 *
 * A surface seen once is not evidence of an entity, it is one memory's ad hoc
 * subject. D projected 2,501 mints at support 1, roughly one per ad hoc subject,
 * which reproduces the grouping problem inside a new table rather than solving
 * it. Seeding is the one place where being conservative costs nothing: a surface
 * that misses the seed can still resolve, and mint, through the normal ladder.
 */
export const DEFAULT_SEED_MIN_SUPPORT = 2;

export type ResolveReason =
  | 'alias'
  | 'canonical'
  | 'head_match'
  | 'minted'
  | 'rejected_title'
  | 'rejected_shape'
  | 'rejected_empty'
  | 'no_index_support'
  | 'not_minted_readonly';

export interface ResolveEntityOptions {
  /** The memory's own `subject`. Enables the verbatim title rejection rule. */
  memorySubject?: string;
  /** Scopes the entity_index support probe. */
  userId?: string;
  /** Default false. When false this function never writes. */
  apply?: boolean;
  /**
   * Packet E (b). Record the incoming surface as an alias of whatever entity it
   * matched, so the next sighting is an exact hit.
   *
   * Default FALSE, and the write path never sets it. Requires `apply`, since it
   * writes.
   */
  recordAlias?: boolean;
  /**
   * Packet E (c). Enable the head-match stage.
   *
   * Default FALSE, and the write path never sets it. This is the single flag
   * acceptance criterion 5 ablates: if coexisting pairs start sharing keys, turn
   * this off and rerun before touching anything else.
   */
  headMatch?: boolean;
  /**
   * `entity_index` rows required before minting. Defaults to MIN_INDEX_SUPPORT.
   *
   * Packet E asks that a high mint rate be read as a defect signal rather than
   * as success: D would have minted 2,501 entities, roughly one per ad hoc
   * subject, which reproduces the grouping problem inside a new table. Raising
   * the module constant would change the live write path, which this packet
   * forbids, so the lever is a per-call option instead. The backfill exposes it
   * as `--mint-min-support`; the write path never passes it and keeps 1.
   */
  mintMinSupport?: number;
}

export interface ResolvedEntity {
  /** `entities.id`, or UNRESOLVED_ENTITY. */
  entityId: string;
  /**
   * `entities.canonical_key`, or UNRESOLVED_ENTITY. This is the key's left half.
   *
   * Packet E (a): on a match this is the MATCHED entity's canonical key, not the
   * incoming surface's. Returning the incoming one was the defect that made the
   * whole alias layer contribute nothing to grouping.
   */
  entityKey: string;
  created: boolean;
  reason: ResolveReason;
  /**
   * Packet E (b). An alias row was written for the incoming surface on this call.
   * Orthogonal to `reason`: a match reason and an alias write are two facts, so
   * folding this into the reason enum would lose one of them.
   */
  aliasRecorded?: boolean;
}

export type SurfaceClassification =
  { ok: true; surface: string; canonicalKey: string } | { ok: false; reason: ResolveReason };

const UNRESOLVED: ResolvedEntity = Object.freeze({
  entityId: UNRESOLVED_ENTITY,
  entityKey: UNRESOLVED_ENTITY,
  created: false,
  reason: 'rejected_shape',
});

/** Single bare tokens that can never be an entity on their own. */
const SURFACE_STOPWORDS: ReadonlySet<string> = new Set([
  'it',
  'this',
  'that',
  'they',
  'them',
  'there',
  'here',
  'thing',
  'stuff',
  'other',
  'unknown',
  'none',
  'null',
  'na',
  'system',
]);

/**
 * Packet E (c). Head segments that name a ROLE rather than a thing, and which
 * must never be collapsed onto even when an entity by that name exists.
 *
 * Without this, `prod_dogfood` and `prod_baseline` both resolve to `prod` and two
 * unrelated hosts share a key. That is acceptance criterion 5's failure mode
 * arriving through the front door. Every entry here is a merge that will
 * deliberately not happen, so the set is kept short and each member is pinned by
 * name in a test: adding one silently removes recall, and removing one silently
 * adds over-merge.
 */
const GENERIC_HEADS: ReadonlySet<string> = new Set([
  'prod',
  'production',
  'dev',
  'test',
  'staging',
  'local',
  'main',
  'server',
  'service',
  'system',
  'data',
  'config',
  'env',
  'app',
  'api',
  'db',
  'new',
  'old',
  'the',
]);

/**
 * `entity_index.entity_text` and `entity_aliases.alias_normalized` are written
 * lowercased with spaces intact (src/write/facets.ts), so the alias probe needs
 * the spaced form.
 */
function toSurface(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?]+$/, '')
    .trim();
}

/**
 * `entities.canonical_key`. MUST match `norm` in
 * scripts/research/slot-key-eval.cjs and `normPredicate` in slot-vocabulary.ts,
 * so stored keys and measured keys share one string space.
 */
function toCanonicalKey(surface: string): string {
  return surface
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/**
 * Pure. Decide whether a raw extracted subject may become an entity at all, and
 * if so return both normal forms.
 *
 * Split out of `resolveEntity` with no database dependency so the CommonJS
 * acceptance harness can measure criterion 4 (share of resolved subjects that are
 * memory titles) without opening the encrypted store.
 *
 * Ordered, first hit wins, cheapest and most decisive first. Rules 3 through 6
 * alone kill the `s77_fixed_cax21_...` class, and they do it with no I/O, which
 * is why they run before any query.
 */
export function classifyEntitySurface(raw: string, memorySubject?: string): SurfaceClassification {
  const surface = toSurface(String(raw ?? ''));

  // 1. Empty or too short to carry identity.
  if (surface.length < 2) return { ok: false, reason: 'rejected_empty' };

  // 2. Too long to be a name.
  if (surface.length > MAX_ENTITY_CHARS) return { ok: false, reason: 'rejected_shape' };

  // 3. Too many tokens. Titles are phrases; entities are names.
  const tokens = surface.split(/[\s_]+/).filter((t) => t.length > 0);
  if (tokens.length > MAX_ENTITY_TOKENS) return { ok: false, reason: 'rejected_title' };

  // 4. Session-scoped title prefix, e.g. `s77_fixed_...`.
  if (/^s\d{1,3}[_-]/i.test(surface)) return { ok: false, reason: 'rejected_title' };

  // 5. Entities do not carry commit shas or dates. Titles do.
  if (/\b[0-9a-f]{7,40}\b/.test(surface) && /\d/.test(surface)) return { ok: false, reason: 'rejected_title' };
  if (/\d{4}-\d{2}-\d{2}/.test(surface)) return { ok: false, reason: 'rejected_title' };

  // 6. Slug shape: three or more underscore separated segments.
  if (surface.split('_').filter((s) => s.length > 0).length >= 3) return { ok: false, reason: 'rejected_title' };

  // 7. Purely numeric, or a single bare stopword.
  if (/^\d+$/.test(surface)) return { ok: false, reason: 'rejected_shape' };
  if (tokens.length === 1 && SURFACE_STOPWORDS.has(surface)) return { ok: false, reason: 'rejected_shape' };

  // 8. The extractor echoed the memory's own subject, so this is a title.
  //    EQUALITY ONLY, never prefix: the LOCOMO subject `Caroline:identity` must
  //    not reject the legitimate entity `Caroline`.
  if (memorySubject !== undefined && memorySubject.length > 0) {
    if (toCanonicalKey(surface) === toCanonicalKey(toSurface(memorySubject))) {
      return { ok: false, reason: 'rejected_title' };
    }
  }

  const canonicalKey = toCanonicalKey(surface);
  if (canonicalKey.length === 0) return { ok: false, reason: 'rejected_empty' };

  return { ok: true, surface, canonicalKey };
}

interface EntityDbHandle {
  prepare(sql: string): {
    all(...args: unknown[]): unknown[];
    get(...args: unknown[]): unknown;
    run(...args: unknown[]): { changes: number };
  };
  transaction<T extends (...args: never[]) => unknown>(fn: T): T;
}

/**
 * Packet E (c). The head segment a surface may collapse onto, or null.
 *
 * Pure and deliberately narrow. Everything about this rule is chosen to make
 * over-merge structurally hard rather than tuned away:
 *
 *   - Head only, never a tail or an interior segment. `dogfood_cax21` does not
 *     collapse onto `cax21`, because the head is what names the thing and the
 *     tail is what qualifies it.
 *   - At most MAX_HEAD_MATCH_SEGMENTS segments, so exactly one qualifier is
 *     dropped. Deeper slugs are titles and rule 6 has already rejected them.
 *   - The head must survive the same shape tests a bare entity would.
 *
 * The real guard is at the call site, not here: the head is PROBED, never
 * minted. Two surfaces collapse only onto a head the store established
 * independently.
 */
function headSegmentOf(canonicalKey: string): string | null {
  const segments = canonicalKey.split('_').filter((seg) => seg.length > 0);
  if (segments.length < 2) return null;
  if (segments.length > MAX_HEAD_MATCH_SEGMENTS) return null;

  const head = segments[0];
  if (head === undefined) return null;
  if (head.length < MIN_HEAD_CHARS) return null;
  if (/^\d+$/.test(head)) return null;
  if (SURFACE_STOPWORDS.has(head)) return null;
  if (GENERIC_HEADS.has(head)) return null;

  return head;
}

/**
 * Packet E (b). Point `surface` at `entityId`, unless it already does.
 *
 * INSERT OR IGNORE rides idx_aliases_normalized_unique (alias_normalized,
 * entity_id). Note that index is NOT unique on alias_normalized alone, so one
 * surface can legally alias two entities and the (a) probe's LIMIT 1 would then
 * be nondeterministic. The guard is that we only ever write an alias for a
 * surface that just FAILED the alias probe, so a second entity can be added only
 * by a caller doing something this module does not do.
 *
 * `source` is constrained by a CHECK to
 * ('extraction' | 'user-confirmed' | 'inferred' | 'imported'). An alias deduced
 * from a match is 'inferred'; the seeder uses 'imported'. Do not widen the CHECK
 * to invent a new one.
 */
function recordAliasRow(db: EntityDbHandle, entityId: string, raw: string, surface: string, now: string): boolean {
  const res = db
    .prepare(
      `INSERT OR IGNORE INTO entity_aliases (id, entity_id, alias, alias_normalized, source, confidence, created_at)
       VALUES (?, ?, ?, ?, 'inferred', 1.0, ?)`,
    )
    .run(uuid(), entityId, raw, surface, now);
  return res.changes > 0;
}

/**
 * Packet E. True when `surface` is already an alias of some OTHER entity.
 *
 * The write guard that pairs with resolveEntity's ambiguity-aware read. INSERT
 * OR IGNORE cannot enforce this on its own, because the unique index is
 * (alias_normalized, entity_id) and a second entity is therefore a legal insert
 * rather than an ignored one.
 */
function aliasPointsElsewhere(db: EntityDbHandle, surface: string, entityId: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM entity_aliases WHERE alias_normalized = ? AND entity_id != ? LIMIT 1`)
    .get(surface, entityId) as { hit?: number } | undefined;
  return row?.hit !== undefined;
}

/** `entities.canonical_key` for an id. The key's left half after Packet E (a). */
function canonicalKeyOf(db: EntityDbHandle, entityId: string): string | null {
  const row = db.prepare(`SELECT canonical_key FROM entities WHERE id = ? LIMIT 1`).get(entityId) as
    { canonical_key?: string } | undefined;
  return row?.canonical_key ?? null;
}

/**
 * Reach the sqlite seam. No repository methods exist for `entities`,
 * `entity_aliases` or `entity_index`, and adding five to the IMemoryRepository
 * contract for a dormant subsystem, before a single measurement justifies it,
 * would be the wrong trade. `getDatabase()` is already public
 * (src/repository/sqlite/index.ts); the `getDb` fallback mirrors
 * src/plan/backfill.ts.
 */
function dbFor(repo: IMemoryRepository): EntityDbHandle | null {
  const seam = repo as unknown as { getDatabase?(): EntityDbHandle; getDb?(): EntityDbHandle };
  return seam.getDatabase?.() ?? seam.getDb?.() ?? null;
}

/**
 * Resolve an extracted subject to a canonical entity.
 *
 * Never throws on a miss: an unresolvable subject yields UNRESOLVED_ENTITY, which
 * `buildSlotKey` refuses to compose, so the triple's `slot_key` stays null and the
 * row is simply not comparable. That is the same status the 2,482 singleton
 * subjects already have, so it is a non-regression by construction.
 */
export async function resolveEntity(
  raw: string,
  repo: IMemoryRepository,
  opts?: ResolveEntityOptions,
): Promise<ResolvedEntity> {
  const classified = classifyEntitySurface(raw, opts?.memorySubject);
  if (!classified.ok) {
    return { entityId: UNRESOLVED_ENTITY, entityKey: UNRESOLVED_ENTITY, created: false, reason: classified.reason };
  }

  const db = dbFor(repo);
  if (db === null) return UNRESOLVED;

  const { surface, canonicalKey } = classified;
  const now = new Date().toISOString();
  const mayWriteAlias = opts?.apply === true && opts?.recordAlias === true;

  /**
   * Packet E (a) + (b). Settle a match: the key is the MATCHED entity's
   * canonical key, and the incoming surface is optionally aliased onto it.
   *
   * The fallback to `canonicalKey` exists for the case where the alias row
   * outlived its entity. That is a broken foreign key rather than a resolution,
   * so it degrades to the incoming key instead of throwing, which is the same
   * "never throw on a miss" contract the rest of this function keeps.
   */
  const settleMatch = (entityId: string, reason: ResolveReason, aliasSafe: boolean): ResolvedEntity => {
    const matchedKey = canonicalKeyOf(db, entityId) ?? canonicalKey;
    // `aliasSafe` is false once the alias probe has seen this surface pointing
    // somewhere else. Writing then would ADD ambiguity, and the probe above would
    // decline the surface forever after. A write guard is required alongside the
    // read guard: shipping one without the other turns a latent hazard into a
    // live one.
    const aliasRecorded = mayWriteAlias && aliasSafe ? recordAliasRow(db, entityId, raw, surface, now) : false;
    return { entityId, entityKey: matchedKey, created: false, reason, aliasRecorded };
  };

  // (a) Aliases: the only real surface-form to entity mapping. idx_aliases_lookup.
  //
  //     LIMIT 2 and an ORDER BY, not LIMIT 1 bare. The unique index is
  //     (alias_normalized, entity_id), NOT alias_normalized alone, so one surface
  //     form may legally point at two entities. A bare LIMIT 1 then returns
  //     whichever row the planner reached first, which is not stable across
  //     compactions. Packet E makes that case reachable rather than theoretical,
  //     because it starts writing aliases, so the read has to be defined: two
  //     distinct entities means the alias is AMBIGUOUS and this rung declines,
  //     falling through to the exact canonical probe rather than guessing.
  const aliasRows = db
    .prepare(
      `SELECT a.entity_id AS entity_id, e.canonical_key AS canonical_key
         FROM entity_aliases a
         JOIN entities e ON e.id = a.entity_id
        WHERE a.alias_normalized = ?
        ORDER BY a.entity_id
        LIMIT 2`,
    )
    .all(surface) as { entity_id?: string; canonical_key?: string }[];
  if (aliasRows.length === 1) {
    const hit = aliasRows[0];
    if (hit?.entity_id) {
      // Already an alias of this entity by definition, so nothing to record.
      return {
        entityId: hit.entity_id,
        entityKey: hit.canonical_key ?? canonicalKey,
        created: false,
        reason: 'alias',
      };
    }
  }
  const aliasAmbiguous = aliasRows.length > 1;

  // (b) Canonical key. idx_entities_canonical_key is UNIQUE.
  const entityRow = db.prepare(`SELECT id FROM entities WHERE canonical_key = ? LIMIT 1`).get(canonicalKey) as
    { id?: string } | undefined;
  if (entityRow?.id) {
    // Worth aliasing even though the keys agree: two surfaces can share a
    // canonical key ("CAX-21" and "cax 21" both slug to `cax_21`), and the alias
    // spares the next sighting a second probe.
    return settleMatch(entityRow.id, 'canonical', !aliasAmbiguous);
  }

  // (c) Packet E: head match, AFTER both exact probes and BEFORE the mint gate.
  //
  //     This is the stage that makes `cax21_dogfood` and `cax21_ssh` land on the
  //     same key as `cax21`, which is the entire recall lever of this packet.
  //     Placement matters in both directions: after the exact probes so it can
  //     never override a real mapping, before the mint gate so a collapsible
  //     surface resolves instead of minting a near duplicate entity.
  if (opts?.headMatch === true) {
    const head = headSegmentOf(canonicalKey);
    if (head !== null) {
      const headRow = db.prepare(`SELECT id FROM entities WHERE canonical_key = ? LIMIT 1`).get(head) as
        { id?: string } | undefined;
      // No hit means no collapse. The head is never minted here, so a surface
      // can only collapse onto an entity the store already established by some
      // other route. Ambiguity is structurally impossible: the probe is an
      // equality against a UNIQUE index on one derived string.
      if (headRow?.id) return settleMatch(headRow.id, 'head_match', !aliasAmbiguous);
    }
  }

  // (d) Support probe. entity_index cannot map, so it is used only as a gate:
  //     mint only for a surface form the store has actually seen.
  const userId = opts?.userId;
  const supportRow = (
    userId === undefined
      ? db.prepare(`SELECT COUNT(*) AS n FROM entity_index WHERE entity_text = ?`).get(surface)
      : db.prepare(`SELECT COUNT(*) AS n FROM entity_index WHERE entity_text = ? AND user_id = ?`).get(surface, userId)
  ) as { n?: number } | undefined;
  const support = supportRow?.n ?? 0;
  if (support < (opts?.mintMinSupport ?? MIN_INDEX_SUPPORT)) {
    return { entityId: UNRESOLVED_ENTITY, entityKey: UNRESOLVED_ENTITY, created: false, reason: 'no_index_support' };
  }

  // (e) Mint, only when explicitly asked to write.
  //
  //     A read-only caller still gets the resolved `entityKey`, with `entityId`
  //     left unresolved and a distinct reason. That asymmetry is deliberate: the
  //     support probe has already proved this surface form exists in the store,
  //     so a writing run WOULD mint it and WOULD produce this exact key. Without
  //     this, a dry run reports zero coverage (it suppresses the mint, so no key
  //     composes) and a pre-flight check would understate what `--apply` does by
  //     the entire population. Returning the key it would produce makes the dry
  //     run a projection rather than a floor.
  //
  //     Nothing persists on this path: the only writers are the backfill, which
  //     gates on `willWrite`, and the write path, which passes apply: true.
  if (opts?.apply !== true) {
    return { entityId: UNRESOLVED_ENTITY, entityKey: canonicalKey, created: false, reason: 'not_minted_readonly' };
  }

  const newEntityId = uuid();
  const mint = db.transaction((): void => {
    db.prepare(
      `INSERT OR IGNORE INTO entities (id, canonical_key, display_name, entity_type, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?)`,
    ).run(newEntityId, canonicalKey, surface, now, now);
    // Re-read: on a lost race INSERT OR IGNORE is a no-op and the winner's id is
    // the one every future caller must agree on.
    const settled = db.prepare(`SELECT id FROM entities WHERE canonical_key = ? LIMIT 1`).get(canonicalKey) as
      { id?: string } | undefined;
    const entityId = settled?.id ?? newEntityId;
    db.prepare(
      `INSERT OR IGNORE INTO entity_aliases (id, entity_id, alias, alias_normalized, source, confidence, created_at)
       VALUES (?, ?, ?, ?, 'extraction', 1.0, ?)`,
    ).run(uuid(), entityId, raw, surface, now);
  });
  mint();

  const settled = db.prepare(`SELECT id FROM entities WHERE canonical_key = ? LIMIT 1`).get(canonicalKey) as
    { id?: string } | undefined;
  const entityId = settled?.id ?? newEntityId;
  return { entityId, entityKey: canonicalKey, created: entityId === newEntityId, reason: 'minted' };
}

/**
 * Packet E (d). What one seeding pass did.
 *
 * `rejected` is a histogram rather than a total because the packet's failure
 * reading depends on WHICH rule fired: `rejected_title` dominant means the title
 * rules are eating real entities, `no_index_support` dominant means the support
 * floor is too high. A single "rejected: N" cannot distinguish those and would
 * send whoever tunes it after the wrong knob.
 */
export interface SeedStats {
  /** Distinct surface forms considered, after the support floor. */
  scanned: number;
  /** Surfaces that passed the title and shape rules. */
  accepted: number;
  /** Entities actually created. Zero on a second run, and zero on a dry run. */
  minted: number;
  /** Alias rows actually created. */
  aliased: number;
  /** Surfaces that already had an entity, so the run had nothing to do for them. */
  alreadyPresent: number;
  /**
   * Surfaces whose alias already pointed at a DIFFERENT entity, so no alias was
   * written. Non-zero means two entities are competing for one surface form,
   * which resolveEntity's alias probe will then decline. Worth reading, not
   * worth failing on.
   */
  aliasConflicts: number;
  /** Why each rejected surface was rejected. */
  rejected: Partial<Record<ResolveReason, number>>;
  /** True when this was a dry run, so `minted` and `aliased` are projections of zero. */
  dryRun: boolean;
}

export interface SeedOptions {
  /** Actually write. False is a dry run that still reports accurate counts. */
  apply: boolean;
  /** entity_index rows required before a surface may be seeded. Default DEFAULT_SEED_MIN_SUPPORT. */
  minSupport?: number;
  /** Scope the scan to one user. */
  userId?: string;
  /** Cap the number of distinct surfaces considered, highest support first. */
  limit?: number;
}

/**
 * Packet E (d). Populate `entities` and `entity_aliases` from `entity_index`.
 *
 * The measured problem: `entity_index` holds 36,449 rows and both registry
 * tables hold zero. An aliaser with an empty registry cannot hit anything, so
 * every resolution walks to the mint gate and the first sighting of every
 * surface is a miss. Seeding gives the ladder something to land on.
 *
 * Two rules do the work, and both are the opposite of generous:
 *
 *   1. Every candidate passes through `classifyEntitySurface`. `entity_index`
 *      is populated from `record.subject` (src/write/facets.ts), so it CONTAINS
 *      the memory titles this packet exists to reject. Skipping the title rules
 *      here would seed the registry with exactly the singletons that caused the
 *      problem, and every later resolution would then hit them cleanly.
 *   2. `minSupport` defaults to 2, above the resolution-time floor of 1. See
 *      DEFAULT_SEED_MIN_SUPPORT for why a surface seen once is not evidence.
 *
 * Idempotent. Both writes are INSERT OR IGNORE against unique indexes, and a
 * second run reports `minted: 0` rather than duplicating anything.
 *
 * Read only unless `apply` is true, same contract as `resolveEntity`. A dry run
 * reports what a writing run would create, so the mint-rate defect signal is
 * observable before anything is written: D would have minted 2,501 entities,
 * roughly one per ad hoc subject, and a number near that is a reason to stop
 * rather than a result.
 */
export async function seedEntitiesFromIndex(repo: IMemoryRepository, opts: SeedOptions): Promise<SeedStats> {
  const stats: SeedStats = {
    scanned: 0,
    accepted: 0,
    minted: 0,
    aliased: 0,
    alreadyPresent: 0,
    aliasConflicts: 0,
    rejected: {},
    dryRun: !opts.apply,
  };

  const db = dbFor(repo);
  if (db === null) {
    throw new Error('seedEntitiesFromIndex requires a repository that exposes getDatabase() (Sqlite impl).');
  }

  const minSupport = opts.minSupport ?? DEFAULT_SEED_MIN_SUPPORT;
  // -1 is "no cap" rather than 0, so that `--limit 0` stays an explicit request
  // for nothing instead of silently meaning everything.
  const limit = opts.limit === undefined ? -1 : opts.limit;

  /**
   * Three predicates here are not decoration, and dropping any one of them
   * poisons the registry in a way the title rules cannot catch afterwards:
   *
   *   1. `instr(entity_text, ':') = 0`. entity_index stores composite
   *      `name:facet` surfaces alongside bare ones, and the S86 migration
   *      already materializes the bare segment as its own is_primary row
   *      (migrations.ts:861). Without this filter `caroline:identity` seeds an
   *      entity `caroline_identity`, and classifyEntitySurface will NOT reject
   *      it: it is two underscore segments, well under every cap, and looks
   *      exactly like a legitimate name. This is the single most likely way a
   *      naive seeder corrupts the table, and the corruption then resolves
   *      cleanly forever after.
   *   2. `m.deleted_at IS NULL`. The FK cascades on hard delete, but this store
   *      SOFT deletes, so entity_index keeps rows for retracted memories.
   *      Seeding from them mints entities out of evidence that no longer exists.
   *   3. `COUNT(DISTINCT memory_id)`. Support means "appears in N memories",
   *      which is also exactly what acceptance criterion 3 counts, so the two
   *      numbers are computed the same way rather than nearly the same way.
   *
   * Highest support first, then by text, so a `--limit` run takes the best
   * evidenced surfaces and two runs over one store agree on which ones.
   */
  const rows = (
    opts.userId === undefined
      ? db
          .prepare(
            `SELECT ei.entity_text AS entity_text, COUNT(DISTINCT ei.memory_id) AS n
               FROM entity_index ei
               JOIN memories m ON m.id = ei.memory_id
              WHERE m.deleted_at IS NULL
                AND instr(ei.entity_text, ':') = 0
              GROUP BY ei.entity_text
             HAVING n >= ?
              ORDER BY n DESC, ei.entity_text ASC
              LIMIT ?`,
          )
          .all(minSupport, limit)
      : db
          .prepare(
            `SELECT ei.entity_text AS entity_text, COUNT(DISTINCT ei.memory_id) AS n
               FROM entity_index ei
               JOIN memories m ON m.id = ei.memory_id
              WHERE ei.user_id = ?
                AND m.deleted_at IS NULL
                AND instr(ei.entity_text, ':') = 0
              GROUP BY ei.entity_text
             HAVING n >= ?
              ORDER BY n DESC, ei.entity_text ASC
              LIMIT ?`,
          )
          .all(opts.userId, minSupport, limit)
  ) as { entity_text?: string; n?: number }[];

  const now = new Date().toISOString();

  for (const row of rows) {
    const text = row.entity_text;
    if (typeof text !== 'string' || text.length === 0) continue;
    stats.scanned += 1;

    // No memorySubject here on purpose: rule 8 compares a subject against the
    // memory that produced it, and a seed candidate is an aggregate over many
    // memories with no single owning subject to compare to. Rules 1 to 7 are the
    // ones that kill the title class, and they need no memory.
    const classified = classifyEntitySurface(text);
    if (!classified.ok) {
      stats.rejected[classified.reason] = (stats.rejected[classified.reason] ?? 0) + 1;
      continue;
    }
    stats.accepted += 1;

    const { surface, canonicalKey } = classified;

    const existing = db.prepare(`SELECT id FROM entities WHERE canonical_key = ? LIMIT 1`).get(canonicalKey) as
      { id?: string } | undefined;
    if (existing?.id) {
      stats.alreadyPresent += 1;
      // Still worth an alias when the surface differs from the canonical form,
      // since that is a mapping the registry does not yet have.
      if (opts.apply && surface !== canonicalKey) {
        if (aliasPointsElsewhere(db, surface, existing.id)) {
          stats.aliasConflicts += 1;
        } else {
          const wrote = db
            .prepare(
              `INSERT OR IGNORE INTO entity_aliases (id, entity_id, alias, alias_normalized, source, confidence, created_at)
               VALUES (?, ?, ?, ?, 'imported', 1.0, ?)`,
            )
            .run(uuid(), existing.id, text, surface, now);
          if (wrote.changes > 0) stats.aliased += 1;
        }
      }
      continue;
    }

    if (!opts.apply) {
      // Projection, not a write. Counting these as `minted` is what makes the
      // dry run comparable to the real run, the same asymmetry resolveEntity's
      // not_minted_readonly path exists for.
      stats.minted += 1;
      stats.aliased += 1;
      continue;
    }

    const newEntityId = uuid();
    const seedOne = db.transaction((): void => {
      db.prepare(
        `INSERT OR IGNORE INTO entities (id, canonical_key, display_name, entity_type, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?)`,
      ).run(newEntityId, canonicalKey, surface, now, now);
      const settled = db.prepare(`SELECT id FROM entities WHERE canonical_key = ? LIMIT 1`).get(canonicalKey) as
        { id?: string } | undefined;
      const entityId = settled?.id ?? newEntityId;
      db.prepare(
        `INSERT OR IGNORE INTO entity_aliases (id, entity_id, alias, alias_normalized, source, confidence, created_at)
         VALUES (?, ?, ?, ?, 'imported', 1.0, ?)`,
      ).run(uuid(), entityId, text, surface, now);
    });
    seedOne();

    const settled = db.prepare(`SELECT id FROM entities WHERE canonical_key = ? LIMIT 1`).get(canonicalKey) as
      { id?: string } | undefined;
    if ((settled?.id ?? newEntityId) === newEntityId) stats.minted += 1;
    stats.aliased += 1;
  }

  return stats;
}

/* ===========================================================================
 * Packet F. Build the registry in two passes.
 *
 * The measured problem Packet E left open: resolution runs in the SAME pass that
 * discovers surfaces, so memory 1 mints a singleton and memory 400 cannot benefit
 * from it unless it happens to arrive later on the same page and match by head.
 * Sixty-six entities across 500 memories, each specific surface a singleton,
 * nothing accumulated for the next memory to match. Entity reuse 27.3 pct against
 * a 40 pct bar; precision is perfect, recall is the entire gap.
 *
 * The shape change: accumulate a surface census in a first pass (no writes),
 * collapse it into a registry BETWEEN passes, then resolve against that registry
 * in a second pass. `recordCensus` is the accumulate primitive and
 * `buildRegistryFromCensus` is the collapse. Both live here so they reuse the
 * private helpers (`classifyEntitySurface`, `headSegmentOf`, `toCanonicalKey`,
 * `aliasPointsElsewhere`, the mint SQL) with no new surface area, and mirror
 * `seedEntitiesFromIndex`, which is the same "mint from an aggregate" shape minus
 * the grouping.
 * ======================================================================== */

/** One collapsed surface form in the census, keyed by its canonical slug. */
export interface CensusSurface {
  /** The spaced, lowercased form. Matches `entity_aliases.alias_normalized`. */
  surface: string;
  /** The classifier's original string, kept for the `entity_aliases.alias` display column. */
  raw: string;
  /**
   * DISTINCT memory ids in which this surface was the chosen keyable entity.
   * `.size` is the surface's support, counted the same way acceptance criterion 3
   * counts reuse and the same way `seedEntitiesFromIndex` counts `COUNT(DISTINCT
   * memory_id)`, so the two numbers are computed identically rather than nearly so.
   */
  memories: Set<string>;
}

/** The Pass 1 census: canonical slug -> collapsed surface. */
export type SurfaceCensus = Map<string, CensusSurface>;

/**
 * Accumulate one chosen surface into the census. Returns the rejection reason when
 * the surface is a title or a shape and records nothing, or null when it was kept.
 *
 * The title rules run HERE, with no `memorySubject`: a census surface is what the
 * classifier chose as the entity, not a string echoed from the memory's own
 * subject, so rules 1 through 7 (which need no memory) are the ones that matter,
 * exactly as in `seedEntitiesFromIndex`. Skipping them would seed the registry
 * with the very singletons the packet exists to reject.
 */
export function recordCensus(census: SurfaceCensus, memoryId: string, rawSurface: string): ResolveReason | null {
  const classified = classifyEntitySurface(rawSurface);
  if (!classified.ok) return classified.reason;

  const { surface, canonicalKey } = classified;
  const existing = census.get(canonicalKey);
  if (existing === undefined) {
    census.set(canonicalKey, { surface, raw: String(rawSurface), memories: new Set([memoryId]) });
  } else {
    existing.memories.add(memoryId);
    // Two surfaces can share a canonical slug ("CAX-21" and "cax 21" both slug to
    // `cax_21`). Keep the shortest surface as the display form so a later
    // shortest-as-canonical choice is stable and deterministic.
    if (surface.length < existing.surface.length) {
      existing.surface = surface;
      existing.raw = String(rawSurface);
    }
  }
  return null;
}

/** What one collapse pass did. Shaped like `SeedStats`, with the grouping figures added. */
export interface RegistryBuildStats {
  /** Distinct canonical slugs in the census. */
  censusSurfaces: number;
  /** Connected components after collapse. Each becomes at most one entity. */
  groups: number;
  /** Components formed from two or more surfaces: the head/containment collapses. */
  merged: number;
  /** Entities created. Zero on a second run, and a projection on a dry run. */
  minted: number;
  /** Alias rows created. A projection on a dry run. */
  aliased: number;
  /** Groups whose support fell below `mintMinSupport`, so no entity was minted. */
  belowSupport: number;
  /** Groups whose canonical entity already existed. */
  alreadyPresent: number;
  /** Member surfaces whose alias already pointed at a DIFFERENT entity, so it was skipped. */
  aliasConflicts: number;
  /** True when this was a dry run, so `minted` and `aliased` are projections. */
  dryRun: boolean;
  /** Top groups by support. A runaway here is the over-merge signal (criterion 6). */
  top: { canonicalKey: string; surfaces: number; support: number }[];
}

export interface RegistryBuildOptions {
  /** Actually write. False is a dry run that still reports accurate counts. */
  apply: boolean;
  /**
   * Enable head/containment collapse. Default FALSE, matching every other
   * head-match lever in this module. `--no-head-match` degrades the collapse to
   * exact-canonical-only, which is the FIRST thing acceptance criterion 5 asks to
   * ablate when coexisting facts start sharing keys.
   */
  headMatch?: boolean;
  /**
   * Distinct-memory support a GROUP needs before it mints an entity. Defaults to
   * DEFAULT_SEED_MIN_SUPPORT. A surface seen once is one memory's ad hoc subject,
   * not an entity yet, so the floor is deliberately above the resolution-time one.
   */
  mintMinSupport?: number;
}

/** Does `surface` already alias `entityId` specifically? Used to count only NEW alias rows. */
function aliasAlreadyOn(db: EntityDbHandle, surface: string, entityId: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM entity_aliases WHERE alias_normalized = ? AND entity_id = ? LIMIT 1`)
    .get(surface, entityId) as { hit?: number } | undefined;
  return row?.hit !== undefined;
}

/**
 * Packet F. Collapse the census into `entities` + `entity_aliases`.
 *
 * Grouping is union-find over the census canonical slugs:
 *
 *   - Exact: two census surfaces that slug identically are already one entry.
 *   - Head / containment (only when `headMatch`): a surface collapses onto its
 *     head segment ONLY when that head is itself present in the census. `cax21_dogfood`
 *     joins `cax21` because some memory chose the bare `cax21`; two siblings
 *     `cax21_dogfood` and `cax21_ssh` merge only THROUGH an attested `cax21`, never
 *     onto a head nobody named. This is the same "probe the head, never mint it"
 *     guard `resolveEntity` uses (this function is what establishes the head the
 *     resolver later probes), and it is what keeps the collapse from inventing an
 *     entity out of a shared prefix.
 *
 * One entity per group whose support clears `mintMinSupport`, the shortest surface
 * as canonical and every member surface as an alias. Idempotent (INSERT OR IGNORE
 * against the unique indexes) and read-only unless `apply`, so a dry run projects
 * exactly what a writing run would create.
 */
export async function buildRegistryFromCensus(
  repo: IMemoryRepository,
  census: SurfaceCensus,
  opts: RegistryBuildOptions,
): Promise<RegistryBuildStats> {
  const stats: RegistryBuildStats = {
    censusSurfaces: census.size,
    groups: 0,
    merged: 0,
    minted: 0,
    aliased: 0,
    belowSupport: 0,
    alreadyPresent: 0,
    aliasConflicts: 0,
    dryRun: !opts.apply,
    top: [],
  };

  const db = dbFor(repo);
  if (db === null) {
    throw new Error('buildRegistryFromCensus requires a repository that exposes getDatabase() (Sqlite impl).');
  }

  const minSupport = opts.mintMinSupport ?? DEFAULT_SEED_MIN_SUPPORT;

  // Deterministic order everywhere: the acceptance procedure reports a mean and
  // range over three runs, so the collapse must not add variance of its own.
  const keys = [...census.keys()].sort();

  // Union-find over canonical slugs.
  const parent = new Map<string, string>(keys.map((k) => [k, k]));
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    // Path-compress so repeated finds stay cheap on a large census.
    let cur = x;
    while (parent.get(cur) !== root) {
      const next = parent.get(cur) as string;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a),
      rb = find(b);
    if (ra === rb) return;
    // Attach the lexicographically larger root under the smaller, for determinism.
    if (ra < rb) parent.set(rb, ra);
    else parent.set(ra, rb);
  };

  if (opts.headMatch === true) {
    for (const k of keys) {
      const head = headSegmentOf(k);
      // Containment collapse, but only onto an ATTESTED head. A head the census
      // never named is not an entity, and synthesizing one is the over-merge
      // failure mode criterion 5 stops the packet for.
      if (head !== null && head !== k && census.has(head)) union(k, head);
    }
  }

  // Gather members per component.
  const components = new Map<string, string[]>();
  for (const k of keys) {
    const root = find(k);
    const bucket = components.get(root);
    if (bucket === undefined) components.set(root, [k]);
    else bucket.push(k);
  }

  const now = new Date().toISOString();
  const getByCanonical = db.prepare(`SELECT id FROM entities WHERE canonical_key = ? LIMIT 1`);

  for (const members of components.values()) {
    stats.groups += 1;
    if (members.length > 1) stats.merged += 1;

    // Group support is the distinct memories across every member surface.
    const groupMemories = new Set<string>();
    for (const m of members) {
      const entry = census.get(m);
      if (entry !== undefined) for (const id of entry.memories) groupMemories.add(id);
    }
    const support = groupMemories.size;

    // Shortest surface is canonical; ties break on the canonical slug, ascending.
    const canonicalMemberKey = [...members].sort((a, b) => {
      const sa = census.get(a)?.surface ?? a;
      const sb = census.get(b)?.surface ?? b;
      return sa.length - sb.length || (a < b ? -1 : a > b ? 1 : 0);
    })[0] as string;
    const canonical = census.get(canonicalMemberKey);
    const canonicalKey = canonicalMemberKey;
    const displayName = canonical?.surface ?? canonicalMemberKey;

    stats.top.push({ canonicalKey, surfaces: members.length, support });

    if (support < minSupport) {
      // A surface seen fewer than `minSupport` times is not an entity yet.
      stats.belowSupport += 1;
      continue;
    }

    const existing = getByCanonical.get(canonicalKey) as { id?: string } | undefined;
    const entityId = existing?.id ?? uuid();
    if (existing?.id) stats.alreadyPresent += 1;

    // Decide which member surfaces become NEW alias rows, reading only. A surface
    // already pointing at another entity is a conflict and is skipped, exactly as
    // resolveEntity's ambiguity guard requires; a surface already aliasing THIS
    // entity is a no-op and is not counted. This runs identically on a dry run, so
    // the projected counts equal a real run's.
    const aliasesToWrite: { raw: string; surface: string }[] = [];
    for (const m of members) {
      const entry = census.get(m);
      if (entry === undefined) continue;
      if (aliasPointsElsewhere(db, entry.surface, entityId)) {
        stats.aliasConflicts += 1;
        continue;
      }
      if (existing?.id && aliasAlreadyOn(db, entry.surface, entityId)) continue;
      aliasesToWrite.push({ raw: entry.raw, surface: entry.surface });
    }

    if (!existing?.id) stats.minted += 1;
    stats.aliased += aliasesToWrite.length;

    if (!opts.apply) continue; // Dry run: counts above are the projection.

    const writeGroup = db.transaction((): void => {
      db.prepare(
        `INSERT OR IGNORE INTO entities (id, canonical_key, display_name, entity_type, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?)`,
      ).run(entityId, canonicalKey, displayName, now, now);
      // Re-read: on a lost race INSERT OR IGNORE is a no-op and the winner's id is
      // the one every alias must point at.
      const row = getByCanonical.get(canonicalKey) as { id?: string } | undefined;
      const resolvedId = row?.id ?? entityId;
      for (const a of aliasesToWrite) {
        db.prepare(
          `INSERT OR IGNORE INTO entity_aliases (id, entity_id, alias, alias_normalized, source, confidence, created_at)
           VALUES (?, ?, ?, ?, 'imported', 1.0, ?)`,
        ).run(uuid(), resolvedId, a.raw, a.surface, now);
      }
    });
    writeGroup();
  }

  stats.top.sort((a, b) => b.support - a.support || (a.canonicalKey < b.canonicalKey ? -1 : 1));
  stats.top = stats.top.slice(0, 10);

  return stats;
}
