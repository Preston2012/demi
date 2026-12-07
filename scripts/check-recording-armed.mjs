#!/usr/bin/env node
/**
 * check-recording-armed.mjs: a switch that decides whether something is RECORDED
 * defaults to recording.
 *
 * WHY. Measured at S108: neither host set a single recording switch, so all
 * fifteen ran on their code defaults, and three of those defaults were off. The
 * expensive one was the gate-verdict emitter. PR #255 added the top retrieval
 * score to it for the measurement W1 is built on, and because the emitter read
 * `=== 'true'` and no host had ever set the variable, that line had never
 * executed once in production or on dogfood. Zero occurrences in 13,225 lines of
 * dogfood output. Declared and inert, the same shape as GOLD_EVIDENCE_LOG, which
 * was declared in S25 and produced zero files in five months.
 *
 * The rule is one-directional and that is the point. A FEATURE may default off,
 * because turning a feature on changes what the engine does and that deserves a
 * decision. RECORDING defaults on, because the cost of recording is disk and the
 * cost of not recording is a question that can never be asked about a run that
 * already happened. The two are not symmetric and were being treated as if they
 * were.
 *
 * WHAT IT CHECKS. Every env read whose name marks it as a recording switch must
 * go through `onByDefault` from config/flag-defaults.ts, or carry a dated waiver
 * with a reason. `=== 'true'` on a recording switch is the defect this exists to
 * catch, and `=== 'false'` is separately banned by I-277 in favour of the shared
 * parser, so both fail here.
 *
 * WAIVERS PRINT ON EVERY RUN. An exception nobody sees is a fail-open path, and
 * one of the two current waivers is the reason this file is careful about the
 * difference between my data and somebody else's.
 *
 * Exit 0 clean, 1 an unarmed recording switch, 2 examined nothing.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const SCAN = ['src', 'scripts'];

/** A name matching any of these is a recording switch, not a feature switch. */
const RECORDING = /(TELEMETRY|EVIDENCE|SHADOW_LOG|_LOG$|AUDIT_LOG|TRACE|RECORD|CAPTURE|SPAN)/;

/** Names that match the pattern but do not decide whether anything is recorded. */
const NOT_A_SWITCH = new Set([
  'TELEMETRY_DB_PATH',
  'TELEMETRY_FLUSH_INTERVAL_MS',
  'TELEMETRY_RETENTION_DAYS',
  'TELEMETRY_RING_BUFFER_SIZE',
  'TRACK_A_TELEMETRY_DIR',
  'AUDIT_SNAPSHOT_DIR',
  'AUDIT_SNAPSHOT_KEY',
  'METRIC_RESULTS_DIR',
  'LOG_LEVEL',
]);

const WAIVERS = [
  {
    name: 'TELEMETRY_BODY_CAPTURE',
    reason:
      'records request bodies, and on prod a request body IS an end-user memory. ' +
      'Arming it on every deployment would make the product log its users content because a ' +
      'benchmark wanted more data. Armed per host on dogfood only, where the only user is me.',
    date: '2026-08-29',
  },
  {
    name: 'PROMETHEUS_REQUIRE_AUTH',
    reason: 'an auth requirement, not a recording switch. Defaulting it ON would be correct '
      + 'for security and is tracked separately; it records nothing either way.',
    date: '2026-08-29',
  },
];

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e === 'node_modules' || e === 'dist' || e.startsWith('.')) continue;
    const p = join(dir, e);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else if (/\.(ts|mjs|js)$/.test(e) && !/\.test\.ts$/.test(e)) out.push(p);
  }
  return out;
}

const files = SCAN.flatMap((d) => walk(join(ROOT, d)));
if (files.length === 0) {
  console.log('check-recording-armed: examined 0 files. Not a pass.');
  process.exit(2);
}

const waived = new Map(WAIVERS.map((w) => [w.name, w]));
const bad = [];
const armed = new Set();
let examined = 0;

for (const abs of files) {
  const rel = relative(ROOT, abs).replace(/\\/g, '/');
  if (rel.endsWith('src/config/flag-defaults.ts')) continue;
  if (rel.endsWith('scripts/check-recording-armed.mjs')) continue;
  const text = readFileSync(abs, 'utf-8');
  for (const line of text.split('\n')) {
    const m = line.match(/process\.env\.([A-Z0-9_]+)/);
    if (!m) continue;
    const name = m[1];
    if (!RECORDING.test(name) || NOT_A_SWITCH.has(name)) continue;
    examined += 1;
    if (waived.has(name)) continue;
    // A read that only forwards the raw value into a config parser is fine:
    // the default lives in the parser table, not here.
    const forwards = /:\s*process\.env\.[A-Z0-9_]+,?\s*$/.test(line.trim());
    if (forwards) continue;
    if (line.includes('onByDefault(')) {
      armed.add(name);
      continue;
    }
    if (line.includes("=== 'true'") || line.includes("!== 'true'") || line.includes("=== 'false'")) {
      bad.push({ rel, name, line: line.trim().slice(0, 100) });
    }
  }
}

console.log(`check-recording-armed: examined ${examined} recording-switch read(s) across ${files.length} file(s).`);
if (armed.size) console.log(`  armed via onByDefault: ${[...armed].sort().join(', ')}`);
for (const w of WAIVERS) console.log(`  WAIVED ${w.name} (${w.date}) ${w.reason}`);

if (bad.length === 0) {
  console.log('check-recording-armed OK: every recording switch defaults to recording.');
  process.exit(0);
}
console.log('');
console.log('UNARMED RECORDING SWITCH. These decide whether something is recorded and');
console.log('default to not recording, so on a host that sets nothing they record nothing:');
for (const b of bad) console.log(`  ${b.rel}  ${b.name}\n      ${b.line}`);
console.log('');
console.log('Read it through onByDefault from src/config/flag-defaults.ts, or add a dated');
console.log('waiver with a reason to WAIVERS in this gate.');
process.exit(1);
