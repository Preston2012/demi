#!/usr/bin/env tsx
/* eslint-disable -- S86 dev/analysis tooling, exempt from engine lint */
/**
 * Phase 1 extraction-VARIANCE quantification (S80).
 *
 * Runs the CURRENT MULTI_SPEAKER_EXTRACTION_PROMPT N times over a sample of
 * LOCOMO conv-0 sessions (live nano, temp 0, production shape). Measures how
 * much the extracted fact set flickers run to run, to separate systematic
 * extraction misses (fixable via prompt) from model variance (not fixable).
 *
 * Facts are fuzzy-clustered (token Jaccard > 0.6) so re-phrasings of the same
 * fact count as the same. A cluster spanning all N runs = STABLE; spanning 1
 * run = FLICKER. Also scans for the "daughter named Matt Patterson"
 * hallucination and whether the "Matt Patterson performer" fact appears.
 *
 * Run (CAX21): unset NODE_ENV; export NODE_ENV=development;
 *   node_modules/.bin/tsx scripts/extract-variance.ts --runs 5 --sessions 6
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function toks(s: string): Set<string> {
  return new Set(
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9%$.\s-]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3),
  );
}
function jac(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter || 1);
}

async function main() {
  const args = process.argv.slice(2);
  const get = (f: string, d: string) => {
    const i = args.indexOf(f);
    // S95: the default was only applied when the flag was ABSENT. A trailing
    // flag with no value returned undefined and parseInt(undefined) is NaN.
    return i !== -1 ? (args[i + 1] ?? d) : d;
  };
  const N = parseInt(get('--runs', '5'), 10);
  const maxSessions = parseInt(get('--sessions', '6'), 10);

  const dotenv = await import('dotenv');
  dotenv.config({ path: resolve(__dirname, '../.env') });
  process.env.DEMIURGE_API_KEY = process.env.DEMIURGE_API_KEY || 'benchmark-' + 'a'.repeat(24);
  process.env.LOG_LEVEL = 'error';
  process.env.EXTRACTION_MODEL = 'gpt-4.1-nano';

  const { loadConfig } = await import('../src/config.js');
  loadConfig();
  const { runProviderChain } = await import('../src/llm/provider-chain.js');
  const { MULTI_SPEAKER_EXTRACTION_PROMPT } = await import('../src/extract/index.js');

  const dataset = JSON.parse(
    readFileSync(resolve(__dirname, '../fixtures/benchmark/locomo-official/locomo10.json'), 'utf-8'),
  );
  const conv = dataset[0].conversation as Record<string, any>;
  const sessionKeys = Object.keys(conv)
    .filter((k) => /^session_\d+$/.test(k))
    .sort((a, b) => parseInt(a.slice(8)) - parseInt(b.slice(8)));

  // sample: first maxSessions sessions, but ensure session_11 (Matt Patterson) is in
  let chosen = sessionKeys.slice(0, maxSessions);
  if (!chosen.includes('session_11') && sessionKeys.includes('session_11'))
    chosen = [...chosen.slice(0, maxSessions - 1), 'session_11'];

  const sys = 'You are a precise fact extractor. Reply only with valid JSON matching the requested shape.';
  const extract = async (text: string): Promise<string[]> => {
    const r = await runProviderChain(sys, MULTI_SPEAKER_EXTRACTION_PROMPT + text, {
      cell: 'extraction',
      chain: ['gpt-4.1-nano'],
      noFallback: true,
      maxTokens: 1500,
      temperature: 0,
      cacheKey: 'demiurge:extract:variance',
    } as any);
    const cleaned = r.text
      .trim()
      .replace(/^```json?\n?/m, '')
      .replace(/\n?```$/m, '')
      .trim();
    try {
      const arr = JSON.parse(cleaned);
      return Array.isArray(arr) ? arr.map((c: any) => String(c.claim || '')).filter(Boolean) : [];
    } catch {
      return [];
    }
  };

  let totStable = 0;
  let totMedium = 0;
  let totFlicker = 0;
  const countCVs: number[] = [];
  let hallucHits = 0;
  let artistHits = 0;

  for (const sk of chosen) {
    const msgs = conv[sk];
    if (!Array.isArray(msgs)) continue;
    const text = msgs.map((m: any) => `${m.speaker}: ${m.text}`).join('\n');
    if (text.length < 50) continue;

    const runs: string[][] = [];
    for (let i = 0; i < N; i++) runs.push(await extract(text));
    const counts = runs.map((r) => r.length);
    const mean = counts.reduce((a, b) => a + b, 0) / N;
    const sd = Math.sqrt(counts.reduce((a, b) => a + (b - mean) ** 2, 0) / N);
    countCVs.push(mean ? sd / mean : 0);

    // fuzzy cluster all claims; track which runs each cluster spans
    type Cl = { rep: Set<string>; runs: Set<number>; sample: string };
    const clusters: Cl[] = [];
    runs.forEach((claims, ri) => {
      for (const c of claims) {
        const ct = toks(c);
        let placed = false;
        for (const cl of clusters) {
          if (jac(ct, cl.rep) > 0.6) {
            cl.runs.add(ri);
            placed = true;
            break;
          }
        }
        if (!placed) clusters.push({ rep: ct, runs: new Set([ri]), sample: c });
      }
    });
    const stable = clusters.filter((c) => c.runs.size >= Math.ceil(0.8 * N)).length;
    const flicker = clusters.filter((c) => c.runs.size <= Math.floor(0.4 * N)).length;
    const medium = clusters.length - stable - flicker;
    totStable += stable;
    totMedium += medium;
    totFlicker += flicker;

    // hallucination + artist scans (session_11)
    for (const claims of runs) {
      for (const c of claims) {
        if (/daughter.*Matt Patterson|Matt Patterson.*daughter|daughter (is )?named Matt/i.test(c)) hallucHits++;
        if (/Matt Patterson/i.test(c) && /(saw|perform|concert|sing|artist|music)/i.test(c)) artistHits++;
      }
    }

    console.log(
      `${sk}: counts=[${counts.join(',')}] CV=${(countCVs[countCVs.length - 1]! * 100).toFixed(0)}%  facts: stable=${stable} medium=${medium} flicker=${flicker} (${clusters.length} distinct)`,
    );
  }

  const tot = totStable + totMedium + totFlicker;
  console.log('\n=== EXTRACTION VARIANCE SUMMARY ===');
  console.log(`sessions=${chosen.length}  runs each=${N}`);
  console.log(`distinct facts across all runs: ${tot}`);
  console.log(
    `  STABLE  (in >=${Math.ceil(0.8 * N)}/${N} runs): ${totStable}  (${((100 * totStable) / tot).toFixed(1)}%)`,
  );
  console.log(`  MEDIUM:                          ${totMedium}  (${((100 * totMedium) / tot).toFixed(1)}%)`);
  console.log(
    `  FLICKER (in <=${Math.floor(0.4 * N)}/${N} runs): ${totFlicker}  (${((100 * totFlicker) / tot).toFixed(1)}%)`,
  );
  console.log(
    `mean per-session claim-count CV: ${((countCVs.reduce((a, b) => a + b, 0) / countCVs.length) * 100).toFixed(1)}%`,
  );
  console.log(`\nMatt-Patterson hallucination occurrences across all runs: ${hallucHits}`);
  console.log(`Matt-Patterson performer-fact occurrences across all runs: ${artistHits}`);
  console.log(`(session_11 ran ${N} times; consistent capture would be ${N})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
