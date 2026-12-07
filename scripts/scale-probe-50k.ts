/* eslint-disable -- S86 dev/analysis tooling, exempt from engine lint */
// S86 50k single-user scale probe.
// COST: $0. SPOT_CHECK_RATE=0 (no LLM on write), FACT_DEDUP=false (guarantee distinct fills),
// in-memory store (isolated, ephemeral, no real brain touched), local BGE encode only, no answer LLM.
// MEASURES at 5k/25k/50k checkpoints: ingest ms/fact, retrieval latency mean/p95,
// gold-fact recall@65 + mean rank (30 controlled needles), cross-domain interference (on-domain hits in top-10).
process.env.SPOT_CHECK_RATE = '0';
process.env.FACT_DEDUP = 'false';

async function main() {
  const dotenv = await import('dotenv');
  dotenv.config({ path: '/root/demiurge-dogfood/.env' });
  dotenv.config({ path: '/root/demiurge/.env' });
  process.env.SPOT_CHECK_RATE = '0';
  process.env.FACT_DEDUP = 'false';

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

  const TARGET = parseInt(process.env.PROBE_TARGET || '50000', 10);
  const CHECKPOINTS = (process.env.PROBE_CHECKPOINTS || '5000,25000,50000')
    .split(',')
    .map((x) => parseInt(x, 10))
    .filter((c) => c <= TARGET);
  const userId = 'scale-50k';
  const domains = ['cooking', 'sports', 'finance', 'travel', 'medicine', 'music', 'gardening', 'automotive'];

  // 30 controlled gold needles with unique tokens + matching queries
  const gold: { claim: string; query: string; token: string }[] = [];
  for (let i = 0; i < 30; i++) {
    const d = domains[i % domains.length]!;
    const token = 'GOLDFACT' + String(i).padStart(2, '0');
    gold.push({
      token,
      claim:
        'In the ' +
        d +
        ' domain, the special reference value ' +
        token +
        ' is exactly ' +
        (1000 + i) +
        ' and was recorded on day ' +
        (i + 1) +
        '.',
      query: 'What is the special reference value ' + token + ' in ' + d + '?',
    });
  }

  // real brain facts = needles (known content)
  const brainLines = readFileSync(resolve(here, 'brain_facts.jsonl'), 'utf-8').split('\n').filter(Boolean);
  const brainFacts = brainLines
    .map((l) => {
      try {
        const f = JSON.parse(l);
        return { claim: String(f.claim), subject: String(f.subject || 'user') };
      } catch {
        return null;
      }
    })
    .filter(Boolean) as { claim: string; subject: string }[];

  // templated distractors, domain-labeled, no LLM
  const names = [
    'Alex',
    'Sam',
    'Jordan',
    'Taylor',
    'Casey',
    'Morgan',
    'Riley',
    'Jamie',
    'Avery',
    'Quinn',
    'Drew',
    'Reese',
  ];
  const cities = [
    'Portland',
    'Denver',
    'Austin',
    'Miami',
    'Seattle',
    'Boston',
    'Chicago',
    'Phoenix',
    'Dallas',
    'Atlanta',
  ];
  const keys = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
  function distractor(i: number): { claim: string; subject: string } {
    const d = domains[i % domains.length]!;
    const n = names[i % names.length]!;
    const c = cities[(i * 7) % cities.length]!;
    const v = (i * 31) % 99999;
    const map: Record<string, string> = {
      cooking:
        n +
        ' bakes the ' +
        d +
        ' dish at ' +
        (300 + (i % 200)) +
        ' degrees for ' +
        (10 + (i % 50)) +
        ' minutes using recipe ' +
        v +
        '.',
      sports: n + ' scored ' + (i % 40) + ' points in the ' + c + ' ' + d + ' match number ' + v + ' last season.',
      finance:
        'Account ' +
        v +
        ' in ' +
        c +
        ' holds a ' +
        d +
        ' balance of ' +
        (1000 + v) +
        ' dollars as of quarter ' +
        (1 + (i % 4)) +
        '.',
      travel:
        n +
        ' traveled from ' +
        c +
        ' to destination ' +
        v +
        ' on a ' +
        d +
        ' trip lasting ' +
        (1 + (i % 14)) +
        ' days.',
      medicine: 'Patient ' + v + ' in ' + c + ' received ' + d + ' dosage ' + (1 + (i % 500)) + ' mg from ' + n + '.',
      music:
        n + ' composed ' + d + ' track ' + v + ' in the key of ' + keys[i % 7]! + ' at ' + (60 + (i % 120)) + ' bpm.',
      gardening: n + ' planted ' + v + ' ' + d + ' seeds in ' + c + ' expecting bloom in ' + (1 + (i % 12)) + ' weeks.',
      automotive:
        'Vehicle ' +
        v +
        ' serviced in ' +
        c +
        ' needed ' +
        d +
        ' part ' +
        (1 + (i % 900)) +
        ' after ' +
        (1000 + v) +
        ' miles.',
    };
    // S95: d is one of the eight domain literals by construction, and map has a
    // branch for each, so the lookup is total. Nothing under scripts/ was type
    // checked, so neither the index type nor the result was ever verified.
    return { claim: map[d]!, subject: d };
  }

  // assemble: gold + brain first (present at every checkpoint), then distractors to TARGET
  const corpus: { claim: string; subject: string }[] = [];
  for (const g of gold) corpus.push({ claim: g.claim, subject: 'reference' });
  for (const b of brainFacts) corpus.push(b);
  let di = 0;
  while (corpus.length < TARGET) corpus.push(distractor(di++));
  if (corpus.length > TARGET) corpus.length = TARGET;
  console.log(
    'corpus assembled: total=' +
      corpus.length +
      ' (gold=' +
      gold.length +
      ' brain=' +
      brainFacts.length +
      ' distractors=' +
      di +
      ')',
  );

  const probeDb = process.env.PROBE_DB || ':memory:';
  if (probeDb !== ':memory:') {
    const fs = await import('node:fs');
    for (const sfx of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(probeDb + sfx)) fs.unlinkSync(probeDb + sfx);
      } catch {}
    }
  }
  console.log('PROBE DB:', probeDb);
  const repo = new SqliteMemoryRepository({ ...config, dbPath: probeDb });
  await repo.initialize();
  await repo.setMetadata('last_activity', new Date().toISOString());
  const dispatch: any = createCoreDispatch(repo, config);

  const brainQueries = [
    'Is answer routing on or off in production?',
    'What does the kk signal mean?',
    'What is the rule about em-dashes?',
  ];

  async function probe(label: string, stored: number) {
    const lat: number[] = [];
    let goldFound = 0;
    const ranks: number[] = [];
    for (const g of gold) {
      const s = Date.now();
      const sr: any = await dispatch.search(g.query, 65, undefined, userId, undefined);
      lat.push(Date.now() - s);
      const mems = (sr && (sr.payload?.memories || sr.memories)) || [];
      const rank = mems.findIndex((m: any) => String(m.claim || '').includes(g.token));
      if (rank >= 0) {
        goldFound++;
        ranks.push(rank + 1);
      } else ranks.push(999);
    }
    let onDomainSum = 0;
    for (const dom of domains) {
      const s = Date.now();
      const sr: any = await dispatch.search(
        'Tell me about ' + dom + ' details and records',
        10,
        undefined,
        userId,
        undefined,
      );
      lat.push(Date.now() - s);
      const mems = ((sr && (sr.payload?.memories || sr.memories)) || []).slice(0, 10);
      onDomainSum += mems.filter((m: any) => String(m.subject || '') === dom).length;
    }
    for (const q of brainQueries) {
      const s = Date.now();
      await dispatch.search(q, 65, undefined, userId, undefined);
      lat.push(Date.now() - s);
    }
    lat.sort((a, b) => a - b);
    const mean = lat.reduce((a, b) => a + b, 0) / lat.length;
    const p95 = lat[Math.floor(lat.length * 0.95)] ?? lat[lat.length - 1];
    const hit = ranks.filter((r) => r < 999);
    const meanRank = (hit.reduce((a, b) => a + b, 0) / (hit.length || 1)).toFixed(2);
    const top1 = ranks.filter((r) => r === 1).length;
    const avgOnDomain = (onDomainSum / domains.length).toFixed(1);
    console.log(
      'CHECKPOINT ' +
        label +
        ' stored=' +
        stored +
        ': lat mean=' +
        mean.toFixed(0) +
        'ms p95=' +
        p95 +
        'ms | gold recall@65=' +
        ((goldFound / gold.length) * 100).toFixed(0) +
        '% top1=' +
        top1 +
        '/' +
        gold.length +
        ' meanRank=' +
        meanRank +
        ' | onDomain top10 avg=' +
        avgOnDomain +
        '/10',
    );
  }

  const t0 = Date.now();
  let ok = 0,
    rej = 0,
    err = 0,
    cpIdx = 0;
  for (let i = 0; i < corpus.length; i++) {
    const f = corpus[i]!;
    try {
      const r: any = await dispatch.addMemory({
        claim: f.claim!,
        subject: f.subject!,
        source: 'user',
        confidence: 0.9,
        user_id: userId,
      });
      if (r && (r.action === 'rejected' || r.rejected || r.status === 'rejected')) rej++;
      else ok++;
    } catch (e) {
      err++;
    }
    if ((i + 1) % 2000 === 0)
      console.log(
        '  ...' +
          (i + 1) +
          ' ingested (ok=' +
          ok +
          ' rej=' +
          rej +
          ' err=' +
          err +
          ') ' +
          ((Date.now() - t0) / 1000).toFixed(0) +
          's',
      );
    if (cpIdx < CHECKPOINTS.length && i + 1 === CHECKPOINTS[cpIdx]) {
      let stored = 0;
      for await (const _ of repo.exportAll(userId)) stored++;
      console.log(
        '--- reached ' +
          CHECKPOINTS[cpIdx] +
          ' inserted (ok=' +
          ok +
          ' rej=' +
          rej +
          '), stored=' +
          stored +
          ', ' +
          ((Date.now() - t0) / 1000).toFixed(0) +
          's (' +
          ((Date.now() - t0) / (i + 1)).toFixed(1) +
          'ms/fact) ---',
      );
      await probe('@' + CHECKPOINTS[cpIdx], stored);
      cpIdx++;
    }
  }
  let stored = 0;
  for await (const _ of repo.exportAll(userId)) stored++;
  console.log(
    'INGEST COMPLETE: ok=' +
      ok +
      ' rej=' +
      rej +
      ' err=' +
      err +
      ' | stored=' +
      stored +
      ' | ' +
      ((Date.now() - t0) / 1000).toFixed(0) +
      's total (' +
      ((Date.now() - t0) / corpus.length).toFixed(1) +
      'ms/fact)',
  );
  console.log('baseline ref: 47ms mean / 109ms p95 @ ~5K facts (LOCOMO full, per FACTS.md)');
}
main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('PROBE_ERR', e && e.stack ? e.stack : e);
    process.exit(1);
  });
