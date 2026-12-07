import type Database from 'better-sqlite3-multiple-ciphers';

/**
 * PR 399, Codex security finding on 86a669d (reason length): the class close
 * for every table other than `memory_proposals` that a review or client
 * operation writes caller text into.
 *
 * `proposal-bounds.ts` bounded the proposal row. The decision reason of a
 * confirm or a reject, a correction reason, and a deletion reason do not land
 * in that table: they land in `audit_log.details` (an append-only table that is
 * never pruned while its tenant lives), `memory_versions.reason`, and through
 * the erasure path `audit_tombstones.reason`. All tenants share one database
 * file, so a reviewer credential that a model holds could write most of a
 * megabyte per call into rows that stay, at thirty calls a minute, and fill the
 * disk for everyone.
 *
 * The bound is a property of the table, not of a caller, exactly as in
 * `proposal-bounds.ts`: a maximum in UTF-8 bytes for every column, two triggers
 * per table generated from the list, a default for a column the list does not
 * name, and a test that fails when a table gains a column the list does not
 * name. The dispatch and the transports check first so a person gets a
 * sentence; the triggers are what hold for a statement nobody has written yet.
 *
 * Bytes, measured as `length(CAST(col AS BLOB))`: SQLite's `length()` on text
 * counts characters and stops at the first NUL.
 */

/** Four bytes for every character a caller-side check allows (UTF-8 is at most three per UTF-16 unit). */
const BYTES_PER_CHAR = 4;
/** `AuditEntrySchema.details` is at most 2000 characters. */
const AUDIT_DETAILS_MAX_CHARS = 2000;
/** The longest claim the add-memory schema accepts. A version row keeps a replaced claim. */
const VERSION_CLAIM_MAX_CHARS = 2000;
/** The longest decision, correction or deletion reason, in characters (PROPOSAL_REASON_MAX_CHARS). */
const REASON_MAX_CHARS = 1000;

/**
 * Every column of every table here and the most bytes it may hold. A test
 * (tests/integration/reason-bounds.test.ts) fails when a table gains a column
 * this does not name.
 */
export const TEXT_COLUMN_BYTES: Readonly<Record<string, Readonly<Record<string, number>>>> = Object.freeze({
  audit_log: Object.freeze({
    // Text a caller wrote: a reason, a reviewer tag, a JSON detail.
    details: AUDIT_DETAILS_MAX_CHARS * BYTES_PER_CHAR,
    // Names and fixed shapes.
    id: 128,
    user_id: 1024,
    memory_id: 128,
    action: 64,
    previous_hash: 128,
    hash: 128,
    timestamp: 64,
  }),
  memory_versions: Object.freeze({
    claim: VERSION_CLAIM_MAX_CHARS * BYTES_PER_CHAR,
    reason: REASON_MAX_CHARS * BYTES_PER_CHAR,
    id: 128,
    memory_id: 128,
    changed_at: 64,
  }),
  audit_tombstones: Object.freeze({
    // Written by the engine with a fixed phrase; bounded all the same.
    reason: REASON_MAX_CHARS * BYTES_PER_CHAR,
    operator: 1024,
    id: 128,
    user_id: 1024,
    deleted_through_hash: 128,
    created_at: 64,
  }),
});

/** The bound for a column the table above does not name (a newer release added it and this binary opened its file). */
export const TEXT_DEFAULT_COLUMN_BYTES = 8000;

export const TEXT_BOUND_TABLES: readonly string[] = Object.freeze(Object.keys(TEXT_COLUMN_BYTES));

export function textBoundTriggerNames(table: string): { insert: string; update: string } {
  return { insert: `${table}_bounds_insert`, update: `${table}_bounds_update` };
}

function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function literal(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * The two triggers for a table with these columns, as the exact SQL that is
 * stored. The UPDATE trigger tests only a column whose value changed, so a
 * statement that leaves an older, longer value alone is never refused for it.
 */
export function textBoundTriggers(table: string, columns: readonly string[]): { name: string; sql: string }[] {
  const names = textBoundTriggerNames(table);
  const bounds = TEXT_COLUMN_BYTES[table] ?? {};
  const check = (column: string, updating: boolean): string => {
    const named = bounds[column];
    const bound = named ?? TEXT_DEFAULT_COLUMN_BYTES;
    const value = `NEW.${ident(column)}`;
    const changed = updating ? `${value} IS NOT OLD.${ident(column)} AND ` : '';
    // A named column is text, so anything else in it is refused. A column this
    // binary does not name came from a newer release and may be an INTEGER or a
    // REAL (Opus check L7): its numbers and its NULLs pass, and only text or a
    // blob past the default is refused, so an older binary keeps working.
    const refused =
      named === undefined
        ? `typeof(${value}) IN ('text', 'blob') AND length(CAST(${value} AS BLOB)) > ${String(bound)}`
        : `(typeof(${value}) <> 'text' OR length(CAST(${value} AS BLOB)) > ${String(bound)})`;
    return (
      `  SELECT RAISE(ABORT, ${literal(`${table}.${column} exceeds its retention bound`)})\n` +
      `   WHERE ${changed}${value} IS NOT NULL AND ${refused};`
    );
  };
  const body = (updating: boolean): string => columns.map((column) => check(column, updating)).join('\n');
  return [
    {
      name: names.insert,
      sql: `CREATE TRIGGER ${names.insert} BEFORE INSERT ON ${ident(table)}\nBEGIN\n${body(false)}\nEND`,
    },
    {
      name: names.update,
      sql: `CREATE TRIGGER ${names.update} BEFORE UPDATE ON ${ident(table)}\nBEGIN\n${body(true)}\nEND`,
    },
  ];
}

function storedTriggerSql(db: Database.Database, name: string): string | undefined {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?`).get(name) as
    { sql: string } | undefined;
  return row?.sql;
}

/**
 * Make the store enforce the bounds on every table named above. Runs at every
 * start, after the schema and its added columns exist. When a table's triggers
 * already say what this binary would write, nothing is read or changed for it.
 * Otherwise the stale ones are replaced inside one immediate transaction, so
 * there is no moment at which the table has no trigger. Returns whether
 * anything was written.
 */
export function installTextBounds(db: Database.Database): boolean {
  let wroteAny = false;
  for (const table of TEXT_BOUND_TABLES) {
    const columns = (db.pragma(`table_info(${ident(table)})`) as { name: string }[]).map((column) => column.name);
    if (columns.length === 0) continue;
    const wanted = textBoundTriggers(table, columns);
    if (wanted.every((trigger) => storedTriggerSql(db, trigger.name) === trigger.sql)) continue;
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
    if (install.immediate()) wroteAny = true;
  }
  return wroteAny;
}
