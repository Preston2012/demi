/**
 * S96: which deployed statements does ANALYZE actually change?
 *
 * The cost side is answered by scripts/analyze-cost.ts. This is the benefit
 * side, and it exists because the honest reading of S95 is uncomfortable: the
 * CROSS JOIN rewrite already put filterValidIds and filterTrustedIds on the
 * primary-key seek WITHOUT statistics, so ANALYZE changes nothing for the two
 * statements that were noticed. Adopting it can only be justified by the
 * statements nobody looked at. Naming every caller of a surface before measuring
 * it is I-262; this applies that to the planner rather than to a function.
 *
 * BINDINGS ARE PART OF THE MEASUREMENT, NOT SCAFFOLDING. The driver is built
 * with SQLITE_ENABLE_STAT4, so ANALYZE writes sqlite_stat4 and the planner reads
 * the ACTUAL BOUND VALUE when choosing an index. The first version of this probe
 * bound the string 'x' for every parameter and reported six statements changing
 * plan, including filterValidIds moving back onto the user index. That was an
 * artefact: 'x' matches no user, so the user index looks perfectly selective for
 * it, while the real tenant owns 4876 of 4877 rows and the planner avoids that
 * index on sight. Every value below is drawn from the store, and any parameter
 * that could not be is counted and named so its statement can be discounted.
 *
 * Read-only: the ANALYZE runs inside a transaction that is rolled back.
 *
 * Usage: DB_PATH=/copy.db npx tsx scripts/plan-sweep.ts [--limit 400]
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv();

import { readFileSync } from 'node:fs';
import { openCipherDb } from '../src/db/cipher-open.js';

interface Statement {
  name: string;
  sql: string;
}

interface Binding {
  params: Record<string, string | number>;
  guessed: string[];
}

function flagValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function out(s: string): void {
  process.stdout.write(`${s}\n`);
}

/** Every `name: db.prepare(...)` in the deployed source, lifted rather than copied. */
function shippedStatements(): Statement[] {
  const src = readFileSync('src/repository/sqlite/queries.ts', 'utf-8');
  const re = /(\w+):\s*db\.prepare\(`([\s\S]*?)`\)/g;
  const found: Statement[] = [];
  let m: RegExpExecArray | null = re.exec(src);
  while (m !== null) {
    found.push({ name: m[1] ?? '', sql: m[2] ?? '' });
    m = re.exec(src);
  }
  return found;
}

const snake = (s: string): string => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

async function main(): Promise<void> {
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig();
  const analysisLimit = Number(flagValue('--limit') ?? 0);

  const // S102: pragma order lives once, in the cipher-open helper.
    db = openCipherDb(config.dbPath, { key: config.dbEncryptionKey });
  if (analysisLimit > 0) db.pragma(`analysis_limit=${analysisLimit}`);

  // Real values, sampled once from the store the plans are being asked about.
  const dominant = (
    db.prepare(`SELECT user_id AS u FROM memories GROUP BY user_id ORDER BY count(*) DESC LIMIT 1`).get() as {
      u: string;
    }
  ).u;
  const realIds = (db.prepare(`SELECT id FROM memories LIMIT 30`).all() as Array<{ id: string }>).map((r) => r.id);
  const columns = new Set(
    (db.prepare(`PRAGMA table_xinfo('memories')`).all() as Array<{ name: string; hidden: number }>)
      .filter((c) => c.hidden === 0)
      .map((c) => c.name),
  );
  const sampleCache = new Map<string, string | null>();
  const sampleColumn = (col: string): string | null => {
    if (sampleCache.has(col)) return sampleCache.get(col) ?? null;
    let v: string | null = null;
    if (columns.has(col)) {
      const row = db.prepare(`SELECT "${col}" AS v FROM memories WHERE "${col}" IS NOT NULL LIMIT 1`).get() as
        | { v: string | null }
        | undefined;
      v = row?.v ?? null;
    }
    sampleCache.set(col, v);
    return v;
  };

  const bind = (sql: string): Binding => {
    const params: Record<string, string | number> = {};
    const guessed: string[] = [];
    for (const m of sql.matchAll(/@(\w+)/g)) {
      const n = m[1] ?? '';
      if (n in params) continue;
      const lower = n.toLowerCase();
      if (lower.includes('ids') || lower.includes('json')) {
        params[n] = JSON.stringify(realIds);
      } else if (n === 'userId' || lower === 'user') {
        params[n] = dominant;
      } else if (lower.includes('limit') || lower.includes('offset') || lower === 'k' || lower === 'n') {
        params[n] = 30;
      } else {
        const sampled = sampleColumn(snake(n)) ?? sampleColumn(snake(n.replace(/^memory/, '')));
        if (sampled !== null) {
          params[n] = sampled;
        } else if (lower.includes('now') || lower.endsWith('at') || lower.includes('iso') || lower.includes('time')) {
          params[n] = new Date().toISOString();
        } else {
          params[n] = 'x';
          guessed.push(n);
        }
      }
    }
    return { params, guessed };
  };

  const statements = shippedStatements();
  const bindings = new Map<string, Binding>(statements.map((s) => [s.name, bind(s.sql)]));

  const planOf = (s: Statement): string | null => {
    try {
      const positional = (s.sql.match(/\?/g) ?? []).length;
      const rows = (
        positional > 0
          ? db.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).all(...Array.from({ length: positional }, () => 'x'))
          : db.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).all(bindings.get(s.name)?.params ?? {})
      ) as Array<{ detail: string }>;
      return rows.map((r) => r.detail).join(' | ');
    } catch {
      return null;
    }
  };

  const before = new Map<string, string | null>();
  for (const s of statements) before.set(s.name, planOf(s));

  db.exec('BEGIN');
  const after = new Map<string, string | null>();
  try {
    db.exec('ANALYZE');
    for (const s of statements) after.set(s.name, planOf(s));
  } finally {
    db.exec('ROLLBACK');
  }

  const unplannable = statements.filter((s) => before.get(s.name) === null);
  const changed = statements.filter((s) => {
    const b = before.get(s.name);
    const a = after.get(s.name);
    return b !== null && a !== null && b !== a;
  });
  const solid = changed.filter((s) => (bindings.get(s.name)?.guessed.length ?? 0) === 0);
  const shaky = changed.filter((s) => (bindings.get(s.name)?.guessed.length ?? 0) > 0);
  const positionalOnly = statements.filter((s) => (s.sql.match(/\?/g) ?? []).length > 0);

  out(`# plan sweep`);
  out(`store            ${config.dbPath}`);
  out(`analysis_limit   ${analysisLimit > 0 ? String(analysisLimit) : 'unset'}`);
  out(
    `dominant tenant  owns ${(db.prepare(`SELECT count(*) c FROM memories WHERE user_id = ?`).get(dominant) as { c: number }).c} of ${(db.prepare(`SELECT count(*) c FROM memories`).get() as { c: number }).c} rows`,
  );
  out(`statements       ${statements.length} lifted from queries.ts`);
  out(`positional-param ${positionalOnly.length} bound with placeholders, treat as guessed`);
  out(
    `unplannable      ${unplannable.length}${unplannable.length > 0 ? ` (${unplannable.map((s) => s.name).join(', ')})` : ''}`,
  );
  out(`plan changed     ${changed.length} of ${statements.length - unplannable.length} plannable`);
  out(`  with every value drawn from the store: ${solid.length}`);
  out(`  with at least one guessed value:       ${shaky.length}`);
  out(``);

  const show = (list: Statement[], heading: string): void => {
    if (list.length === 0) return;
    out(`## ${heading}`);
    for (const s of list) {
      const g = bindings.get(s.name)?.guessed ?? [];
      out(`### ${s.name}${g.length > 0 ? ` [guessed: ${g.join(', ')}]` : ''}`);
      out(`  before: ${before.get(s.name) ?? ''}`);
      out(`  after:  ${after.get(s.name) ?? ''}`);
    }
    out(``);
  };
  show(solid, 'plan moves on real bindings');
  show(shaky, 'plan moves, but at least one value was guessed, so discount these');

  if (solid.length === 0) {
    out(`No statement with fully real bindings changes plan under ANALYZE on this`);
    out(`store. On this evidence ANALYZE buys nothing here.`);
  }

  const stillThere = db.prepare(`SELECT name FROM sqlite_master WHERE name='sqlite_stat1'`).get();
  out(`rolled back, sqlite_stat1 present: ${Boolean(stillThere)}`);
  db.close();
}

void main();
