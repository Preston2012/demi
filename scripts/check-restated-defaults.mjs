#!/usr/bin/env node
/**
 * Guard: no restated defaults.
 *
 * S102. `scripts/benchmark-locomo-official.ts` carried
 * `hybridFusionMode: process.env.HYBRID_FUSION_MODE ?? 'linear'` while the
 * engine's zod schema in src/config.ts defaulted to 'additive'. Every LOCOMO
 * artefact written with that variable unset recorded a fusion mode the run did
 * not use, and two of the three places stating that default disagreed. The
 * 2026-08-21 run was read as linear-fusion for a whole session on the strength
 * of it.
 *
 * A default stated twice is a default that will drift. The fix was to read the
 * resolved config; this stops the shape coming back.
 *
 * WHAT IT REFUSES: `process.env.X ?? <literal>` where X is a variable that
 * src/config.ts already gives a zod .default(). Reading the env with no default
 * is fine, that is just a read. Supplying a SECOND default is the defect.
 *
 * EXEMPT, by name and printed every run:
 *   - src/config.ts itself, which is where the one default belongs.
 *   - tests/, which must be able to write the wrong shape to prove it is wrong.
 *   - this file, which quotes the pattern in its own error strings.
 *
 * Exit 0 clean, 1 findings, 2 nothing examined.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const CONFIG = 'src/config.ts';
const EXEMPT_PREFIXES = ['tests/'];
const EXEMPT_FILES = [CONFIG, 'scripts/check-restated-defaults.mjs'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', 'benchmark-archive', 'fixtures']);
const EXTS = ['.ts', '.mjs', '.cjs'];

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

// Which env vars does config.ts give a default to? Read it rather than list it,
// so this guard cannot fall out of date with the schema it protects.
let configSrc;
try {
  configSrc = readFileSync(join(ROOT, CONFIG), 'utf8');
} catch {
  console.error(`restated-defaults guard: cannot read ${CONFIG}. Nothing examined, which is not a pass.`);
  process.exit(2);
}

const defaulted = new Set();
for (const m of configSrc.matchAll(/^\s*([A-Z][A-Z0-9_]+):\s*z\.[^\n]*\.default\(/gm)) defaulted.add(m[1]);
// The schema names fields in camelCase and maps them from SCREAMING_CASE env
// keys further down. Collect that mapping too.
for (const m of configSrc.matchAll(/^\s*([a-zA-Z0-9_]+):\s*env\.([A-Z][A-Z0-9_]+),/gm)) {
  const [, field, envKey] = m;
  const re = new RegExp(`^\\s*${field}:\\s*z\\.[^\\n]*\\.default\\(`, 'm');
  if (re.test(configSrc)) defaulted.add(envKey);
}

if (defaulted.size === 0) {
  console.error('restated-defaults guard: parsed ZERO defaults out of config.ts. Blind, so not a pass.');
  process.exit(2);
}

const files = walk(ROOT);
if (files.length === 0) {
  console.error('restated-defaults guard: examined ZERO files. That is not a pass.');
  process.exit(2);
}

let findings = 0;
for (const f of files) {
  const rel = relative(ROOT, f).replace(/\\/g, '/');
  if (EXEMPT_FILES.includes(rel)) continue;
  if (EXEMPT_PREFIXES.some((p) => rel.startsWith(p))) continue;
  const lines = readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, i) => {
    // Skip comment lines. The first version of this guard flagged its own fix:
    // the corrected call site keeps the OLD expression quoted in a comment
    // explaining why it changed, and a guard that punishes you for writing down
    // the reason is a guard people delete the reason to satisfy.
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
    const m = line.match(/process\.env\.([A-Z][A-Z0-9_]+)\s*\?\?\s*(['"`][^'"`]*['"`]|\d)/);
    if (!m) return;
    if (!defaulted.has(m[1])) return;
    console.error(`restated-defaults: ${rel}:${i + 1} restates the default for ${m[1]}, which ${CONFIG} already defaults.`);
    console.error(`    ${line.trim()}`);
    console.error('    Read the resolved config instead. Two defaults drift; one cannot.');
    findings++;
  });
}

console.error(
  `restated-defaults guard: examined ${files.length} files against ${defaulted.size} defaulted keys. ` +
    `Exempt by name: ${[...EXEMPT_PREFIXES, ...EXEMPT_FILES].join(', ')}`,
);
if (findings === 0) {
  console.error('restated-defaults guard OK: no second copy of any config default.');
  process.exit(0);
}
process.exit(1);
