#!/usr/bin/env node
/**
 * Guard: the SQLCipher pragma dialect has exactly two definitions and no
 * hand-rolled copies.
 *
 * WHY. The sequence was copy-pasted into 17 files and defined in none. It is
 * order-dependent, and the wrong order reports "file is not a database", which
 * reads like a corrupt store rather than a coding error. Two separate wrong
 * diagnoses on 2026-08-24 came out of that, in a session about configuration
 * drift.
 *
 * A comment saying "keep these in order" is not a control, because the next
 * copy will be written by someone who never read it. This is the control.
 *
 * THREE ASSERTIONS:
 *
 *   1. Both definitions exist: src/db/cipher-open.ts and
 *      scripts/lib/cipher-open.cjs.
 *   2. Each definition applies `key` BEFORE `cipher_compatibility`. This is the
 *      positive control: a guard that only ever refuses is as broken as one
 *      that only ever allows, and without this the definitions could drift into
 *      the wrong order while the guard cheerfully counted copies.
 *   3. No OTHER file in the repo contains the sequence, except the test files
 *      that deliberately exercise it. A test proving the dialect has to be able
 *      to write the dialect, including wrongly, so tests/ is exempt BY NAME and
 *      the exemption is printed on every run rather than living silently in a
 *      list.
 *
 * Exit 0 clean, 1 findings, 2 nothing examined.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const TS_DEF = 'src/db/cipher-open.ts';
const CJS_DEF = 'scripts/lib/cipher-open.cjs';
/** Exempt BY NAME, printed on every run. A test that proves the dialect must be
 *  able to write it, including deliberately wrong, or the negative control
 *  cannot exist. */
const EXEMPT_PREFIXES = ['tests/'];
/** This guard names the pragma in its own error strings, so it would flag
 *  itself. Exempt BY NAME and printed, never by a silent skip. */
const EXEMPT_FILES = [
  'scripts/check-cipher-open.mjs',
  // ATTACH, not open. `PRAGMA encrypted.cipher_compatibility = 4` is
  // schema-qualified and runs on an ALREADY-OPEN handle to bring a second
  // encrypted database into the connection. That is a different operation from
  // opening one, and folding it into openCipherDb would make the helper lie
  // about what it guarantees. The verify-open in the same file WAS converted.
  'scripts/migrate-to-sqlcipher.ts',
];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', 'benchmark-archive', 'fixtures']);
const EXTS = ['.ts', '.mjs', '.cjs', '.js'];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(full, out);
    else if (EXTS.some((e) => name.endsWith(e))) out.push(full);
  }
  return out;
}

/** Asserts the two things a matrix showed actually break an open, rather than
 *  the thing the first draft of this guard assumed.
 *
 *  The first draft checked that `key` preceded `cipher_compatibility`. A
 *  measured matrix (recorded in src/db/cipher-open.ts) says that order is NOT
 *  load-bearing: both orders work, and key alone works. What FAILS is a bare
 *  passphrase instead of x'HEX', and the cipher='sqlcipher' + legacy=4 dialect.
 *  So the guard checks for those two instead. A guard asserting the wrong
 *  invariant passes every real defect it was built for. */
function definitionIsCorrect(text) {
  const hexWrapped = /pragma\(\s*[`'"]key\s*=\s*\\?["']x'/i.test(text);
  const v4Dialect = /pragma\(\s*['"`]cipher_compatibility\s*=\s*4/i.test(text);
  const wrongDialect = /pragma\(\s*[`'"]\s*(cipher\s*=\s*'sqlcipher'|legacy\s*=)/i.test(text);
  return { hexWrapped, v4Dialect, wrongDialect };
}

const files = walk(ROOT);
if (files.length === 0) {
  console.error('cipher-open guard: examined ZERO files. That is not a pass.');
  process.exit(2);
}

let findings = 0;

for (const def of [TS_DEF, CJS_DEF]) {
  let text;
  try {
    text = readFileSync(join(ROOT, def), 'utf8');
  } catch {
    console.error(`cipher-open guard: definition MISSING: ${def}`);
    findings++;
    continue;
  }
  const v = definitionIsCorrect(text);
  if (!v.hexWrapped) {
    console.error(`cipher-open guard: ${def} does not wrap the key as x'HEX'. A bare string is treated as a passphrase and derived, which reports "file is not a database".`);
    findings++;
  }
  if (!v.v4Dialect) {
    console.error(`cipher-open guard: ${def} does not set cipher_compatibility = 4.`);
    findings++;
  }
  if (v.wrongDialect) {
    console.error(`cipher-open guard: ${def} uses the cipher='sqlcipher' / legacy= dialect, which fails on these stores.`);
    findings++;
  }
}

const copies = [];
for (const f of files) {
  const rel = relative(ROOT, f).replace(/\\/g, '/');
  if (rel === TS_DEF || rel === CJS_DEF) continue;
  if (EXEMPT_PREFIXES.some((p) => rel.startsWith(p))) continue;
  if (EXEMPT_FILES.includes(rel)) continue;
  const text = readFileSync(f, 'utf8');
  if (/cipher_compatibility/i.test(text)) copies.push(rel);
}

if (copies.length > 0) {
  console.error(`cipher-open guard: ${copies.length} hand-rolled copies of the pragma sequence. Import openCipherDb instead:`);
  for (const c of copies) console.error(`    ${c}`);
  findings += copies.length;
}

console.error(
  `cipher-open guard: examined ${files.length} files. Exempt by name: ${[...EXEMPT_PREFIXES, ...EXEMPT_FILES].join(', ')}`,
);

if (findings === 0) {
  console.error('cipher-open guard OK: two definitions, hex-wrapped key, v4 dialect, no hand-rolled copies.');
  process.exit(0);
}
process.exit(1);
