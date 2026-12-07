/**
 * Packet D: backfill `assertion_triples.slot_key`.
 *
 * Core logic lives here rather than in the CLI so tests exercise the same code
 * path that production runs, the doctrine stated in
 * scripts/migrate-assertion-triples.ts.
 *
 * Unlike src/plan/backfill.ts, which materializes every row with a single
 * `.all()`, this one is genuinely resumable and batch bounded, which the packet
 * asks for. It pages on the implicit `rowid` (assertion_triples is not
 * WITHOUT ROWID and has no INTEGER PRIMARY KEY, so rowid exists and is stable).
 *
 * Idempotent: `slot_key IS NULL` is the cursor predicate, so a second run finds
 * nothing to do and reports `alreadyPresent` rather than writing duplicates.
 *
 * Never writes when SLOT_KEY_ENABLED is off, even with `apply: true`. That is
 * reported as `flagOff` rather than silently doing nothing, because a silent
 * no-op reads exactly like a completed run.
 *
 * ---------------------------------------------------------------------------
 * Packet E. Two additions, both backfill only.
 *
 * `slotSource: 'llm'` classifies each claim into the closed vocabulary instead
 * of reading `decomposeClaim`'s predicate, which was null on 4,735 of 4,772
 * rows. The calls happen HERE, one batch per page, because only this file holds
 * a page: batching and concurrency need one, and putting network I/O inside
 * src/plan/slot-key.ts would drag the provider chain onto the hot write path.
 * One page per batch also means a crash loses at most one page of spend and the
 * rowid cursor keeps resumability exactly as it was.
 *
 * The entity-half options (`headMatch`, `recordAlias`, `mintMinSupport`) are
 * passed through to resolveEntity, which defaults every one of them off. The
 * write path passes none of them, so it behaves as it did in Packet D.
 *
 * `entityReuse` exists because acceptance criterion 3, the number the packet
 * says decides it, cannot be derived from any per-memory counter: reuse is a
 * property of the whole run.
 */

import type { IMemoryRepository } from '../repository/interface.js';
import type { AssertionTriple } from './types.js';
import { annotateSlotKeys, type SlotOverride } from './slot-key.js';
import { MIN_INDEX_SUPPORT } from './entity-resolve.js';
import { OTHER_SLOT, SLOT_VOCABULARY } from './slot-vocabulary.js';
import { classifyClaimSlots, type SlotSourceReason, type SlotSourceResult } from './slot-source-llm.js';
import {
  buildRegistryFromCensus,
  recordCensus,
  type RegistryBuildStats,
  type ResolveReason,
  type SurfaceCensus,
} from './entity-resolve.js';

export type SlotSourceName = 'grammar' | 'llm';

export interface SlotKeyBackfillOptions {
  /** Actually write. False is a dry run that still reports accurate counts. */
  apply: boolean;
  /** Recompute keys for rows that already have one. */
  forceRewrite: boolean;
  /** Rows per page. */
  batchSize?: number;
  /** Per-batch progress callback. */
  onProgress?: (scanned: number, keyed: number) => void;
  /**
   * Packet E. Where the slot half comes from. Default 'grammar', which is
   * byte-identical to Packet D and to the live write path.
   */
  slotSource?: SlotSourceName;
  /** Pin one model for the llm source. Omitted means chainForCell('extraction'). */
  slotModel?: string;
  /** Concurrent LLM calls within a page. Default 4. */
  llmConcurrency?: number;
  /**
   * Hard ceiling on LLM calls for the whole run. Memories past it are marked
   * 'budget' and get no key, rather than quietly falling back to the grammar.
   * 4,700 memories is 4,700 calls, so a first run should be bounded.
   */
  maxLlmCalls?: number;
  /** Cap on memories processed. Undefined means the whole store. */
  limitMemories?: number;
  /** Packet E (c). Enable the head-match stage in resolveEntity. Default false. */
  headMatch?: boolean;
  /** Packet E (b). Record an alias on a successful match. Default false. */
  recordAlias?: boolean;
  /** Packet E. entity_index rows required before minting. Default MIN_INDEX_SUPPORT. */
  mintMinSupport?: number;
  /**
   * Packet G. Also resolve every remaining candidate the classifier offered and
   * write each distinct resolvable key to `assertion_slot_keys` with its rank.
   *
   * Default FALSE. Meaningless under 'grammar', which names no candidates, so it
   * is a no-op there rather than a silent half-feature.
   *
   * NOTE on an already-keyed store: without `forceRewrite` the page predicate is
   * `slot_key IS NULL`, so a memory that already carries a key is never selected
   * and its multi-keys are never written. `alreadyPresent` is reported so that
   * shows up as a warning rather than as an empty table.
   */
  multiKey?: boolean;
  /** Injected classifier, for tests. Defaults to the real LLM batch classifier. */
  classify?: (batch: readonly { memoryId: string; claim: string }[]) => Promise<Map<string, SlotSourceResult>>;
}

export interface SlotKeyBackfillStats {
  /** Candidate rows, given forceRewrite. */
  total: number;
  scanned: number;
  /** Rows skipped because they already carry a key (forceRewrite off). */
  alreadyPresent: number;
  /** Rows that came out with a non-null key. */
  keyed: number;
  /**
   * Rows whose stored value actually CHANGED. Zero on a dry run, and zero on a
   * second run over an unchanged vocabulary.
   *
   * It counts changes rather than UPDATE statements on purpose. A row that
   * classifies to NULL is indistinguishable from a row that was never processed
   * (that is the unavoidable cost of NULL meaning "not comparable"), so every
   * run necessarily re-derives those rows. Counting statements would make an
   * idempotent second run look like a full rewrite.
   */
  written: number;
  unresolvedEntity: number;
  otherSlot: number;
  titleRejected: number;
  wouldMint: number;
  minted: number;
  /** Distinct non-null keys in the whole table after the run. */
  distinctKeys: number;
  /** Keys shared by 2 or more rows. This is the number that says whether the key would do anything. */
  groupsOfTwoOrMore: number;
  /** True when SLOT_KEY_ENABLED was off, which forces a dry run. */
  flagOff: boolean;

  // --- Packet E ---------------------------------------------------------
  /** Which slot source produced these numbers. Never compare across sources. */
  slotSource: SlotSourceName;
  /** Memories processed. The denominator for every LLM figure below. */
  memories: number;
  /** Memories sent to the classifier. Zero under 'grammar'. */
  llmAttempted: number;
  /** Memories that produced a usable pair. */
  llmOk: number;
  /** Memories the classifier could not answer for, by reason. Never zero silently. */
  llmFailures: Partial<Record<SlotSourceReason, number>>;
  /**
   * Slot strings emitted that were not in the closed list, before coercion.
   * Acceptance criterion 1 is that ZERO reach the column, which coercion makes
   * true by construction; this counts how often coercion had to fire, which is
   * the figure that carries information.
   */
  offVocabulary: number;
  /** Memories where the model wanted more than one pair. The recall given up. */
  multiCandidateMemories: number;
  /** Total candidates offered across all memories. Divided by llmOk gives the mean. */
  candidatesTotal: number;
  /** Triples whose entity resolved by collapsing onto an existing head entity. */
  headMatched: number;
  /**
   * Acceptance criterion 3, the number the packet says decides it.
   *
   * The denominator is every entity that RESOLVED, not every entity that went on
   * to produce a key. Filtering by the slot half would let a vocabulary failure
   * depress a number that is purely about the entity half, and the packet's
   * failure reading depends on telling those apart.
   */
  entityReuse: {
    distinct: number;
    /** Entities appearing in two or more memories. */
    reused: number;
    /** reused / distinct, as a percentage. Baseline is 7 of 69, roughly 10 pct. */
    pct: number;
    /** Top entities by memory count. A runaway here is the over-merge signal. */
    top: { key: string; memories: number }[];
  };

  // --- Packet G ---------------------------------------------------------
  /**
   * The value `resolveEntity` actually received for rank 0, as opposed to the one
   * the CLI header used to print. Three different effective values exist (the
   * single-pass default, the two-pass census collapse default, and Pass 2's pin),
   * and the header printed a fourth thing.
   */
  mintMinSupportEffective: number;
  multiKey: {
    /** Whether this run resolved extras. Every figure below is meaningless when false. */
    enabled: boolean;
    /** Memories considered under multi-key, INCLUDING those that produced no key. */
    memoriesConsidered: number;
    /** Of those, memories that produced at least one key. */
    memoriesWithKeys: number;
    /** Distinct keys summed over memoriesConsidered. */
    keysTotal: number;
    /** Criterion 7, over every memory considered. The probe's reference figure is 1.27. */
    meanKeysPerMemory: number;
    /**
     * Criterion 7 again, over KEYED memories only. Both denominators are printed
     * because the probe reports 1.27 alongside "79 of 96 memories keyed" and does
     * not say which of the two it divided by.
     */
    meanKeysPerKeyedMemory: number;
    /** Rows inserted into assertion_slot_keys. Zero on a dry run, by design. */
    rowsWritten: number;
    /** Extra candidates that composed a key. */
    extraKeyed: number;
    /** Mint tripwire, expected 0 on every path. See annotateSlotKeys. */
    extraMinted: number;
    /** Extra candidates that resolved by collapsing onto an existing head entity. */
    extraHeadMatched: number;
    /**
     * Acceptance criterion 1, MEASURED rather than asserted. Coercion makes it
     * true by construction, which is exactly why it is worth one query: an
     * unfalsifiable criterion is not a criterion.
     */
    offVocabularyInTable: number;
  };
  /**
   * Acceptance criterion 6. Distinct MEMORIES per key over the union of the column
   * and the table, which is the population a conflict check would actually compare.
   *
   * Not "rows": `assertion_triples` holds one row per TRIPLE and
   * `assertion_slot_keys` one row per (memory, key), so a row count means two
   * different things in the two tables. `topKeysByTripleRow` below keeps the
   * figure the packet quotes (`preston::name`, 204) directly comparable.
   */
  keyBlastRadius: {
    top: { key: string; memories: number }[];
    /** Bucketed distribution of those group sizes. */
    groupSizes: { bucket: string; keys: number }[];
    /** STOP AND REPORT above 250. */
    largest: number;
  };
  /** Triple rows per key, column only. Unchanged by this packet; the packet's 204. */
  topKeysByTripleRow: { key: string; rows: number }[];
}

interface CandidateRow {
  rid: number;
  assertion_id: string;
  subject: string;
  predicate: string | null;
  user_id: string | null;
  slot_key: string | null;
  /** Packet E. Read only under slotSource 'llm'; unused under 'grammar'. */
  claim: string | null;
}

interface RawDbHandle {
  prepare(sql: string): {
    all(...args: unknown[]): unknown[];
    get(...args: unknown[]): unknown;
    run(...args: unknown[]): { changes: number };
  };
  transaction<T extends (...args: never[]) => unknown>(fn: T): T;
}

function dbFor(repo: IMemoryRepository): RawDbHandle | null {
  const seam = repo as unknown as { getDatabase?(): RawDbHandle; getDb?(): RawDbHandle };
  return seam.getDatabase?.() ?? seam.getDb?.() ?? null;
}

export async function backfillSlotKeys(
  repo: IMemoryRepository,
  opts: SlotKeyBackfillOptions,
): Promise<SlotKeyBackfillStats> {
  const batchSize = opts.batchSize ?? 500;
  const db = dbFor(repo);
  if (db === null) {
    throw new Error('backfillSlotKeys requires a repository that exposes getDatabase() (Sqlite impl).');
  }

  const flagOff = process.env.SLOT_KEY_ENABLED !== 'true';
  const willWrite = opts.apply && !flagOff;
  const slotSource: SlotSourceName = opts.slotSource ?? 'grammar';
  // One condition to read. 'grammar' names no candidates, so multi-key under it is
  // a no-op rather than a half-feature that writes an empty table.
  const multiKey = opts.multiKey === true && slotSource === 'llm';
  const classify =
    opts.classify ??
    ((batch: readonly { memoryId: string; claim: string }[]) =>
      classifyClaimSlots(batch, {
        ...(opts.slotModel === undefined ? {} : { chain: [opts.slotModel] }),
        ...(opts.llmConcurrency === undefined ? {} : { concurrency: opts.llmConcurrency }),
      }));

  const stats: SlotKeyBackfillStats = {
    total: 0,
    scanned: 0,
    alreadyPresent: 0,
    keyed: 0,
    written: 0,
    unresolvedEntity: 0,
    otherSlot: 0,
    titleRejected: 0,
    wouldMint: 0,
    minted: 0,
    distinctKeys: 0,
    groupsOfTwoOrMore: 0,
    flagOff,
    slotSource,
    memories: 0,
    llmAttempted: 0,
    llmOk: 0,
    llmFailures: {},
    offVocabulary: 0,
    multiCandidateMemories: 0,
    candidatesTotal: 0,
    headMatched: 0,
    entityReuse: { distinct: 0, reused: 0, pct: 0, top: [] },
    mintMinSupportEffective: opts.mintMinSupport ?? MIN_INDEX_SUPPORT,
    multiKey: {
      enabled: multiKey,
      memoriesConsidered: 0,
      memoriesWithKeys: 0,
      keysTotal: 0,
      meanKeysPerMemory: 0,
      meanKeysPerKeyedMemory: 0,
      rowsWritten: 0,
      extraKeyed: 0,
      extraMinted: 0,
      extraHeadMatched: 0,
      offVocabularyInTable: 0,
    },
    keyBlastRadius: { top: [], groupSizes: [], largest: 0 },
    topKeysByTripleRow: [],
  };

  // Criterion 3's accumulator. entityKey -> the memories it appeared in.
  const entityMemories = new Map<string, Set<string>>();
  /**
   * Packet G, criterion 7's accumulator. Keyed by assertion and ASSIGNED rather
   * than incremented: a memory whose rows straddle a page boundary is visited
   * twice, and under the sourced path both visits compute the same key set, so
   * assignment is idempotent where `+=` would double count. (`stats.memories`
   * already has that flaw; this deliberately does not inherit it.)
   */
  const keysByMemory = new Map<string, number>();
  let llmCallsSpent = 0;

  const force = opts.forceRewrite ? 1 : 0;

  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM assertion_triples t
         JOIN memories m ON m.id = t.assertion_id
        WHERE (? = 1 OR t.slot_key IS NULL) AND m.deleted_at IS NULL`,
    )
    .get(force) as { n?: number } | undefined;
  stats.total = totalRow?.n ?? 0;

  const alreadyRow = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM assertion_triples t
         JOIN memories m ON m.id = t.assertion_id
        WHERE t.slot_key IS NOT NULL AND m.deleted_at IS NULL`,
    )
    .get() as { n?: number } | undefined;
  stats.alreadyPresent = opts.forceRewrite ? 0 : (alreadyRow?.n ?? 0);

  const selectPage = db.prepare(
    `SELECT t.rowid AS rid, t.assertion_id, t.subject, t.predicate, t.slot_key,
            m.user_id AS user_id, m.claim AS claim
       FROM assertion_triples t
       JOIN memories m ON m.id = t.assertion_id
      WHERE t.rowid > ?
        AND (? = 1 OR t.slot_key IS NULL)
        AND m.deleted_at IS NULL
      ORDER BY t.rowid
      LIMIT ?`,
  );
  const updateOne = db.prepare(`UPDATE assertion_triples SET slot_key = ? WHERE rowid = ?`);

  /*
   * Packet G. Prepared ONLY under multi-key, and that is not tidiness: prepare()
   * throws on a missing table, so preparing unconditionally would make a
   * --multi-key OFF run fail on a store whose migrations have not been applied.
   * With the flag off, not one statement against the new table exists.
   *
   * Delete-then-insert rather than upsert alone. If a later run produces FEWER
   * keys for a memory (a vocabulary change, --no-head-match), an upsert would
   * leave the surplus behind and the table would become the union of every
   * configuration ever run, which is a table that can never be compared with its
   * own control. Delete-first makes it a pure function of the last run over the
   * memories that run touched.
   */
  const deleteKeys = multiKey ? db.prepare(`DELETE FROM assertion_slot_keys WHERE assertion_id = ?`) : null;
  const insertKey = multiKey
    ? db.prepare(
        `INSERT INTO assertion_slot_keys (assertion_id, slot_key, rank, user_id, created_at)
           VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(assertion_id, slot_key) DO UPDATE SET rank = excluded.rank`,
      )
    : null;

  let cursor = 0;
  for (;;) {
    const page = selectPage.all(cursor, force, batchSize) as CandidateRow[];
    if (page.length === 0) break;

    // Group by memory: annotateSlotKeys memoizes entity lookups per call, and
    // the memory is the natural unit because memorySubject (the title rejection
    // input) and user_id are per memory.
    const byMemory = new Map<string, CandidateRow[]>();
    for (const row of page) {
      const bucket = byMemory.get(row.assertion_id);
      if (bucket === undefined) byMemory.set(row.assertion_id, [row]);
      else bucket.push(row);
    }

    const pending: { rid: number; slot_key: string | null }[] = [];
    const pendingKeys: { assertionId: string; userId: string; keys: { key: string; rank: number }[] }[] = [];

    // Packet E. One batch per page, before annotating any of it. Batching here
    // rather than per memory is what turns 500 sequential calls into 500/N.
    let classified: Map<string, SlotSourceResult> | null = null;
    if (slotSource === 'llm') {
      const budgetLeft = opts.maxLlmCalls === undefined ? Infinity : opts.maxLlmCalls - llmCallsSpent;
      const batch: { memoryId: string; claim: string }[] = [];
      for (const [assertionId, rows] of byMemory) {
        const claim = rows[0]?.claim ?? '';
        // An empty claim cannot be classified, so it is not worth a call. It is
        // still counted below, as 'no_claim' rather than as a success.
        if (claim.length === 0) continue;
        if (batch.length >= budgetLeft) break;
        batch.push({ memoryId: assertionId, claim });
      }
      classified = await classify(batch);
      llmCallsSpent += batch.length;
      stats.llmAttempted += batch.length;
    }

    for (const [assertionId, rows] of byMemory) {
      const first = rows[0];
      if (first === undefined) continue;
      stats.memories += 1;
      const triples: AssertionTriple[] = rows.map((r) => ({
        assertion_id: assertionId,
        subject: r.subject,
        predicate: r.predicate,
        object: null,
        object_literal: null,
        valid_from: null,
        valid_to: null,
        confidence: null,
        conflict_set_id: null,
      }));

      /**
       * Three states, and the difference between the last two is load bearing.
       *
       *   undefined  no source ran. Grammar, byte for byte.
       *   an object  the source answered.
       *   null       the source RAN and produced nothing. No key.
       *
       * Falling back to the grammar on an LLM failure would salt a `--source
       * llm` run with grammar-sourced keys and make its coverage number
       * attributable to neither source.
       */
      let slotOverride: SlotOverride | null | undefined;
      /**
       * Packet G. Ranks 1..n. Built here, beside `slotOverride`, so both halves of
       * the ranked list come out of the same `SlotSourceResult` and are coerced by
       * the same call. `rawCandidates[0]` IS `pair`, so the slice starts at 1.
       */
      let extraOverrides: SlotOverride[] | undefined;
      if (slotSource === 'llm') {
        const res = classified?.get(assertionId);
        if (res === undefined) {
          // Not in the batch: either an empty claim or past the call budget.
          const reason: SlotSourceReason = (first.claim ?? '').length === 0 ? 'no_claim' : 'budget';
          stats.llmFailures[reason] = (stats.llmFailures[reason] ?? 0) + 1;
          slotOverride = null;
        } else {
          stats.offVocabulary += res.offVocabulary.length;
          if (res.pair === null) {
            stats.llmFailures[res.reason] = (stats.llmFailures[res.reason] ?? 0) + 1;
            slotOverride = null;
          } else {
            stats.llmOk += 1;
            stats.candidatesTotal += res.candidateCount;
            if (res.candidateCount > 1) stats.multiCandidateMemories += 1;
            slotOverride = { entity: res.pair.entity, slot: res.pair.slot };
            if (multiKey) {
              extraOverrides = res.rawCandidates.slice(1).map((c) => ({ entity: c.entity, slot: c.slot }));
            }
          }
        }
      }

      const annotation = await annotateSlotKeys(
        triples,
        { ...(first.user_id === null ? {} : { userId: first.user_id }) },
        repo,
        {
          apply: willWrite,
          ...(slotOverride === undefined ? {} : { slotOverride }),
          ...(opts.headMatch === undefined ? {} : { headMatch: opts.headMatch }),
          ...(opts.recordAlias === undefined ? {} : { recordAlias: opts.recordAlias }),
          ...(opts.mintMinSupport === undefined ? {} : { mintMinSupport: opts.mintMinSupport }),
          ...(extraOverrides === undefined ? {} : { extraOverrides }),
        },
      );

      stats.keyed += annotation.keyed;
      stats.unresolvedEntity += annotation.unresolvedEntity;
      stats.otherSlot += annotation.otherSlot;
      stats.titleRejected += annotation.titleRejected;
      stats.wouldMint += annotation.wouldMint;
      stats.minted += annotation.minted;
      stats.headMatched += annotation.headMatched;
      for (const key of annotation.entityKeys) {
        const bucket = entityMemories.get(key);
        if (bucket === undefined) entityMemories.set(key, new Set([assertionId]));
        else bucket.add(assertionId);
      }

      if (multiKey) {
        stats.multiKey.extraKeyed += annotation.extraKeyed;
        stats.multiKey.extraMinted += annotation.extraMinted;
        stats.multiKey.extraHeadMatched += annotation.extraHeadMatched;
        // Deduplicate within the assertion, LOWEST RANK WINS. The primary key
        // permits one row per (assertion, key), and first-occurrence is the only
        // choice that keeps rank monotone with the classifier's ordering.
        const ranked: { key: string; rank: number }[] = [];
        const seen = new Set<string>();
        annotation.slotKeys.forEach((k, rank) => {
          if (k === null || seen.has(k)) return;
          seen.add(k);
          ranked.push({ key: k, rank });
        });
        keysByMemory.set(assertionId, ranked.length);
        // Pushed even when empty: the DELETE still has to run, or a memory that
        // used to key and now does not would keep its stale rows forever.
        pendingKeys.push({ assertionId, userId: first.user_id ?? 'system', keys: ranked });
      }

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const triple = triples[i];
        if (row === undefined || triple === undefined) continue;
        const next = triple.slot_key ?? null;
        // Only a real change is worth an UPDATE, and only a real change counts.
        if (next === row.slot_key) continue;
        pending.push({ rid: row.rid, slot_key: next });
      }
    }

    if (willWrite && (pending.length > 0 || pendingKeys.length > 0)) {
      const now = new Date().toISOString();
      /*
       * Both writes in ONE transaction, so a page stays all-or-nothing and the
       * column can never disagree with the table about a memory.
       *
       * Page-straddle safety: a memory's rows can span two pages, so it is visited
       * twice with disjoint row slices. Under the sourced path the key set is a
       * function of the MEMORY (the override and its extras), not of which rows are
       * present, so both visits compute the same set and the second delete+insert is
       * a no-op in effect. That is what makes delete-first safe here and would not
       * make it safe in a row-derived scheme.
       */
      const writePage = db.transaction(
        (
          batch: { rid: number; slot_key: string | null }[],
          keyBatch: { assertionId: string; userId: string; keys: { key: string; rank: number }[] }[],
        ): void => {
          for (const p of batch) updateOne.run(p.slot_key, p.rid);
          for (const k of keyBatch) {
            deleteKeys?.run(k.assertionId);
            for (const r of k.keys) insertKey?.run(k.assertionId, r.key, r.rank, k.userId, now);
          }
        },
      );
      writePage(pending, pendingKeys);
      stats.written += pending.length;
      stats.multiKey.rowsWritten += pendingKeys.reduce((n, k) => n + k.keys.length, 0);
    }

    stats.scanned += page.length;
    const last = page[page.length - 1];
    if (last === undefined) break;
    cursor = last.rid;
    opts.onProgress?.(stats.scanned, stats.keyed);

    if (page.length < batchSize) break;
    // The cap is on MEMORIES, not rows, because a memory is what costs an LLM
    // call. Checked between pages so a page is never left half annotated.
    if (opts.limitMemories !== undefined && stats.memories >= opts.limitMemories) break;
  }

  // Acceptance criterion 3. Computed once at the end because reuse is a property
  // of the whole run: no per-memory counter can see whether an entity recurs.
  {
    const distinct = entityMemories.size;
    let reused = 0;
    for (const memories of entityMemories.values()) if (memories.size >= 2) reused += 1;
    stats.entityReuse = {
      distinct,
      reused,
      pct: distinct === 0 ? 0 : (100 * reused) / distinct,
      top: [...entityMemories.entries()]
        .map(([key, memories]) => ({ key, memories: memories.size }))
        .sort((a, b) => b.memories - a.memories || (a.key < b.key ? -1 : 1))
        .slice(0, 10),
    };
  }

  // Whole-table shape after the run. These are the numbers that say whether the
  // key would actually group anything, as opposed to merely existing.
  const shape = db
    .prepare(
      `SELECT COUNT(*) AS distinct_keys,
              SUM(CASE WHEN n >= 2 THEN 1 ELSE 0 END) AS groups_2plus
         FROM (SELECT slot_key, COUNT(*) AS n
                 FROM assertion_triples
                WHERE slot_key IS NOT NULL
                GROUP BY slot_key)`,
    )
    .get() as { distinct_keys?: number; groups_2plus?: number } | undefined;
  stats.distinctKeys = shape?.distinct_keys ?? 0;
  stats.groupsOfTwoOrMore = shape?.groups_2plus ?? 0;

  // --- Packet G ---------------------------------------------------------
  {
    // Criterion 7. Both denominators, because the probe's 1.27 sits beside "79 of
    // 96 memories keyed" and does not say which of the two it divided by.
    let keysTotal = 0;
    let withKeys = 0;
    for (const n of keysByMemory.values()) {
      keysTotal += n;
      if (n > 0) withKeys += 1;
    }
    stats.multiKey.memoriesConsidered = keysByMemory.size;
    stats.multiKey.memoriesWithKeys = withKeys;
    stats.multiKey.keysTotal = keysTotal;
    stats.multiKey.meanKeysPerMemory = keysByMemory.size === 0 ? 0 : keysTotal / keysByMemory.size;
    stats.multiKey.meanKeysPerKeyedMemory = withKeys === 0 ? 0 : keysTotal / withKeys;
  }

  // The sibling table may be absent on a raw store whose migrations have not run,
  // so every read of it is probed first rather than wrapped in a try/catch that
  // would also swallow a real error.
  const hasKeyTable =
    (db.prepare(`SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'assertion_slot_keys'`).get() as
      | { hit?: number }
      | undefined) !== undefined;

  if (hasKeyTable) {
    // Criterion 1, measured. `buildSlotKey` refuses the residual and coercion
    // closes the vocabulary, so this must be 0; the point is that it is now a
    // query rather than an assertion about the code.
    const keepable = SLOT_VOCABULARY.filter((v) => v !== OTHER_SLOT);
    const placeholders = keepable.map(() => '?').join(',');
    const offRow = db
      .prepare(
        `SELECT COUNT(*) AS n FROM assertion_slot_keys
          WHERE substr(slot_key, instr(slot_key, '::') + 2) NOT IN (${placeholders})`,
      )
      .get(...keepable) as { n?: number } | undefined;
    stats.multiKey.offVocabularyInTable = offRow?.n ?? 0;
  }

  {
    /*
     * Criterion 6. Distinct MEMORIES per key over the union of the column and the
     * table. UNION rather than UNION ALL, so a key present in both sources counts
     * one memory once.
     *
     * Memories, not rows. `assertion_triples` holds one row per triple and
     * `assertion_slot_keys` one row per (memory, key), so a row count means two
     * different things across the two and a naive total would mix them. Memories
     * per key is also the population `buildConflictTagMap` would compare, which is
     * what the 250 bar is protecting.
     */
    const unionSql = hasKeyTable
      ? `SELECT DISTINCT assertion_id AS a, slot_key AS k FROM assertion_triples WHERE slot_key IS NOT NULL
         UNION
         SELECT assertion_id AS a, slot_key AS k FROM assertion_slot_keys`
      : `SELECT DISTINCT assertion_id AS a, slot_key AS k FROM assertion_triples WHERE slot_key IS NOT NULL`;
    const groups = db
      .prepare(`SELECT k AS key, COUNT(*) AS n FROM (${unionSql}) GROUP BY k ORDER BY n DESC, k`)
      .all() as { key: string; n: number }[];

    stats.keyBlastRadius.largest = groups[0]?.n ?? 0;
    stats.keyBlastRadius.top = groups.slice(0, 10).map((g) => ({ key: g.key, memories: g.n }));

    const BUCKETS: { bucket: string; upTo: number }[] = [
      { bucket: '1', upTo: 1 },
      { bucket: '2', upTo: 2 },
      { bucket: '3-5', upTo: 5 },
      { bucket: '6-10', upTo: 10 },
      { bucket: '11-25', upTo: 25 },
      { bucket: '26-50', upTo: 50 },
      { bucket: '51-100', upTo: 100 },
      { bucket: '101-250', upTo: 250 },
      { bucket: '>250', upTo: Infinity },
    ];
    const counts = new Map<string, number>(BUCKETS.map((b) => [b.bucket, 0]));
    for (const g of groups) {
      const b = BUCKETS.find((x) => g.n <= x.upTo);
      if (b !== undefined) counts.set(b.bucket, (counts.get(b.bucket) ?? 0) + 1);
    }
    stats.keyBlastRadius.groupSizes = BUCKETS.map((b) => ({ bucket: b.bucket, keys: counts.get(b.bucket) ?? 0 }));
  }

  // Continuity with the figure the packet quotes: `preston::name` groups 204 ROWS
  // in the column. Printed beside the blast radius so the two units cannot be read
  // as the same number.
  stats.topKeysByTripleRow = db
    .prepare(
      `SELECT slot_key AS key, COUNT(*) AS rows FROM assertion_triples
        WHERE slot_key IS NOT NULL GROUP BY slot_key ORDER BY rows DESC, slot_key LIMIT 10`,
    )
    .all() as { key: string; rows: number }[];

  return stats;
}

/**
 * Packet F. What Pass 1 accumulated.
 *
 * `memoriesClassified` is the denominator the census was built from, and
 * `rejected` is a histogram rather than a total for the same reason
 * `seedEntitiesFromIndex`'s is: a `rejected_title`-dominant census means the title
 * rules are eating real entities, a different failure than a thin corpus.
 */
export interface TwoPassCensusStats {
  /** Memories that produced a usable pair in Pass 1. */
  memoriesClassified: number;
  /** Distinct canonical surfaces in the census. */
  distinctSurfaces: number;
  /** Surfaces the title/shape rules rejected before the census, by reason. */
  rejected: Partial<Record<ResolveReason, number>>;
}

export interface TwoPassStats {
  /** Pass 1 summary. */
  census: TwoPassCensusStats;
  /** The collapse that built the registry between the passes. */
  registry: RegistryBuildStats;
  /** Pass 2. A plain SlotKeyBackfillStats, so it prints through the existing summary. */
  pass2: SlotKeyBackfillStats;
}

/**
 * Packet F. The shape change: build the entity registry in two passes.
 *
 * Pass 1 walks the corpus and classifies every memory, but writes nothing and
 * keys nothing; it only captures each memory's chosen entity surface. Between the
 * passes the census is collapsed into `entities` + `entity_aliases`. Pass 2 walks
 * the corpus again and resolves against that registry, so a surface minted from
 * memory 1's evidence is there for memory 400 to match, which is the whole point.
 *
 * Both passes reuse `backfillSlotKeys` rather than re-implementing its rowid
 * paging, per-memory grouping and budgeted batching, which are proven by 20
 * existing tests. Pass 1 injects a CAPTURING classifier that records every result;
 * Pass 2 injects a CACHED classifier that replays them, so the model is called
 * once and Pass 2 costs nothing over the network. The real budget (`maxLlmCalls`)
 * therefore applies to Pass 1 only, and Pass 2 must NOT re-impose it or it would
 * drop already-classified memories.
 *
 * Pass 2 runs with `mintMinSupport` pinned to the ceiling so `resolveEntity` never
 * mints: a surface that is not already in the registry stays unresolved and gets
 * no key, rather than reintroducing exactly the singletons the collapse exists to
 * remove. Discovery lives only in the collapse.
 *
 * Packet G rides on one existing fact: the Pass 1 cache stores whole
 * `SlotSourceResult` objects, so `rawCandidates` is replayed with them and multi-key
 * costs NOTHING extra over the network. The candidates were already paid for.
 */
export async function backfillSlotKeysTwoPass(
  repo: IMemoryRepository,
  opts: SlotKeyBackfillOptions,
): Promise<TwoPassStats> {
  const flagOff = process.env.SLOT_KEY_ENABLED !== 'true';
  const willWrite = opts.apply && !flagOff;

  // The real classifier, wrapped so Pass 1 keeps a copy of every result. This
  // mirrors backfillSlotKeys's own default (slot-key-backfill.ts:196-201).
  const cache = new Map<string, SlotSourceResult>();
  const realClassify =
    opts.classify ??
    ((batch: readonly { memoryId: string; claim: string }[]) =>
      classifyClaimSlots(batch, {
        ...(opts.slotModel === undefined ? {} : { chain: [opts.slotModel] }),
        ...(opts.llmConcurrency === undefined ? {} : { concurrency: opts.llmConcurrency }),
      }));
  const capturing = async (
    batch: readonly { memoryId: string; claim: string }[],
  ): Promise<Map<string, SlotSourceResult>> => {
    const res = await realClassify(batch);
    for (const [id, r] of res) cache.set(id, r);
    return res;
  };

  // Pass 1: classify the whole corpus, write nothing. forceRewrite visits every
  // candidate row regardless of a pre-existing key, so the census is complete.
  //
  // Packet G: `multiKey` is deliberately NOT forwarded here, and the omission is
  // the point rather than an oversight. Pass 1 exists to build the registry Pass 2
  // resolves against; keying from it would key against a registry that does not
  // exist yet.
  await backfillSlotKeys(repo, {
    apply: false,
    forceRewrite: true,
    slotSource: 'llm',
    headMatch: false,
    recordAlias: false,
    classify: capturing,
    ...(opts.batchSize === undefined ? {} : { batchSize: opts.batchSize }),
    ...(opts.maxLlmCalls === undefined ? {} : { maxLlmCalls: opts.maxLlmCalls }),
    ...(opts.limitMemories === undefined ? {} : { limitMemories: opts.limitMemories }),
    ...(opts.llmConcurrency === undefined ? {} : { llmConcurrency: opts.llmConcurrency }),
  });

  // Build the census from the captured classifications.
  //
  // Packet G: from `r.pair` ONLY, never from `r.rawCandidates`. Censusing all three
  // candidates would change which surfaces clear mintMinSupport and therefore build
  // a DIFFERENT registry, so the multi-key arm would differ from its control by two
  // things instead of one and the criterion 3 move would be unattributable. The
  // probe that decided this packet resolved against the registry arm F already
  // built. This is the most tempting wrong move in the packet.
  const census: SurfaceCensus = new Map();
  const rejected: Partial<Record<ResolveReason, number>> = {};
  let memoriesClassified = 0;
  for (const [memoryId, r] of cache) {
    if (r.pair === null) continue;
    memoriesClassified += 1;
    const reason = recordCensus(census, memoryId, r.pair.entity);
    if (reason !== null) rejected[reason] = (rejected[reason] ?? 0) + 1;
  }

  // Collapse: mint the registry the second pass resolves against. Writes only when
  // the run is a real one; a dry run projects the same counts.
  const registry = await buildRegistryFromCensus(repo, census, {
    apply: willWrite,
    headMatch: opts.headMatch ?? false,
    ...(opts.mintMinSupport === undefined ? {} : { mintMinSupport: opts.mintMinSupport }),
  });

  // Pass 2: resolve against the registry and write the key. The cached classifier
  // replays Pass 1 with no model call. mintMinSupport is the ceiling, so nothing
  // outside the registry mints. maxLlmCalls is deliberately not forwarded.
  const cachedClassify = (
    batch: readonly { memoryId: string; claim: string }[],
  ): Promise<Map<string, SlotSourceResult>> => {
    const out = new Map<string, SlotSourceResult>();
    for (const b of batch) {
      const r = cache.get(b.memoryId);
      if (r !== undefined) out.set(b.memoryId, r);
    }
    return Promise.resolve(out);
  };

  const pass2 = await backfillSlotKeys(repo, {
    apply: opts.apply,
    forceRewrite: opts.forceRewrite,
    slotSource: 'llm',
    classify: cachedClassify,
    mintMinSupport: Number.MAX_SAFE_INTEGER,
    ...(opts.multiKey === undefined ? {} : { multiKey: opts.multiKey }),
    ...(opts.batchSize === undefined ? {} : { batchSize: opts.batchSize }),
    ...(opts.headMatch === undefined ? {} : { headMatch: opts.headMatch }),
    ...(opts.recordAlias === undefined ? {} : { recordAlias: opts.recordAlias }),
    ...(opts.limitMemories === undefined ? {} : { limitMemories: opts.limitMemories }),
    ...(opts.llmConcurrency === undefined ? {} : { llmConcurrency: opts.llmConcurrency }),
    ...(opts.onProgress === undefined ? {} : { onProgress: opts.onProgress }),
  });

  return {
    census: { memoriesClassified, distinctSurfaces: census.size, rejected },
    registry,
    pass2,
  };
}
