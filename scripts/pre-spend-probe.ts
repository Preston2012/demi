#!/usr/bin/env node
/**
 * pre-spend-probe.ts: exercise the prerequisites of a paid bench run.
 *
 * Two ece-brier runs were launched and killed at 12 and 16 percent accuracy
 * against an expected 88. Both causes were prerequisites that passed a file
 * check and failed on first use: a native module whose binary existed but was
 * built for the wrong Node ABI, and an ONNX model whose file was linked while
 * its tokenizer was not. Neither produced a single error in the run log. The
 * engine degraded silently and the numbers were plausible enough to almost
 * report as real.
 *
 * So every check here USES the thing. Constructing a database, encoding real
 * text, parsing the fixture. Confirming a file exists proves nothing about
 * whether it works.
 *
 * Exit 0 all clear, 1 a prerequisite failed, 2 a check could not run. The
 * distinction matters: a probe that skips a prerequisite has not passed it.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';

// STAND UP THE RUN'S ENVIRONMENT BEFORE EXERCISING ITS PREREQUISITES. The
// runners set DEMIURGE_API_KEY, DB_PATH and LOG_LEVEL in main() and apply the
// bench profile through ensureBenchEnv. This probe runs standalone, so it was
// reaching loadConfig with none of that set and dying on `apiKey: Required`
// before it exercised anything. That reads as a failed prerequisite on every
// host where the key is not exported in the shell, which is every bench host,
// so the gate refused a launch over its own setup rather than over the run.
// The same defaults the runners use, and nothing that would change what the
// paid run measures.
process.env.DEMIURGE_API_KEY = process.env.DEMIURGE_API_KEY || 'benchmark-' + 'a'.repeat(24);
process.env.DB_PATH = process.env.DB_PATH || ':memory:';
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'error';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const results: Array<{ name: string; status: string; detail: string }> = [];
const add = (name: string, status: string, detail: string) => results.push({ name, status, detail });

// 1. Native database module. Construct it. Requiring alone loads no bindings,
//    so a wrong-ABI binary passes a require and fails on first open.
try {
  const Database = require('better-sqlite3-multiple-ciphers');
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.close();
  add('native-sqlite', 'ok', `opens under node ${process.version}, modules ${process.versions.modules}`);
} catch (e: any) {
  add('native-sqlite', 'fail', `will not open a database: ${String(e.message).split('\n')[0]}`);
}

// 2. Embeddings. Encode two paraphrases and check the vector discriminates.
//    A missing tokenizer still loads the model and returns useless vectors.
try {
  const mod = await import('../src/embeddings/index.js');
  // S102: was `process.env.MODEL_PATH ?? './models/bge-small-en-v1.5.onnx'`.
  // config.ts already defaults modelPath to exactly that, and a probe that
  // restates it can pass against a model the engine would never have loaded,
  // which is the one thing a pre-spend probe must not do.
  const { loadConfig } = await import('../src/config.js');
  await mod.initialize(loadConfig().modelPath);
  const a = await mod.encode('Preston runs a memory engine called Demiurge.');
  const b = await mod.encode('Demiurge is a memory engine built by Preston.');
  const norm = (v: number[]) => Math.sqrt(v.reduce((s: number, x: number) => s + x * x, 0));
  const cos = a.reduce((s: number, x: number, i: number) => s + x * (b[i] ?? 0), 0) / (norm(a) * norm(b));
  const nonzero = a.filter((x: number) => x !== 0).length;
  if (a.length !== 384 || nonzero < 384) {
    add('embeddings', 'fail', `degraded vector: ${a.length} dims, ${nonzero} nonzero, expected 384 and 384`);
  } else if (cos < 0.7) {
    add('embeddings', 'fail', `paraphrase cosine ${cos.toFixed(4)} below 0.7, model loads but does not discriminate`);
  } else {
    add('embeddings', 'ok', `384 dims all nonzero, paraphrase cosine ${cos.toFixed(4)}`);
  }
} catch (e: any) {
  add('embeddings', 'fail', `will not encode: ${String(e.message).split('\n')[0]}`);
}

// 3. Fixture. Parse it and report the split, so a run never starts against a
//    fixture that is empty, truncated or a different shape than expected.
// FIXTURES ARE NOT ALL UNDER ONE DIRECTORY. This built every path from the
// calibration layout, so for BEAM it looked under calibration for a file that
// lives under fixtures/benchmark/beam, found nothing, and reported SKIP. A
// skipped prerequisite is not a passed one, so the gate refused every BEAM
// launch over a path no bench uses. The bench names its own fixture directory
// here, the same one its runner reads, and an unmapped bench says so rather
// than guessing a layout.
const bench = process.argv[2] ?? 'ece-brier';
const FIXTURES: Record<string, string[]> = {
  'ece-brier': ['./fixtures/benchmark/calibration/ece-brier/mini.json'],
  beam: ['./fixtures/benchmark/beam/beam-mini-indices.json'],
  dialsim: ['./fixtures/benchmark/dialsim'],
  locomo: ['./fixtures/benchmark/locomo-official'],
};
const candidates = FIXTURES[bench.split('/')[0]!] ?? [];
const path = candidates.find((c) => existsSync(c)) ?? candidates[0] ?? '';
if (candidates.length === 0) {
  add('fixture', 'skip', `no fixture declared for bench '${bench}'. Add one to FIXTURES in this file.`);
} else if (!existsSync(path)) {
  add('fixture', 'fail', `declared fixture missing at ${path}`);
} else if (!path.endsWith('.json')) {
  const n = readdirSync(path).filter((f) => f.endsWith('.json')).length;
  add(n > 0 ? 'fixture' : 'fixture', n > 0 ? 'ok' : 'fail', `${n} fixture file(s) under ${path}`);
} else {
  try {
    const fx = JSON.parse(readFileSync(path, 'utf-8'));
    // Fixtures do not share a shape either. Calibration carries scenarios with
    // queries; BEAM's mini index is a map of conversation id to selection. The
    // question both answer is the same one: does this file name any work. A
    // shape check written for one fixture reported the other as empty, which
    // is a refusal over the reader rather than the file.
    // COUNT WHAT THE FILE HOLDS, AND NAME THE UNIT. Calibration carries
    // scenarios with queries. BEAM's mini index maps a conversation id to the
    // ability categories selected for it, so its questions are the product of
    // the two, and counting keys reported 15 questions for a run that asks 300.
    // A count with the wrong noun on it is worse than no count: it read as a
    // fixture problem when the fixture was right.
    let qs: any[];
    let unit: string;
    if (Array.isArray(fx.scenarios)) {
      qs = fx.scenarios.flatMap((sc: any) => sc.queries ?? []);
      unit = 'question(s)';
    } else {
      const convs = Object.entries(fx as Record<string, unknown>);
      qs = convs.flatMap(([, a]) => (Array.isArray(a) ? a : [a]));
      unit = `question(s) across ${convs.length} conversation(s)`;
    }
    if (qs.length === 0) {
      add('fixture', 'fail', 'parses but names no work');
    } else {
      const hn = qs.filter((q: any) => q.expectRefusal).length;
      add(
        'fixture',
        'ok',
        `${qs.length} ${unit}, ${hn} hard-negative, ${qs.length - hn} answerable, about ${qs.length * 2} model calls`,
      );
    }
  } catch (e: any) {
    add('fixture', 'fail', `will not parse: ${String(e.message).split('\n')[0]}`);
  }
}

for (const r of results) {
  const tag = r.status === 'ok' ? 'OK  ' : r.status === 'fail' ? 'FAIL' : 'SKIP';
  console.log(`${tag} ${r.name}: ${r.detail}`);
}
const failed = results.filter((r: any) => r.status === 'fail').length;
const skipped = results.filter((r: any) => r.status === 'skip').length;
if (skipped > 0) {
  console.log(`${skipped} check(s) could not run. A probe that skips a prerequisite has not passed it.`);
  process.exit(2);
}
process.exit(failed > 0 ? 1 : 0);
