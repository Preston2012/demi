#!/usr/bin/env tsx
/**
 * B6: seal or purge the audit snapshots written in plaintext before B6.
 * S324: or apply the snapshot retention policy to a directory that already
 * holds a pile (--mode retain).
 *
 * Thin command line over migrateAuditSnapshots (src/repository/
 * audit-snapshot-migrate.ts), so the test and the operator run the same code.
 *
 * SAFETY, in the order it matters:
 *   1. A dry run is the DEFAULT. Writing requires --apply.
 *   2. --src has no default. A default directory is how the wrong one gets
 *      rewritten.
 *   3. --apply writes either to --out DIR, which must be empty, leaving --src
 *      untouched, or with --in-place, which also requires --i-have-a-backup
 *      naming a path that exists.
 *   4. A file that does not verify under any snapshot key is never re-signed.
 *      It is named and kept as it is, and the run exits 1 so an incomplete
 *      migration cannot read as a finished one.
 *   5. A source is replaced only after its sealed copy has been read back,
 *      verified and opened to the same entries.
 *
 * KEYS are read inside this process and never from argv (G-008):
 *   SNAPSHOT_KEY, AUDIT_SNAPSHOT_KEY  every key a writer may have signed with
 *   DEMIURGE_DB_KEY                   the store key, or --store-key-file PATH
 *   DEMIURGE_OLD_DB_KEY               the store key before a rotation, or
 *                                     --old-store-key-file PATH. Given it,
 *                                     sealed snapshots under the old key are
 *                                     re-sealed under the current one.
 *
 * Usage:
 *   npx tsx scripts/migrate-audit-snapshots.ts --src DIR
 *   npx tsx scripts/migrate-audit-snapshots.ts --src DIR --out DIR --apply
 *   npx tsx scripts/migrate-audit-snapshots.ts --src DIR --in-place --apply --i-have-a-backup PATH
 *   npx tsx scripts/migrate-audit-snapshots.ts --src DIR --mode purge --in-place --apply --i-have-a-backup PATH
 *   DEMIURGE_OLD_DB_KEY=... npx tsx scripts/migrate-audit-snapshots.ts --src DIR --in-place --apply --i-have-a-backup PATH
 *   npx tsx scripts/migrate-audit-snapshots.ts --src DIR --mode retain
 *   npx tsx scripts/migrate-audit-snapshots.ts --src DIR --mode retain --apply --i-have-a-backup PATH
 *
 * RETAIN runs applySnapshotRetention from src/repository/audit-snapshot-
 * retention.ts, the function the snapshot writer runs after every write, so
 * this one-off and the writer cannot keep different sets. It needs no key: it
 * classifies files by the time in their names. The policy is
 * AUDIT_SNAPSHOT_RETENTION, through the same strict parser, or the defaults.
 * It removes files where they are, so --out is refused, and --apply needs
 * --i-have-a-backup naming a path that exists. A snapshot-prefixed file whose
 * name it cannot classify is named and kept, and the run exits 1.
 *
 * Run it on a copy of the directory first.
 *
 * Exit 0 clean (or a clean dry run), 1 refused or incomplete, 2 usage.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import process from 'node:process';

import { migrateAuditSnapshots } from '../src/repository/audit-snapshot-migrate.js';
import {
  applySnapshotRetention,
  parseSnapshotRetention,
  planSnapshotRetention,
  type SnapshotRetentionPolicy,
} from '../src/repository/audit-snapshot-retention.js';

const argv = process.argv.slice(2);
function flag(name: string): string | null {
  const i = argv.indexOf(name);
  return i === -1 ? null : (argv[i + 1] ?? '');
}

function usage(msg: string): never {
  console.log(`USAGE: ${msg}`);
  process.exit(2);
}

function refuse(msg: string): never {
  console.log(`REFUSED: ${msg}`);
  process.exit(1);
}

function retain(dir: string): never {
  if (out) usage('retain removes files where they are, so it takes no --out');
  if (apply) {
    if (!backup)
      refuse('--mode retain --apply needs --i-have-a-backup PATH. A delete with no backup named has no way back.');
    if (!existsSync(backup)) refuse(`the backup named does not exist: ${backup}`);
  }
  let policy: SnapshotRetentionPolicy;
  try {
    policy = parseSnapshotRetention(process.env.AUDIT_SNAPSHOT_RETENTION);
  } catch (err) {
    refuse((err as Error).message);
  }
  const now = new Date();
  const result = apply
    ? applySnapshotRetention(dir, now, policy)
    : { ...planSnapshotRetention(readdirSync(dir), now, policy), removed: [] as string[] };
  const gone = apply ? result.removed : result.remove;
  const verb = apply ? 'removed' : 'would be removed';
  const policyText = `hourly=${policy.hourly},daily=${policy.daily},weekly=${policy.weekly},monthly=${policy.monthly}`;
  console.log(
    `migrate-audit-snapshots: ${apply ? 'APPLIED' : 'DRY RUN'}, mode retain, examined ${
      result.keep.length + result.remove.length + result.unclassified.length
    }`,
  );
  console.log(`  policy: ${policyText} at ${now.toISOString()}`);
  console.log(`  kept: ${result.keep.length}`);
  console.log(`  ${verb}: ${gone.length}`);
  for (const n of gone) console.log(`    ${n}`);
  console.log(`  UNCLASSIFIED, kept and never removed: ${result.unclassified.length}`);
  for (const n of result.unclassified) console.log(`    ${n}`);
  if (result.unclassified.length > 0) {
    console.log('INCOMPLETE: the files named above carry no time in their names. Look at them by hand.');
    process.exit(1);
  }
  process.exit(0);
}

const src = flag('--src');
const out = flag('--out');
const inPlace = argv.includes('--in-place');
const apply = argv.includes('--apply');
const backup = flag('--i-have-a-backup');
const mode = (flag('--mode') ?? 'seal') as 'seal' | 'purge' | 'retain';
const storeKeyFile = flag('--store-key-file');
const oldStoreKeyFile = flag('--old-store-key-file');

if (!src) usage('--src DIR is required. There is no default.');
if (!existsSync(src)) usage(`no such directory: ${src}`);
if (mode !== 'seal' && mode !== 'purge' && mode !== 'retain') usage(`--mode is seal, purge or retain, not ${mode}`);
if (mode === 'retain') retain(src);
if (out && inPlace) usage('--out and --in-place are exclusive');
if (apply && !out && !inPlace) usage('--apply needs --out DIR or --in-place');
if (mode === 'purge' && out) usage('purge removes files, so it runs with --in-place only');
if (apply && inPlace) {
  if (!backup)
    refuse('--in-place --apply needs --i-have-a-backup PATH. A rewrite with no backup named has no way back.');
  if (!existsSync(backup)) refuse(`the backup named does not exist: ${backup}`);
}

const snapshotKeys = [process.env.SNAPSHOT_KEY, process.env.AUDIT_SNAPSHOT_KEY].filter(
  (k): k is string => typeof k === 'string' && k.length > 0,
);
if (snapshotKeys.length === 0)
  refuse('neither SNAPSHOT_KEY nor AUDIT_SNAPSHOT_KEY is set in this process environment.');

let storeKey: string | undefined;
if (mode === 'seal') {
  storeKey = storeKeyFile ? readFileSync(storeKeyFile, 'utf-8').trim() : process.env.DEMIURGE_DB_KEY;
  if (!storeKey) refuse('sealing needs the store key: set DEMIURGE_DB_KEY or pass --store-key-file PATH.');
}
const oldStoreKey = oldStoreKeyFile
  ? readFileSync(oldStoreKeyFile, 'utf-8').trim()
  : process.env.DEMIURGE_OLD_DB_KEY || undefined;
if (oldStoreKey && mode !== 'seal') usage('the old store key re-seals, so it goes with --mode seal');

let report;
try {
  report = migrateAuditSnapshots({
    srcDir: src,
    ...(out ? { outDir: out } : {}),
    inPlace,
    mode,
    snapshotKeys,
    storeKey,
    oldStoreKey,
    apply,
  });
} catch (err) {
  refuse((err as Error).message);
}

const verb = apply ? '' : 'would be ';
console.log(`migrate-audit-snapshots: ${apply ? 'APPLIED' : 'DRY RUN'}, mode ${mode}, examined ${report.examined}`);
console.log(`  ${verb}sealed: ${report.sealed.length}`);
for (const n of report.sealed) console.log(`    ${n}`);
console.log(`  ${verb}re-sealed: ${report.resealed.length} (from the old store key to the current one)`);
for (const n of report.resealed) console.log(`    ${n}`);
console.log(`  ${verb}purged: ${report.purged.length}`);
for (const n of report.purged) console.log(`    ${n}`);
console.log(`  already format 2, skipped: ${report.alreadyFormat2.length}`);
console.log(`  UNVERIFIED, kept as they are and never re-signed: ${report.unverified.length}`);
for (const n of report.unverified) console.log(`    ${n}`);
console.log(`  FAILED read-back, source untouched: ${report.failed.length}`);
for (const f of report.failed) console.log(`    ${f.file}: ${f.reason}`);

const incomplete = report.failed.length > 0 || (apply && report.unverified.length > 0);
if (incomplete) {
  console.log('INCOMPLETE: the files named above still hold plaintext or did not convert.');
  process.exit(1);
}
process.exit(0);
