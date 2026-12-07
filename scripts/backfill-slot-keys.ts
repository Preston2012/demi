#!/usr/bin/env tsx
/**
 * Packet D: backfill assertion_triples.slot_key.
 *
 * Thin CLI wrapper around `backfillSlotKeys` (src/plan/slot-key-backfill.ts).
 * The core logic lives in src/ so tests exercise the same code path, the same
 * split as scripts/migrate-assertion-triples.ts.
 *
 * Usage:
 *
 *   npx tsx scripts/backfill-slot-keys.ts                    # dry-run, prints counts
 *   SLOT_KEY_ENABLED=true npx tsx scripts/backfill-slot-keys.ts --apply
 *   SLOT_KEY_ENABLED=true npx tsx scripts/backfill-slot-keys.ts --apply --db ./data/demiurge.db
 *   SLOT_KEY_ENABLED=true npx tsx scripts/backfill-slot-keys.ts --apply --force-rewrite
 *
 * Writes NOTHING unless SLOT_KEY_ENABLED=true, even with --apply. That is
 * reported explicitly rather than silently doing nothing.
 *
 * Idempotent: a second run changes nothing and reports zero. Safe to run twice.
 * Run on a COPY of prod data first, verify the coverage number, then run on
 * prod. A dry run projects the same coverage a real run achieves, so the
 * pre-flight number is trustworthy.
 *
 * The closing block prints acceptance criterion 5 (write path key coverage).
 * Expect it to be small: decomposeClaim emits a non-null predicate on 37 of
 * 4,776 real triples, and this packet deliberately does not add a claim text
 * classifier to widen that. Report the number, do not defend it.
 *
 * ---------------------------------------------------------------------------
 * Packet E usage. The two steps are ordered, and the order is not optional:
 *
 *   # 1. Seed the registry. Without it `entities` is empty, nothing resolves,
 *   #    and the backfill reports a clean zero that looks exactly like the S89
 *   #    result this packet exists to move.
 *   SLOT_KEY_ENABLED=true npx tsx scripts/backfill-slot-keys.ts \
 *     --db /tmp/dogfood-copy.db --seed-entities --seed-only --apply
 *
 *   # 2. Backfill with a slot source that exists.
 *   SLOT_KEY_ENABLED=true npx tsx scripts/backfill-slot-keys.ts \
 *     --db /tmp/dogfood-copy.db --source llm --head-match --record-alias --limit 500
 *   #   ... then again with --apply.
 *
 * Run against a COPY. `repo.initialize()` applies migrations, which is a schema
 * change to the working brain.
 *
 * `--source llm` costs one model call per memory. `--limit` is a memory cap, not
 * a row cap, and every percentage in the summary is printed against the number
 * actually processed so a sampled figure cannot be read as a full-store one.
 */

import { existsSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { SqliteMemoryRepository } from '../src/repository/sqlite/index.js';
import {
  backfillSlotKeys,
  backfillSlotKeysTwoPass,
  type SlotKeyBackfillStats,
  type SlotSourceName,
  type TwoPassCensusStats,
} from '../src/plan/slot-key-backfill.js';
import {
  DEFAULT_SEED_MIN_SUPPORT,
  MIN_INDEX_SUPPORT,
  seedEntitiesFromIndex,
  type RegistryBuildStats,
} from '../src/plan/entity-resolve.js';

interface Args {
  apply: boolean;
  forceRewrite: boolean;
  dbPath?: string;
  batchSize: number;
  // --- Packet E ---
  source: SlotSourceName;
  model?: string;
  limit?: number;
  maxLlmCalls?: number;
  concurrency?: number;
  seedEntities: boolean;
  seedOnly: boolean;
  seedMinSupport?: number;
  headMatch: boolean;
  recordAlias: boolean;
  mintMinSupport?: number;
  // --- Packet F ---
  twoPass: boolean;
  // --- Packet G ---
  multiKey: boolean;
}

function parseArgs(): Args {
  const args: Args = {
    apply: false,
    forceRewrite: false,
    batchSize: 500,
    source: 'grammar',
    seedEntities: false,
    seedOnly: false,
    headMatch: false,
    recordAlias: false,
    twoPass: false,
    multiKey: false,
  };
  /** Positive integer flag, or a fatal error. Silent coercion hides a typo'd budget. */
  const intArg = (name: string, raw: string | undefined): number => {
    const v = parseInt(raw ?? '', 10);
    if (!Number.isFinite(v) || v < 0) {
      console.error(`${name} needs a non-negative integer, got: ${String(raw)}`);
      process.exit(1);
    }
    return v;
  };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') args.apply = true;
    else if (a === '--force-rewrite') args.forceRewrite = true;
    else if (a === '--db' && i + 1 < argv.length) {
      args.dbPath = argv[++i];
    } else if (a === '--batch' && i + 1 < argv.length) {
      const v = parseInt(argv[++i] ?? '500', 10);
      if (Number.isFinite(v) && v > 0) args.batchSize = v;
    } else if (a === '--source' && i + 1 < argv.length) {
      const v = argv[++i];
      if (v !== 'grammar' && v !== 'llm') {
        console.error(`--source must be grammar or llm, got: ${String(v)}`);
        process.exit(1);
      }
      args.source = v;
    } else if (a === '--model' && i + 1 < argv.length) {
      args.model = argv[++i];
    } else if (a === '--limit' && i + 1 < argv.length) {
      args.limit = intArg('--limit', argv[++i]);
    } else if (a === '--max-llm-calls' && i + 1 < argv.length) {
      args.maxLlmCalls = intArg('--max-llm-calls', argv[++i]);
    } else if (a === '--concurrency' && i + 1 < argv.length) {
      args.concurrency = intArg('--concurrency', argv[++i]);
    } else if (a === '--seed-entities') args.seedEntities = true;
    else if (a === '--seed-only') {
      args.seedEntities = true;
      args.seedOnly = true;
    } else if (a === '--seed-min-support' && i + 1 < argv.length) {
      args.seedMinSupport = intArg('--seed-min-support', argv[++i]);
    } else if (a === '--head-match') args.headMatch = true;
    else if (a === '--no-head-match') args.headMatch = false;
    else if (a === '--record-alias') args.recordAlias = true;
    else if (a === '--mint-min-support' && i + 1 < argv.length) {
      args.mintMinSupport = intArg('--mint-min-support', argv[++i]);
    } else if (a === '--two-pass') args.twoPass = true;
    else if (a === '--multi-key') args.multiKey = true;
    else if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      printHelp();
      process.exit(1);
    }
  }
  // Packet F. The registry is built from the census of LLM-chosen surfaces, so
  // two-pass has no meaning under the grammar source, which reads a predicate
  // column and names no entities. Fail loudly rather than silently ignoring it.
  if (args.twoPass && args.source !== 'llm') {
    console.error('--two-pass requires --source llm.');
    process.exit(1);
  }
  // Packet G. The grammar source names no entities and offers no candidates, so
  // --multi-key under it would write an empty table and read as a null result.
  if (args.multiKey && args.source !== 'llm') {
    console.error('--multi-key requires --source llm.');
    process.exit(1);
  }
  return args;
}

function printHelp(): void {
  console.log(`Usage: backfill-slot-keys.ts [flags]

  --apply           Write slot keys. Without this flag the script is a dry-run.
                    Requires SLOT_KEY_ENABLED=true; without it --apply is forced
                    back to a dry-run and says so.
  --force-rewrite   Recompute keys for rows that already have one. Use after
                    changing the vocabulary in src/plan/slot-vocabulary.ts.
  --db PATH         Override the configured DB path. Use a COPY.
  --batch N         Rows per page (default 500).

 Packet E, the slot half:
  --source S        grammar (default) or llm. 'grammar' is byte-identical to
                    Packet D and to the live write path. 'llm' classifies each
                    claim into the closed vocabulary, one call per memory.
  --model M         Pin one model for --source llm (default: the extraction
                    cell's head, gpt-4.1-nano). Pinned means pinned: no fallback.
  --limit N         Stop after N memories. This is a MEMORY cap, not a row cap,
                    because a memory is what costs a call. Checked BETWEEN PAGES,
                    so the run still pays for the whole page it stops inside:
                    --limit 25 against the default --batch 500 spends up to 500
                    model calls. It bounds SCOPE, not spend.
  --max-llm-calls N The ONLY pre-call ceiling, and therefore the only way to bound
                    spend. Memories past it get no key and are reported as
                    'budget', never as grammar.
  --concurrency N   Concurrent calls within a page (default 4).

 Packet E, the entity half:
  --seed-entities      Seed entities/entity_aliases from entity_index FIRST.
                       Both tables are empty on the dogfood, so without this the
                       aliaser has nothing to hit and the run reports a clean
                       zero that looks exactly like the S89 result.
  --seed-only          Seed and stop, so the registry can be inspected first.
  --seed-min-support N entity_index rows required to seed a surface (default 2).
  --head-match         Collapse 'cax21_dogfood' onto an existing 'cax21'. This is
                       the recall lever. Off by default. If acceptance criterion
                       5 (over-merging) trips, this is the FIRST thing to
                       disable, with --no-head-match, before touching anything
                       else.
  --record-alias       Write an alias on a successful match, so the second
                       sighting of a surface is a cheap exact hit.
  --mint-min-support N entity_index rows required to MINT (default 1). A high
                       mint rate is a defect signal: D projected 2,501 mints,
                       roughly one per ad hoc subject. Try 2 and compare.

 Packet F, the two-pass registry (requires --source llm):
  --two-pass           Build the registry in two passes. Pass 1 classifies the
                       whole corpus and writes nothing, only a census of the
                       chosen entity surfaces. Between the passes the census is
                       collapsed into entities/entity_aliases: surfaces are
                       grouped by head-match and containment (cax21, cax21_dogfood),
                       the shortest becomes canonical, the rest aliases, and a
                       group needs --mint-min-support DISTINCT memories to become
                       an entity at all. Pass 2 resolves against that registry and
                       writes the key. The model is called once; Pass 2 replays
                       Pass 1's classifications. In this mode --mint-min-support
                       gates the census GROUP support (default 2), Pass 2 mints no
                       singletons, and --no-head-match degrades the collapse to
                       exact-canonical-only for over-merge diagnosis. --seed-entities
                       is orthogonal and usually unnecessary here.

 Packet G, every resolvable candidate (requires --source llm):
  --multi-key          Also resolve the candidates the classifier offered beyond
                       the chosen one, and write each distinct resolvable key to
                       assertion_slot_keys with its rank. Default OFF, and off
                       means no statement against that table is even prepared.
                       assertion_triples.slot_key is untouched either way and keeps
                       holding the rank 0 key, so the change is reversible by
                       ignoring one table.
                       Extra candidates NEVER mint and never write an alias: they
                       resolve against the registry as it stands, which is the
                       condition the probe behind this packet was measured under.
                       Needs --force-rewrite on a store that is ALREADY keyed.
                       Without it, already-keyed memories are never revisited and
                       write nothing, and the table comes out near empty.
`);
}

async function main(): Promise<void> {
  const args = parseArgs();

  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'error';
  process.env.DEMIURGE_API_KEY = process.env.DEMIURGE_API_KEY || 'a'.repeat(32);
  const config = loadConfig();
  const effectivePath = args.dbPath ?? config.dbPath;

  if (!existsSync(effectivePath) && effectivePath !== ':memory:') {
    console.error(`DB not found at ${effectivePath}. Pass --db <path> or set DB_PATH.`);
    process.exit(2);
  }

  const flagOn = process.env.SLOT_KEY_ENABLED === 'true';
  const repo = new SqliteMemoryRepository({ ...config, dbPath: effectivePath });
  await repo.initialize();

  const willWrite = args.apply && flagOn;

  console.log(`db: ${effectivePath}`);
  console.log(`SLOT_KEY_ENABLED: ${flagOn ? 'on' : 'off'}`);
  console.log(`dry-run: ${!willWrite}, force-rewrite: ${args.forceRewrite}`);
  console.log(
    `slot source: ${args.source}${args.source === 'llm' ? ` (model: ${args.model ?? 'extraction cell head'})` : ''}`,
  );
  // Packet G reporting fix. This line used to print `args.mintMinSupport ?? 1`,
  // which is the single-pass default and nothing else: under --two-pass the census
  // collapse defaults to DEFAULT_SEED_MIN_SUPPORT and Pass 2 is pinned so it never
  // mints, so the printed configuration was not the configuration the run used.
  // Read off the deployed constants, never a re-typed literal, which is how the
  // drift happened.
  const mintMinSupportPlan = args.twoPass
    ? `census collapse ${args.mintMinSupport ?? DEFAULT_SEED_MIN_SUPPORT}, pass 2 pinned (never mints)`
    : `${args.mintMinSupport ?? MIN_INDEX_SUPPORT}`;
  console.log(
    `entity half: head-match ${args.headMatch ? 'on' : 'off'}, record-alias ${args.recordAlias ? 'on' : 'off'}, ` +
      `mint-min-support ${mintMinSupportPlan}`,
  );
  console.log(
    `multi-key: ${args.multiKey ? 'on' : 'off'}` +
      (args.multiKey && !args.forceRewrite
        ? '  <- without --force-rewrite, memories that already carry a key are never revisited\n' +
          '             and write no multi-keys. On an already-backfilled store that is a near-empty table.'
        : ''),
  );
  if (args.apply && !flagOn) {
    console.log('NOTE: --apply was passed but SLOT_KEY_ENABLED is off, so nothing will be written.');
  }

  // Seeding runs FIRST, in the same command, because the wrong order is silent:
  // a backfill against an empty `entities` table keys nothing and reports a
  // clean zero indistinguishable from the S89 baseline.
  if (args.seedEntities) {
    const seed = await seedEntitiesFromIndex(repo, {
      apply: willWrite,
      ...(args.seedMinSupport === undefined ? {} : { minSupport: args.seedMinSupport }),
    });
    console.log('');
    console.log('--- Entity seeding, from entity_index ---');
    console.log(`Surfaces above support:     ${seed.scanned}`);
    console.log(`  passed the title rules:   ${seed.accepted}`);
    console.log(`  already had an entity:    ${seed.alreadyPresent}`);
    console.log(`Entities ${seed.dryRun ? 'a real run would create' : 'created'}: ${seed.minted}`);
    console.log(`Aliases ${seed.dryRun ? 'a real run would create' : 'created'}:  ${seed.aliased}`);
    if (seed.aliasConflicts > 0) {
      console.log(`Alias conflicts (skipped):  ${seed.aliasConflicts}  <- one surface, two entities`);
    }
    const rejected = Object.entries(seed.rejected).sort((a, b) => b[1] - a[1]);
    console.log(`Rejected:                   ${rejected.map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`);
    console.log('  a rejected_title-dominant histogram means the title rules are too aggressive;');
    console.log('  a high mint count is a DEFECT signal, not success. D projected 2,501.');
    if (args.seedOnly) {
      console.log('');
      console.log('--seed-only: stopping before the backfill. Inspect the registry, then re-run without it.');
      await repo.close();
      return;
    }
  }

  const commonOpts = {
    apply: args.apply,
    forceRewrite: args.forceRewrite,
    batchSize: args.batchSize,
    slotSource: args.source,
    headMatch: args.headMatch,
    recordAlias: args.recordAlias,
    multiKey: args.multiKey,
    ...(args.model === undefined ? {} : { slotModel: args.model }),
    ...(args.limit === undefined ? {} : { limitMemories: args.limit }),
    ...(args.maxLlmCalls === undefined ? {} : { maxLlmCalls: args.maxLlmCalls }),
    ...(args.concurrency === undefined ? {} : { llmConcurrency: args.concurrency }),
    ...(args.mintMinSupport === undefined ? {} : { mintMinSupport: args.mintMinSupport }),
    onProgress: (scanned: number, keyed: number): void => {
      console.log(`scanned ${scanned}, keyed ${keyed}`);
    },
  };

  // Packet F. Two-pass dispatch. The single-pass path is unchanged; two-pass adds
  // the Pass 1 census and the registry collapse before printing the same Pass 2
  // summary through the shared printer, so the acceptance figures read identically.
  let stats: SlotKeyBackfillStats;
  if (args.twoPass) {
    const result = await backfillSlotKeysTwoPass(repo, commonOpts);
    printCensusSummary(result.census);
    printRegistrySummary(result.registry);
    stats = result.pass2;
  } else {
    stats = await backfillSlotKeys(repo, commonOpts);
  }

  printBackfillSummary(stats, { forceRewrite: args.forceRewrite });

  if (stats.flagOff) {
    console.log('SLOT_KEY_ENABLED was off: this was a dry-run. Set it to true and re-run with --apply.');
  } else if (!args.apply) {
    console.log('Dry-run only. Re-run with --apply to write.');
  }

  await repo.close();
}

function pct(num: number, denom: number): string {
  if (denom === 0) return '0.0';
  return ((num / denom) * 100).toFixed(1);
}

/** The Pass 2 / single-pass summary. Shared by both paths so their numbers read alike. */
function printBackfillSummary(stats: SlotKeyBackfillStats, ctx: { forceRewrite: boolean }): void {
  console.log('');
  console.log('--- Backfill summary ---');
  console.log(`Candidate rows:             ${stats.total}`);
  console.log(`Rows scanned:               ${stats.scanned}`);
  console.log(`Already had a key:          ${stats.alreadyPresent}`);
  console.log(`Rows whose key changed:     ${stats.written}`);
  console.log('');
  console.log('--- Key coverage ---');
  console.log(`Rows with a key:            ${stats.keyed} (${pct(stats.keyed, stats.scanned)}% of scanned)`);
  console.log(`  refused, residual slot:   ${stats.otherSlot} (${pct(stats.otherSlot, stats.scanned)}%)`);
  console.log(`  refused, no entity:       ${stats.unresolvedEntity} (${pct(stats.unresolvedEntity, stats.scanned)}%)`);
  console.log(`Title rejections fired:     ${stats.titleRejected} (criterion 4)`);
  console.log(`Entities minted:            ${stats.minted}`);
  console.log(`Entities a real run would mint: ${stats.wouldMint}`);
  console.log(`Head-match collapses:       ${stats.headMatched}`);
  console.log('');

  if (stats.slotSource === 'llm') {
    const failures = Object.entries(stats.llmFailures).sort((a, b) => b[1] - a[1]);
    const failed = failures.reduce((n, [, v]) => n + v, 0);
    console.log('--- Slot source: llm ---');
    console.log(`Memories processed:         ${stats.memories}`);
    console.log(`  classified:               ${stats.llmOk}  (${pct(stats.llmOk, stats.memories)}% of processed)`);
    console.log(`  calls attempted:          ${stats.llmAttempted}`);
    console.log(`  produced nothing:         ${failed}  ${failures.map(([k, v]) => `${k}=${v}`).join(', ')}`);
    console.log('');
    console.log('--- Acceptance criterion 1: off-vocabulary slots ---');
    console.log(`Reaching the column:        0  (coercion makes this true by construction)`);
    console.log('  the falsifiable form of this is measured below, against the stored table.');
    console.log(`Coercion fired on:          ${stats.offVocabulary} emitted slots  <- this is the number that informs`);
    console.log(`Multi-candidate memories:   ${stats.multiCandidateMemories}  (recall given up to one key per row)`);
    console.log(
      `Mean candidates offered:    ${stats.llmOk === 0 ? 'n/a' : (stats.candidatesTotal / stats.llmOk).toFixed(2)}`,
    );
    if (failed > 0) {
      console.log('');
      console.log(`DEGRADED: ${failed} memories produced no slot. This run is NOT clean, and the`);
      console.log('coverage figure above is a floor, not a measurement. Do not report it as one.');
    }
    console.log('');
  }

  // Packet G RETIRES this as a criterion and does not inherit Packet F's numbering.
  // In two-pass mode a surface becomes an entity only when it appears in 2 or more
  // memories, and this measures the share of entities appearing in 2 or more
  // memories: the gate and the metric are the same condition, so it trends to 100
  // pct by construction. The control settled it, reaching exactly the 40 pct bar
  // with no registry at all. Printed for continuity; it gates nothing.
  console.log('--- Entity reuse (Packet F criterion 3, RETIRED. Continuity only, gates nothing) ---');
  console.log(`Distinct entities resolved: ${stats.entityReuse.distinct}`);
  console.log(`  in 2+ memories:           ${stats.entityReuse.reused} (${stats.entityReuse.pct.toFixed(1)}%)`);
  console.log(
    `Top entities:               ${stats.entityReuse.top.map((t) => `${t.key}(${t.memories})`).join(', ') || 'none'}`,
  );
  console.log('  a single entity absorbing a large share is the OVER-MERGE signal: rerun with --no-head-match.');
  console.log('');
  console.log('--- Would the key group anything ---');
  console.log(`Distinct keys in table:     ${stats.distinctKeys}`);
  console.log(`Keys shared by 2+ rows:     ${stats.groupsOfTwoOrMore}`);
  console.log('');

  printMultiKeySummary(stats, ctx);
}

/**
 * Packet G. Criteria 1, 6 and 7, plus the effective mint support.
 *
 * Criterion 6 prints every run, multi-key or not, because a blast radius is only
 * legible against the one the run before it had.
 */
function printMultiKeySummary(stats: SlotKeyBackfillStats, ctx: { forceRewrite: boolean }): void {
  const m = stats.multiKey;
  console.log('--- Effective entity minting ---');
  console.log(
    `mint-min-support seen by resolveEntity: ` +
      `${stats.mintMinSupportEffective === Number.MAX_SAFE_INTEGER ? 'pinned (never mints)' : stats.mintMinSupportEffective}`,
  );
  console.log('  read off the value the resolver received, not off the flags. The header states intent.');
  console.log('');

  if (m.enabled) {
    console.log('--- Packet G: every resolvable candidate (--multi-key) ---');
    console.log(`Memories considered:        ${m.memoriesConsidered}`);
    console.log(`  with at least one key:    ${m.memoriesWithKeys}`);
    console.log(`Distinct keys composed:     ${m.keysTotal}`);
    console.log(`Rows written to the table:  ${m.rowsWritten}`);
    console.log(`Extra candidates keyed:     ${m.extraKeyed}  (head-match collapses: ${m.extraHeadMatched})`);
    console.log(
      `Entities minted by an extra: ${m.extraMinted}` +
        (m.extraMinted > 0
          ? '  <- TRIPWIRE. Extras pin mint-min-support to the ceiling; non-zero means the pin leaked.'
          : '  (expected 0: extras never mint)'),
    );
    console.log('');
    console.log('--- Acceptance criterion 7: mean keys per memory ---');
    console.log(`Over every memory considered: ${m.meanKeysPerMemory.toFixed(2)}   <- probe reference 1.27`);
    console.log(`Over KEYED memories only:     ${m.meanKeysPerKeyedMemory.toFixed(2)}`);
    console.log('  both denominators, because the probe does not say which of the two produced 1.27.');
    console.log('  above roughly 2.0 the false-merge risk changes shape and criterion 5 governs.');
    console.log('');
    console.log('--- Acceptance criterion 1: off-vocabulary slots, MEASURED ---');
    console.log(
      `In assertion_slot_keys:     ${m.offVocabularyInTable}` +
        (m.offVocabularyInTable > 0 ? '  <- FAILED. Coercion did not close the vocabulary.' : ''),
    );
    console.log('  a query, not an assertion about the code: an unfalsifiable criterion is not a criterion.');
    console.log('');
    if (!ctx.forceRewrite && stats.alreadyPresent > 0) {
      console.log(`WARNING: ${stats.alreadyPresent} rows were skipped as already keyed, so their multi-keys were`);
      console.log('  NOT written. Re-run with --force-rewrite, or this table is a sample, not the corpus.');
      console.log('');
    }
  }

  console.log('--- Acceptance criterion 6: blast radius ---');
  console.log(`Largest key, by MEMORIES:   ${stats.keyBlastRadius.largest}`);
  if (stats.keyBlastRadius.largest > 250) {
    console.log('  STOP AND REPORT. A single key above 250 memories is the over-merge bar this packet set.');
  }
  console.log(
    `Top keys (memories):        ${stats.keyBlastRadius.top.map((t) => `${t.key}(${t.memories})`).join(', ') || 'none'}`,
  );
  console.log(
    `Group sizes:                ${
      stats.keyBlastRadius.groupSizes
        .filter((g) => g.keys > 0)
        .map((g) => `${g.bucket}:${g.keys}`)
        .join(', ') || 'none'
    }`,
  );
  console.log(
    `Top keys (TRIPLE ROWS, column only): ` +
      `${stats.topKeysByTripleRow.map((t) => `${t.key}(${t.rows})`).join(', ') || 'none'}`,
  );
  console.log('  two units, printed apart on purpose. assertion_triples holds one row per TRIPLE and');
  console.log('  assertion_slot_keys one per (memory, key), so a single "row count" would mix them.');
  console.log("  The packet's `preston::name` at 204 is the TRIPLE ROW figure; the 250 bar gates the first.");
  console.log('');
}

/** Packet F. Pass 1 census summary. */
function printCensusSummary(census: TwoPassCensusStats): void {
  console.log('');
  console.log('--- Pass 1 census (Packet F) ---');
  console.log(`Memories classified:        ${census.memoriesClassified}`);
  console.log(`Distinct entity surfaces:   ${census.distinctSurfaces}`);
  const rej = Object.entries(census.rejected).sort((a, b) => b[1] - a[1]);
  console.log(`Surfaces rejected (titles): ${rej.map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`);
}

/** Packet F. Registry collapse summary. Mirrors the entity-seeding layout. */
function printRegistrySummary(reg: RegistryBuildStats): void {
  console.log('');
  console.log('--- Registry collapse (Packet F) ---');
  console.log(`Census surfaces:            ${reg.censusSurfaces}`);
  console.log(`Groups after collapse:      ${reg.groups}`);
  console.log(`  head/containment merges:  ${reg.merged}  <- a runaway here is the OVER-MERGE signal`);
  console.log(`Entities ${reg.dryRun ? 'a real run would create' : 'created'}: ${reg.minted}`);
  console.log(`Aliases ${reg.dryRun ? 'a real run would create' : 'created'}:  ${reg.aliased}`);
  console.log(`Groups below mint support:  ${reg.belowSupport}  (a surface seen too few times is not an entity yet)`);
  if (reg.alreadyPresent > 0) console.log(`Canonical already present:  ${reg.alreadyPresent}`);
  if (reg.aliasConflicts > 0) {
    console.log(`Alias conflicts (skipped):  ${reg.aliasConflicts}  <- one surface, two entities`);
  }
  console.log(
    `Top groups by support:      ${reg.top.map((t) => `${t.canonicalKey}(${t.support})`).join(', ') || 'none'}`,
  );
  console.log(
    '  a single group absorbing a large share is the OVER-MERGE signal: rerun with --two-pass --no-head-match.',
  );
}

main().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
