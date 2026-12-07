#!/usr/bin/env node
/**
 * check-key-egress.mjs: only the spend ledger may hand out a provider key.
 *
 * WHY. W0's cap is only a cap if every paid call passes it, and a cap that
 * lives inside one module is bypassed by anything that reads the key itself.
 * Measured before the ledger was written: 24 files in this repo read a provider
 * key variable, and SIX scripts carry their own fetch straight at a provider
 * URL. A cap in client.ts would have left six unmetered spend paths and
 * reported a total that looked complete. That is a meter, not a gate.
 *
 * WHAT IT REFUSES. A file that BOTH names a provider key variable AND names a
 * provider API URL, unless it is the ledger itself or carries a dated,
 * reasoned waiver. Both halves are required on purpose: a presence check like
 * `!!process.env.OPENAI_API_KEY` picks a model and spends nothing, and
 * refusing those would fire on a dozen honest files and teach everyone to
 * ignore this. A file that can spend is one that holds a key and knows where
 * to send it.
 *
 * WAIVERS ARE VISIBLE. A waived file prints on every run, with its reason and
 * date, so an exception cannot become invisible coverage. An empty waiver list
 * prints too, because "no waivers" is a fact worth stating rather than the
 * absence of a line.
 *
 * IT COUNTS WHAT IT READ. A gate that scans nothing exits 2 rather than 0.
 *
 * Exit 0 clean, 1 unmetered spend path found, 2 examined nothing.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const SCAN = ['src', 'scripts'];

/** The one file allowed to hand out a key. Keep in step with spend-ledger.ts. */
const LEDGER = 'src/llm/spend-ledger.ts';

/**
 * Files allowed to hold both halves, each with a reason and a date.
 * A waiver is a decision, so it is written down and printed, never assumed.
 */
const WAIVERS = [
  {
    path: 'scripts/check-key-egress.mjs',
    reason: 'this gate names the variables and the URLs in order to look for them',
    date: '2026-08-29',
  },
];

const KEY_VARS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'DEEPSEEK_API_KEY',
];

const PROVIDER_HOSTS = [
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.x.ai',
  'api.mistral.ai',
  'api.deepseek.com',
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
    else if (/\.(ts|mjs|js|cjs)$/.test(e)) out.push(p);
  }
  return out;
}

const files = SCAN.flatMap((d) => walk(join(ROOT, d)));
if (files.length === 0) {
  console.log('check-key-egress: examined 0 files. A gate that scanned nothing is not a pass.');
  process.exit(2);
}

const waived = new Map(WAIVERS.map((w) => [w.path, w]));
const offenders = [];
const waivedHits = [];
const metered = [];
let holdsKey = 0;

/**
 * A file routes through the ledger when it names the module. Checked as a
 * second question rather than folded into the first, because a wired file still
 * names the key variable (its presence check and the reader it hands the ledger)
 * and still names the host (its fetch). Asking only the first question would
 * force a waiver on a file that is metered, and a waiver that means "metered"
 * and a waiver that means "allowed to be unmetered" cannot share a word.
 */
const LEDGER_MARKERS = ['spend-ledger', 'acquireWith(', 'acquire('];

for (const abs of files) {
  const rel = relative(ROOT, abs).replace(/\\/g, '/');
  const text = readFileSync(abs, 'utf-8');
  const keys = KEY_VARS.filter((v) => text.includes(v));
  if (keys.length === 0) continue;
  holdsKey += 1;
  const hosts = PROVIDER_HOSTS.filter((h) => text.includes(h));
  if (hosts.length === 0) continue;
  if (rel === LEDGER) continue;
  if (waived.has(rel)) {
    waivedHits.push({ rel, keys, hosts, ...waived.get(rel) });
    continue;
  }
  if (LEDGER_MARKERS.some((m) => text.includes(m))) {
    metered.push({ rel, keys, hosts });
    continue;
  }
  offenders.push({ rel, keys, hosts });
}

console.log(
  `check-key-egress: examined ${files.length} file(s), ${holdsKey} name a provider key variable.`,
);
console.log(`  ledger: ${LEDGER} is the only file permitted to hand one out.`);

if (metered.length === 0) {
  console.log('  metered: none. Only the ledger itself can reach a provider.');
} else {
  for (const m of metered) {
    console.log(`  METERED ${m.rel}  routes ${m.keys.join(', ')} through the ledger`);
  }
}

if (waivedHits.length === 0) {
  console.log('  waivers: none. Every spend path goes through the ledger.');
} else {
  for (const w of waivedHits) {
    console.log(`  WAIVED ${w.rel}  (${w.date}) ${w.reason}`);
  }
}

if (offenders.length === 0) {
  console.log('check-key-egress OK: no unmetered spend path.');
  process.exit(0);
}

console.log('');
console.log('UNMETERED SPEND PATH. These files hold a provider key AND a provider URL,');
console.log('so they can spend money without passing the W0 cap:');
for (const o of offenders) {
  console.log(`  ${o.rel}`);
  console.log(`      keys:  ${o.keys.join(', ')}`);
  console.log(`      hosts: ${o.hosts.join(', ')}`);
}
console.log('');
console.log('Route it through acquire() in src/llm/spend-ledger.ts, retire the file, or');
console.log('add a dated waiver with a reason to WAIVERS in this gate.');
process.exit(1);
