#!/usr/bin/env node
/**
 * Diff DEPLOYED_SHAPE in tests/setup.ts against a real .env.
 *
 * The deployed-shape CI leg is only worth its runtime while that map describes
 * a configuration that exists. Nothing in CI can see a host, so the map goes
 * stale silently: the leg keeps passing and keeps testing a configuration the
 * fleet stopped running. This is the check that catches it, and it has to run
 * where the .env is.
 *
 * usage: node scripts/check-deployed-shape.mjs /root/demiurge-dogfood/.env
 *        <filtered env lines> | node scripts/check-deployed-shape.mjs -
 * exit 0 identical, 1 drift, 2 could not read either side, 3 cannot judge.
 *
 * Reads only the keys named in DEPLOYED_SHAPE and prints only those keys, so it
 * never surfaces a credential from the file it opens. The stdin form exists for
 * the cross-host case: a caller on another box can grep the managed flag names
 * out of the host .env and pipe only those lines here, so the credentials in
 * that file never leave the machine holding them.
 *
 * ABSENT IS NOT DRIFT (S105). The first version compared the map against the
 * literal text of the .env, so a key the host does not set read as `<unset>`
 * and was reported as a difference. A key the host does not set resolves to the
 * code default, and when that default equals the map the host is running
 * exactly what the map says. Two of the two differences this check reported at
 * S105 were of that shape for HYBRID_FUSION_MODE, whose zod default is
 * `additive`, which is what the map already said. A gate that fails correct
 * configuration costs what a false green costs, because the next real finding
 * is read as more of the same (G-068), so absence is now resolved against
 * `_code_default` in golden-config.json and reported as EQUAL BY DEFAULT.
 *
 * THREE ANSWERS, NOT TWO. `_code_default` records `(unset)` for a key whose
 * read idiom gives it no single default, and it records nothing at all for a
 * key golden does not classify. Neither is a match and neither is a drift:
 * rendering either as one states a comparison nobody could make. Those land in
 * their own channel and exit 3, so a reader is never told a host drifted when
 * what actually happened is that the question could not be answered.
 *
 * The code default is read from golden-config.json rather than a table kept
 * here, because a second table drifts from the one that defines the truth and
 * this check exists to catch exactly that failure (I-413).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const envPath = process.argv[2];
if (!envPath) {
  console.error('usage: node scripts/check-deployed-shape.mjs <path-to-.env>|-');
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const setupPath = join(here, '..', 'tests', 'setup.ts');
const goldenPath = join(here, '..', 'golden-config.json');

let setupSrc;
let envSrc;
try {
  setupSrc = readFileSync(setupPath, 'utf8');
} catch (err) {
  console.error(`cannot read ${setupPath}: ${err.message}`);
  process.exit(2);
}
try {
  // fd 0 is stdin. A caller piping filtered lines passes '-' as the path.
  envSrc = envPath === '-' ? readFileSync(0, 'utf8') : readFileSync(envPath, 'utf8');
} catch (err) {
  console.error(`cannot read ${envPath === '-' ? 'stdin' : envPath}: ${err.message}`);
  process.exit(2);
}

// Absent from golden is a real state and gets its own channel below, so a
// missing or unreadable golden file must not read as "every key unclassified"
// without saying so. It is a read failure, not a verdict.
let codeDefaults = new Map();
try {
  const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
  for (const [key, value] of Object.entries(golden._code_default ?? {})) {
    codeDefaults.set(key, String(value));
  }
} catch (err) {
  console.error(`cannot read ${goldenPath}: ${err.message}`);
  console.error('The code default for an absent key comes from there. Refusing to judge absence without it.');
  process.exit(2);
}
if (codeDefaults.size === 0) {
  console.error(`_code_default in ${goldenPath} parsed to zero keys. Refusing to judge absence against nothing.`);
  process.exit(2);
}

const block = setupSrc.match(/const DEPLOYED_SHAPE: Record<string, string> = \{([\s\S]*?)\};/);
if (!block) {
  console.error('DEPLOYED_SHAPE not found in tests/setup.ts. Rename or reshape means this check is blind.');
  process.exit(2);
}

const expected = new Map();
for (const line of block[1].split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+):\s*'([^']*)',?\s*$/);
  if (m) expected.set(m[1], m[2]);
}
if (expected.size === 0) {
  console.error('DEPLOYED_SHAPE parsed to zero keys. Refusing to report a pass over nothing.');
  process.exit(2);
}

const actual = new Map();
for (const line of envSrc.split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m) actual.set(m[1], m[2].trim().replace(/^['"]|['"]$/g, ''));
}

const drift = [];
const byDefault = [];
const unjudgeable = [];

for (const [key, value] of expected) {
  if (actual.has(key)) {
    const live = actual.get(key);
    if (live !== value) drift.push(`  ${key}: map says ${value}, host sets ${live}`);
    continue;
  }
  // The host does not set it, so the code default is what runs there.
  if (!codeDefaults.has(key)) {
    unjudgeable.push(
      `  ${key}: absent from the host and golden-config records no code default, so what runs there is unknown`,
    );
    continue;
  }
  const fallback = codeDefaults.get(key);
  if (fallback === '(unset)') {
    unjudgeable.push(
      `  ${key}: absent from the host and its code default is recorded as (unset), so it has no single resolved value`,
    );
    continue;
  }
  if (fallback === value) {
    byDefault.push(`  ${key}: absent from the host, code default ${fallback} equals the map`);
  } else {
    drift.push(`  ${key}: map says ${value}, host is absent so the code default ${fallback} runs`);
  }
}

// A key the host sets that the map does not carry is the same defect in the
// other direction: the leg would run it at the code default while the host runs
// it set. Only reported for keys the harness manages, which is what the map is.
// Managed means every key the harness pins, not just the empty-string list.
// An on-by-default flag lives in ON_BY_DEFAULT_PINNED, so scanning only
// NEUTRALIZED_FLAGS left those invisible in BOTH directions: absent from the
// map and unreported when the host set them. That is how the anchor default
// went unnoticed after the S92 deploy pinned it off on the host.
const managedKeys = new Set();
const managed = setupSrc.match(/const NEUTRALIZED_FLAGS = \[([\s\S]*?)\];/);
if (managed) {
  for (const m of managed[1].matchAll(/'([A-Z0-9_]+)'/g)) managedKeys.add(m[1]);
}
for (const b of [
  setupSrc.match(/const GOLDEN_STACK_OFF_VALUES: Record<string, string> = \{([\s\S]*?)\};/),
  setupSrc.match(/const ON_BY_DEFAULT_PINNED: Record<string, string> = \{([\s\S]*?)\};/),
]) {
  if (b) for (const m of b[1].matchAll(/^\s*([A-Z0-9_]+):/gm)) managedKeys.add(m[1]);
}
for (const key of managedKeys) {
  if (!expected.has(key) && actual.has(key) && actual.get(key) !== '') {
    drift.push(`  ${key}: absent from the map, host sets ${actual.get(key)}`);
  }
}

console.log(`checked ${expected.size} mapped keys against ${envPath === '-' ? 'stdin' : envPath}`);
// Printed on every run, pass or fail. A key excused by its code default is a
// verdict this check reached, and a verdict nobody can see is a silent gate.
if (byDefault.length > 0) {
  console.log(`${byDefault.length} key(s) EQUAL BY DEFAULT, absent on the host and resolving to the mapped value:`);
  console.log(byDefault.join('\n'));
}
if (unjudgeable.length > 0) {
  console.error(`CANNOT JUDGE ${unjudgeable.length} key(s). This is not a pass and not a drift:`);
  console.error(unjudgeable.join('\n'));
  console.error('Record a code default for each in golden-config.json _code_default, then rerun.');
}
if (drift.length > 0) {
  console.error(`DEPLOYED_SHAPE DRIFT, ${drift.length} difference(s):`);
  console.error(drift.join('\n'));
  console.error('Update DEPLOYED_SHAPE in tests/setup.ts, then rerun the deployed leg.');
  process.exit(1);
}
if (unjudgeable.length > 0) process.exit(3);
console.log('DEPLOYED_SHAPE matches the host.');
