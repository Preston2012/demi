/* eslint-disable -- S86 dev/analysis tooling, exempt from engine lint */
// Backfill 3362 real brain facts into a temp engine, then probe retrieval latency + quality
// at that scale on real queries. SPOT_CHECK_RATE=0 keeps trust heuristic (no LLM calls).
process.env.SPOT_CHECK_RATE = '0';
async function main() {
  const dotenv = await import('dotenv');
  dotenv.config({ path: '/root/demiurge-dogfood/.env' });
  dotenv.config({ path: '/root/demiurge/.env' });
  process.env.SPOT_CHECK_RATE = '0';
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const emb = await import('../src/embeddings/index.js');
  await emb.initialize(config.modelPath);
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const { createCoreDispatch } = await import('../src/core/dispatch.js');
  const { readFileSync } = await import('node:fs');
  const { resolve, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = dirname(fileURLToPath(import.meta.url));

  const lines = readFileSync(resolve(here, 'brain_facts.jsonl'), 'utf-8').split('\n').filter(Boolean);
  console.log('brain facts to load:', lines.length);

  const repo = new SqliteMemoryRepository({ ...config, dbPath: ':memory:' });
  await repo.initialize();
  await repo.setMetadata('last_activity', new Date().toISOString());
  const dispatch: any = createCoreDispatch(repo, config);
  const userId = 'brain-corpus';

  const t0 = Date.now();
  let ok = 0,
    rej = 0,
    err = 0;
  for (let i = 0; i < lines.length; i++) {
    try {
      const f = JSON.parse(lines[i]!);
      const r: any = await dispatch.addMemory({
        claim: f.claim,
        subject: f.subject || 'user',
        source: 'user',
        confidence: 0.9,
        user_id: userId,
      });
      if (r && (r.action === 'rejected' || r.rejected || r.status === 'rejected')) rej++;
      else ok++;
    } catch (e) {
      err++;
    }
    if ((i + 1) % 500 === 0)
      console.log(
        '  ...' + (i + 1) + ' loaded (ok=' + ok + ' rej=' + rej + ' err=' + err + ') ' + (Date.now() - t0) + 'ms',
      );
  }
  const loadMs = Date.now() - t0;
  let stored = 0;
  for await (const _ of repo.exportAll(userId)) stored++;
  console.log(
    'BACKFILL done: ok=' +
      ok +
      ' rej=' +
      rej +
      ' err=' +
      err +
      ' | stored=' +
      stored +
      ' | ' +
      loadMs +
      'ms (' +
      (loadMs / lines.length).toFixed(1) +
      'ms/fact)',
  );

  const queries = [
    'What is the current LME baseline?',
    'Which host runs the dogfood instance?',
    'What is the rule about em-dashes?',
    'What extraction model does the engine use?',
    'Why was MR65 chosen over MR40?',
    'Who makes all product decisions?',
    'Is answer routing on or off in production?',
    'How is the database encrypted on CAX11?',
    'What is the anti-regression gate?',
    'What does the kk signal mean?',
  ];
  console.log('=== RETRIEVAL PROBE at ' + stored + ' facts (maxRules=65) ===');
  const times: number[] = [];
  for (const q of queries) {
    const s = Date.now();
    const sr: any = await dispatch.search(q, 65, undefined, userId, undefined);
    const ms = Date.now() - s;
    times.push(ms);
    const mems = (sr.payload?.memories || []).slice(0, 2).map((m: any) => String(m.claim || '').slice(0, 85));
    console.log('[' + ms + 'ms] ' + q + '\n   1) ' + (mems[0] || '(none)') + '\n   2) ' + (mems[1] || ''));
  }
  times.sort((a, b) => a - b);
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  const p95 = times[Math.floor(times.length * 0.95)] ?? times[times.length - 1];
  console.log(
    'LATENCY @ ' + stored + ' facts: mean=' + mean.toFixed(0) + 'ms p95=' + p95 + 'ms (baseline 47ms/109ms @5K)',
  );
}
main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('ERR', e && e.stack ? e.stack : e);
    process.exit(1);
  });
