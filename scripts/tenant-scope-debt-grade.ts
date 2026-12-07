/**
 * The tenant scope debt comparator, as a pure function.
 *
 * WHY IT IS NOT IN regen-tenant-scope-debt.ts. That script is a top level
 * executable: importing it reads the debt file and rewrites it. A test that
 * imported it to grade the comparator would rewrite the scoreboard as a side
 * effect of grading it, which is the same defect as a gate that edits what it
 * measures. The comparison is the part worth testing, so the comparison lives
 * where it can be called without doing anything.
 *
 * WHAT IT COMPARES. The committed debt list against the set of unqualified
 * memory statements a real suite run prepared, collected by the observer in
 * src/repository/sqlite/tenant-qualified.ts. Equal passes, lower passes and
 * names what to delete, higher fails.
 *
 * WHAT IT CANNOT SEE, stated here because the number it prints gets quoted.
 * The boundary that feeds it matches `memories` and nothing else, so episodes,
 * temporal events, the vault index and telemetry never reach the observer. A
 * verdict of zero debt would mean the memories table is scoped, not that the
 * principal is carried.
 */

export type DebtRow = { sha256: string; seen: number; sql: string };
export type Debt = { declared: string; count: number; statements: DebtRow[] };

/** One prepare the boundary refused or let through on the debt list. */
export type ObservedRow = { sha256: string; declared: boolean; sql: string };

export type Verdict = {
  /** 0 pass, 1 the debt grew, 2 nothing was observed so the run proves nothing. */
  code: 0 | 1 | 2;
  /** Distinct statements the run prepared. */
  distinct: number;
  /** Total prepares recorded, which is a prepare count and not a leak count. */
  total: number;
  /** Observed statements the committed file does not carry. Any means growth. */
  undeclared: { sha256: string; seen: number; sql: string }[];
  /** Committed rows no run prepares any more. These are the ones to delete. */
  unobserved: DebtRow[];
  lines: string[];
};

export function gradeDebt(observedRows: ObservedRow[], debt: Debt, files: number): Verdict {
  const observed = new Map<string, { sha256: string; seen: number; sql: string }>();
  for (const row of observedRows) {
    const hit = observed.get(row.sha256);
    if (hit) hit.seen += 1;
    else observed.set(row.sha256, { sha256: row.sha256, seen: 1, sql: row.sql });
  }

  // A run that observed nothing is not a clean run, it is a run where the
  // recorder never fired. Passing on it would report green for every change
  // after it, which is the one failure a gate exists to prevent.
  if (files === 0 || observedRows.length === 0) {
    return {
      code: 2,
      distinct: 0,
      total: 0,
      undeclared: [],
      unobserved: [],
      lines: [
        `observed nothing: ${files} worker files, ${observedRows.length} statements.`,
        'DEMIURGE_TENANT_DEBT_OBSERVE was not set for the suite, or no suite ran.',
      ],
    };
  }

  const declared = new Set(debt.statements.map((r) => r.sha256));
  const undeclared = [...observed.values()].filter((r) => !declared.has(r.sha256));
  const unobserved = debt.statements.filter((r) => !observed.has(r.sha256));
  const lines = [
    `observed: ${observedRows.length} statements over ${files} worker files, ${observed.size} distinct`,
    `committed count: ${debt.count}`,
  ];

  if (undeclared.length) {
    lines.push(`THE DEBT GREW. ${undeclared.length} statement(s) the file does not carry:`);
    for (const row of undeclared) {
      lines.push(`  ${row.sha256.slice(0, 8)} seen ${row.seen}: ${row.sql.slice(0, 96)}`);
    }
    lines.push('Add the tenant predicate, or mark it /* system-scope */ on purpose.');
    return { code: 1, distinct: observed.size, total: observedRows.length, undeclared, unobserved, lines };
  }

  if (observed.size > debt.count) {
    lines.push(
      `THE DEBT GREW: ${observed.size} distinct observed against a committed count of ${debt.count}.`,
    );
    return { code: 1, distinct: observed.size, total: observedRows.length, undeclared, unobserved, lines };
  }

  if (unobserved.length) {
    lines.push(`the debt shrank: ${unobserved.length} row(s) no run prepares any more.`);
    for (const row of unobserved) {
      lines.push(`  drop ${row.sha256.slice(0, 8)}: ${row.sql.slice(0, 96)}`);
    }
    lines.push(`commit the debt file with count ${observed.size}.`);
  } else {
    lines.push('the debt is exactly what the file declares.');
  }
  return { code: 0, distinct: observed.size, total: observedRows.length, undeclared, unobserved, lines };
}
