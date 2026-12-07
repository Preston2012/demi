#!/usr/bin/env node
/**
 * No raw NUL bytes in tracked text files.
 *
 * S102. src/benchmark/scorecard/variance.ts and gate.ts each built a composite
 * map key by joining two fields with a literal NUL written into the source
 * rather than the \u0000 escape. The runtime string is identical either way, so
 * nothing failed. What it changed is who can READ the file.
 *
 * GNU grep classifies a file holding a NUL as binary, and since grep 3.5 the
 * "binary file matches" notice goes to STDERR. Every recursive grep in a
 * stdout-only pipeline therefore reports the file as having no matches, and the
 * output is byte-identical to a genuine miss. Measured here: `grep -rn judgeRun
 * src/` returned one line while the file it omitted contained three, and the
 * only visible difference was on a stream nobody was capturing.
 *
 * That makes every grep-based guard in this repo silently blind to such a file:
 * the em-dash guard, the cipher-open guard, secret scanning, and any future one.
 * A gate that skips a file it was asked to examine returns a pass over
 * unexamined work (G-032), so the fix belongs at the source: text files stay
 * text, and a delimiter that must be a NUL is written as an escape.
 *
 * Exit 0 clean, 1 on any violation. Prints what it examined and what it skipped,
 * by category, so a pass cannot read as more coverage than it is.
 */
import { execSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

/**
 * Extensions whose content is legitimately binary. Each is skipped by name and
 * counted in the output. Anything not listed here is examined, so a new binary
 * type fails loudly and gets a decision rather than a silent pass.
 */
const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'pdf',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'zip', 'gz', 'tgz', 'bz2', 'xz', 'tar', 'br',
  'db', 'sqlite', 'sqlite3', 'bak',
  'onnx', 'bin', 'wasm', 'node',
  'mp3', 'mp4', 'wav', 'webm', 'mov',
]);

/**
 * Files that must keep a raw NUL, by exact path, each with a reason and a date.
 * Empty on purpose: no such file exists today, and an entry here means a reader
 * has decided the cost of an unscannable file is worth paying.
 */
const DECLARED_EXCEPTIONS = new Map([]);

function ext(path) {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot + 1).toLowerCase();
}

const tracked = execSync('git ls-files', { encoding: 'utf-8' })
  .split('\n')
  .filter(Boolean);

let examined = 0;
let skippedBinary = 0;
let skippedMissing = 0;
let skippedDeclared = 0;
const violations = [];

for (const file of tracked) {
  if (DECLARED_EXCEPTIONS.has(file)) {
    skippedDeclared += 1;
    console.log(`  DECLARED EXCEPTION ${file}: ${DECLARED_EXCEPTIONS.get(file)}`);
    continue;
  }
  if (BINARY_EXTENSIONS.has(ext(file))) {
    skippedBinary += 1;
    continue;
  }
  let buf;
  try {
    if (!statSync(file).isFile()) {
      skippedMissing += 1;
      continue;
    }
    buf = readFileSync(file);
  } catch {
    // A tracked path that is not readable here (submodule, symlink to nowhere)
    // is counted rather than ignored, so the examined count stays honest.
    skippedMissing += 1;
    continue;
  }
  examined += 1;
  let count = 0;
  let firstLine = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      if (count === 0) {
        firstLine = buf.subarray(0, i).toString('utf-8').split('\n').length;
      }
      count += 1;
    }
  }
  if (count > 0) violations.push({ file, count, firstLine });
}

console.log(
  `NUL-byte guard: examined ${examined} tracked text file(s), ` +
    `skipped ${skippedBinary} by binary extension, ${skippedMissing} unreadable, ` +
    `${skippedDeclared} declared. Tracked total ${tracked.length}.`
);
console.log(
  'This says nothing about untracked files or about files skipped by extension.'
);

if (violations.length > 0) {
  console.error('');
  console.error('FAIL: raw NUL byte(s) in tracked text file(s).');
  for (const v of violations) {
    console.error(`  ${v.file}: ${v.count} NUL byte(s), first at line ${v.firstLine}`);
  }
  console.error('');
  console.error('A NUL makes grep treat the file as binary and report its matches');
  console.error('on stderr, so every stdout-only grep reads the file as empty.');
  console.error('Write the delimiter as the \\u0000 escape: the runtime string is');
  console.error('identical and the file stays readable to every text tool.');
  process.exit(1);
}

console.log('PASS: no raw NUL bytes in tracked text files.');
