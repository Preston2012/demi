#!/usr/bin/env node
/**
 * R29-WA-4: em-dash guard. Fails if a U+2014 appears in the authored
 * surfaces (src, tests, scripts, docs, README, *.yml). Fixtures and
 * benchmark-archive are excluded: those carry upstream dataset text we do not
 * rewrite.
 *
 * Packet J: tests was named as covered by a guardrail while ROOTS did not
 * carry it, so every test file in the tree was unguarded. A test comment is
 * authored prose like any other.
 *
 * Usage: node scripts/check-no-em-dash.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const EM_DASH = String.fromCodePoint(0x2014);
const ROOTS = ['src', 'tests', 'scripts', 'docs', '.github'];
const TOP_LEVEL_FILES = ['README.md'];
// S91: audit-s91-raw holds verbatim audit-agent output committed as evidence.
// Same rationale as fixtures and benchmark-archive above: it is text we do not
// rewrite, and rewriting it would corrupt the record it exists to preserve.
// Authored prose anywhere else in docs/ is still guarded.
const EXCLUDE_DIRS = new Set(['node_modules', 'fixtures', 'benchmark-archive', '.git', 'audit-s91-raw']);

// Packet J: tests/ joined ROOTS above, and 65 files already carried a U+2014
// when it did. Almost every one is a describe() or it() title rather than a
// comment, and renaming a test case stranded a return citation once already
// (S289: a return quoted a name the tree no longer had, returns-read exited 1,
// and all 14 reconcile stages stopped for eleven days). So the backlog is
// frozen and named here instead of rewritten in one pass.
//
// This is a ratchet, the same shape as the tenant scope debt list. The set only
// shrinks: clear the em-dashes from a file, delete its line, and the guard
// refuses if a listed file turns out to be clean already. A NEW test file is
// guarded from the day it is written, which is the part that was missing.
// Do not add to this list.
const LEGACY_EM_DASH_FILES = new Set([
  'tests/amb/s3-amendment.test.ts',
  'tests/answer/answer.test.ts',
  'tests/answer/confidence.test.ts',
  'tests/integration/calibrated-adjudicator-dispatch.test.ts',
  'tests/integration/health-and-sql-hygiene.test.ts',
  'tests/integration/plan-ingest-search-roundtrip.test.ts',
  'tests/integration/secret-vault-end-to-end.test.ts',
  'tests/integration/secret-vault-systemd-restart-recovery.test.ts',
  'tests/integration/steering-continuity.test.ts',
  'tests/integration/transformer-imports.smoke.test.ts',
  'tests/integration/weight-tuner-boot.test.ts',
  'tests/security/encryption.test.ts',
  'tests/security/frame-audit.smoke.test.ts',
  'tests/unit/adjudication-telemetry.test.ts',
  'tests/unit/auth-failure-throttle.test.ts',
  'tests/unit/b2-focus-window.test.ts',
  'tests/unit/bench-env.test.ts',
  'tests/unit/benchmark-attribution.test.ts',
  'tests/unit/benchmark-intent-ambiguity.test.ts',
  'tests/unit/benchmark-multi-hop-chain.test.ts',
  'tests/unit/benchmark-paraphrase.test.ts',
  'tests/unit/benchmark-skin-persona.test.ts',
  'tests/unit/cache-store-episode-title-edge.test.ts',
  'tests/unit/cache-store-episode-title.test.ts',
  'tests/unit/cache-store.test.ts',
  'tests/unit/calibrated-teacher.test.ts',
  'tests/unit/config-boolean-strict.test.ts',
  'tests/unit/d3-no-today-prefix.test.ts',
  'tests/unit/dispatch-ingest.test.ts',
  'tests/unit/dispatch-now-iso.test.ts',
  'tests/unit/dispatch-stone-wiring.test.ts',
  'tests/unit/embeddings-smoke.test.ts',
  'tests/unit/extract-detailed.test.ts',
  'tests/unit/extract.test.ts',
  'tests/unit/locomo-seeder-ingest.test.ts',
  'tests/unit/packet-a-fusion.test.ts',
  'tests/unit/plan-planner.test.ts',
  'tests/unit/plan-triples.test.ts',
  'tests/unit/provider-chain.test.ts',
  'tests/unit/query-rewrite.test.ts',
  'tests/unit/query-temporal.test.ts',
  'tests/unit/recency-alpha-env.test.ts',
  'tests/unit/repository-transaction.test.ts',
  'tests/unit/reranker-gating.test.ts',
  'tests/unit/sbom-schema.test.ts',
  'tests/unit/scorecard-fingerprint.test.ts',
  'tests/unit/scorecard-gate-fixture-shape.test.ts',
  'tests/unit/scorecard-gate.test.ts',
  'tests/unit/scorecard-render.test.ts',
  'tests/unit/scorecard-variance.test.ts',
  'tests/unit/sqlcipher-db-roundtrip.test.ts',
  'tests/unit/test-mode.test.ts',
  'tests/unit/weight-tuner.test.ts',
]);

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (EXCLUDE_DIRS.has(name)) continue;
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (EXCLUDE_DIRS.has(name)) continue;
      yield* walk(p);
    } else {
      yield p;
    }
  }
}

const targets = [];
for (const root of ROOTS) for (const p of walk(root)) targets.push(p);
// top-level *.yml / *.yaml
for (const name of readdirSync('.')) {
  if (extname(name) === '.yml' || extname(name) === '.yaml') targets.push(name);
}
targets.push(...TOP_LEVEL_FILES);

// .github should only contribute yml/yaml (workflows); skip other binary-ish files
const scoped = targets.filter((p) => {
  if (p.startsWith('.github')) return p.endsWith('.yml') || p.endsWith('.yaml');
  return true;
});

const hits = [];
const staleLegacy = [];
for (const p of scoped) {
  let s;
  try {
    s = readFileSync(p, 'utf-8');
  } catch {
    continue;
  }
  if (LEGACY_EM_DASH_FILES.has(p)) {
    if (!s.includes(EM_DASH)) staleLegacy.push(p);
    continue;
  }
  if (s.includes(EM_DASH)) {
    const lines = s.split('\n');
    lines.forEach((line, i) => {
      if (line.includes(EM_DASH)) hits.push(`${p}:${i + 1}`);
    });
  }
}

if (hits.length > 0) {
  console.error(`em-dash guard FAILED: U+2014 found in ${hits.length} location(s):`);
  for (const h of hits) console.error('  ' + h);
  console.error('Replace em-dashes with context-appropriate punctuation (colon, comma, period).');
  process.exit(1);
}
if (staleLegacy.length > 0) {
  console.error(
    `em-dash guard FAILED: ${staleLegacy.length} file(s) are listed as legacy but carry no U+2014.`,
  );
  for (const p of staleLegacy) console.error('  ' + p);
  console.error('Delete these lines from LEGACY_EM_DASH_FILES. The list only shrinks.');
  process.exit(1);
}
console.log(
  `em-dash guard OK: no U+2014 in authored surfaces (${LEGACY_EM_DASH_FILES.size} legacy file(s) still excluded).`,
);
