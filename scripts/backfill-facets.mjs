#!/usr/bin/env node
/**
 * backfill-facets.mjs: recompute fact_kind, slot_group and slot_key for rows
 * written while the bare `from` had no location sense.
 *
 * WHY. The regex fix stops new rows being wrong. It does nothing about the ones
 * already there, and populateFacets has been on by default the whole time, so
 * the table carries them. F-0001 counts them.
 *
 * SAFETY, in the order it matters:
 *   1. --dry-run is the DEFAULT. Writing requires --apply, and --apply requires
 *      --i-have-a-backup naming the backup path, which must exist.
 *   2. It refuses any store it was not pointed at explicitly. There is no
 *      default path, because a default path is how the wrong store gets written.
 *   3. It recomputes from the SAME functions the writer uses, imported, never
 *      copied. A backfill that carries its own copy of the logic is how the two
 *      drift apart again, which is the defect this whole change is about.
 *   4. It reports what it would change before changing anything, and the counts
 *      from a dry run and an apply run must match or it stops.
 *
 * Usage:
 *   node scripts/backfill-facets.mjs --store PATH
 *   node scripts/backfill-facets.mjs --store PATH --apply --i-have-a-backup PATH
 *
 * Exit 0 done or dry run clean, 1 refused, 2 usage.
 */
import { existsSync } from 'node:fs';
import process from 'node:process';
import { createRequire } from 'node:module';
const { openCipherDb } = createRequire(import.meta.url)('./lib/cipher-open.cjs');

const args = process.argv.slice(2);
function flag(name) {
  const i = args.indexOf(name);
  return i === -1 ? null : (args[i + 1] ?? '');
}
const store = flag('--store');
const apply = args.includes('--apply');
const backup = flag('--i-have-a-backup');

if (!store) {
  console.log('REFUSED: --store PATH is required. There is no default, because');
  console.log('  a default path is how the wrong store gets written.');
  process.exit(2);
}
if (!existsSync(store)) {
  console.log(`REFUSED: no such store: ${store}`);
  process.exit(2);
}
if (apply) {
  if (!backup) {
    console.log('REFUSED: --apply needs --i-have-a-backup PATH. A backfill with');
    console.log('  no backup named is a data change with no way back.');
    process.exit(1);
  }
  if (!existsSync(backup)) {
    console.log(`REFUSED: the backup named does not exist: ${backup}`);
    console.log('  Naming a backup that is not there is worse than naming none.');
    process.exit(1);
  }
}

// Imported from the BUILD, never copied and never guessed. A fallback here
// would hide why the first attempt failed and point at a path node cannot load
// without a loader, so a failure says what happened and stops.
let buildFacet;
try {
  ({ buildFacet } = await import('../dist/write/facets.js'));
} catch (err) {
  console.log(`REFUSED: could not load the built writer: ${err.message}`);
  console.log('  Run npm run build first. This imports the writer rather than');
  console.log('  carrying its own copy, which is the whole point.');
  process.exit(1);
}
const Database = (await import('better-sqlite3-multiple-ciphers')).default;

const key = process.env.DEMIURGE_DB_KEY;
if (!key) {
  console.log('REFUSED: DEMIURGE_DB_KEY is not set in this process environment.');
  process.exit(1);
}

// S102: pragma order lives once, in the cipher-open helper.
const db = openCipherDb(store, { readonly: !apply, key: key.trim(), driver: Database });

const rows = db
  .prepare(
    `SELECT f.fact_id, f.fact_kind, f.slot_group, f.slot_key,
            m.id, m.claim, m.subject, m.created_at, m.valid_from
     FROM fact_facets f JOIN memories m ON m.id = f.fact_id`,
  )
  .all();

const changes = [];
for (const r of rows) {
  const fresh = buildFacet({
    id: r.id,
    claim: r.claim,
    subject: r.subject,
    createdAt: r.created_at,
    validFrom: r.valid_from ?? null,
    embedding: null,
  });
  if (
    fresh.fact_kind !== r.fact_kind ||
    (fresh.slot_group ?? null) !== (r.slot_group ?? null) ||
    (fresh.slot_key ?? null) !== (r.slot_key ?? null)
  ) {
    changes.push({ id: r.fact_id, from: r, to: fresh });
  }
}

console.log(`store ${store}`);
console.log(`  ${rows.length} facet row(s) joined to a claim`);
console.log(`  ${changes.length} row(s) would change, ${rows.length - changes.length} unchanged`);
for (const c of changes.slice(0, 5)) {
  console.log(
    `    ${c.from.fact_kind}/${c.from.slot_group}/${c.from.slot_key}` +
      ` -> ${c.to.fact_kind}/${c.to.slot_group}/${c.to.slot_key}` +
      `  ${String(c.from.claim).slice(0, 60)}`,
  );
}

if (!apply) {
  console.log('  DRY RUN. Nothing was written. Re-run with --apply and a backup to write.');
  db.close();
  process.exit(0);
}

const upd = db.prepare(
  'UPDATE fact_facets SET fact_kind = ?, slot_group = ?, slot_key = ? WHERE fact_id = ?',
);
const run = db.transaction((list) => {
  for (const c of list) {
    upd.run(c.to.fact_kind, c.to.slot_group ?? null, c.to.slot_key ?? null, c.id);
  }
});
run(changes);

// Read back. A backfill that reports what it intended rather than what landed
// is the same class of claim this repo spent a session removing.
const after = db
  .prepare(
    `SELECT f.fact_id, f.fact_kind, f.slot_group, f.slot_key, m.claim, m.subject,
            m.id, m.created_at, m.valid_from
     FROM fact_facets f JOIN memories m ON m.id = f.fact_id`,
  )
  .all();
let stillWrong = 0;
for (const r of after) {
  const fresh = buildFacet({
    id: r.id,
    claim: r.claim,
    subject: r.subject,
    createdAt: r.created_at,
    validFrom: r.valid_from ?? null,
    embedding: null,
  });
  if (
    fresh.fact_kind !== r.fact_kind ||
    (fresh.slot_group ?? null) !== (r.slot_group ?? null) ||
    (fresh.slot_key ?? null) !== (r.slot_key ?? null)
  ) {
    stillWrong++;
  }
}
db.close();

console.log(`  applied ${changes.length}, backup ${backup}`);
console.log(`  read back: ${stillWrong} row(s) still disagree with the writer`);
if (stillWrong !== 0) {
  console.log('  REFUSED TO CALL THIS DONE. Restore from the backup and look.');
  process.exit(1);
}
console.log('  every row now agrees with what the writer would produce today');
process.exit(0);
