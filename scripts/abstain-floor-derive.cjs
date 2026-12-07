#!/usr/bin/env node
/**
 * Re-derive the two framing relevance floors used by src/inject/steering.ts.
 *
 * WHY THIS EXISTS. `abstain` used to be `payload.memories.length === 0` alone.
 * Nearest-neighbour search always returns its top-k, so on a populated store
 * that count is never zero and the abstain path was unreachable. The floors
 * that replaced it are derived from the store, not asserted, and this script is
 * how they are re-derived when the corpus changes shape.
 *
 * METHOD. Two labelled arms of equal size go through the real search path
 * against a live engine: questions the store can answer, and general world
 * knowledge it has never held. Record the top-1 score for each. The abstain
 * floor is the largest cut with ZERO false abstains on the answerable arm. The
 * thin floor sits just above the highest unanswerable score observed. The band
 * between them is where both classes appear, and "thin" is the honest word for
 * it. A false abstain is the worse error for a memory engine, so the lower edge
 * is set by the answerable minimum rather than by the catch rate.
 *
 * CONTAMINATION RULE, learned the hard way. No probe string may already exist
 * in the store. The first S93 run was poisoned by a note written earlier in the
 * same session that quoted a gibberish probe verbatim, so the gibberish scored
 * 0.785 against the note about the gibberish. Write the arms first, or check
 * them against the store, and never reuse a probe you have described in text.
 *
 * USAGE
 *   node scripts/abstain-floor-derive.cjs <engine-url> <token-file> <user-id>
 * Example
 *   node scripts/abstain-floor-derive.cjs http://127.0.0.1:3110 /path/to/token-file claude
 *
 * The token is read in-process from the file. It is never passed on argv and
 * never printed.
 */
const fs = require('fs');

const BASE = process.argv[2] || 'http://127.0.0.1:3110';
const TOKEN_FILE = process.argv[3];
const USER = process.argv[4] || 'claude';

if (!TOKEN_FILE) {
  console.error('usage: node scripts/abstain-floor-derive.cjs <engine-url> <token-file> [user-id]');
  process.exit(2);
}

const ARMS_FILE = process.env.ABSTAIN_ARMS_FILE || '';
let ANSWERABLE = [];
let UNANSWERABLE = [];

if (ARMS_FILE) {
  const arms = JSON.parse(fs.readFileSync(ARMS_FILE, 'utf8'));
  ANSWERABLE = arms.answerable;
  UNANSWERABLE = arms.unanswerable;
} else {
  console.error('Set ABSTAIN_ARMS_FILE to a JSON file: {"answerable": [...], "unanswerable": [...]}');
  console.error('The arms are corpus-specific. There is no useful default, and a stale default');
  console.error('would produce a confident wrong number, which is worse than no number.');
  process.exit(2);
}

if (ANSWERABLE.length < 20 || UNANSWERABLE.length < 20) {
  console.error(`Refusing to derive from ${ANSWERABLE.length}/${UNANSWERABLE.length} probes. Use at least 20 per arm.`);
  process.exit(2);
}

const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
const H = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

async function topScore(query) {
  const res = await fetch(`${BASE}/api/v1/memory/search`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ query, user_id: USER, limit: 5 }),
  });
  if (!res.ok) return null;
  const json = await res.json();
  const memories = json?.payload?.memories ?? json?.memories ?? [];
  const scores = memories.map((m) => m.score).filter((s) => typeof s === 'number');
  return scores.length ? Math.max(...scores) : null;
}

function describe(label, values) {
  const s = [...values].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  console.log(
    `  ${label.padEnd(13)} n=${s.length} min ${s[0].toFixed(4)} p10 ${at(0.1).toFixed(4)} ` +
      `median ${at(0.5).toFixed(4)} p90 ${at(0.9).toFixed(4)} max ${s[s.length - 1].toFixed(4)}`,
  );
  return s;
}

(async () => {
  const a = [];
  const u = [];
  for (const q of ANSWERABLE) {
    const t = await topScore(q);
    if (t !== null) a.push(t);
  }
  for (const q of UNANSWERABLE) {
    const t = await topScore(q);
    if (t !== null) u.push(t);
  }
  if (a.length === 0 || u.length === 0) {
    console.error('One arm returned no scores. Check the engine URL, the token and the user id.');
    process.exit(1);
  }

  console.log('distributions');
  const as = describe('answerable', a);
  const us = describe('unanswerable', u);

  console.log('');
  console.log('cut       false abstains        unanswerable caught');
  const cuts = [...new Set([...as, ...us].map((v) => Math.round(v * 1000) / 1000))].sort((x, y) => x - y);
  let derivedAbstain = null;
  for (const cut of cuts) {
    const fa = as.filter((v) => v < cut).length;
    const caught = us.filter((v) => v < cut).length;
    if (fa === 0) derivedAbstain = cut;
    if (fa <= 2) {
      console.log(
        `  ${cut.toFixed(4)}    ${String(fa).padStart(2)} of ${as.length}            ` +
          `${String(caught).padStart(2)} of ${us.length} (${((100 * caught) / us.length).toFixed(0)}pct)`,
      );
    }
  }

  const derivedThin = Math.ceil(us[us.length - 1] * 100) / 100;
  console.log('');
  console.log('DERIVED');
  console.log(`  DEMIURGE_ABSTAIN_SCORE_FLOOR = ${derivedAbstain === null ? 'NONE POSSIBLE' : derivedAbstain.toFixed(2)}`);
  console.log(`    largest cut with zero false abstains on the answerable arm`);
  console.log(`  DEMIURGE_THIN_SCORE_FLOOR    = ${derivedThin.toFixed(2)}`);
  console.log(`    rounded up from the highest unanswerable score observed, ${us[us.length - 1].toFixed(4)}`);
  console.log('');
  console.log('Run this twice. Retrieval is deterministic, so two passes must agree exactly.');
  console.log('If they do not, something is writing to the store between runs and the number is not trustworthy.');
})();
