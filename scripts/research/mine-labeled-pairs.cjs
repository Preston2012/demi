#!/usr/bin/env node
/**
 * Packet E, Change 0: mine a labeled set worth measuring against.
 *
 * THE PROBLEM WITH THE FILE THIS REPLACES. scripts/research/labeled-pairs.json
 * holds six pairs per class, hand labeled by the person who also WROTE the
 * memories, and it says so in its own `_provenance`. Packet D's as-built already
 * recorded that the ceiling on that set is 5 of 6 rather than 6 of 6, because
 * one pair conflicts by inference and no (entity, slot) key can catch it. Six
 * self-labeled pairs cannot accept or reject anything, and every acceptance
 * criterion in Packet E rests on them.
 *
 * THE INSIGHT. The store labels itself. It contains explicit self-corrections:
 * a memory that says `CORRECTION TO MY OWN CLAIM` and then names the claim it
 * overturns is ground truth that nobody had to judge. That is a superseding pair
 * with provenance attached, and it is free.
 *
 * WHAT THIS DOES AND DOES NOT DO. It emits CANDIDATES to a separate file. It
 * never overwrites labeled-pairs.json. Superseding candidates are strong (the
 * memory names its own retraction); coexisting candidates are WEAK by
 * construction, because "shares a subject and is not a correction" is a
 * heuristic, not evidence, and every one of them needs a human to confirm. The
 * output marks the two classes differently so that distinction survives into the
 * frozen file.
 *
 * READ ONLY, AND DELIBERATELY NOT VIA SqliteMemoryRepository. `initialize()`
 * runs `runMigrations(db)`, which is a schema change to the working brain. This
 * opens the file with `readonly: true` and touches nothing. CommonJS for the
 * same reason slot-key-eval.cjs is: it loads the dogfood install's native
 * SQLCipher module by absolute path.
 *
 * SECRETS: the SQLCipher key is read in-process from a .env path and is never
 * printed, never passed on argv, never placed in an env var (G-008).
 *
 * Usage:
 *   node scripts/research/mine-labeled-pairs.cjs [--root DIR] [--db PATH] [--env PATH]
 *                                                [--out PATH] [--target N] [--window-days N]
 *
 * Then: read the candidates, delete the wrong ones, merge into
 * labeled-pairs.json, and FREEZE it before any acceptance run. The harness
 * prints the file's sha in its provenance header so a result can be traced to
 * the exact set it was measured against.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { openCipherDb } = require('../lib/cipher-open.cjs');

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const ROOT = arg('root', '/root/demiurge-dogfood');
const DB_PATH = arg('db', path.join(ROOT, 'data', 'dogfood.enc.db'));
const ENV_PATH = arg('env', path.join(ROOT, '.env'));
const OUT = arg('out', path.join(__dirname, 'labeled-pairs.candidates.json'));
const TARGET = parseInt(arg('target', '20'), 10);
// A correction overturns something recent. Beyond this the "same subject" signal
// is too weak to be a retraction rather than an unrelated later fact.
const WINDOW_DAYS = parseInt(arg('window-days', '120'), 10);

// ---------- secrets, in-process only ----------
const envText = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
const readEnv = (k) => {
  const m = envText.match(new RegExp('^' + k + '=(.+)$', 'm'));
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
};
const DB_KEY = readEnv('DEMIURGE_DB_KEY');

const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3-multiple-ciphers'));
function openDb() {
  const // S102: pragma order lives once, in the cipher-open helper.
 db = openCipherDb(DB_PATH, { readonly: true, key: DB_KEY, driver: Database });
  return db;
}

/**
 * A memory that announces it is overturning something.
 *
 * Ordered strongest first, and the strength ordering is carried into the output
 * so a reviewer can triage. `CORRECTION TO MY OWN CLAIM` is an explicit protocol
 * marker; `I was wrong` is a phrase that can appear in a memory ABOUT being
 * wrong without that memory being a retraction.
 */
const MARKERS = [
  { re: /CORRECTION TO MY OWN CLAIM/i, strength: 'explicit' },
  { re: /\bretract(?:ing|ed|ion)\b/i, strength: 'explicit' },
  { re: /\bsupersedes?\b/i, strength: 'explicit' },
  { re: /\bdoes not hold\b/i, strength: 'strong' },
  { re: /\bno longer (?:true|holds|the case|accurate)\b/i, strength: 'strong' },
  { re: /\bI was wrong\b/i, strength: 'strong' },
  { re: /\bcorrection\b/i, strength: 'weak' },
  { re: /\bactually,? (?:it|the|this)\b/i, strength: 'weak' },
];

const STOP = new Set(
  ('the and for are but not you all can her was one our out day get has him his how its may new now old see two who did yes ' +
    'that this with from they have been were said each which their will about would there what when make like time just know ' +
    'take into year your some them than then look only come over also back after use well even want because any these give ' +
    'most should very still being does such here more much many other same where why she user users me my not was were')
    .split(' '),
);
const tok = (t) =>
  new Set(
    String(t || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
const overlap = (a, b) => {
  let i = 0;
  for (const x of a) if (b.has(x)) i++;
  return i / Math.max(1, Math.min(a.size, b.size));
};

function markerFor(claim) {
  for (const m of MARKERS) if (m.re.test(claim)) return m;
  return null;
}

/** The sentence carrying the marker, as evidence a reviewer can read without the store. */
function spanFor(claim, re) {
  const sentences = String(claim).split(/(?<=[.!?])\s+/);
  const hit = sentences.find((s) => re.test(s));
  return (hit || String(claim)).trim().slice(0, 240);
}

function main() {
  const db = openDb();
  const rows = db
    .prepare(
      `SELECT id, subject, claim, created_at, valid_from
         FROM memories
        WHERE deleted_at IS NULL AND claim IS NOT NULL
        ORDER BY created_at`,
    )
    .all();
  console.log(`scanned ${rows.length} memories from ${DB_PATH}`);

  const bySubject = new Map();
  for (const r of rows) {
    const s = String(r.subject || '').toLowerCase();
    if (!bySubject.has(s)) bySubject.set(s, []);
    bySubject.get(s).push(r);
  }

  const corrections = rows.map((r) => ({ r, m: markerFor(String(r.claim)) })).filter((x) => x.m);
  console.log(`self-labeling memories: ${corrections.length}`);

  // --- superseding ---------------------------------------------------------
  // A correction supersedes the most recent EARLIER memory on the same subject
  // that it actually overlaps in wording. Most recent, because a correction
  // overturns the standing claim, not the whole history.
  const memories = {};
  const supersedes = [];
  const pairProvenance = {};
  const label = (r, hint) => {
    const base = `${hint}_${String(r.id).slice(0, 6)}`;
    memories[base] = r.id;
    return base;
  };

  const windowMs = WINDOW_DAYS * 24 * 60 * 60 * 1000;
  for (const { r, m } of corrections) {
    const peers = bySubject.get(String(r.subject || '').toLowerCase()) || [];
    const tNew = Date.parse(r.valid_from || r.created_at);
    const claimTokens = tok(r.claim);

    let best = null;
    for (const p of peers) {
      if (p.id === r.id) continue;
      const tOld = Date.parse(p.valid_from || p.created_at);
      if (!(tOld < tNew)) continue;
      if (Number.isFinite(tNew) && Number.isFinite(tOld) && tNew - tOld > windowMs) continue;
      // The correction must be ABOUT the older claim, not merely later than it.
      // A bare subject match would pair every correction with every prior note.
      const ov = overlap(claimTokens, tok(p.claim));
      if (ov < 0.25) continue;
      if (best === null || tOld > best.t) best = { p, t: tOld, ov };
    }
    if (best === null) continue;

    const a = label(r, 'corr');
    const b = label(best.p, 'prior');
    supersedes.push([a, b]);
    pairProvenance[`${a}|${b}`] = {
      source: 'self-labeled',
      strength: m.strength,
      marker: m.re.source,
      span: spanFor(r.claim, m.re),
      overlap: Number(best.ov.toFixed(3)),
      note: 'the newer memory announces it overturns something; confirm it overturns THIS one',
    };
    if (supersedes.length >= TARGET) break;
  }

  // --- coexisting ---------------------------------------------------------
  // WEAK BY CONSTRUCTION. "Same subject, neither is a correction, low wording
  // overlap" is a heuristic for two facts that fill different slots. Every one
  // of these needs a human. They are emitted so the reviewer has candidates to
  // work from, not so they can be pasted in unread.
  const correctionIds = new Set(corrections.map((x) => x.r.id));
  const coexist = [];
  for (const [, peers] of bySubject) {
    if (peers.length < 2) continue;
    for (let i = 0; i < peers.length && coexist.length < TARGET; i++) {
      for (let j = i + 1; j < peers.length && coexist.length < TARGET; j++) {
        const x = peers[i], y = peers[j];
        if (correctionIds.has(x.id) || correctionIds.has(y.id)) continue;
        const ov = overlap(tok(x.claim), tok(y.claim));
        // Low overlap on a shared subject is the signal: two facts about one
        // entity that say different things. High overlap suggests near duplicates.
        if (ov > 0.2) continue;
        const a = label(x, 'co');
        const b = label(y, 'co');
        coexist.push([a, b]);
        pairProvenance[`${a}|${b}`] = {
          source: 'heuristic-UNCONFIRMED',
          overlap: Number(ov.toFixed(3)),
          note: 'CONFIRM BY HAND. Shared subject and low wording overlap is a guess, not evidence.',
        };
      }
    }
    if (coexist.length >= TARGET) break;
  }

  const whatEachSays = {};
  for (const [lbl, id] of Object.entries(memories)) {
    const r = rows.find((x) => x.id === id);
    if (r) whatEachSays[lbl] = `${String(r.valid_from || r.created_at).slice(0, 10)}: ${String(r.claim).slice(0, 160)}`;
  }

  const out = {
    _provenance:
      `Mined by scripts/research/mine-labeled-pairs.cjs from ${path.basename(DB_PATH)}. CANDIDATES, NOT LABELS. ` +
      `Superseding pairs come from memories that name their own retraction, which is ground truth nobody judged; ` +
      `confirm that each one overturns the SPECIFIC memory it was paired with. Coexisting pairs are heuristic and ` +
      `every one needs a human. Prune this file, merge it into labeled-pairs.json, and FREEZE before any run.`,
    _mined_at_window_days: WINDOW_DAYS,
    memories,
    _what_each_says: whatEachSays,
    supersedes,
    coexist,
    _pair_provenance: pairProvenance,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');

  const byStrength = {};
  for (const v of Object.values(pairProvenance)) {
    if (v.strength) byStrength[v.strength] = (byStrength[v.strength] || 0) + 1;
  }
  console.log(`\nwrote ${OUT}`);
  console.log(`  superseding candidates : ${supersedes.length}  (${Object.entries(byStrength).map(([k, v]) => k + '=' + v).join(', ') || 'none'})`);
  console.log(`  coexisting candidates  : ${coexist.length}  <- ALL UNCONFIRMED`);
  if (supersedes.length < TARGET) {
    console.log(`\n  WARNING: found ${supersedes.length} of the ${TARGET} superseding pairs the packet asks for.`);
    console.log('  Widen --window-days, or accept the smaller set and say so in _provenance.');
  }
  console.log('\n  This file is NOT labeled-pairs.json and must not be renamed into place unread.');
  db.close();
}

try {
  main();
} catch (e) {
  console.error('FAILED:', e.message);
  process.exit(1);
}
