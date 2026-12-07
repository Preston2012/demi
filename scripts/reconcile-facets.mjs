// reconcile-facets.mjs: why the audit says 1764 and the backfill says 1714.
//
// Two counts of "affected" that do not reconcile is the shape finding.py R3
// refuses, and an explanation offered instead of a check is exactly what this
// repo spent a session removing. So this computes both sets and their
// difference rather than reasoning about them.
//
//   A = rows where the OLD kind pattern matches and the NEW one does not.
//       Pure pattern disagreement, which is what the audit counted.
//   B = rows where a fresh buildFacet differs from what is stored.
//       Full recomputation, which is what the backfill would write.
//
// A and B are not the same question. A row can sit in A and not B when an
// earlier KIND_PATTERNS arm already won, so its stored kind was never identity
// and recomputing changes nothing. A row can sit in B and not A when something
// unrelated to `from` drifted. Both directions get printed with samples.
//
// READ ONLY, against a COPY.
import { existsSync } from 'node:fs';
import process from 'node:process';
import { createRequire } from 'node:module';
const { openCipherDb } = createRequire(import.meta.url)('./lib/cipher-open.cjs');

const store = process.argv[2];
if (!store || !existsSync(store)) {
  console.log('usage: node reconcile-facets.mjs /path/to/COPY.db');
  process.exit(2);
}

const OLD_KIND =
  /\b(born|age|name is|goes by|identifies as|nationality|ethnicity|gender|pronouns|lives in|moved to|from|grew up|raised in|hometown|citizen)\b/i;
const FROM_LOCATION = String.raw`(?:is|are|am|was|were|m|s|re|originally|hails)\s+from`;
const NEW_KIND = new RegExp(
  String.raw`\b(born|age|name is|goes by|identifies as|nationality|ethnicity|gender|pronouns|lives in|moved to|grew up|raised in|hometown|citizen|` +
    FROM_LOCATION +
    String.raw`)\b`,
  'i',
);

let buildFacet;
try {
  ({ buildFacet } = await import('../dist/write/facets.js'));
} catch (err) {
  console.log(`REFUSED: could not load the built writer: ${err.message}`);
  process.exit(1);
}
const Database = (await import('better-sqlite3-multiple-ciphers')).default;
const key = process.env.DEMIURGE_DB_KEY;
if (!key) {
  console.log('REFUSED: DEMIURGE_DB_KEY is not set');
  process.exit(1);
}

// S102: pragma order lives once, in the cipher-open helper.
const db = openCipherDb(store, { readonly: true, key: key.trim(), driver: Database });

const rows = db
  .prepare(
    `SELECT f.fact_id, f.fact_kind, f.slot_group, f.slot_key,
            m.id, m.claim, m.subject, m.created_at, m.valid_from
     FROM fact_facets f JOIN memories m ON m.id = f.fact_id`,
  )
  .all();
db.close();

const inA = [];
const inB = [];
const both = [];
const onlyA = [];
const onlyB = [];

for (const r of rows) {
  const a = OLD_KIND.test(r.claim) && !NEW_KIND.test(r.claim);
  const fresh = buildFacet({
    id: r.id,
    claim: r.claim,
    subject: r.subject,
    createdAt: r.created_at,
    validFrom: r.valid_from ?? null,
    embedding: null,
  });
  const b =
    fresh.fact_kind !== r.fact_kind ||
    (fresh.slot_group ?? null) !== (r.slot_group ?? null) ||
    (fresh.slot_key ?? null) !== (r.slot_key ?? null);
  if (a) inA.push(r);
  if (b) inB.push(r);
  if (a && b) both.push(r);
  if (a && !b) onlyA.push({ r, fresh });
  if (b && !a) onlyB.push({ r, fresh });
}

console.log(`rows joined to a claim: ${rows.length}`);
console.log(`A, pattern disagreement only:      ${inA.length}`);
console.log(`B, full recomputation differs:     ${inB.length}`);
console.log(`A and B:                           ${both.length}`);
console.log(`A not B, pattern moved, row would not change: ${onlyA.length}`);
console.log(`B not A, row changes for another reason:      ${onlyB.length}`);
console.log(`check: A = (A and B) + (A not B) -> ${both.length + onlyA.length} vs ${inA.length}`);
console.log(`check: B = (A and B) + (B not A) -> ${both.length + onlyB.length} vs ${inB.length}`);

const kinds = new Map();
for (const { r } of onlyA) kinds.set(r.fact_kind, (kinds.get(r.fact_kind) ?? 0) + 1);
console.log('  A not B, stored fact_kind that already won:');
for (const [k, n] of [...kinds].sort((x, y) => y[1] - x[1])) console.log(`    ${k}: ${n}`);

console.log('  B not A, sample:');
for (const { r, fresh } of onlyB.slice(0, 5)) {
  console.log(
    `    ${r.fact_kind}/${r.slot_group}/${r.slot_key} -> ${fresh.fact_kind}/${fresh.slot_group}/${fresh.slot_key}  ${String(r.claim).slice(0, 58)}`,
  );
}
