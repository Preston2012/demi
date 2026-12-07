#!/usr/bin/env node
/**
 * check-content-capture.mjs: a writer that puts somebody's words on disk must
 * go through the content-capture guard.
 *
 * WHY. Measured at S291. `docs/erasure-reach.md` described three exhaust
 * writers as "behind flags that are off by default" and two of the three were
 * on. THOMPSON_SHADOW_ENABLED is strictBool(true) and wrote the user's full,
 * untruncated query to the backup directory on every retrieval; the abstention
 * gate log is onByDefault and wrote 80 characters of the query to stdout, which
 * the systemd unit appends to an unrotated engine.log. No erasure reaches
 * either file. The page was not lying, it was describing a default that had
 * been flipped underneath it by S108, and nothing failed when that happened.
 *
 * This is what fails when it happens again.
 *
 * WHAT IT CHECKS. For each content-bearing field named below, the writer that
 * emits it must reference the guard from src/config/content-capture.ts in the
 * same file. That is a coarse check on purpose: a precise one would have to
 * understand data flow, and a gate nobody can read is a gate people route
 * around. It catches the case that actually happened, which is a field going
 * in with no guard anywhere near it.
 *
 * It also checks that boot.ts still calls assertContentCaptureOffInProduction.
 * A guard that exists and is never called is the S96 pre-push hook again:
 * installing a gate is not enabling a gate.
 *
 * Exit 0 clean, 1 an unguarded content field, 2 examined nothing.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();

/** Where user text is written out, and the field that carries it. */
const WRITERS = [
  {
    file: 'src/retrieval/thompson.ts',
    fields: ['query'],
    what: 'the retrieval query, written to thompson-shadow.jsonl in the backup directory',
  },
  {
    file: 'src/answer/answer.ts',
    fields: ['q'],
    what: 'the question, written to stdout and from there into the process log stream',
  },
  {
    file: 'src/telemetry/adjudication-telemetry.ts',
    fields: ['raw_window_text', 'claim_text', 'rationale', 'rule_hits'],
    what: 'the raw window, the claim, the teacher rationale and rule hits, written to the Stage 2 corpus',
  },
  // B6: the encrypted-store boundary (src/security/egress.ts). Each of these
  // put claim-derived text somewhere SQLCipher does not reach.
  {
    file: 'src/repository/audit-log.ts',
    fields: ['entries', 'details'],
    what: "every tenant's audit rows, written to the audit snapshot files",
    guards: ['sealContent('],
  },
  {
    file: 'src/retrieval/entity-expansion.ts',
    fields: ['entityNames'],
    what: 'names pulled from stored claim text, written to the log stream at info',
  },
  {
    file: 'src/write/consensus.ts',
    fields: ['responseSnippet'],
    what: 'an evaluator reply that may quote the claim, written to the log stream at warn',
  },
  {
    file: 'src/write/episodes.ts',
    fields: ['title', 'subject'],
    what: "an episode title written from the claims, written to the log stream",
  },
  {
    file: 'src/learn/review-queue.ts',
    fields: ['reason'],
    what: 'a free-text review reason, written to the log stream',
  },
  {
    file: 'src/core/dispatch.ts',
    fields: ['unresolved', 'reason'],
    what: 'claim fragments and free-text reject and delete reasons, written to the log stream',
  },
];

/** Any of these in the file means the guard is present, unless the writer names its own. */
const GUARDS = [
  'capturedText(',
  'contentCaptureArmed(',
  'redactAdjudicationRow(',
  'loggableQuery(',
  'loggableTerms(',
  'loggableContent(',
  'sealContent(',
];

const BOOT = 'src/boot.ts';
const BOOT_CALL = 'assertContentCaptureOffInProduction(';

/**
 * B6: structural calls that must stay in place. The logger's content censor
 * is what catches a call site that forgot the helpers, and boot is what keeps
 * the sidecar stores behind the store key. Each is one line that a refactor
 * can drop with every test still green, which is the S96 failure again.
 */
const STRUCTURAL = [
  { file: 'src/config.ts', needle: 'CONTENT_LOG_FIELDS', what: 'the logger censors content-bearing fields' },
  { file: BOOT, needle: 'configureSharedCache(', what: 'boot hands the resolved store key to the cache' },
  { file: BOOT, needle: 'assertSidecarsCiphered(', what: 'boot refuses a plaintext sidecar beside a keyed store' },
];

const failures = [];
let examined = 0;

for (const writer of WRITERS) {
  const path = join(ROOT, writer.file);
  if (!existsSync(path)) {
    failures.push(`${writer.file} is named by this gate and does not exist. Update the gate or the move.`);
    continue;
  }
  const text = readFileSync(path, 'utf-8');
  examined++;

  const guards = writer.guards ?? GUARDS;
  const guarded = guards.some((g) => text.includes(g));
  if (guarded) continue;

  failures.push(
    `${writer.file} writes ${writer.what} and references no content-capture guard.\n` +
      `      Fields: ${writer.fields.join(', ')}. Expected one of: ${guards.join(', ')}.`,
  );
}

for (const s of STRUCTURAL) {
  const path = join(ROOT, s.file);
  if (!existsSync(path)) {
    failures.push(`${s.file} does not exist, so it cannot be shown that ${s.what}.`);
    continue;
  }
  examined++;
  if (!readFileSync(path, 'utf-8').includes(s.needle)) {
    failures.push(`${s.file} no longer contains ${s.needle}, so nothing shows that ${s.what}.`);
  }
}

const bootPath = join(ROOT, BOOT);
if (!existsSync(bootPath)) {
  failures.push(`${BOOT} does not exist, so the production guard cannot be shown to run.`);
} else {
  examined++;
  if (!readFileSync(bootPath, 'utf-8').includes(BOOT_CALL)) {
    failures.push(
      `${BOOT} does not call ${BOOT_CALL}). The guard exists and nothing runs it, ` +
        `so a production host can arm content capture and boot clean.`,
    );
  }
}

if (examined === 0) {
  console.log('check-content-capture: examined 0 files. Not a pass.');
  process.exit(2);
}

console.log(`check-content-capture: examined ${examined} file(s) across ${WRITERS.length} writer(s).`);

if (failures.length === 0) {
  console.log('check-content-capture OK: every content-bearing writer is guarded and boot enforces it.');
  process.exit(0);
}

console.log('');
console.log('UNGUARDED CONTENT WRITER. These put a user\'s own words into a file no erasure reaches:');
for (const f of failures) console.log(`  ${f}`);
console.log('');
console.log('Route the field through capturedText / contentHash from src/config/content-capture.ts,');
console.log('so the recording stays armed and the content does not (S291, docs/erasure-reach.md).');
process.exit(1);
