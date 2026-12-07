import type Database from 'better-sqlite3-multiple-ciphers';

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require_ = createRequire(import.meta.url);
const DEBT: { statements: { sha256: string }[] } = require_('./tenant-scope-debt.json');
const DEBT_HASHES = new Set(DEBT.statements.map((s) => s.sha256));

/**
 * A statement carried on the dated debt list runs unqualified. Anything else
 * does not. The list cannot grow without a person adding a row to it, which is
 * the whole point: the boundary is on and the debt is frozen.
 */
/**
 * The debt key. Whitespace collapses so a reformatted statement keeps its key,
 * and a run of comma separated bind markers collapses to a single marker so
 * every arity of a dynamically built statement keys the same.
 *
 * WHY THE SECOND HALF EXISTS. getInvalidatedIds builds `WHERE id IN (...)` with
 * one marker per candidate, so the statement text is different on every call and
 * a whole statement hash can never cover it. The first debt file froze the
 * arities one local run happened to see and CI hit others, which is not a
 * missing row, it is a key that cannot exist. Both the reader below and
 * scripts/regen-tenant-scope-debt.ts call this one function, so the two cannot
 * disagree about what a statement hashes to.
 */
export function canonicalSqlForDebt(sql: string): string {
  return sql
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
    .replace(/\?(?:\s*,\s*\?)+/g, '?');
}

function isDeclaredScopeDebt(sql: string): boolean {
  return DEBT_HASHES.has(createHash('sha256').update(canonicalSqlForDebt(sql)).digest('hex'));
}

export const SYSTEM_SCOPE_SQL_MARKER = '/* system-scope */';

/**
 * The boundary's own refusal, as a type rather than a string.
 *
 * Packet J: `withTenantQualification` wrapped the WHOLE prepare in one catch
 * and recorded everything it caught as tenant debt. SQLite's own errors go
 * through that same prepare, so `no such table: temporal_events` was filed as
 * an unqualified memory statement and counted against the ratchet. Two of the
 * five that grew the debt carried `WHERE user_id = ?` and passed the predicate
 * outright; they were only ever missing-table errors wearing a tenant defect's
 * clothes.
 *
 * That is the same family as the S176 lookup that could not resolve: a catch
 * wide enough to swallow a second failure mode reports the one it was named
 * for. The debt list is a worklist, so a row on it that nobody has to fix
 * spends somebody's attention, and a ratchet that refuses a correct change
 * teaches people to route around it.
 */
export class UnqualifiedMemorySqlError extends Error {
  constructor() {
    super('Memory SQL must be tenant-qualified or explicitly marked system-scope');
    this.name = 'UnqualifiedMemorySqlError';
  }
}

const MEMORY_TABLE = /\bmemories\b/i;
const MEMORY_DML = /^(?:select|insert|update|delete|replace|with)\b/i;
const TENANT_BIND_PREDICATE =
  /\b(?:where|and|on)\s+(?:[a-z_][a-z0-9_$]*\s*\.\s*)?user_id\s*=\s*(?:[@:$][a-z_][a-z0-9_]*|\?)/i;

function sqlForQualification(sql: string): string {
  return sql
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim();
}

function isTenantOwnedMemoryInsert(sql: string): boolean {
  const insert = sql.match(/\b(?:insert(?:\s+or\s+[a-z]+)?|replace)\s+into\s+memories\s*\(([^)]*)\)/i);
  const columns = insert?.[1];
  if (!columns) return false;

  return columns
    .split(',')
    .map((column) =>
      column
        .trim()
        .replace(/^[`"[]|[`"\]]$/g, '')
        .toLowerCase(),
    )
    .includes('user_id');
}

/**
 * B2 persistence boundary for statements that read or mutate memories.
 * Tenant-owned statements must carry ownership in SQL before prepare runs.
 * System-scoped statements must opt in with the explicit marker.
 */
export function prepareTenantQualifiedStatement(
  db: Pick<Database.Database, 'prepare'>,
  sql: string,
): Database.Statement {
  if (sql.trimStart().startsWith(SYSTEM_SCOPE_SQL_MARKER)) {
    return db.prepare(sql);
  }

  const qualifiedSql = sqlForQualification(sql);
  if (!MEMORY_DML.test(qualifiedSql) || !MEMORY_TABLE.test(qualifiedSql)) {
    return db.prepare(sql);
  }

  if (isTenantOwnedMemoryInsert(qualifiedSql) || TENANT_BIND_PREDICATE.test(qualifiedSql)) {
    return db.prepare(sql);
  }

  throw new UnqualifiedMemorySqlError();
}

/**
 * THE DEBT IS COLLECTED HERE, because this is the only place that can see it.
 *
 * The debt file is a scoreboard and until now nothing recounted it. The regen
 * script re-derives each key from the sql a row already carries, so it can tell
 * you the file is internally canonical and nothing else: it cannot find a
 * statement the file is missing and it cannot find a row no code prepares any
 * more. A scoreboard that only reads itself is a memory, not a measurement.
 *
 * Every unqualified memory statement passes through the catch below, whether it
 * is declared or refused. With DEMIURGE_TENANT_DEBT_OBSERVE naming a directory,
 * each one is appended as a line of <dir>/<pid>.ndjson. The pid is in the name
 * because vitest runs pool: 'forks' and two workers appending to one file
 * interleave. scripts/regen-tenant-scope-debt.ts --observed merges them.
 *
 * THE ENV IS READ ON EACH CALL, not once at module load, and that is not an
 * oversight. tests/unit/tenant-scope-ratchet.test.ts probes the refusal path on
 * purpose against a synthetic handle, so its deliberate leak was recorded as a
 * real one and the first full run this gate saw reported THE DEBT GREW over a
 * statement no engine prepares. A gate whose first verdict is a false positive
 * teaches people to ignore it. Reading the env here lets that test switch
 * observation off around its own probes, and the cost is one env lookup on a
 * path that only runs for unqualified memory SQL.
 */
let observeTarget: string | null = null;

function observe(sql: string, declared: boolean): void {
  const dir = process.env.DEMIURGE_TENANT_DEBT_OBSERVE?.trim();
  if (!dir) return;
  try {
    if (observeTarget === null) {
      mkdirSync(dir, { recursive: true });
      observeTarget = join(dir, `${process.pid}.ndjson`);
    }
    const canonical = canonicalSqlForDebt(sql);
    const sha256 = createHash('sha256').update(canonical).digest('hex');
    appendFileSync(observeTarget, `${JSON.stringify({ sha256, declared, sql: canonical })}\n`);
  } catch {
    // Observation must never change what a run does. A recorder that can break
    // the thing it records is worse than no recorder: the first red CI would be
    // read as a tenant bug, which is the exact misread S217 already cost a
    // session. A failed write loses one row and the comparator says so, because
    // a hash it never saw reads as a row nobody prepares.
  }
}

/**
 * Install the B2 boundary on a database handle.
 *
 * WHY HERE AND NOT AT A CALL SITE. There are 311 prepare sites in src and 102
 * of them name memories. A boundary on one of them meters that one and says
 * nothing about the other 101. Every module that touches memory SQL takes its
 * handle from the repository getDb(), so the handle is the choke point.
 *
 * WHY A DEBT LIST AND NOT A FLAG. Turning this on refused 2889 statements in
 * one suite run, which was 29 distinct statements. Reading all 29 showed 26
 * carry no tenant predicate at all and 3 are scoped with a string literal that
 * the literal-stripping step blinds this module to. So the predicate is right
 * and the store is not scoped. Threading a tenant through 26 query sites is
 * the A2 cluster of work and it is not one commit.
 *
 * The list below is what that debt was on 2026-09-06, keyed by the sha256 of
 * the whitespace-collapsed statement. A statement on the list runs. Any other
 * unqualified memory statement throws. That turns the boundary on today and
 * makes the debt unable to grow, and every row on it is one item of the
 * worklist. Removing a row is how the work gets recorded as done.
 */
export function withTenantQualification<T extends Pick<Database.Database, 'prepare'>>(db: T): T {
  const original = db.prepare.bind(db);
  const shim = { prepare: original } as Pick<Database.Database, 'prepare'>;
  (db as { prepare: unknown }).prepare = (sql: string) => {
    try {
      return prepareTenantQualifiedStatement(shim, sql);
    } catch (err) {
      // Only the boundary's own refusal is tenant debt. Anything else that
      // prepare can throw, a missing table above all, is a different failure
      // and recording it here would put a row on the worklist that no tenant
      // fix can ever remove.
      if (!(err instanceof UnqualifiedMemorySqlError)) throw err;
      const declared = isDeclaredScopeDebt(sql);
      observe(sql, declared);
      if (declared) return original(sql);
      throw err;
    }
  };
  return db;
}
