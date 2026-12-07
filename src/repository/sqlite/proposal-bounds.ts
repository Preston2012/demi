import type Database from 'better-sqlite3-multiple-ciphers';

/**
 * F29, PR 399 class close: every retained byte of a proposal has a bound, and
 * the store enforces it.
 *
 * A proposal row is text a model wrote (the claim and the subject, from an
 * agent credential) and text a reviewer wrote (the decision reason and an
 * edited claim, from a reviewer credential that a model may also hold). All
 * tenants share one database file, so a column that accepts any length is a
 * way for one compromised credential to fill the disk for everyone. Bounds
 * placed at each call site were found missing one column at a time: the claim
 * and the subject were capped, then declined rows, then the decision reason
 * was found with no cap at all.
 *
 * So the bound is a property of the table and not of a caller. This file
 * names a maximum size in UTF-8 bytes for every column of `memory_proposals`,
 * and `installProposalBounds` turns the table into two triggers that refuse an
 * INSERT or an UPDATE that would store more, whichever statement issued it.
 * The callers still check first, so a person gets a sentence and not a
 * constraint error; the triggers are what make the bound hold for a statement
 * nobody has written yet.
 *
 * Bytes, measured as `length(CAST(col AS BLOB))`: SQLite's `length()` on text
 * counts characters and stops at the first NUL, so a NUL followed by a megabyte
 * would count as zero.
 */

/** The longest claim the add-memory schema accepts, in characters. A proposal's claim and edited claim share it. */
export const PROPOSAL_CLAIM_MAX_CHARS = 2000;
/** The longest subject, in characters. */
export const PROPOSAL_SUBJECT_MAX_CHARS = 500;
/** The longest decision reason a reviewer may give, in characters. */
export const PROPOSAL_REASON_MAX_CHARS = 1000;

/**
 * Four bytes for every character a caller-side check allows. A JavaScript
 * string of N UTF-16 units encodes to at most 3N bytes of UTF-8, so a value
 * that passed its character check always fits.
 */
const BYTES_PER_CHAR = 4;

/**
 * Every column of `memory_proposals` and the most bytes it may hold. A test
 * (tests/integration/proposal-bounds.test.ts) fails when the table gains a
 * column this does not name.
 */
export const PROPOSAL_COLUMN_BYTES: Readonly<Record<string, number>> = Object.freeze({
  // Text a caller wrote.
  claim: PROPOSAL_CLAIM_MAX_CHARS * BYTES_PER_CHAR,
  edited_claim: PROPOSAL_CLAIM_MAX_CHARS * BYTES_PER_CHAR,
  subject: PROPOSAL_SUBJECT_MAX_CHARS * BYTES_PER_CHAR,
  decision_reason: PROPOSAL_REASON_MAX_CHARS * BYTES_PER_CHAR,
  // Names. A user id is at most 128 characters by its schema; an actor tag is cut at 80.
  user_id: 1024,
  writer: 320,
  decided_by: 320,
  edited_by: 320,
  // Fixed shapes: UUIDs, a sha256 in hex, ISO timestamps, one of three words.
  id: 128,
  memory_id: 128,
  attempt_token: 128,
  claim_hash: 128,
  created_at: 64,
  decided_at: 64,
  status: 16,
});

/**
 * The bound for a column the table above does not name. That happens when a
 * newer release added a column and this older binary is started on its file:
 * the column is still bounded, and the engine still starts.
 */
export const PROPOSAL_DEFAULT_COLUMN_BYTES = 8000;

/** The most bytes one proposal row can hold across its declared columns. */
export const PROPOSAL_ROW_MAX_BYTES = Object.values(PROPOSAL_COLUMN_BYTES).reduce((sum, bytes) => sum + bytes, 0);

export const PROPOSAL_BOUND_TRIGGERS = Object.freeze({
  insert: 'memory_proposals_bounds_insert',
  update: 'memory_proposals_bounds_update',
});

function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function literal(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * The two triggers for a table with these columns, as the exact SQL that is
 * stored. The UPDATE trigger tests only a column whose value changed, so a
 * statement that leaves an older, longer value alone (a link, a decline, an
 * erasure) is never refused because of it.
 */
export function proposalBoundTriggers(columns: readonly string[]): { name: string; sql: string }[] {
  const check = (column: string, updating: boolean): string => {
    const bound = PROPOSAL_COLUMN_BYTES[column] ?? PROPOSAL_DEFAULT_COLUMN_BYTES;
    const value = `NEW.${ident(column)}`;
    const changed = updating ? `${value} IS NOT OLD.${ident(column)} AND ` : '';
    return (
      `  SELECT RAISE(ABORT, ${literal(`memory_proposals.${column} exceeds its retention bound`)})\n` +
      `   WHERE ${changed}${value} IS NOT NULL` +
      ` AND (typeof(${value}) <> 'text' OR length(CAST(${value} AS BLOB)) > ${String(bound)});`
    );
  };
  const body = (updating: boolean): string => columns.map((column) => check(column, updating)).join('\n');
  return [
    {
      name: PROPOSAL_BOUND_TRIGGERS.insert,
      sql: `CREATE TRIGGER ${PROPOSAL_BOUND_TRIGGERS.insert} BEFORE INSERT ON memory_proposals\nBEGIN\n${body(false)}\nEND`,
    },
    {
      name: PROPOSAL_BOUND_TRIGGERS.update,
      sql: `CREATE TRIGGER ${PROPOSAL_BOUND_TRIGGERS.update} BEFORE UPDATE ON memory_proposals\nBEGIN\n${body(true)}\nEND`,
    },
  ];
}

function storedTriggerSql(db: Database.Database, name: string): string | undefined {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?`).get(name) as
    { sql: string } | undefined;
  return row?.sql;
}

/**
 * Make the store enforce the bounds. Runs at every start, after the schema
 * exists. When both triggers already say what this binary would write, it
 * reads and changes nothing. Otherwise the stale ones are replaced inside one
 * immediate transaction: two processes starting together take turns on the
 * write lock, and there is no moment at which the table has no trigger.
 * Returns whether anything was written.
 */
export function installProposalBounds(db: Database.Database): boolean {
  const columns = (db.pragma('table_info(memory_proposals)') as { name: string }[]).map((column) => column.name);
  if (columns.length === 0) return false;
  const wanted = proposalBoundTriggers(columns);
  if (wanted.every((trigger) => storedTriggerSql(db, trigger.name) === trigger.sql)) return false;
  const install = db.transaction((): boolean => {
    let wrote = false;
    for (const trigger of wanted) {
      const stored = storedTriggerSql(db, trigger.name);
      if (stored === trigger.sql) continue;
      if (stored !== undefined) db.exec(`DROP TRIGGER ${ident(trigger.name)}`);
      db.exec(trigger.sql);
      wrote = true;
    }
    return wrote;
  });
  return install.immediate();
}
