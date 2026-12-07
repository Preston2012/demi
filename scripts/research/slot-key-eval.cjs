#!/usr/bin/env node
/**
 * Grouping-key research harness.
 *
 * Consolidates four S89 probes into one committed tool. Conflict detection needs a key
 * that puts two memories about the same fact into the same group. Three candidate keys
 * have been measured against the real dogfood store:
 *
 *   subject   the field buildConflictTagMap groups on today. 2649 distinct values over
 *             4744 memories, 2479 of them appearing exactly once, so 52 pct of the store
 *             is stranded in a group of one and is never compared to anything.
 *   text      Jaccard and overlap coefficient over claim text. Superseding pairs mean
 *             0.110 jaccard against 0.100 for coexisting: no separation. Conflict is a
 *             SLOT relation and two coexisting facts about one entity are maximally
 *             similar, so no similarity function can express it.
 *   slots     LLM-extracted (subject, predicate). Exact key match 0 of 6 superseding and
 *             0 of 6 coexisting: independently extracted memories never land on the same
 *             string. 417 triples produced 328 distinct predicates, 35 reused.
 *
 * Modes:
 *   structure   population of the structured tables and the grouping-key distribution
 *   text        Jaccard vs overlap separation on labeled pairs, plus a random baseline
 *   slots       extraction, exact and near key match on labeled pairs, convergence yield
 *   vocab       classification into the CLOSED deployed vocabulary, via the ESM bridge
 *   stored      Packet E: read assertion_triples.slot_key back after a real backfill
 *
 * PACKET E, three changes, each of them a correction to how this file lied:
 *
 *   --repeats N was PARSED and never used. A single run returned 3 of 6 and then
 *   1 of 6 on identical input, and that number reached Preston before it was
 *   checked. Every figure is now mean and range over N runs, printed as
 *   `mean [min..max] n=N`, and a bare single-run number is never emitted.
 *
 *   `vocab` normalized slots with the LOCAL `norm` and never spawned
 *   canonicalize-batch.ts, which exists precisely so the MEASURED vocabulary and
 *   the DEPLOYED vocabulary cannot be two artifacts. It now pipes through the
 *   bridge, so acceptance criterion 1's coercion happens in the deployed code
 *   path rather than in a copy of it.
 *
 *   `stored` is new and is the only mode that can measure Packet E at all. Every
 *   other mode computes keys with this file's own `norm` and its own fetch, so
 *   it structurally cannot see the alias layer, the head-match stage or the
 *   seeder, which are the entire content of Change 2. `stored` reads the column
 *   a real `--apply` backfill wrote, so criteria 3, 4 and 5 describe the
 *   resolver that actually ships. Run it against a COPY, after:
 *
 *     SLOT_KEY_ENABLED=true npx tsx scripts/backfill-slot-keys.ts \
 *       --db COPY --seed-entities --source llm --head-match --record-alias --apply
 *
 *   Packet G extends `stored` to read the UNION of that column and
 *   `assertion_slot_keys`, and to report k=1 and k=all in the SAME run. The
 *   multi-key number cannot be quoted without its own control that way, which is
 *   the whole reason the mode changed. After:
 *
 *     SLOT_KEY_ENABLED=true npx tsx scripts/backfill-slot-keys.ts \
 *       --db COPY --source llm --two-pass --head-match --record-alias \
 *       --multi-key --apply
 *
 * SECRETS: the SQLCipher key and the API key are read in-process from a .env path and are
 * never printed, never passed on argv, never placed in an env var (G-008). Output is
 * aggregates and truncated samples only.
 *
 * TRUNCATION: an earlier version used max_output_tokens 900 and every claim over roughly
 * 900 chars returned zero triples, because the JSON array truncated, JSON.parse threw, and
 * the catch returned an empty array. A parse failure was indistinguishable from no data,
 * which is the exact defect G-032 covers. Every extraction now reports a parse status and
 * salvages complete objects from a truncated array, and the status counts are printed so
 * a degraded run can never read as a clean zero.
 *
 * Usage:
 *   node slot-key-eval.cjs structure [--root DIR] [--db PATH]
 *   node slot-key-eval.cjs text      [--pairs FILE]
 *   node slot-key-eval.cjs slots     [--pairs FILE] [--model M] [--sample N] [--max-tokens N]
 *   node slot-key-eval.cjs vocab     [--pairs FILE] [--vocab FILE] [--model M] [--sample N]
 *
 * The vocabulary is DERIVED, never read from a committed copy. --vocab is now
 * only an override for measuring a hypothetical list; leave it unset and the
 * harness asks canonicalize-batch.ts for the deployed SLOT_VOCABULARY.
 */
'use strict';
const { openCipherDb } = require('../lib/cipher-open.cjs');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

// ---------- args ----------
const argv = process.argv.slice(2);
const MODE = argv[0];
const arg = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const ROOT = arg('root', '/root/demiurge-dogfood');
const DB_PATH = arg('db', path.join(ROOT, 'data', 'dogfood.enc.db'));
const ENV_PATH = arg('env', path.join(ROOT, '.env'));
/*
 * S106. --exclude-slot name[,slot2] drops keys whose SLOT half matches, from
 * every arm and every criterion in one place.
 *
 * Why it exists: the k=all run put 416 memories under `preston::name`, past the
 * 250 over-merge bar, while `name` is half of all keys and is the least
 * discriminating slot there is. Whether the blast radius is a property of the
 * multi-key idea or only of one degenerate slot is a question worth a free read
 * before it is worth another paid run.
 *
 * It filters, it never recomputes: the criteria stay defined once, so an
 * excluded run and a full run cannot drift apart (I-413).
 */
/*
 * S106. --max-key-group N drops any key that groups MORE than N memories.
 *
 * Why, measured: the k=all run breached the 250 over-merge stop with exactly
 * ONE key, preston::name at 416, while the 8 superseding wins are carried by
 * grok, locomo, gpt, demi, lme and openai and NOT by preston. So excluding the
 * whole `name` slot throws away six of the eight wins to remove one key. A size
 * cap is the narrower instrument and is also the shape a production guard would
 * take: a key that groups half a thousand memories is not a conflict key, it is
 * a topic.
 *
 * Applied to the SAME union the blast radius is computed from, so the cap and
 * the criterion cannot disagree about what a group is.
 */
const MAX_KEY_GROUP = parseInt(String(arg('max-key-group', '0')), 10) || 0;
const EXCLUDE_SLOTS = new Set(String(arg('exclude-slot', '')).split(',').map((x) => x.trim()).filter(Boolean));
const slotOf = (k) => { const i = String(k).indexOf('::'); return i < 0 ? '' : String(k).slice(i + 2); };
const keepKey = (k) => !EXCLUDE_SLOTS.has(slotOf(k));
const EXCL_SQL = EXCLUDE_SLOTS.size === 0 ? '' :
  ' AND substr(k, instr(k, \'::\') + 2) NOT IN (' +
  [...EXCLUDE_SLOTS].map((x) => "'" + String(x).replace(/'/g, "''") + "'").join(',') + ')';
const MODEL = arg('model', 'gpt-4.1-nano');
const SAMPLE = parseInt(arg('sample', '24'), 10);
const MAX_TOKENS = parseInt(arg('max-tokens', '4000'), 10);
const PAIRS_FILE = arg('pairs', path.join(__dirname, 'labeled-pairs.json'));
const VOCAB_FILE = arg('vocab', null);
// ORDER BY RANDOM() makes two runs incomparable, which defeats an A/B between models.
// --deterministic pins the sample by id so the only variable is the thing under test.
const DETERMINISTIC = argv.includes('--deterministic');
const TEMPERATURE = parseFloat(arg('temperature', '0'));
const REPEATS = parseInt(arg('repeats', '1'), 10);
const SAMPLE_ORDER = DETERMINISTIC ? 'id' : 'RANDOM()';

if (!['structure', 'text', 'slots', 'vocab', 'stored'].includes(MODE)) {
  console.log('usage: node slot-key-eval.cjs <structure|text|slots|vocab|stored> [flags]  (see header)');
  process.exit(2);
}

// Repeats measure MODEL variance. ORDER BY RANDOM() would make them measure
// sampling variance instead, and the two are not distinguishable in the output,
// so refuse rather than report an uninterpretable number.
if (REPEATS > 1 && !DETERMINISTIC && ['slots', 'vocab'].includes(MODE)) {
  console.log('--repeats > 1 requires --deterministic, or the repeats measure sampling noise, not model noise.');
  process.exit(2);
}

// ---------- secrets, in-process only ----------
const envText = fs.readFileSync(ENV_PATH, 'utf8');
const readEnv = (k) => {
  const m = envText.match(new RegExp('^' + k + '=(.+)$', 'm'));
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
};
const DB_KEY = readEnv('DEMIURGE_DB_KEY');

// ---------- W0 spend ledger ----------
// S108: this harness held OPENAI_API_KEY in a module const and sent it straight
// at api.openai.com from TWO call sites, so it could spend without passing any
// cap. It is the only LIVE tool in that shape; six dead April bench scripts
// were retired in the same commit. The key is now obtained per call from the
// ledger, which checks the cap BEFORE reading the credential, and every
// completed call is recorded.
//
// FAIL CLOSED. If dist/llm/spend-ledger.js cannot be loaded, a spending mode
// refuses rather than reverting to a direct read. A tool that silently spends
// unmetered when its meter is missing is worse than one that never had a meter,
// because the absence reads as coverage. Build the repo, then run this.
//
// The ledger is ESM and this file is CommonJS, so it arrives through a dynamic
// import, resolved once and reused.
const SPEND_LEDGER_PATH = arg('spend-ledger', process.env.DEMIURGE_SPEND_LEDGER || null);
if (SPEND_LEDGER_PATH) process.env.DEMIURGE_SPEND_LEDGER = SPEND_LEDGER_PATH;
let LEDGER = null;
let LEDGER_ERR = null;
async function ledger() {
  if (LEDGER) return LEDGER;
  if (LEDGER_ERR) throw LEDGER_ERR;
  const url = require('url').pathToFileURL(path.join(__dirname, '../../dist/llm/spend-ledger.js')).href;
  try {
    LEDGER = await import(url);
  } catch (e) {
    LEDGER_ERR = new Error(
      'W0 spend ledger not loadable from dist (' + String(e.message).slice(0, 80) + '). ' +
      'Run npm run build before a mode that spends. Refusing rather than reading the key directly.',
    );
    throw LEDGER_ERR;
  }
  // Seed from the durable ledger so the cap holds ACROSS runs. A cap that
  // resets each process is a cap per invocation, which a loop defeats.
  if (SPEND_LEDGER_PATH) LEDGER.loadFrom(SPEND_LEDGER_PATH);
  LEDGER.setRunContext('slot-key-eval:' + MODE, 'extract');
  return LEDGER;
}

// One helper for BOTH call sites. A per-site copy is how the first wiring
// attempt missed classifyIntoVocabulary entirely.
async function openaiKey() {
  const L = await ledger();
  return { L, key: L.acquireWith('openai', () => readEnv('OPENAI_API_KEY')) };
}

// Presence only. Reads nothing, spends nothing, so the no_api_key branches keep
// behaving as they did on a checkout with no key configured.
const HAS_OPENAI_KEY = !!readEnv('OPENAI_API_KEY');

const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3-multiple-ciphers'));
function openDb() {
  // S102: the pragma order lives once, in the cipher-open helper. `driver` is
  // passed because this harness deliberately loads the binding from ANOTHER
  // checkout's node_modules via --root, and forcing it onto this repo's copy
  // would change which native module opens the file.
  return openCipherDb(DB_PATH, { readonly: true, key: DB_KEY, driver: Database });
}

// ---------- text metrics, ported verbatim from src/write/claim-similarity.ts ----------
const STOP = new Set(
  ('the and for are but not you all can her was one our out day get has him his how its may new now old see two who did yes ' +
    'that this with from they have been were said each which their will about would there what when make like time just know ' +
    'take into year your some them than then look only come over also back after use well even want because any these give ' +
    'most should very still being does such here more much many other same where why she user users me my')
    .split(' '),
);
const tok = (t) => new Set(String(t || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)));
const interSize = (a, b) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n; };
const jaccard = (a, b) => { const i = interSize(a, b); const u = a.size + b.size - i; return u ? i / u : 0; };
const overlap = (a, b) => { const m = Math.min(a.size, b.size); return m ? interSize(a, b) / m : 0; };

// ---------- extraction ----------
const SLOT_PROMPT =
  'Extract every atomic factual assertion in the text as a triple. ' +
  'subject: the entity the fact is about, lowercase, normalized, no dates or session ids. ' +
  'predicate: the SLOT the fact fills, lowercase snake_case, phrased so that a different ' +
  'statement giving a different value for the same slot would use the identical predicate ' +
  '(for example primary_memory_store, deployed_commit, container_status). ' +
  'object: the value filling that slot, short. ' +
  'Skip pure narrative with no entity-slot-value shape. ' +
  'Return ONLY a JSON array of {"subject","predicate","object"}. No prose, no code fences.';

/** Attach temperature unless it is negative, which means omit the field. */
function withTemp(body) {
  if (TEMPERATURE >= 0) body.temperature = TEMPERATURE;
  return body;
}

/** Salvage complete objects from a possibly truncated JSON array. */
function salvage(text) {
  const out = [];
  const re = /\{[^{}]*\}/g;
  let m;
  while ((m = re.exec(text))) {
    try {
      const o = JSON.parse(m[0]);
      if (o && o.subject && o.predicate) out.push(o);
    } catch { /* incomplete object at the truncation point */ }
  }
  return out;
}

async function extract(claim) {
  if (!HAS_OPENAI_KEY) return { triples: [], status: 'no_api_key' };
  let d;
  let L;
  let key;
  try {
    ({ L, key } = await openaiKey());
  } catch (e) {
    // A cap refusal is NOT a transport failure and must not aggregate as one.
    // The status strings are counted and printed, so a run stopped by the cap
    // says so on its own face instead of looking like a flaky network.
    if (e && e.name === 'SpendCapReached') throw e;
    return { triples: [], status: 'ledger:' + String(e.message).slice(0, 60) };
  }
  try {
    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(withTemp({
        model: MODEL,
        instructions: SLOT_PROMPT,
        input: String(claim).slice(0, 8000),
        max_output_tokens: MAX_TOKENS,
      })),
    });
    d = await r.json();
  } catch (e) {
    return { triples: [], status: 'transport:' + String(e.message).slice(0, 40) };
  }
  // The Responses API reports input_tokens and output_tokens, not the
  // prompt_tokens and completion_tokens shape client.ts extracts. Recorded in
  // the ledger's units so a call through this harness and a call through the
  // engine are the same kind of row.
  if (d && d.usage) L.record('openai', MODEL, d.usage.input_tokens, d.usage.output_tokens);
  if (d.error) return { triples: [], status: 'api_error:' + String(d.error.message).slice(0, 40) };
  let text = '';
  for (const item of d.output || []) {
    if (item.type === 'message') for (const c of item.content || []) if (c.text) text += c.text;
  }
  const incomplete = d.status === 'incomplete';
  text = text.replace(/```json|```/g, '').trim();
  if (!text) return { triples: [], status: incomplete ? 'empty_and_incomplete' : 'empty_output' };
  try {
    const arr = JSON.parse(text);
    return { triples: Array.isArray(arr) ? arr : [], status: incomplete ? 'parsed_but_incomplete' : 'ok' };
  } catch {
    const s = salvage(text);
    return { triples: s, status: s.length ? 'salvaged_truncated' : 'unparseable' };
  }
}

// ---------- key helpers ----------
const norm = (s) => String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const keyOf = (t) => norm(t.subject) + '::' + norm(t.predicate);
const wordsOf = (s) => new Set(norm(s).split('_').filter((w) => w.length > 2));
const halfOverlap = (x, y) => {
  const A = wordsOf(x), B = wordsOf(y);
  let i = 0;
  for (const t of A) if (B.has(t)) i++;
  return i / Math.max(1, Math.min(A.size, B.size));
};
const nearKey = (a, b) => {
  const [as, ap] = a.split('::'), [bs, bp] = b.split('::');
  return halfOverlap(as, bs) >= 0.5 && halfOverlap(ap, bp) >= 0.5;
};

// ---------- Packet E: reporting over repeats ----------
/**
 * Mean and range over N observations, as one string.
 *
 * Every number this harness reports goes through here. A single-run figure is
 * not a result: this file returned 3 of 6 and then 1 of 6 on identical input,
 * and printing a bare number is what let that reach a decision.
 */
function stat(values, digits = 2) {
  if (!values.length) return 'n/a';
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const lo = Math.min(...values), hi = Math.max(...values);
  const f = (x) => (Number.isInteger(x) && digits === 0 ? String(x) : x.toFixed(digits));
  return values.length === 1
    ? `${f(mean)} [single run, NOT a result] n=1`
    : `${f(mean)} [${f(lo)}..${f(hi)}] n=${values.length}`;
}

/**
 * Packet E: canonicalize through the DEPLOYED vocabulary and entity rules.
 *
 * scripts/research/canonicalize-batch.ts exists so the measured artifact and the
 * deployed artifact cannot diverge, and until now nothing spawned it: this file
 * normalized slots with its own `norm`, which meant the acceptance numbers
 * described a vocabulary that was not the one in src/. One synchronous spawn per
 * batch, NDJSON in and out, order preserved.
 *
 * Resolved from ROOT/node_modules the same way the SQLCipher module is, because
 * the dogfood install is the one with dependencies.
 */
function canonicalizeBatch(rows) {
  if (!rows.length) return [];
  const input = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const bridge = path.join(__dirname, 'canonicalize-batch.ts');
  const res = cp.spawnSync(path.join(ROOT, 'node_modules', '.bin', 'tsx'), [bridge], {
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    // Never silently fall back to the local `norm`. A bridge failure means the
    // run is measuring something other than the deployed code, which is exactly
    // the condition this whole mechanism exists to prevent.
    throw new Error(
      `canonicalize-batch failed (status ${res.status}): ${String(res.stderr || res.error).slice(0, 300)}`,
    );
  }
  const out = res.stdout.trim().split('\n').filter((l) => l.length).map((l) => JSON.parse(l));
  if (out.length !== rows.length) {
    throw new Error(`canonicalize-batch returned ${out.length} lines for ${rows.length} inputs`);
  }
  return out;
}

/**
 * The vocabulary, from the deployed constant unless explicitly overridden.
 *
 * A committed slot-vocabulary.json would be a second copy of a closed list, and
 * a closed list that two files describe differently is not closed. The old
 * default pointed at a file that was never committed, so `vocab` mode could not
 * run at all.
 */
function loadVocabulary() {
  if (VOCAB_FILE) return JSON.parse(fs.readFileSync(VOCAB_FILE, 'utf8'));
  const res = cp.spawnSync(
    path.join(ROOT, 'node_modules', '.bin', 'tsx'),
    [path.join(__dirname, 'canonicalize-batch.ts'), '--dump-vocabulary'],
    { encoding: 'utf8' },
  );
  if (res.error || res.status !== 0) {
    throw new Error(`could not derive the vocabulary: ${String(res.stderr || res.error).slice(0, 300)}`);
  }
  return JSON.parse(res.stdout.trim());
}

function loadPairs() {
  const j = JSON.parse(fs.readFileSync(PAIRS_FILE, 'utf8'));
  return j;
}

// ---------- modes ----------
async function modeStructure() {
  const db = openDb();
  const total = db.prepare('SELECT COUNT(*) c FROM memories').get().c;
  // A swallowed failure here reads exactly like a real zero. This file's own
  // header records that defect being paid for once already, when a catch
  // returned an empty array and a parse failure became indistinguishable from
  // no data. So the reason travels with the result instead of being dropped.
  const one = (sql) => {
    try {
      return db.prepare(sql).get().c;
    } catch (err) {
      return `n/a (${String(err.message).slice(0, 60)})`;
    }
  };
  console.log('=== SUPERSESSION LINKS (what buildConflictTagMap checks first) ===');
  console.log('memories                     :', total);
  for (const [label, sql] of [
    ['supersedes populated', "SELECT COUNT(*) c FROM memories WHERE supersedes IS NOT NULL AND supersedes != ''"],
    ['conflicts_with populated', "SELECT COUNT(*) c FROM memories WHERE conflicts_with IS NOT NULL AND conflicts_with NOT IN ('','[]')"],
    ['invalid_at populated', "SELECT COUNT(*) c FROM memories WHERE invalid_at IS NOT NULL AND invalid_at != ''"],
    ['valid_from populated', "SELECT COUNT(*) c FROM memories WHERE valid_from IS NOT NULL AND valid_from != ''"],
  ]) {
    const c = one(sql);
    console.log(label.padEnd(29) + ':', c, typeof c === 'number' ? `(${((100 * c) / total).toFixed(1)} pct)` : '');
  }
  console.log('\n=== STRUCTURED TABLES ===');
  for (const t of ['assertion_triples', 'entities', 'entity_aliases', 'claims', 'claim_links', 'current_fact_cache', 'entity_index', 'extraction_log']) {
    console.log(t.padEnd(20) + ':', one(`SELECT COUNT(*) c FROM ${t}`), 'rows');
  }
  console.log('assertion_triples WITH a predicate:', one("SELECT COUNT(*) c FROM assertion_triples WHERE predicate IS NOT NULL AND predicate != ''"));

  console.log('\n=== GROUPING KEY: can a memory even be compared? ===');
  const singles = one('SELECT COUNT(*) c FROM (SELECT subject FROM memories GROUP BY subject HAVING COUNT(*) = 1)');
  const multi = one('SELECT COUNT(*) c FROM (SELECT subject FROM memories GROUP BY subject HAVING COUNT(*) >= 2)');
  console.log('distinct subjects            :', one('SELECT COUNT(DISTINCT subject) c FROM memories'));
  console.log('subjects appearing once      :', singles, `(${((100 * singles) / total).toFixed(1)} pct of the store, never comparable)`);
  console.log('subjects with 2+ memories    :', multi);
  db.close();
}

async function modeText() {
  const db = openDb();
  const P = loadPairs();
  const get = db.prepare('SELECT id, subject, claim FROM memories WHERE id = ?');
  const M = {};
  for (const [label, id] of Object.entries(P.memories)) {
    const r = get.get(id);
    if (r) M[label] = { ...r, tok: tok(r.claim) };
    else console.log(`  WARNING: labeled memory ${label} (${id}) not found in this store`);
  }
  const run = (title, pairs) => {
    console.log(`\n=== ${title} (n=${pairs.length}) ===`);
    const js = [], os = [];
    for (const [a, b] of pairs) {
      if (!M[a] || !M[b]) continue;
      const j = jaccard(M[a].tok, M[b].tok), o = overlap(M[a].tok, M[b].tok);
      js.push(j); os.push(o);
      console.log(`  ${(a + ' / ' + b).padEnd(22)} jaccard ${j.toFixed(3)}  overlap ${o.toFixed(3)}  ${M[a].claim.length}/${M[b].claim.length} chars`);
    }
    return { js, os };
  };
  const sup = run('SUPERSEDING pairs (must be caught)', P.supersedes);
  const co = run('COEXISTING pairs (must not be merged)', P.coexist);
  console.log('\n=== SEPARATION ===');
  for (const [name, s, c] of [['jaccard', sup.js, co.js], ['overlap', sup.os, co.os]]) {
    const minS = Math.min(...s), maxC = Math.max(...c);
    console.log(`  ${name.padEnd(8)} superseding min ${minS.toFixed(3)}  coexisting max ${maxC.toFixed(3)}  ${minS > maxC ? 'SEPARATES' : 'OVERLAPS, no threshold exists'}`);
    console.log(`           caught at the live 0.25 gate: ${s.filter((v) => v >= 0.25).length}/${s.length}`);
  }
  const rnd = db.prepare('SELECT claim FROM memories WHERE length(claim) > 200 ORDER BY RANDOM() LIMIT 400').all().map((r) => tok(r.claim));
  const jr = [], or_ = [];
  for (let i = 0; i + 1 < rnd.length; i += 2) { jr.push(jaccard(rnd[i], rnd[i + 1])); or_.push(overlap(rnd[i], rnd[i + 1])); }
  jr.sort((a, b) => a - b); or_.sort((a, b) => a - b);
  console.log(`\n  random-pair baseline n=${jr.length}: jaccard p95 ${jr[Math.floor(jr.length * 0.95)].toFixed(3)}, overlap p95 ${or_[Math.floor(or_.length * 0.95)].toFixed(3)}`);
  db.close();
}

async function modeSlots() {
  const db = openDb();
  const P = loadPairs();
  const get = db.prepare('SELECT id, claim FROM memories WHERE id = ?');
  const T = {};
  const statuses = new Map();
  const bump = (s) => statuses.set(s, (statuses.get(s) || 0) + 1);

  console.log(`=== EXTRACTION (${MODEL}, independent per memory, no shared vocabulary) ===`);
  console.log('  a shared vocabulary is deliberately NOT supplied: convergence is the thing under test');
  for (const [label, id] of Object.entries(P.memories)) {
    const row = get.get(id);
    if (!row) { console.log(`  WARNING: ${label} not in this store`); continue; }
    const { triples, status } = await extract(row.claim);
    bump(status);
    T[label] = triples;
    console.log(`  ${label.padEnd(10)} ${String(row.claim.length).padEnd(5)} chars -> ${String(triples.length).padEnd(3)} triples  [${status}]`);
  }

  const shared = (a, b) => {
    const A = new Set((T[a] || []).map(keyOf)), B = new Set((T[b] || []).map(keyOf));
    const exact = [...A].filter((k) => B.has(k));
    const near = exact.length ? [] : [...A].filter((k) => [...B].some((k2) => nearKey(k, k2)));
    return { exact, near };
  };
  const run = (title, pairs) => {
    console.log(`\n=== ${title} ===`);
    let e = 0, n = 0;
    for (const [a, b] of pairs) {
      const s = shared(a, b);
      if (s.exact.length) e++; else if (s.near.length) n++;
      console.log(`  ${(a + ' / ' + b).padEnd(20)} exact=${s.exact.length} near=${s.near.length}  ${(s.exact[0] || s.near[0] || '').slice(0, 46)}`);
    }
    return { e, n, total: pairs.length };
  };
  const sup = run('SUPERSEDING pairs: do they share a slot key?', P.supersedes);
  const co = run('COEXISTING pairs: they must NOT', P.coexist);

  console.log('\n=== VERDICT ===');
  console.log(`  superseding sharing a key : exact ${sup.e}/${sup.total}, near ${sup.n}/${sup.total}`);
  console.log(`  coexisting sharing a key  : exact ${co.e}/${co.total}, near ${co.n}/${co.total}   (lower is better)`);

  console.log(`\n=== CONVERGENCE on ${SAMPLE} random memories (the binding constraint) ===`);
  const rand = db.prepare('SELECT claim FROM memories WHERE length(claim) > 200 ORDER BY ' + SAMPLE_ORDER + ' LIMIT ?').all(SAMPLE);
  let withT = 0, totalT = 0;
  const preds = new Map(), subs = new Map();
  for (const r of rand) {
    const { triples, status } = await extract(r.claim);
    bump(status);
    if (triples.length) withT++;
    totalT += triples.length;
    for (const t of triples) {
      preds.set(norm(t.predicate), (preds.get(norm(t.predicate)) || 0) + 1);
      subs.set(norm(t.subject), (subs.get(norm(t.subject)) || 0) + 1);
    }
  }
  const reusedP = [...preds.values()].filter((c) => c > 1).length;
  const reusedS = [...subs.values()].filter((c) => c > 1).length;
  console.log(`  memories yielding a triple : ${withT}/${rand.length}`);
  console.log(`  triples per memory (mean)  : ${(totalT / Math.max(1, rand.length)).toFixed(1)}`);
  console.log(`  distinct predicates        : ${preds.size} across ${totalT} triples, reused ${reusedP}/${preds.size}`);
  console.log(`  distinct subjects          : ${subs.size} across ${totalT} triples, reused ${reusedS}/${subs.size}`);
  console.log(`  most reused predicates     : ${[...preds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([p, c]) => `${p}(${c})`).join(', ')}`);
  console.log(`\n  parse status counts        : ${[...statuses].map(([k, v]) => k + '=' + v).join(', ')}`);
  console.log('  a nonzero unparseable or empty_and_incomplete count means the run is DEGRADED, not clean');
  db.close();
}


async function classifyIntoVocabulary(claim, vocab) {
  const system =
    'Classify the load-bearing factual assertions in the text. For each, return the ENTITY ' +
    'the fact is about as a short canonical name (a host, service, repository, component, ' +
    'file or person). The entity is NEVER the title or summary of the note itself. ' +
    'Choose the slot from THIS CLOSED LIST and nothing else: ' + vocab.join(', ') + '. ' +
    'Use the residual slot only when no listed slot fits. ' +
    'Return AT MOST 3 triples, the most load-bearing ones. ' +
    'Return ONLY a JSON array of {"entity","slot","value"}. No prose, no code fences.';
  if (!HAS_OPENAI_KEY) return { triples: [], status: 'no_api_key' };
  let d;
  let L;
  let key;
  try {
    ({ L, key } = await openaiKey());
  } catch (e) {
    // A cap refusal is NOT a transport failure and must not aggregate as one.
    // The status strings are counted and printed, so a run stopped by the cap
    // says so on its own face instead of looking like a flaky network.
    if (e && e.name === 'SpendCapReached') throw e;
    return { triples: [], status: 'ledger:' + String(e.message).slice(0, 60) };
  }
  try {
    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(withTemp({ model: MODEL, instructions: system, input: String(claim).slice(0, 8000), max_output_tokens: 900 })),
    });
    d = await r.json();
  } catch (e) {
    return { triples: [], status: 'transport:' + String(e.message).slice(0, 40) };
  }
  // The Responses API reports input_tokens and output_tokens, not the
  // prompt_tokens and completion_tokens shape client.ts extracts. Recorded in
  // the ledger's units so a call through this harness and a call through the
  // engine are the same kind of row.
  if (d && d.usage) L.record('openai', MODEL, d.usage.input_tokens, d.usage.output_tokens);
  if (d.error) return { triples: [], status: 'api_error:' + String(d.error.message).slice(0, 40) };
  let text = '';
  for (const item of d.output || []) {
    if (item.type === 'message') for (const c of item.content || []) if (c.text) text += c.text;
  }
  const incomplete = d.status === 'incomplete';
  text = text.replace(/```json|```/g, '').trim();
  if (!text) return { triples: [], status: incomplete ? 'empty_and_incomplete' : 'empty_output' };
  try {
    return { triples: JSON.parse(text), status: incomplete ? 'parsed_but_incomplete' : 'ok' };
  } catch {
    const sal = salvage(text);
    return { triples: sal, status: sal.length ? 'salvaged_truncated' : 'unparseable' };
  }
}

/**
 * Packet E. One classification pass over the labeled pairs and the coverage
 * sample, canonicalized through the DEPLOYED vocabulary. Returns raw numbers;
 * the caller repeats it and reports mean and range.
 */
async function vocabPass(db, P, vocab, residual, statuses, bump) {
  const get = db.prepare('SELECT id, subject, claim FROM memories WHERE id = ?');

  // Extract first, canonicalize second, in ONE bridge call per pass. Doing it
  // per memory would spawn tsx 30-odd times per repeat.
  const raw = {};
  const pending = [];
  for (const [label, id] of Object.entries(P.memories)) {
    const row = get.get(id);
    if (!row) continue;
    const { triples, status } = await classifyIntoVocabulary(row.claim, vocab);
    bump(status);
    raw[label] = { triples, memorySubject: row.subject };
    for (const t of triples) {
      pending.push({ label, subject: String(t.entity ?? ''), predicate: String(t.slot ?? ''), memorySubject: row.subject });
    }
  }
  const canon = canonicalizeBatch(
    pending.map((p) => ({ subject: p.subject, predicate: p.predicate, memorySubject: p.memorySubject })),
  );

  const T = {};
  let offVocabulary = 0;
  for (let i = 0; i < pending.length; i++) {
    const p = pending[i], c = canon[i];
    // Acceptance criterion 1. The bridge coerces, so nothing off-vocabulary can
    // reach a key; what this counts is how often it had to.
    if (!vocab.includes(norm(p.predicate))) offVocabulary++;
    (T[p.label] = T[p.label] || []).push(c);
  }

  // `key` is null exactly when the DEPLOYED composition refused, so a measured
  // key and a stored key can never disagree.
  const keys = (l) => new Set((T[l] || []).map((c) => c.key).filter((k) => k));
  const slots = (l) => new Set((T[l] || []).map((c) => c.slot).filter((sl) => sl !== residual));
  const sharedCount = (pairs, fn) => {
    let hit = 0;
    for (const [a, b] of pairs) {
      const A = fn(a), B = fn(b);
      if ([...A].some((k) => B.has(k))) hit++;
    }
    return hit;
  };

  // Coverage sample.
  const rand = db
    .prepare('SELECT subject, claim FROM memories WHERE length(claim) > 200 ORDER BY ' + SAMPLE_ORDER + ' LIMIT ?')
    .all(SAMPLE);
  const covPending = [];
  let withT = 0;
  for (const r of rand) {
    const { triples, status } = await classifyIntoVocabulary(r.claim, vocab);
    bump(status);
    if (triples.length) withT++;
    for (const t of triples) {
      covPending.push({ subject: String(t.entity ?? ''), predicate: String(t.slot ?? ''), memorySubject: r.subject });
    }
  }
  const covCanon = canonicalizeBatch(covPending);
  let residualN = 0, rejected = 0;
  const entUse = new Map(), slotUse = new Set();
  for (let i = 0; i < covCanon.length; i++) {
    const c = covCanon[i];
    if (c.slot === residual) residualN++;
    else slotUse.add(c.slot);
    if (c.entityReason !== 'accepted') rejected++;
    else entUse.set(c.entityKey, (entUse.get(c.entityKey) || 0) + 1);
  }
  const distinctEnt = entUse.size;
  const reusedEnt = [...entUse.values()].filter((c) => c > 1).length;

  return {
    supKey: sharedCount(P.supersedes, keys),
    coKey: sharedCount(P.coexist, keys),
    supSlot: sharedCount(P.supersedes, slots),
    coSlot: sharedCount(P.coexist, slots),
    offVocabulary,
    memoriesClassified: withT,
    memoriesSampled: rand.length,
    triples: covCanon.length,
    residualN,
    residualPct: covCanon.length ? (100 * residualN) / covCanon.length : 0,
    coveragePct: covCanon.length ? (100 * (covCanon.length - residualN)) / covCanon.length : 0,
    slotsUsed: slotUse.size,
    titleRejected: rejected,
    distinctEnt,
    reusedEnt,
    entityReusePct: distinctEnt ? (100 * reusedEnt) / distinctEnt : 0,
  };
}

/** Provenance so a pasted result carries the conditions it was produced under. */
function provenanceHeader(extra) {
  const pairsSha = crypto.createHash('sha256').update(fs.readFileSync(PAIRS_FILE)).digest('hex').slice(0, 12);
  console.log('=== RUN PROVENANCE ===');
  console.log(`  db                 : ${DB_PATH}`);
  console.log(`  model              : ${MODEL}`);
  console.log(`  temperature        : ${TEMPERATURE < 0 ? 'omitted' : TEMPERATURE}`);
  console.log(`  repeats            : ${REPEATS}${REPEATS < 3 ? '   <- the packet asks for at least 3' : ''}`);
  console.log(`  sample order       : ${SAMPLE_ORDER}`);
  console.log(`  labeled-pairs sha  : ${pairsSha}  (${PAIRS_FILE})`);
  for (const [k, v] of Object.entries(extra || {})) console.log(`  ${k.padEnd(19)}: ${v}`);
}

async function modeVocab() {
  const db = openDb();
  const P = loadPairs();
  const vocab = loadVocabulary();
  const residual = vocab[vocab.length - 1];
  const nSup = P.supersedes.length, nCo = P.coexist.length;

  provenanceHeader({ vocabulary: `${vocab.length} slots, residual '${residual}'`, pairs: `${nSup} superseding, ${nCo} coexisting` });
  console.log('  canonicalization   : scripts/research/canonicalize-batch.ts (the DEPLOYED vocabulary)');
  if (nSup < 20 || nCo < 20) {
    console.log(`\n  WARNING: the packet asks for at least 20 pairs per class. This file has ${nSup}/${nCo}.`);
    console.log('  Run scripts/research/mine-labeled-pairs.cjs and freeze the result before deciding anything.');
  }

  const statuses = new Map();
  const bump = (x) => statuses.set(x, (statuses.get(x) || 0) + 1);

  const runs = [];
  for (let i = 0; i < REPEATS; i++) {
    process.stdout.write(`\n  pass ${i + 1} of ${REPEATS} ...`);
    runs.push(await vocabPass(db, P, vocab, residual, statuses, bump));
    process.stdout.write(' done');
  }
  const col = (f) => runs.map((r) => r[f]);

  console.log('\n\n=== ACCEPTANCE, mean [min..max] over repeats ===');
  console.log(`  1. off-vocabulary reaching a key : 0 (coercion, by construction)`);
  console.log(`     coercion fired on             : ${stat(col('offVocabulary'), 1)} emitted slots`);
  console.log(`  2. slot coverage, non-residual   : ${stat(col('coveragePct'), 1)} pct   [bar: 80]`);
  console.log(`  3. ENTITY REUSE                  : ${stat(col('entityReusePct'), 1)} pct   [bar: 40, baseline ~10]`);
  console.log(`       distinct entities           : ${stat(col('distinctEnt'), 1)}`);
  console.log(`       in 2+ memories              : ${stat(col('reusedEnt'), 1)}`);
  console.log(`  4. superseding sharing a key     : ${stat(col('supKey'), 2)} of ${nSup}   [bar: half the set]`);
  console.log(`  5. COEXISTING sharing a key      : ${stat(col('coKey'), 2)} of ${nCo}   [bar: at or below 1 in 20]`);
  console.log(`       if 5 fails, STOP. Rerun the backfill with --no-head-match before anything else.`);
  console.log(`  slot only, superseding           : ${stat(col('supSlot'), 2)} of ${nSup}`);
  console.log(`  slot only, coexisting            : ${stat(col('coSlot'), 2)} of ${nCo}   <- over-merges; not a shortcut`);
  console.log('');
  console.log(`  memories classified              : ${stat(col('memoriesClassified'), 1)} of ${SAMPLE}`);
  console.log(`  residual slot                    : ${stat(col('residualPct'), 1)} pct`);
  console.log(`  distinct slots used              : ${stat(col('slotsUsed'), 1)} of ${vocab.length}`);
  console.log(`  title rejections                 : ${stat(col('titleRejected'), 1)}`);
  console.log('  baselines: grammar 0 keys of 4772 rows; raw extraction 0/6 exact; text 0/6 at the live gate');
  console.log(`\n  parse status : ${[...statuses].map(([k, v]) => k + '=' + v).join(', ')}`);
  console.log('  a nonzero unparseable or empty_and_incomplete count means the run is DEGRADED, not clean');
  // A keyless run produces all zeros, which reads exactly like "the vocabulary
  // failed". Say which one it was, loudly, rather than leaving it to a status
  // line at the bottom.
  const clean = [...statuses].filter(([k]) => k === 'ok' || k === 'salvaged_truncated').reduce((n, [, v]) => n + v, 0);
  if (clean === 0) {
    console.log('\n  NO SUCCESSFUL CLASSIFICATION IN THIS RUN. The zeros above measure the harness,');
    console.log('  not the vocabulary. Check OPENAI_API_KEY in the --env file before reading anything.');
  }
  if (REPEATS < 3) console.log('\n  REPEATS < 3: these are not results. Rerun with --repeats 3 --deterministic.');
  db.close();
}

/**
 * Packet E. Read `assertion_triples.slot_key` back after a real backfill.
 * Packet G. Read the union of that column and `assertion_slot_keys`, and report
 * k=1 and k=all IN THE SAME RUN.
 *
 * The only mode that measures the DEPLOYED resolver. Every other mode recomputes
 * keys with this file's own `norm` and its own fetch, so none of them can see
 * the alias layer, the head-match stage or the seeder. Deterministic, no model
 * calls, so `--repeats` is meaningless here and one pass is the whole answer.
 *
 * Both arms are computed from the same store in one pass on purpose: the k=all
 * number is structurally unquotable without its own control beside it, which is
 * the reason Packet G asks for this mode change at all.
 *
 * Criterion numbering is Packet G's and is NOT inherited from Packet F. Packet F's
 * criterion 3 (entity reuse) is RETIRED: in two-pass mode a surface becomes an
 * entity only when it appears in 2 or more memories, and the metric measures the
 * share of entities appearing in 2 or more memories, so the gate and the metric
 * are the same condition and the number trends to 100 pct by construction. It is
 * still printed, for continuity, and it gates nothing.
 */
async function modeStored() {
  const db = openDb();
  const P = loadPairs();
  const nSup = P.supersedes.length, nCo = P.coexist.length;

  // Packet G. A k=all arm read against a store with no table, or an empty one,
  // produces numbers identical to k=1 and reads as a clean negative result. It is
  // not one; it is a measurement that did not happen. Say so before any figure.
  const hasTable = db.prepare(`SELECT 1 c FROM sqlite_master WHERE type='table' AND name='assertion_slot_keys'`).get() !== undefined;
  const multiRows = hasTable ? db.prepare('SELECT COUNT(*) n FROM assertion_slot_keys').get().n : 0;
  const schemaVersion = (() => {
    try { return db.prepare(`SELECT value v FROM system_metadata WHERE key='schema_version'`).get()?.v ?? 'unknown'; }
    // Same shape as the one above: a missing table and a genuinely absent row
    // both returned 'unknown', so the reason travels with the result.
    catch (err) { return `unknown (${String(err.message).slice(0, 40)})`; }
  })();

  provenanceHeader({
    note: 'reads what a real --apply backfill wrote; no model calls',
    schema_version: schemaVersion,
    assertion_slot_keys: hasTable ? `present, ${multiRows} rows` : 'ABSENT',
    excluded_slots: EXCLUDE_SLOTS.size ? [...EXCLUDE_SLOTS].join(',') + ' (EVERY figure below is filtered)' : 'none',
    max_key_group: MAX_KEY_GROUP > 0 ? `${MAX_KEY_GROUP} (keys grouping more are dropped from EVERY figure)` : 'no cap',
  });
  console.log('  --repeats is inert here: this reader is deterministic. The three repeats the');
  console.log('  acceptance asks for are three BACKFILL runs, each followed by this reader.');

  if (!hasTable) {
    console.log('\n  assertion_slot_keys is ABSENT from this store. The k=all column below is a COPY');
    console.log('  of k=1 and measures NOTHING. Run the backfill against a store whose migrations ran.');
  } else if (multiRows === 0) {
    console.log('\n  assertion_slot_keys exists but is EMPTY. k=all equals k=1 because nothing was');
    console.log('  written, not because multi-key did nothing. Re-run the backfill with');
    console.log('  --multi-key --apply --force-rewrite.');
  }

  const q1 = db.prepare('SELECT slot_key FROM assertion_triples WHERE assertion_id = ? AND slot_key IS NOT NULL');
  const qAll = hasTable
    ? db.prepare(`SELECT slot_key FROM assertion_triples WHERE assertion_id = ? AND slot_key IS NOT NULL
                  UNION
                  SELECT slot_key FROM assertion_slot_keys WHERE assertion_id = ?`)
    : null;
  // S106: keys above the cap, computed from the same union as criterion 6.
  const OVERSIZED = new Set();
  if (MAX_KEY_GROUP > 0) {
    const capSql = hasTable
      ? `SELECT k, COUNT(*) c FROM (SELECT DISTINCT assertion_id a, slot_key k FROM assertion_triples WHERE slot_key IS NOT NULL
         UNION SELECT assertion_id a, slot_key k FROM assertion_slot_keys) GROUP BY k HAVING c > ?`
      : `SELECT k, COUNT(*) c FROM (SELECT DISTINCT assertion_id a, slot_key k FROM assertion_triples WHERE slot_key IS NOT NULL) GROUP BY k HAVING c > ?`;
    for (const r of db.prepare(capSql).all(MAX_KEY_GROUP)) OVERSIZED.add(r.k);
  }
  const underCap = (k) => !OVERSIZED.has(k);

  const keys1 = (label) => {
    const id = P.memories[label];
    return new Set(id ? q1.all(id).map((r) => r.slot_key).filter(keepKey).filter(underCap) : []);
  };
  const keysAll = (label) => {
    const id = P.memories[label];
    if (!id) return new Set();
    return qAll === null ? keys1(label) : new Set(qAll.all(id, id).map((r) => r.slot_key).filter(keepKey).filter(underCap));
  };

  const missing = Object.entries(P.memories).filter(([, id]) => !db.prepare('SELECT 1 c FROM memories WHERE id = ?').get(id));
  if (missing.length) console.log(`\n  WARNING: ${missing.length} labeled memories are absent from this store`);

  /**
   * Metrics defined before they are read (I-386):
   *   bothKeyed  pairs where BOTH sides carry at least one key.
   *   shared     pairs whose key sets intersect. Necessarily a subset of bothKeyed.
   *   agreement  shared / bothKeyed. `n/a` when bothKeyed is 0, never 0 pct: a
   *              coverage failure and a disagreement are different failures and a
   *              joint number cannot tell them apart.
   */
  const run = (title, pairs, keyFn) => {
    let shared = 0, bothKeyed = 0;
    console.log(`\n=== ${title} ===`);
    for (const [a, b] of pairs) {
      const A = keyFn(a), B = keyFn(b);
      if (A.size > 0 && B.size > 0) bothKeyed++;
      const inter = [...A].filter((k) => B.has(k));
      if (inter.length) shared++;
      console.log(`  ${(a + ' / ' + b).padEnd(24)} |A|=${A.size} |B|=${B.size} shared=${inter.length}  ${inter.slice(0, 2).join(', ').slice(0, 44)}`);
    }
    return { shared, bothKeyed };
  };

  const sup1 = run('SUPERSEDING, k=1 (stored column, arm-F comparable)', P.supersedes, keys1);
  const supAll = run('SUPERSEDING, k=all (column + assertion_slot_keys)', P.supersedes, keysAll);
  const co1 = run('COEXISTING, k=1', P.coexist, keys1);
  const coAll = run('COEXISTING, k=all', P.coexist, keysAll);

  // Criterion 7, over the 96 labeled memories, both arms.
  const labels = Object.keys(P.memories);
  const meanKeys = (keyFn) => labels.reduce((n, l) => n + keyFn(l).size, 0) / Math.max(1, labels.length);
  const keyedMemories = (keyFn) => labels.filter((l) => keyFn(l).size > 0).length;

  /*
   * Criterion 6. Distinct MEMORIES per key, over the union.
   *
   * Memories, not rows: assertion_triples holds one row per TRIPLE and
   * assertion_slot_keys one per (memory, key), so a single "row count" would mix
   * two different units. Memories per key is also the population a conflict check
   * would compare, which is what the 250 bar protects. The packet's `preston::name`
   * at 204 is the TRIPLE ROW figure and is printed separately, below.
   */
  const unionSql = hasTable
    ? `SELECT DISTINCT assertion_id a, slot_key k FROM assertion_triples WHERE slot_key IS NOT NULL
       UNION
       SELECT assertion_id a, slot_key k FROM assertion_slot_keys`
    : `SELECT DISTINCT assertion_id a, slot_key k FROM assertion_triples WHERE slot_key IS NOT NULL`;
  const groupsRaw = db.prepare(`SELECT k key, COUNT(*) n FROM (${unionSql}) WHERE 1=1${EXCL_SQL} GROUP BY k ORDER BY n DESC, k`).all();
  // S106: the cap has to reach criterion 6 too. The provenance header says the
  // dropped keys leave EVERY figure, and a header that overstates its own
  // filter is the defect this harness exists to catch.
  //
  // A capped radius is TRUE BY CONSTRUCTION and is labelled as such below: it
  // reports what survives the guard, never that the key was safe on its own.
  const groups = MAX_KEY_GROUP > 0 ? groupsRaw.filter((g) => g.n <= MAX_KEY_GROUP) : groupsRaw;
  const cappedAway = groupsRaw.length - groups.length;
  const largest = groups.length ? groups[0].n : 0;
  const capNote = MAX_KEY_GROUP > 0
    ? `  (TRUE BY CONSTRUCTION: ${cappedAway} key(s) over ${MAX_KEY_GROUP} were dropped by the cap, largest of those ${groupsRaw.length ? groupsRaw[0].n : 0})`
    : '';
  const BUCKETS = [1, 2, 5, 10, 25, 50, 100, 250, Infinity];
  const BUCKET_LABELS = ['1', '2', '3-5', '6-10', '11-25', '26-50', '51-100', '101-250', '>250'];
  const hist = new Array(BUCKETS.length).fill(0);
  for (const g of groups) hist[BUCKETS.findIndex((b) => g.n <= b)]++;

  const topRows = db.prepare(`SELECT slot_key key, COUNT(*) n FROM assertion_triples
      WHERE slot_key IS NOT NULL GROUP BY slot_key ORDER BY n DESC, slot_key LIMIT 10`).all();

  const ents = db.prepare(`SELECT COUNT(*) distinct_ent, SUM(CASE WHEN n >= 2 THEN 1 ELSE 0 END) reused
      FROM (SELECT substr(k, 1, instr(k, '::') - 1) e, COUNT(DISTINCT a) n FROM (${unionSql}) WHERE 1=1${EXCL_SQL} GROUP BY e)`).get();

  const cov = db.prepare(`SELECT COUNT(*) total, SUM(CASE WHEN slot_key IS NOT NULL THEN 1 ELSE 0 END) keyed FROM assertion_triples`).get();

  const pctOr = (num, den) => (den === 0 ? '   n/a' : `${((100 * num) / den).toFixed(1)}%`.padStart(6));
  const col = (v) => String(v).padStart(8);

  console.log('\n=== ACCEPTANCE, k=1 (control) vs k=all, SAME RUN, SAME STORE ===');
  console.log('                                            k=1     k=all    bar');
  console.log(`  2. superseding, both sides keyed  : ${col(`${sup1.bothKeyed}/${nSup}`)} ${col(`${supAll.bothKeyed}/${nSup}`)}    >= 18 of 24`);
  console.log(`  3. superseding sharing a key      : ${col(`${sup1.shared}/${nSup}`)} ${col(`${supAll.shared}/${nSup}`)}    >= 8 of 24   <- decides the packet`);
  console.log(`  4. agreement (shared / both-keyed): ${pctOr(sup1.shared, sup1.bothKeyed).padStart(8)} ${pctOr(supAll.shared, supAll.bothKeyed).padStart(8)}    report only`);
  console.log(`  5. coexisting sharing a key       : ${col(`${co1.shared}/${nCo}`)} ${col(`${coAll.shared}/${nCo}`)}    <= 1 of 24`);
  console.log(`       over both-keyed pairs        : ${col(`${co1.shared}/${co1.bothKeyed}`)} ${col(`${coAll.shared}/${coAll.bothKeyed}`)}`);
  console.log(`  7. mean keys per labeled memory   : ${col(meanKeys(keys1).toFixed(2))} ${col(meanKeys(keysAll).toFixed(2))}    report; probe 1.27`);
  console.log(`     labeled memories keyed at all  : ${col(`${keyedMemories(keys1)}/${labels.length}`)} ${col(`${keyedMemories(keysAll)}/${labels.length}`)}`);

  // Criterion 5's guard. A zero earned by nothing being keyed is not a guard, and
  // that is exactly how Packet D passed this criterion while keying zero rows.
  if (coAll.bothKeyed > 0 && coAll.shared > 1) {
    console.log('\n  CRITERION 5 FAILED. Stop. Rerun the backfill with --no-head-match and compare');
    console.log('  BEFORE changing anything else.');
  } else if (coAll.bothKeyed < supAll.bothKeyed / 2) {
    console.log(`\n  criterion 5 passed with only ${coAll.bothKeyed} of ${nCo} coexisting pairs both-keyed.`);
    console.log('  That is a coverage artifact, not a guard. Read it as "not measured", not "passed".');
  }

  console.log('\n=== CRITERION 6: blast radius (union, distinct MEMORIES per key) ===');
  console.log(`  largest key group           : ${largest}${largest > 250 ? '   <- STOP AND REPORT, above the 250 bar' : '   [bar: stop above 250]'}`);
  if (capNote) console.log(capNote);
  console.log(`  top ten keys                : ${groups.slice(0, 10).map((g) => `${g.key}(${g.n})`).join(', ') || 'none'}`);
  console.log(`  group sizes                 : ${BUCKET_LABELS.map((l, i) => (hist[i] ? `${l}:${hist[i]}` : null)).filter(Boolean).join(', ') || 'none'}`);
  console.log(`  top ten by TRIPLE ROW, column only: ${topRows.map((t) => `${t.key}(${t.n})`).join(', ') || 'none'}`);
  console.log("       two units, apart on purpose. The packet's preston::name at 204 is this second one.");

  console.log('\n=== CONTINUITY, GATES NOTHING ===');
  console.log(`  column key coverage         : ${cov.keyed || 0} of ${cov.total} triple rows (${((100 * (cov.keyed || 0)) / Math.max(1, cov.total)).toFixed(1)} pct)`);
  console.log(`  entity reuse (union)        : ${(ents.distinct_ent ? (100 * ents.reused) / ents.distinct_ent : 0).toFixed(1)} pct, ${ents.distinct_ent || 0} distinct / ${ents.reused || 0} reused`);
  console.log('       Packet F criterion 3, RETIRED: in two-pass the gate and the metric are the');
  console.log('       same condition, so it trends to 100 pct by construction. Do not reinstate it.');
  db.close();
}

(async () => {
  if (MODE === 'structure') await modeStructure();
  else if (MODE === 'text') await modeText();
  else if (MODE === 'vocab') await modeVocab();
  else if (MODE === 'stored') await modeStored();
  else await modeSlots();
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
