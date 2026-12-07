#!/usr/bin/env node
/**
 * Bench env audit. Answers the question the gate needs answered before a paid
 * run: will this run carry the declared env.
 *
 * S236: it used to answer a different question. It compared the profile against
 * the env of whatever shell invoked it, without applying the profile, and called
 * every difference a defect. ensureBenchEnv runs inside the runner at launch,
 * after the gate has finished, so at gate time those values cannot be set yet.
 * The audit reported 17 mismatches for every bench on every host every time, and
 * the S87 handoff had to carry a note that its failures are mostly false
 * positives. A check whose failures are documented as noise is not a check, and
 * that note said to fix the gate rather than let overriding become a habit.
 *
 * Two things are checkable before launch and both are checked here.
 *
 *   1. APPLY. Run ensureBenchEnv(profile) in this process and confirm every
 *      pinned key then holds its declared value. A profile that cannot satisfy
 *      itself is a real defect, and it was invisible under the old noise.
 *   2. CALL. Confirm the launcher names ensureBenchEnv, so the mechanism proven
 *      in step 1 is one the run actually reaches. A launcher that never calls it
 *      is the failure this script was written for.
 *
 * Usage: tsx scripts/audit-bench-env.ts <profile> [launcher-path]
 * Exit 0 clean, 1 a real defect, 2 the audit could not run.
 */
import { readFileSync } from 'node:fs';
import { auditBenchEnv, benchProfileKeys, ensureBenchEnv, type BenchName } from '../src/benchmark/lib/bench-env.js';

const profile = process.argv[2] as BenchName | undefined;
const launcher = process.argv[3];

if (!profile) {
  console.error('usage: tsx scripts/audit-bench-env.ts <profile> [launcher-path]');
  console.error('0');
  process.exit(2);
}

let mismatches: string[];
try {
  ensureBenchEnv(profile);
  mismatches = auditBenchEnv(profile);
} catch (err) {
  console.error(`audit could not run for profile '${profile}': ${err instanceof Error ? err.message : String(err)}`);
  console.error('0');
  process.exit(2);
}

const examined = benchProfileKeys(profile).length;
if (examined === 0) {
  console.error(`no profile named '${profile}', so nothing was examined, and examining nothing is not a pass.`);
  console.error('0');
  process.exit(2);
}

let rc = 0;

if (mismatches.length > 0) {
  console.error(`PROFILE CANNOT SATISFY ITSELF: ${mismatches.length} key(s) wrong after ensureBenchEnv('${profile}')`);
  for (const m of mismatches) console.error(`  ${m}`);
  console.error('That is a defect in the profile or in ensureBenchEnv, not in the launcher.');
  rc = 1;
} else {
  console.log(`profile '${profile}' applies cleanly: every pinned key holds its declared value`);
}

if (launcher) {
  let text = '';
  try {
    text = readFileSync(launcher, 'utf8');
  } catch {
    console.error(`LAUNCHER UNREADABLE: ${launcher}. Nothing was checked about the call site,`);
    console.error('and checking nothing is not a pass.');
    console.error(String(examined));
    process.exit(2);
  }
  if (text.includes('ensureBenchEnv')) {
    console.log(`launcher ${launcher} calls ensureBenchEnv`);
  } else {
    console.error(`LAUNCHER DOES NOT CALL ensureBenchEnv: ${launcher}`);
    console.error('The profile above is correct and nothing in the run would apply it.');
    rc = 1;
  }
} else {
  console.log('no launcher given, so the call site was not checked. Pass one to check it.');
}

// The count is last on every path, pass or refusal, because one caller reads the
// final line of every door to learn what it examined.
console.log(String(examined));
process.exit(rc);
