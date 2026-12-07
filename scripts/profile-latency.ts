/* eslint-disable -- S86 dev/analysis tooling, exempt from engine lint */
// Latency attribution profile: load 3239 real brain facts once, then time the same
// 10 queries under 4 configs (all warmed first to remove cold-cache). Isolates whether
// the ~1.7s/query is the temporal stack, the routing classifier, or the base retrieve.
process.env.SPOT_CHECK_RATE = '0';
async function main() {
  const dotenv = await import('dotenv');
  dotenv.config({ path: '/root/demiurge-dogfood/.env' });
  dotenv.config({ path: '/root/demiurge/.env' });
  process.env.SPOT_CHECK_RATE = '0';
  const cfgmod = await import('../src/config.js');
  const emb = await import('../src/embeddings/index.js');
  const { SqliteMemoryRepository } = await import('../src/repository/sqlite/index.js');
  const { createCoreDispatch } = await import('../src/core/dispatch.js');
  const { readFileSync } = await import('node:fs');
  const { resolve, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = dirname(fileURLToPath(import.meta.url));

  const config = cfgmod.loadConfig();
  await emb.initialize(config.modelPath);

  const lines = readFileSync(resolve(here, 'brain_facts.jsonl'), 'utf-8').split('\n').filter(Boolean);
  const repo = new SqliteMemoryRepository({ ...config, dbPath: ':memory:' });
  await repo.initialize();
  await repo.setMetadata('last_activity', new Date().toISOString());
  const loader: any = createCoreDispatch(repo, config);
  let ok = 0;
  for (const ln of lines) {
    try {
      const f = JSON.parse(ln);
      await loader.addMemory({
        claim: f.claim,
        subject: f.subject || 'user',
        source: 'user',
        confidence: 0.9,
        user_id: 'brain-corpus',
      });
      ok++;
    } catch {}
  }
  console.log('corpus loaded:', ok, 'facts (userId brain-corpus)\n');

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

  async function timeConfig(label: string, env: Record<string, string>) {
    const saved: Record<string, string | undefined> = {};
    for (const k in env) {
      saved[k] = process.env[k];
      process.env[k] = env[k];
    }
    const cfg = cfgmod.loadConfig();
    const d: any = createCoreDispatch(repo, cfg);
    for (const q of queries) {
      try {
        await d.search(q, 65, undefined, 'brain-corpus', undefined);
      } catch {}
    } // warm
    const times: number[] = [];
    for (const q of queries) {
      const s = Date.now();
      try {
        await d.search(q, 65, undefined, 'brain-corpus', undefined);
      } catch {}
      times.push(Date.now() - s);
    }
    for (const k in saved) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k] as string;
    }
    times.sort((a, b) => a - b);
    const mean = times.reduce((a, b) => a + b, 0) / times.length;
    const p95 = times[Math.floor(times.length * 0.95)] ?? times[times.length - 1];
    console.log(
      label.padEnd(30) +
        ' mean=' +
        mean.toFixed(0) +
        'ms  p95=' +
        p95 +
        'ms  (min=' +
        times[0] +
        ' max=' +
        times[times.length - 1] +
        ')',
    );
  }

  console.log('=== LATENCY BY CONFIG (warm, 3239 facts, maxRules=65) ===');
  await timeConfig('A full (dogfood flags)', {});
  await timeConfig('B no-temporal', {
    TEMPORAL_ENABLED: 'false',
    BI_TEMPORAL_ENABLED: 'false',
    ENTITY_SPLIT_TEMPORAL: 'false',
  });
  await timeConfig('C no-routing-classifier', { QUERY_ROUTING_CLASSIFIER_ENABLED: 'false' });
  await timeConfig('D lean (temporal+routing off)', {
    TEMPORAL_ENABLED: 'false',
    BI_TEMPORAL_ENABLED: 'false',
    ENTITY_SPLIT_TEMPORAL: 'false',
    QUERY_ROUTING_CLASSIFIER_ENABLED: 'false',
  });
}
main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('ERR', e && e.stack ? e.stack : e);
    process.exit(1);
  });
