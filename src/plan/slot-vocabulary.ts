/**
 * Packet D: canonical slot vocabulary.
 *
 * The problem this exists to solve, measured on the dogfood store (S89):
 * `buildConflictTagMap` (src/inject/conflict.ts) groups retrieval candidates by
 * `subject` and skips any group under 2. There are 2,652 distinct subjects over
 * 4,747 memories with 2,482 appearing exactly once, so 52.3 pct of the store sits
 * in a group of one and is never compared to anything. Supersession has therefore
 * never fired: `supersedes` populated on 0 memories, `conflicts_with` 0,
 * `invalid_at` 0.
 *
 * Text similarity cannot fix it. Superseding pairs score mean jaccard 0.110
 * against 0.100 for coexisting pairs, which is no separation at all, because
 * conflict is a SLOT relation: two coexisting facts about one entity are
 * maximally similar while filling different slots. No similarity function can
 * express "same slot".
 *
 * Free LLM extraction cannot fix it either. 417 triples produced 328 distinct
 * predicates with only 35 reused, and the reused ones are useless as slots
 * ('status' 17, 'contains' 10, 'percentage' 7, 'type' 6). The failure is
 * convergence, not extraction. So the predicate half needs canonicalization into
 * a CLOSED vocabulary, which is this file.
 *
 * NAME COLLISION, read this before touching either side. `slot_key` already
 * exists in this codebase meaning something else: a facet slot within a fact kind
 * ('name', 'age', 'location', 'bio', ...), written by `extractSlotKey` in
 * src/write/facets.ts. That one has no entity half and is not a grouping key. The
 * two live on different tables (`fact_facets` and `assertion_triples`), are never
 * joined, and the column is always table-qualified. Do not unify them. See the
 * do-not-reuse note above `extractSlotKey`.
 *
 * Style: an ordered table walked first-match-wins, the same idiom as `GRAMMAR`
 * (src/plan/grammar.ts), `KIND_PATTERNS` and `extractTopicKey`
 * (src/write/facets.ts). Pure: no I/O, no env reads, no LLM calls.
 *
 * Related but deliberately NOT imported: `SUBJECT_SYNONYMS` in
 * src/write/subject-cardinality.ts. It is a private map into a different target
 * space (cardinality keys, to decide whether a subject is supersedable), not slot
 * names. Its high value surface forms are folded into the synonym lists below by
 * hand rather than coupling two vocabularies that answer different questions.
 */

/**
 * The residual class. `canonicalPredicate` returns this for anything it cannot
 * place, and `buildSlotKey` refuses to build a key from it. See the argument on
 * `buildSlotKey` for why the refusal lives in composition rather than here.
 */
export const OTHER_SLOT = 'other';

/**
 * Sentinel for a subject that must not become an entity (a memory title, a
 * commit sha, a bare number). Defined here rather than in entity-resolve.ts so
 * `buildSlotKey` can refuse it without importing the resolver, which would make
 * the pure vocabulary module depend on the repository layer.
 *
 * The refusal is not cosmetic. Without it, `unresolved::employer` would be a
 * real key and every unresolvable subject in the store would group together,
 * which is a larger over-merge than the residual slot problem this file already
 * guards against. entity-resolve.ts re-exports this name.
 */
export const UNRESOLVED_ENTITY = 'unresolved';

/**
 * A slot may enter a key only at or above this confidence. Tiers 1 through 4 of
 * the ladder clear it; the residual (0) does not. Single tunable constant on
 * purpose: if acceptance criterion 3 (over-merging) trips, this is the first dial
 * to turn, before the vocabulary itself is touched.
 */
export const SLOT_KEY_MIN_CONFIDENCE = 0.6;

/**
 * Confidence is NOT a probability. It is a rung on an evidence ladder, monotone
 * by construction, never averaged and never multiplied, and consumed by exactly
 * one decision: `confidence >= SLOT_KEY_MIN_CONFIDENCE`. Every rung is a literal
 * here so a reader can see the whole ordering at once.
 */
export const CONFIDENCE_EXACT = 1.0;
export const CONFIDENCE_MORPHOLOGICAL = 0.9;
export const CONFIDENCE_LLM_CLOSED_LIST = 0.8;
export const CONFIDENCE_PATTERN = 0.75;
export const CONFIDENCE_TOKEN_SUBSET = 0.6;
export const CONFIDENCE_NONE = 0;

export interface SlotDef {
  /** Canonical slot name. Unique across SLOT_DEFS, snake_case. */
  slot: string;
  /** Documentation and per-domain measurement only. Does not affect matching. */
  domain: 'person' | 'ops';
  /**
   * True when an entity has at most one current value for this slot, so two
   * memories filling it are candidates for supersession rather than coexistence.
   * Nothing in this packet reads it; it is the signal the wiring packet needs.
   */
  singleValued: boolean;
  /** Exact surface forms, already in normPredicate shape. Tier 1, confidence 1.0. */
  synonyms: readonly string[];
  /** Walked in array order, first match wins. Tier 3, confidence 0.75. */
  patterns: readonly RegExp[];
}

/**
 * Predicates the LLM extractor reuses most but which carry no slot meaning
 * ('status' 17 occurrences, 'contains' 10, 'percentage' 7, 'type' 6). They are
 * excluded from every synonym list ON PURPOSE: mapping them would collapse
 * unrelated facts about one entity into a single group, which is the acceptance
 * criterion 3 failure mode. They must return OTHER_SLOT, and a test pins that.
 */
export const AMBIGUOUS_PREDICATES: readonly string[] = [
  'status',
  'contains',
  'percentage',
  'type',
  'value',
  'state',
  // 'called' reads as `name` in "called Bob" and as `communication` in "called
  // her". A surface form that two slots both want is exactly the case that must
  // resolve to the residual rather than to whichever slot happens to be listed
  // first, so it is registered here instead of in either slot.
  'called',
];

/**
 * Tokens dropped before tier 4 so that grammatical filler cannot defeat a subset
 * test. Kept small: anything dropped here is a token that can no longer
 * distinguish two slots.
 */
const TIER4_STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'by',
  'for',
  'in',
  'is',
  'of',
  'on',
  'or',
  'the',
  'to',
  'was',
  'with',
]);

/**
 * MUST stay byte identical to `norm` in scripts/research/slot-key-eval.cjs, or
 * the keys this module stores and the keys the acceptance harness measures live
 * in different string spaces and the whole measurement is void.
 */
export function normPredicate(raw: string | null | undefined): string {
  return String(raw ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/**
 * The vocabulary. Order matters only for the tier 3 pattern walk (first match
 * wins); tier 1 is a map and tier 4 requires a unique winner, so both are order
 * independent. `capability_surface` is placed before `service_state` because a
 * predicate about a deployed surface being live should read as a capability
 * rather than a process state; that ordering is pinned by a test.
 */
export const SLOT_DEFS: readonly SlotDef[] = [
  // ---------------------------------------------------------------- person
  {
    slot: 'name',
    domain: 'person',
    singleValued: true,
    synonyms: ['name', 'named', 'name_is', 'goes_by', 'full_name'],
    patterns: [/^(is_)?(known_as|referred_to_as)$/],
  },
  {
    slot: 'age',
    domain: 'person',
    singleValued: true,
    synonyms: ['age', 'aged', 'years_old', 'age_is'],
    patterns: [/^age/],
  },
  {
    slot: 'birthplace',
    domain: 'person',
    singleValued: true,
    synonyms: ['born_in', 'born_at', 'birthplace', 'place_of_birth', 'birth_city'],
    patterns: [/^born/],
  },
  {
    slot: 'residence',
    domain: 'person',
    singleValued: true,
    synonyms: [
      'lives_in',
      'lives_at',
      'moved_to',
      'residence',
      'resides_in',
      'city',
      'home_location',
      'current_location',
      'located_at',
      'relocated_to',
    ],
    patterns: [/^(lives?|resid|relocat|moved)/],
  },
  {
    slot: 'origin',
    domain: 'person',
    singleValued: true,
    synonyms: ['from', 'origin', 'hometown', 'grew_up_in', 'raised_in', 'originally_from'],
    patterns: [/^(grew_up|raised)/],
  },
  {
    slot: 'contained_in',
    domain: 'person',
    singleValued: true,
    synonyms: ['located_in', 'part_of', 'contained_in', 'within', 'belongs_to'],
    patterns: [/^located_/],
  },
  {
    slot: 'nationality',
    domain: 'person',
    singleValued: true,
    synonyms: ['nationality', 'citizen_of', 'citizenship', 'ethnicity'],
    patterns: [/^citizen/],
  },
  {
    slot: 'occupation',
    domain: 'person',
    singleValued: true,
    synonyms: ['works_as', 'occupation', 'job', 'profession', 'career', 'job_title', 'works_in'],
    patterns: [/^(works_as|profession|occupation)/],
  },
  {
    slot: 'employer',
    domain: 'person',
    singleValued: true,
    synonyms: ['works_at', 'works_for', 'employer', 'employed_by', 'workplace', 'company', 'current_employer'],
    patterns: [/^(works_(at|for)|employ)/],
  },
  {
    slot: 'education',
    domain: 'person',
    singleValued: false,
    synonyms: [
      'studied_at',
      'studies_at',
      'education',
      'graduated_from',
      'enrolled_at',
      'degree',
      'major',
      'alma_mater',
    ],
    patterns: [/^(stud|graduat|enroll)/],
  },
  {
    slot: 'affiliation',
    domain: 'person',
    singleValued: false,
    synonyms: ['accepted_by', 'affiliation', 'member_of', 'joined', 'affiliated_with', 'admitted_to'],
    patterns: [/^(member|affiliat|accepted)/],
  },
  {
    slot: 'spouse',
    domain: 'person',
    singleValued: true,
    synonyms: ['married_to', 'partner_of', 'spouse', 'husband_of', 'wife_of', 'marital_status', 'engaged_to', 'dating'],
    patterns: [/^(marri|spous|engaged)/],
  },
  {
    slot: 'family_relation',
    domain: 'person',
    singleValued: false,
    synonyms: [
      'family_of',
      'parent_of',
      'child_of',
      'sibling_of',
      'mother_of',
      'father_of',
      'son_of',
      'daughter_of',
      'related_to',
    ],
    patterns: [/^(parent|child|sibling|mother|father|son|daughter|grand)/],
  },
  {
    slot: 'social_relation',
    domain: 'person',
    singleValued: false,
    synonyms: ['social_of', 'friend_of', 'colleague_of', 'roommate_of', 'knows', 'mentor_of'],
    patterns: [/^(friend|colleague|roommate|mentor|neighbou?r)/],
  },
  {
    slot: 'language',
    domain: 'person',
    singleValued: false,
    synonyms: ['speaks_language', 'speaks', 'language', 'fluent_in', 'native_language'],
    patterns: [/^(speaks|fluent|language)/],
  },
  {
    slot: 'preference',
    domain: 'person',
    singleValued: false,
    synonyms: [
      'likes',
      'dislikes',
      'preference',
      'prefers',
      'favorite',
      'loves',
      'hates',
      'enjoys',
      'fan_of',
      'allergic_to',
    ],
    patterns: [/^(like|dislike|prefer|favou?rite|love|hate|enjoy)/],
  },
  {
    slot: 'ownership',
    domain: 'person',
    singleValued: false,
    synonyms: [
      'owns',
      'has',
      'got',
      'bought',
      'sold',
      'adopted',
      'drives',
      'owner_of',
      'purchased',
      'acquired',
      'received',
    ],
    patterns: [/^(own|bought|purchas|acquir|sold|sells|adopt|drives?)/],
  },
  {
    slot: 'travel',
    domain: 'person',
    singleValued: false,
    synonyms: ['visited', 'visits', 'travelled_to', 'traveled_to', 'trip_to', 'went_to', 'flew_to'],
    patterns: [/^(visit|travel|trip|flew)/],
  },
  {
    slot: 'milestone',
    domain: 'person',
    singleValued: false,
    synonyms: ['started', 'finished', 'completed', 'launched', 'milestone', 'began', 'ended', 'achieved'],
    patterns: [/^(start|finish|complet|launch|began|achiev)/],
  },
  {
    slot: 'event_attendance',
    domain: 'person',
    singleValued: false,
    synonyms: ['attended', 'attends', 'went_to_event', 'participated_in'],
    patterns: [/^(attend|participat)/],
  },
  {
    slot: 'encounter',
    domain: 'person',
    singleValued: false,
    synonyms: ['met', 'meets', 'met_with', 'introduced_to'],
    patterns: [/^(met|meeting_with|introduced)/],
  },
  {
    slot: 'communication',
    domain: 'person',
    singleValued: false,
    synonyms: ['communicated_with', 'emailed', 'messaged', 'contacted', 'spoke_with'],
    patterns: [/^(communicat|email|messag|contact|phoned)/],
  },
  {
    slot: 'activity',
    domain: 'person',
    singleValued: false,
    synonyms: ['plays', 'played', 'activity', 'hobby', 'practices'],
    patterns: [/^(plays?|hobby|practic)/],
  },
  {
    slot: 'health',
    domain: 'person',
    singleValued: false,
    synonyms: ['health', 'diagnosed_with', 'condition', 'illness', 'recovering_from', 'treated_for'],
    patterns: [/^(diagnos|health|illness|symptom|treated)/],
  },
  {
    slot: 'goal',
    domain: 'person',
    singleValued: false,
    synonyms: ['goal', 'wants_to', 'plans_to', 'intends_to', 'aspires_to', 'aims_to'],
    patterns: [/^(wants|plans|intends|aspir|aims|hoping)/],
  },
  {
    slot: 'belief',
    domain: 'person',
    singleValued: false,
    synonyms: ['belief', 'believes', 'thinks', 'opinion', 'feels'],
    patterns: [/^(believ|thinks|opinion|feels)/],
  },
  {
    slot: 'identity_trait',
    domain: 'person',
    singleValued: false,
    synonyms: ['is_a', 'identity', 'identifies_as', 'trait', 'pronouns', 'gender'],
    patterns: [/^(is_a|identif)/],
  },

  // ------------------------------------------------------------------- ops
  {
    slot: 'deployed_commit',
    domain: 'ops',
    singleValued: true,
    synonyms: [
      'deployed_commit',
      'deployed_sha',
      'deploy_sha',
      'commit_deployed',
      'deployed_to',
      'deployed_at',
      'deployed',
      'pinned_commit',
      'pinned_at',
      'pinned',
      'running_commit',
      'current_commit',
      'head_commit',
      'commit',
      'sha',
      'revision',
      'checked_out_at',
    ],
    patterns: [/(commit|sha|revision)/, /^deploy/],
  },
  {
    slot: 'version_pin',
    domain: 'ops',
    singleValued: true,
    synonyms: ['version', 'version_pin', 'pinned_version', 'image_tag', 'tag', 'release', 'semver', 'runs_version'],
    patterns: [/version/, /^release/],
  },
  {
    slot: 'capability_surface',
    domain: 'ops',
    singleValued: false,
    synonyms: [
      'capability_surface',
      'deployment_surface',
      'surface',
      'capability',
      'capabilities',
      'feature_surface',
      'endpoints',
      'exposes',
    ],
    patterns: [/surface/, /^capab/, /^expose/],
  },
  {
    slot: 'service_state',
    domain: 'ops',
    singleValued: true,
    synonyms: [
      'service_state',
      'container_state',
      'container_status',
      'service_status',
      'running',
      'is_running',
      'brought_up',
      'stood_up',
      'up',
      'down',
      'stopped',
      'restarted',
      'health_state',
    ],
    patterns: [/(container|service|daemon|process)_?(state|status|up|down)/, /^(is_)?(running|stopped|restarted)$/],
  },
  {
    slot: 'store_role',
    domain: 'ops',
    singleValued: true,
    synonyms: [
      'store_role',
      'primary_store',
      'is_primary',
      'source_of_truth',
      'primary',
      'backup',
      'backup_of',
      'serves_as',
      'acts_as',
      'canonical_store',
    ],
    patterns: [/^(primary|backup|source_of_truth)/, /_store$/],
  },
  {
    slot: 'host_role',
    domain: 'ops',
    singleValued: true,
    synonyms: ['host_role', 'host', 'hosted_on', 'runs_on', 'host_of', 'deployed_on'],
    patterns: [/^host/, /_on_host$/],
  },
  {
    slot: 'config_state',
    domain: 'ops',
    singleValued: true,
    synonyms: ['config_state', 'config', 'configured', 'configuration', 'setting', 'config_fixed', 'env_var'],
    patterns: [/^config/, /^setting/],
  },
  {
    slot: 'flag_state',
    domain: 'ops',
    singleValued: true,
    synonyms: ['flag_state', 'flag', 'feature_flag', 'enabled', 'disabled', 'gated', 'flag_enabled', 'toggled'],
    patterns: [/^(flag|feature_flag)/, /^(enabled|disabled|gated)$/],
  },
  {
    slot: 'schema_state',
    domain: 'ops',
    singleValued: true,
    synonyms: ['schema_state', 'schema', 'schema_version', 'migration', 'migration_state', 'table_state', 'migrated'],
    patterns: [/^schema/, /^migrat/],
  },
  {
    slot: 'open_issue',
    domain: 'ops',
    singleValued: false,
    synonyms: [
      'open_issue',
      'issue',
      'bug',
      'defect',
      'known_issue',
      'blocker',
      'regression',
      'finding',
      'open_problem',
      'unresolved',
    ],
    patterns: [/^(issue|bug|defect|blocker|regression)/, /_issue$/],
  },
  {
    slot: 'measurement',
    domain: 'ops',
    singleValued: false,
    synonyms: [
      'measurement',
      'measured',
      'metric',
      'benchmark',
      'score',
      'latency',
      'throughput',
      'rate',
      'p95',
      'recall',
      'precision',
    ],
    patterns: [/^(metric|measur|benchmark|latency|throughput)/, /^p\d{2}$/],
  },
];

export const SLOT_VOCABULARY: readonly string[] = [...SLOT_DEFS.map((d) => d.slot), OTHER_SLOT];

export interface CanonicalSlot {
  slot: string;
  confidence: number;
}

const OTHER: CanonicalSlot = Object.freeze({ slot: OTHER_SLOT, confidence: CONFIDENCE_NONE });

/**
 * Exact surface form to slot. Built once at module load. A surface form mapping
 * to two slots would make the vocabulary a relation rather than a function, and
 * would make tier 1 depend on array order, so it throws here rather than picking
 * a winner silently.
 */
const SYNONYM_TO_SLOT: ReadonlyMap<string, string> = (() => {
  const m = new Map<string, string>();
  const seenSlots = new Set<string>();
  for (const def of SLOT_DEFS) {
    if (seenSlots.has(def.slot)) {
      throw new Error(`slot-vocabulary: duplicate slot '${def.slot}'`);
    }
    seenSlots.add(def.slot);
    for (const raw of [def.slot, ...def.synonyms]) {
      const key = normPredicate(raw);
      if (key.length === 0) continue;
      const existing = m.get(key);
      if (existing !== undefined && existing !== def.slot) {
        throw new Error(`slot-vocabulary: synonym '${key}' maps to both '${existing}' and '${def.slot}'`);
      }
      m.set(key, def.slot);
    }
  }
  for (const ambiguous of AMBIGUOUS_PREDICATES) {
    const key = normPredicate(ambiguous);
    const hit = m.get(key);
    if (hit !== undefined) {
      throw new Error(`slot-vocabulary: '${key}' is listed in AMBIGUOUS_PREDICATES but maps to slot '${hit}'`);
    }
  }
  return m;
})();

/** Every token any surface form of a slot uses. Tier 4 input only. */
const SLOT_TOKENS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const m = new Map<string, Set<string>>();
  for (const def of SLOT_DEFS) {
    const tokens = new Set<string>();
    for (const raw of [def.slot, ...def.synonyms]) {
      for (const t of normPredicate(raw).split('_')) {
        if (t.length > 0 && !TIER4_STOPWORDS.has(t)) tokens.add(t);
      }
    }
    m.set(def.slot, tokens);
  }
  return m;
})();

/**
 * Tier 2. Strip one layer of inflection and one trailing preposition, then
 * re-probe the exact map. Returns the empty string when nothing was strippable,
 * so the caller can skip a redundant lookup.
 */
function morphologicalVariants(key: string): string[] {
  const out: string[] = [];
  const prepositionless = key.replace(/_(at|in|to|of|by|for|with|on)$/, '');
  if (prepositionless !== key && prepositionless.length > 0) out.push(prepositionless);
  for (const base of [key, ...out].slice()) {
    const stemmed = base.replace(/(ing|ed|es|s)$/, '');
    if (stemmed !== base && stemmed.length >= 3) out.push(stemmed);
  }
  return out;
}

/**
 * Map a free text predicate onto the closest vocabulary entry, or the residual.
 *
 * Never throws, never does I/O, and is deterministic: the same input returns an
 * equal result on every call and in every process.
 */
export function canonicalPredicate(raw: string | null | undefined): CanonicalSlot {
  const key = normPredicate(raw);
  if (key.length === 0) return OTHER;

  // Tier 1: exact.
  const exact = SYNONYM_TO_SLOT.get(key);
  if (exact !== undefined) return { slot: exact, confidence: CONFIDENCE_EXACT };

  // Tier 2: morphological retry.
  for (const variant of morphologicalVariants(key)) {
    const hit = SYNONYM_TO_SLOT.get(variant);
    if (hit !== undefined) return { slot: hit, confidence: CONFIDENCE_MORPHOLOGICAL };
  }

  // Tier 3: ordered pattern walk, first match wins.
  for (const def of SLOT_DEFS) {
    for (const pattern of def.patterns) {
      if (pattern.test(key)) return { slot: def.slot, confidence: CONFIDENCE_PATTERN };
    }
  }

  // Tier 4: every content token of the input is a token this slot knows, and
  // exactly one slot satisfies that. Ambiguity resolves to the residual and
  // never to an arbitrary winner: that is the direct defense of acceptance
  // criterion 3, which forbids grouping facts that coexist.
  const inputTokens = key.split('_').filter((t) => t.length > 0 && !TIER4_STOPWORDS.has(t));
  if (inputTokens.length > 0) {
    let winner: string | null = null;
    for (const [slot, tokens] of SLOT_TOKENS) {
      if (!inputTokens.every((t) => tokens.has(t))) continue;
      if (winner !== null) return OTHER;
      winner = slot;
    }
    if (winner !== null) return { slot: winner, confidence: CONFIDENCE_TOKEN_SUBSET };
  }

  return OTHER;
}

/**
 * Compose the grouping key, or refuse.
 *
 * Returns null unless the entity resolved, the slot is a real slot, and the
 * classification cleared the confidence gate. Null means exactly "not
 * comparable".
 *
 * Why the residual never composes a key, which is the single most important
 * decision in this packet:
 *
 *   - `other` is a residual class, not a slot. Two facts landing in it are not
 *     known to fill the same slot, only known to be unclassified. Writing
 *     `dogfood::other` would assert sameness across one entity's entire
 *     unclassified tail. On a store where the largest entities carry hundreds of
 *     memories that is not a marginal risk, it is a guaranteed over-merge, and
 *     the packet's own ruling is that over-merging is the one failure mode that
 *     makes the product worse than silence.
 *   - NULL is semantically exact and is already the status of the 2,482 singleton
 *     subjects, so a null key is a strict non-regression by construction.
 *   - SQL then does the right thing for free. `WHERE slot_key = ?` never matches
 *     NULL, and `GROUP BY slot_key HAVING COUNT(*) >= 2` cannot manufacture a
 *     group out of unknowns, so a future consumer needs no extra guard.
 *   - Flag-off and unclassifiable produce the same on disk state, which is what
 *     makes the ablation genuinely byte identical.
 *
 * The cost is honest and must be reported rather than defended: key coverage
 * becomes a first class acceptance number.
 */
export function buildSlotKey(entityKey: string, slot: CanonicalSlot): string | null {
  if (entityKey.length === 0) return null;
  if (entityKey === UNRESOLVED_ENTITY) return null;
  if (slot.slot === OTHER_SLOT) return null;
  if (slot.confidence < SLOT_KEY_MIN_CONFIDENCE) return null;
  return `${entityKey}::${slot.slot}`;
}

/**
 * Packet E. Which rung of `coerceToVocabulary` produced a slot.
 *
 * Counted separately in the backfill summary because the three carry different
 * information about a run:
 *
 *   exact     the model obeyed the closed list. What the prompt is for.
 *   rescued   the model named a real slot in the wrong words, and the deployed
 *             synonym table caught it. A large count here says the prompt should
 *             have been clearer, not that the vocabulary is wrong.
 *   residual  the model invented something. A large count here says the corpus
 *             wants slots the vocabulary does not have, which is a vocabulary
 *             question, not a prompt question.
 *
 * Collapsing these into a single "coerced" number loses exactly the distinction
 * needed to pick which of those three to fix.
 */
/** Membership probe for `coerceToVocabulary`. Built once, from the deployed list. */
const VOCABULARY_SET: ReadonlySet<string> = new Set(SLOT_VOCABULARY);

export type CoercionTier = 'exact' | 'rescued' | 'residual';

export interface CoercedSlot extends CanonicalSlot {
  tier: CoercionTier;
  /** The string the model actually emitted, when it was not in the closed list. */
  raw: string;
}

/**
 * Packet E: validate a free-text slot from an LLM against the closed vocabulary.
 *
 * The measured need: both models under test emitted slots that are not in
 * SLOT_VOCABULARY. `owner`, `service`, `host`, `deployment_commit`. A closed
 * vocabulary that is not enforced is not closed, and an invented slot is an
 * over-merge waiting to happen, because two unrelated facts that both invent the
 * same word would land in one group.
 *
 * Three rungs, first hit wins:
 *
 *   1. Exact membership in SLOT_VOCABULARY after normPredicate. The model chose
 *      from the list it was given.
 *   2. `canonicalPredicate`, the deployed four-tier classifier. `service` reaches
 *      `service_state` through the same synonym table the grammar path uses, so
 *      a near miss is not thrown away and, decisively, is not rescued by a
 *      SECOND table that could drift from the first. Disable with
 *      `rescue: false` to ablate.
 *   3. The residual, which `buildSlotKey` refuses. This is the mechanical
 *      guarantee behind acceptance criterion 1: an off-vocabulary slot cannot
 *      reach the column, so the criterion is true by construction and the number
 *      worth reading is the tier histogram rather than the criterion itself.
 *
 * Never throws. `AMBIGUOUS_PREDICATES` land on the residual through both rungs,
 * since they are absent from SLOT_VOCABULARY and excluded from every synonym
 * list on purpose.
 *
 * Confidence is CONFIDENCE_LLM_CLOSED_LIST on rung 1: below EXACT because a
 * model choosing from a list is weaker evidence than a surface form matching a
 * curated synonym, and above SLOT_KEY_MIN_CONFIDENCE so the keys compose at all.
 * Raising SLOT_KEY_MIN_CONFIDENCE past 0.8 ablates every LLM-sourced key in one
 * edit without touching the vocabulary.
 */
export function coerceToVocabulary(raw: string | null | undefined, opts?: { rescue?: boolean }): CoercedSlot {
  const normalized = normPredicate(raw);
  const emitted = typeof raw === 'string' ? raw : '';

  if (normalized.length > 0 && normalized !== OTHER_SLOT && VOCABULARY_SET.has(normalized)) {
    return { slot: normalized, confidence: CONFIDENCE_LLM_CLOSED_LIST, tier: 'exact', raw: emitted };
  }

  if (opts?.rescue !== false) {
    const rescued = canonicalPredicate(raw);
    if (rescued.slot !== OTHER_SLOT) {
      return { slot: rescued.slot, confidence: rescued.confidence, tier: 'rescued', raw: emitted };
    }
  }

  return { slot: OTHER_SLOT, confidence: CONFIDENCE_NONE, tier: 'residual', raw: emitted };
}
