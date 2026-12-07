#!/usr/bin/env node
/**
 * Print the value a bench profile pins for one key, or nothing when the profile
 * does not pin it. Exit 0 when pinned, 1 when not, 2 when the profile is unknown.
 *
 * Why this exists: the required-env gate grepped the launcher text for a literal
 * `TEST_MODE=true`. The beam launcher sets it through `ensureBenchEnv('beam')`,
 * whose profile pins it, so the grep missed a variable that is guaranteed at
 * runtime and refused every launch. That is the same shape as the bench-env
 * audit defect: matching text against a mechanism that runs in process. The gate
 * asks the profile now, and PROFILES stays the single place a pin is declared.
 */
import { benchProfileKeys, type BenchName } from '../src/benchmark/lib/bench-env.js';
import { auditBenchEnv } from '../src/benchmark/lib/bench-env.js';

const profile = process.argv[2] as BenchName | undefined;
const key = process.argv[3];

if (!profile || !key) {
  console.error('usage: tsx scripts/bench-profile-value.ts <profile> <KEY>');
  process.exit(2);
}

const keys = benchProfileKeys(profile);
if (keys.length === 0) {
  console.error(`no bench profile named '${profile}'`);
  process.exit(2);
}
if (!keys.includes(key)) {
  process.exit(1);
}

// auditBenchEnv reports a mismatch as "KEY: expected 'V' got '...'", which is
// the profile's own declared value. Reading it from there keeps this script from
// holding a second copy of the table.
const saved = process.env[key];
delete process.env[key];
const mismatch = auditBenchEnv(profile).find((m) => m.startsWith(`${key}:`));
if (saved !== undefined) process.env[key] = saved;

const m = mismatch?.match(/expected '([^']*)'/);
if (!m) {
  console.error(`profile '${profile}' pins ${key} but its value could not be read`);
  process.exit(2);
}
console.log(m[1]);
process.exit(0);
