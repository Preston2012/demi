#!/usr/bin/env tsx
/**
 * Packet H tier 1a: re-derive the dedup threshold from recorded behaviour.
 *
 * WHAT THIS ANSWERS
 *
 * The packet's acceptance bar for the dedup change is not "the code compiles".
 * It is:
 *
 *   "report the duplicate rate over a replay of the same 6,405 writes. Bar: the
 *    rate moves off 0.03 pct and every catch above the old exact-match line is
 *    inspected by hand before the threshold is called correct. A large jump is
 *    not a pass, it is a prompt to look."
 *
 * This script produces that report and refuses to recommend a value.
 *
 * WHY IT CAN RUN AT ALL
 *
 * It could not have, before Packet H tier 0. `dedup_check` recorded a similarity
 * only when it caught something, so the 6,403 writes that were let through
 * carried no score and the distribution the threshold has to be chosen against
 * did not exist. Tier 0 records `best_similarity` on every write, which is what
 * this reads.
 *
 * SCALES
 *
 * Rows carry the `metric` they were scored on. `l2_derived` rows predate the
 * metric correction: their score is `1 - L2distance`, which is NOT a cosine.
 * They are converted to cosine here (`cos = 1 - d^2/2`, exact for the unit
 * vectors the engine stores) so pre- and post-fix rows sweep on one scale.
 * Mixing them raw would be the same error the engine itself made.
 *
 * USAGE
 *
 *   npx tsx scripts/replay-dedup-threshold.ts --db /path/to/telemetry.db
 *   npx tsx scripts/replay-dedup-threshold.ts --db ... --key-file /path/to/key-file --json
 *
 * Pass the key as --key-file, not --key: a key on the command line sits in this
 * process's argv, readable from ps by anything else on the box for the whole
 * run. --key is kept for existing callers and documented as the worse option.
 *
 * Read-only. Run it against a frozen `VACUUM INTO` copy, never the live store
 * (standing ruling I-387).
 */

import Database from 'better-sqlite3-multiple-ciphers';
import { existsSync, readFileSync } from 'node:fs';
import { l2DistanceToCosine, cosineToL2Distance } from '../src/embeddings/metric.js';
import { openCipherDb } from '../src/db/cipher-open.js';

interface Args {
  dbPath: string;
  key?: string;
  since?: string;
  json: boolean;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const args: Args = {
    dbPath: process.env.TELEMETRY_DB_PATH ?? './data/telemetry.db',
    key: process.env.DB_ENCRYPTION_KEY,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--db') args.dbPath = argv[++i]!;
    else if (a === '--key') args.key = argv[++i]!;
    // G-008: --key puts the store key in this process's argv, where any other
    // process on the box can read it out of ps for the length of the run.
    // --key-file reads it in-process instead and is the form to use on a host.
    else if (a === '--key-file') args.key = readFileSync(argv[++i]!, 'utf8').trim();
    else if (a === '--since') args.since = argv[++i]!;
    else if (a === '--json') args.json = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        'usage: replay-dedup-threshold.ts [--db PATH] [--key-file PATH | --key HEX] [--since ISO] [--json]\n' +
          '  Prefer --key-file: --key exposes the key in argv for the run.\n' +
          '  Read-only. Reports the duplicate rate a candidate threshold WOULD have\n' +
          '  produced over recorded dedup decisions. Recommends nothing.',
      );
      process.exit(0);
    }
  }
  return args;
}

interface DedupRow {
  branch_taken: string;
  outcome: string;
  inputs_json: string | null;
  created_at: string;
}

interface Observation {
  /** Similarity on the COSINE scale, whatever scale it was recorded on. */
  cosine: number;
  layer: string;
  /** True when the exact-hash layer caught it: identical text, not a paraphrase. */
  exact: boolean;
  /** The threshold in force when this decision was actually taken. */
  threshold: number | null;
  metric: string;
  createdAt: string;
}

/**
 * Put a recorded similarity on the cosine scale.
 *
 * `l2_derived` means the value is `1 - d`, so `d = 1 - value` and
 * `cos = 1 - d^2/2`. Returns null for a row whose scale we cannot establish,
 * because a silently mis-scaled point is worse than a missing one.
 */
function toCosine(value: number, metric: string): number | null {
  if (metric === 'cosine') return value;
  if (metric === 'l2_derived') return l2DistanceToCosine(1 - value);
  return null;
}

function load(db: Database.Database, since?: string): { observations: Observation[]; skipped: number } {
  const sql = since
    ? `SELECT branch_taken, outcome, inputs_json, created_at FROM decisions
       WHERE decision_type = 'dedup_check' AND created_at >= ? ORDER BY created_at`
    : `SELECT branch_taken, outcome, inputs_json, created_at FROM decisions
       WHERE decision_type = 'dedup_check' ORDER BY created_at`;
  const rows = (since ? db.prepare(sql).all(since) : db.prepare(sql).all()) as DedupRow[];

  const observations: Observation[] = [];
  let skipped = 0;

  for (const r of rows) {
    if (!r.inputs_json) {
      // Pre-Packet-H row: neither similarity nor threshold was recorded, so it
      // carries no information about where the gate sits. Counted, not guessed.
      skipped++;
      continue;
    }
    let inputs: Record<string, unknown>;
    try {
      inputs = JSON.parse(r.inputs_json);
    } catch {
      skipped++;
      continue;
    }
    const metric = typeof inputs.metric === 'string' ? inputs.metric : 'unknown';
    const layer = typeof inputs.layer === 'string' ? inputs.layer : 'unknown';
    const exact = layer === 'exact_hash';

    // An exact-hash catch has no vector score of its own; it is a duplicate by
    // text identity at any threshold. Represent it as cosine 1.
    const raw = exact
      ? 1
      : typeof inputs.similarity === 'number'
        ? inputs.similarity
        : typeof inputs.best_similarity === 'number'
          ? inputs.best_similarity
          : null;

    if (raw === null) {
      // A write with no embedding, or a store with nothing to compare against.
      // Not a miss; simply not an observation about the gate.
      skipped++;
      continue;
    }

    const cosine = exact ? 1 : toCosine(raw, metric);
    if (cosine === null) {
      skipped++;
      continue;
    }

    observations.push({
      cosine,
      layer,
      exact,
      threshold: typeof inputs.threshold === 'number' ? inputs.threshold : null,
      metric,
      createdAt: r.created_at,
    });
  }

  return { observations, skipped };
}

function pct(n: number, d: number): string {
  return d === 0 ? 'n/a' : `${((100 * n) / d).toFixed(3)} pct`;
}

function main(): void {
  const args = parseArgs();
  if (!existsSync(args.dbPath)) {
    console.error(`telemetry DB not found: ${args.dbPath}`);
    process.exit(2);
  }

  const // S102: pragma order lives once, in the cipher-open helper.
    db = openCipherDb(args.dbPath, { readonly: true, key: args.key });

  const { observations, skipped } = load(db, args.since);
  db.close();

  if (observations.length === 0) {
    console.error(
      'no usable dedup_check observations.\n' +
        `  rows skipped: ${skipped}\n` +
        '  Rows written before Packet H tier 0 carry neither a similarity nor a\n' +
        '  threshold, so they cannot be replayed. Run the engine with the tier 0\n' +
        '  instruments for a representative window first.',
    );
    process.exit(1);
  }

  const total = observations.length;
  const semantic = observations.filter((o) => !o.exact);
  const exactCatches = observations.filter((o) => o.exact).length;

  // The gate as it actually stood, from the rows themselves rather than from a
  // constant in this file.
  const thresholdsSeen = [...new Set(observations.map((o) => o.threshold).filter((t): t is number => t !== null))];
  const metricsSeen = [...new Set(observations.map((o) => o.metric))];

  // Sweep. A candidate threshold T catches an observation when its cosine >= T.
  const CANDIDATES = [0.999, 0.99, 0.98, 0.97, 0.96, 0.95, 0.93, 0.9, 0.87, 0.85, 0.8, 0.75, 0.7];
  const sweep = CANDIDATES.map((t) => {
    const caught = observations.filter((o) => o.cosine >= t).length;
    const paraphrases = semantic.filter((o) => o.cosine >= t).length;
    return { threshold: t, caught, paraphrases, rate: total === 0 ? 0 : caught / total };
  });

  if (args.json) {
    console.log(
      JSON.stringify(
        { total, skipped, exactCatches, thresholdsSeen, metricsSeen, sweep, observations: semantic },
        null,
        2,
      ),
    );
    return;
  }

  console.log('# Dedup threshold replay\n');
  console.log(`Source        : ${args.dbPath}`);
  console.log(`Observations  : ${total} usable, ${skipped} skipped (no recorded score)`);
  console.log(`Scales present: ${metricsSeen.join(', ')} (all converted to cosine before sweeping)`);
  console.log(`Threshold(s) in force when these decisions were taken: ${thresholdsSeen.join(', ') || 'none recorded'}`);
  console.log(`Exact-text catches (duplicates at ANY threshold): ${exactCatches}\n`);

  console.log('## What each candidate threshold would have caught\n');
  console.log('| cosine T | equivalent L2 | caught | of which paraphrase | duplicate rate |');
  console.log('|---|---|---|---|---|');
  for (const s of sweep) {
    console.log(
      `| ${s.threshold} | ${cosineToL2Distance(s.threshold).toFixed(4)} | ${s.caught} | ${s.paraphrases} | ${pct(s.caught, total)} |`,
    );
  }

  const aboveExact = semantic.filter((o) => o.cosine >= 0.9).sort((a, b) => b.cosine - a.cosine);
  console.log(`\n## Catches above the old exact-match line (cosine >= 0.9): ${aboveExact.length}\n`);
  if (aboveExact.length === 0) {
    console.log('None. Nothing to hand-inspect at this cut.');
  } else {
    console.log('Every one of these must be read by hand before any threshold is adopted.');
    console.log('The packet is explicit: a large jump is not a pass, it is a prompt to look.\n');
    for (const o of aboveExact.slice(0, 50)) {
      console.log(`  cosine ${o.cosine.toFixed(5)}  layer=${o.layer}  scale=${o.metric}  at ${o.createdAt}`);
    }
    if (aboveExact.length > 50) console.log(`  ... and ${aboveExact.length - 50} more (use --json for all)`);
  }

  console.log('\n## This script recommends nothing.');
  console.log('It reports what each threshold WOULD have done. Choosing one is a');
  console.log('human decision that requires reading the catches above, per the packet.');
}

main();
