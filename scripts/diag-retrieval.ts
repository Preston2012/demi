/* eslint-disable -- S86 dev/analysis tooling, exempt from engine lint */
// Diagnose why retrieval returned empty: inspect addMemory trust outcome + raw search shape.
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
  const lines = readFileSync(resolve(here, 'brain_facts.jsonl'), 'utf-8').split('\n').filter(Boolean).slice(0, 30);

  const repo = new SqliteMemoryRepository({ ...config, dbPath: ':memory:' });
  await repo.initialize();
  await repo.setMetadata('last_activity', new Date().toISOString());
  const dispatch: any = createCoreDispatch(repo, config);
  const userId = 'diag';

  const actions: Record<string, number> = {};
  for (let i = 0; i < lines.length; i++) {
    const f = JSON.parse(lines[i]!);
    const src = i < 15 ? 'import' : 'user';
    const r: any = await dispatch.addMemory({
      claim: f.claim,
      subject: f.subject || 'user',
      source: src,
      confidence: 0.9,
      user_id: userId,
    });
    const key = src + ':' + (r.action || r.trustClass || r.status || JSON.stringify(Object.keys(r)));
    actions[key] = (actions[key] || 0) + 1;
    if (i < 3 || i === 15) console.log('addMemory[' + src + '] ->', JSON.stringify(r).slice(0, 220));
  }
  console.log('ACTIONS:', JSON.stringify(actions));

  // exportAll trust classes
  const tc: Record<string, number> = {};
  let total = 0;
  for await (const rec of repo.exportAll(userId)) {
    total++;
    const k = (rec as any).trustClass || (rec as any).reviewStatus || 'unknown';
    tc[k] = (tc[k] || 0) + 1;
  }
  console.log('exportAll total:', total, '| trustClasses:', JSON.stringify(tc));

  // raw search shape
  const sr: any = await dispatch.search('what is the LME baseline', 65, undefined, userId, undefined);
  console.log('SEARCH keys:', JSON.stringify(Object.keys(sr)));
  console.log('SEARCH.payload keys:', sr.payload ? JSON.stringify(Object.keys(sr.payload)) : 'no payload');
  console.log('memories len:', (sr.payload?.memories || sr.memories || []).length);
  console.log('SEARCH raw (1200):', JSON.stringify(sr).slice(0, 1200));
}
main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('ERR', e && e.stack ? e.stack : e);
    process.exit(1);
  });
