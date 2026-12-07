/**
 * Rewrite every sha256 in tenant-scope-debt.json from the sql the row already
 * carries, using the SAME canonical function the reader uses. Rows whose
 * canonical form is identical are one row: their seen counts add and the
 * longest sql is kept as the readable specimen.
 *
 * WHY THIS FILE EXISTS. The first debt file was produced by an ad hoc local run
 * and its keys were whole statement hashes, so a statement built with one bind
 * marker per candidate had a different key on every call. The local run froze
 * the arities it saw and CI hit others. A second hand written hash is how the
 * two sides drift, so there is exactly one hash function and this script calls
 * it.
 *
 * WHAT --check IS NOT. It grades the file against itself: same canonical
 * function, same rows, so it answers "is this file internally consistent" and
 * nothing more. It cannot see a statement the file is missing and it cannot see
 * a row no code prepares any more, because it never looks at a running engine.
 * The packet that asked for a ratchet assumed this script scanned the tree. It
 * does not, and a ratchet built on --check would refuse nothing.
 *
 * WHAT --observed IS. The boundary records every unqualified memory statement
 * it sees when DEMIURGE_TENANT_DEBT_OBSERVE is set, one ndjson file per worker
 * process. This mode merges those files and grades the committed debt list
 * against what a real suite run actually prepared:
 *
 *   an observed hash the file does not carry  -> exit 1, the debt grew
 *   more distinct observed hashes than count  -> exit 1, the debt grew
 *   the same set                              -> exit 0
 *   fewer, because a fix landed               -> exit 0, and it names the rows
 *                                                to delete and prints the new
 *                                                count to commit
 *
 * Equal passes, lower passes and tells you what to commit, higher fails. That
 * is the ratchet, and it is only as wide as the boundary: MEMORY_TABLE in
 * tenant-qualified.ts matches `memories` alone, so episodes, temporal events,
 * the vault index and telemetry are not measured here at all. A count of zero
 * would not mean the principal is carried.
 *
 * Usage: npx tsx scripts/regen-tenant-scope-debt.ts [--check | --observed DIR [--write]]
 *   --check rewrites nothing and exits 1 if the file is not already canonical.
 *   --observed DIR rewrites nothing and grades the file against a suite run.
 *   --observed DIR --write commits the shrunk list, so recording a fix is a
 *     command rather than hand editing the file the gate reads. It refuses to
 *     write when the debt grew, because that is the one direction a person has
 *     to decide on rather than accept.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { canonicalSqlForDebt } from '../src/repository/sqlite/tenant-qualified.js';
import { gradeDebt, type Debt, type ObservedRow } from './tenant-scope-debt-grade.js';

type Row = Debt['statements'][number];

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, '..', 'src', 'repository', 'sqlite', 'tenant-scope-debt.json');
const check = process.argv.includes('--check');
const observedFlag = process.argv.indexOf('--observed');
const observedDir = observedFlag === -1 ? null : process.argv[observedFlag + 1];
const writeObserved = process.argv.includes('--write');
if (observedFlag !== -1 && !observedDir) {
  console.error('--observed needs a directory');
  process.exit(2);
}

const before: Debt = JSON.parse(readFileSync(target, 'utf8'));

if (observedDir) {
  gradeAgainstObserved(before, observedDir);
}

const merged = new Map<string, Row>();
for (const row of before.statements) {
  const key = createHash('sha256').update(canonicalSqlForDebt(row.sql)).digest('hex');
  const seen = merged.get(key);
  if (!seen) {
    merged.set(key, { sha256: key, seen: row.seen, sql: row.sql });
    continue;
  }
  seen.seen += row.seen;
  if (row.sql.length > seen.sql.length) seen.sql = row.sql;
}

const statements = [...merged.values()].sort((a, b) => b.seen - a.seen);
const after: Debt = { declared: before.declared, count: statements.length, statements };

const collapsed = before.statements.length - statements.length;
const rekeyed = before.statements.filter(
  (r) => createHash('sha256').update(canonicalSqlForDebt(r.sql)).digest('hex') !== r.sha256,
).length;

console.log(`rows before: ${before.statements.length}`);
console.log(`rows after:  ${statements.length}`);
console.log(`collapsed by arity: ${collapsed}`);
console.log(`rows whose key changed: ${rekeyed}`);
for (const row of before.statements) {
  if (createHash('sha256').update(canonicalSqlForDebt(row.sql)).digest('hex') !== row.sha256) {
    console.log(`  rekeyed: ${row.sql.slice(0, 88).replace(/\s+/g, ' ')}`);
  }
}

if (check) {
  const clean = collapsed === 0 && rekeyed === 0;
  console.log(clean ? 'debt file is canonical' : 'DEBT FILE IS NOT CANONICAL');
  console.log(before.statements.length);
  process.exit(clean ? 0 : 1);
}

writeFileSync(target, `${JSON.stringify(after, null, 2)}\n`, 'utf8');
console.log('written');
console.log(statements.length);

/**
 * Read the observer's ndjson files and hand them to the comparator. Reading and
 * printing live here, the comparison lives in tenant-scope-debt-grade.ts, so the
 * part with a verdict in it can be graded by a test without this script running
 * and rewriting the file it is being asked about.
 */
function gradeAgainstObserved(debt: Debt, dir: string): never {
  const rows: ObservedRow[] = [];
  let files = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.ndjson')) continue;
    files += 1;
    for (const line of readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (!line) continue;
      rows.push(JSON.parse(line) as ObservedRow);
    }
  }

  const verdict = gradeDebt(rows, debt, files);
  for (const line of verdict.lines) {
    if (verdict.code === 0) console.log(line);
    else console.error(line);
  }

  if (writeObserved && verdict.code === 0) {
    // seen is rewritten from this run rather than carried forward. The numbers
    // it replaces came from one ad hoc local run in September and had been
    // quoted since as though they measured leaks. They do not: seen counts how
    // many times a statement was PREPARED, which is roughly how many
    // repositories a run stood up, so the highest row reads 802 because two
    // byte-identical statements are prepared once each per repository.
    const seen = new Map<string, number>();
    for (const row of rows) seen.set(row.sha256, (seen.get(row.sha256) ?? 0) + 1);
    const kept = debt.statements
      .filter((r) => seen.has(r.sha256))
      .map((r) => ({ ...r, seen: seen.get(r.sha256)! }))
      .sort((a, b) => b.seen - a.seen);
    const next = { declared: debt.declared, count: kept.length, statements: kept };
    writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    console.log(`written, count ${kept.length}`);
  } else if (writeObserved) {
    console.error('refusing to write: the debt grew. Fix the statement, do not record it.');
  }

  process.exit(verdict.code);
}
