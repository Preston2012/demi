/**
 * S95: what widening decline-detection actually moves, over the committed
 * archive. Zero spend, no host, no keys: it re-reads recorded predictions.
 *
 * Widening the pattern set moves rows out of `wrong` and into `abstained`,
 * which lowers wrong_rate without the engine changing. That is a flattering
 * direction, so the size of the move is reported per bench and a sample of the
 * moved predictions is printed for reading. A number here is a claim about
 * TEXT MATCHING only; whether each moved row is a real refusal is a judgement
 * the sample exists to support.
 *
 * Usage: npx tsx scripts/scorecard/decline-recount.ts [--results DIR] [--sample N]
 */
import { loadArchive } from '../../src/benchmark/scorecard/loader.js';
import { normalizeAll } from '../../src/benchmark/scorecard/normalize.js';
import { looksLikeDecline, DECLINE_V1, DECLINE_V2 } from '../../src/benchmark/scorecard/abstention.js';

function value(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1]! : null;
}

const argv = process.argv.slice(2);
const dir = value(argv, '--results') ?? 'benchmark-archive';
const sampleN = Number.parseInt(value(argv, '--sample') ?? '6', 10);
const chars = Number.parseInt(value(argv, '--chars') ?? '96', 10);
const onlyBench = value(argv, '--bench');
const only = value(argv, '--only') ?? 'wrong';

const { files, skipped } = loadArchive(dir);
if (files.length === 0) {
  process.stderr.write(`no loadable result files under ${dir} (${skipped.length} skipped)\n`);
  process.exit(2);
}
const records = normalizeAll(files, { correctThreshold: 0.5 });

interface Row {
  rows: number;
  v1: number;
  v2: number;
  movedWrong: number;
  movedCorrect: number;
}
const per = new Map<string, Row>();
const moved: string[] = [];

for (const r of records) {
  const k = r.bench;
  const cur = per.get(k) ?? { rows: 0, v1: 0, v2: 0, movedWrong: 0, movedCorrect: 0 };
  cur.rows += 1;
  const a = looksLikeDecline(r.predicted, DECLINE_V1);
  const b = looksLikeDecline(r.predicted, DECLINE_V2);
  if (a) cur.v1 += 1;
  if (b) cur.v2 += 1;
  if (!a && b) {
    // The row only matters to a published rate if it was counted as wrong.
    if (!r.correct && !r.should_abstain) cur.movedWrong += 1;
    if (r.correct) cur.movedCorrect += 1;
    const pick = only === 'any' || (only === 'correct' ? r.correct : !r.correct && !r.should_abstain);
    if (moved.length < sampleN && (!onlyBench || r.bench === onlyBench) && pick) {
      moved.push(`[${r.bench}] ${(r.predicted ?? '').slice(0, chars)}`);
    }
  }
  per.set(k, cur);
}

process.stdout.write(`# decline-detection recount over ${dir}\nfiles ${files.length}  rows ${records.length}\n\n`);
process.stdout.write('bench                 rows      v1      v2   moved   of-wrong  of-correct\n');
let totalMoved = 0;
let totalWrongMoved = 0;
let totalCorrectMoved = 0;
for (const [bench, s] of [...per.entries()].sort()) {
  const move = s.v2 - s.v1;
  totalMoved += move;
  totalWrongMoved += s.movedWrong;
  totalCorrectMoved += s.movedCorrect;
  process.stdout.write(
    `${bench.padEnd(20)} ${String(s.rows).padStart(5)} ${String(s.v1).padStart(7)} ` +
      `${String(s.v2).padStart(7)} ${String(move).padStart(7)} ${String(s.movedWrong).padStart(10)} ` +
      `${String(s.movedCorrect).padStart(11)}\n`,
  );
}
process.stdout.write(
  `\ntotal moved ${totalMoved} row(s), of which ${totalWrongMoved} were counted as wrong ` +
    `(${((100 * totalWrongMoved) / records.length).toFixed(2)}pct of all rows). ` +
    `${totalCorrectMoved} moved row(s) were CORRECT: those leave the accuracy column and enter abstained, ` +
    'which is the unflattering direction and the one a false positive shows up in first.\n',
);
if (moved.length > 0) {
  process.stdout.write('\nsample of moved predictions, read them:\n');
  for (const m of moved) process.stdout.write(`  ${m}\n`);
}
if (totalMoved === 0) {
  process.stdout.write('\nNo row moved. Either the archive predates the shape v2 targets, or v2 adds nothing here.\n');
}
