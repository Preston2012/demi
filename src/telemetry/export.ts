/**
 * S324: an encrypted copy of the live telemetry store, for the archive job.
 *
 * the operator's archive script copied DEMIURGE_DIR/data/telemetry.db with
 * the host's sqlite3. On CAX11 that path was a stale plaintext file the
 * containerized engine never wrote, so from June the job archived the same
 * stale file every night (139 copies, 2.5 GB, on the archive host) while the live
 * store, SQLCipher inside a Docker volume, was never archived. The job now
 * asks the engine for the copy: `demiurge telemetry export --out PATH`, run
 * by `docker exec` or from the source checkout, so the store is the one the
 * running engine's own configuration names.
 *
 * WHAT A COPY HAS TO BE. Written by VACUUM INTO from a handle opened under
 * the store key, so the copy is a consistent snapshot of the live store and
 * is encrypted under the same key. Then read back before anyone is told it
 * exists:
 *   - its first bytes are not the plaintext SQLite header;
 *   - it does not open without a key;
 *   - it opens under the store key and passes quick_check;
 *   - rows are counted per table, from the copy.
 * Any failure removes the copy and refuses. With no store key there is no
 * copy at all, because it would be plaintext. This is the STAY door of
 * src/security/egress.ts: the text never leaves a store opened under the
 * store key.
 *
 * The key is read in process from config and never printed.
 */

import { chmodSync, closeSync, existsSync, openSync, readSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { openCipherDb } from '../db/cipher-open.js';

export class TelemetryExportRefused extends Error {}

export interface TelemetryExportResult {
  /** The live store this read, as an absolute path. */
  source: string;
  /** The copy, as an absolute path, mode 0600. */
  out: string;
  /** Rows per table in the copy. */
  rows: Record<string, number>;
  total: number;
  /** Always true when a result is returned: the copy's header is not plaintext and a keyless open fails. */
  ciphered: true;
}

const PLAINTEXT_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

/** The first bytes of a file, read without loading the rest of it. */
function headerOf(path: string): Buffer {
  const buf = Buffer.alloc(PLAINTEXT_HEADER.length);
  const fd = openSync(path, 'r');
  try {
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

function refuse(msg: string): never {
  throw new TelemetryExportRefused(msg);
}

export function exportTelemetryStore(opts: {
  storePath: string;
  storeKey: string | undefined;
  outPath: string;
  telemetryEnabled: boolean;
}): TelemetryExportResult {
  if (!opts.telemetryEnabled) {
    refuse('telemetry is off in this configuration (TELEMETRY_ENABLED), so there is no live store to export');
  }
  if (opts.storePath === ':memory:') refuse('the telemetry store is :memory:, so there is no file to export');
  if (!opts.storeKey) {
    refuse(
      'no store key resolves (DEMIURGE_DB_KEY, or the vault key source), so the copy would be plaintext; ' +
        'this export never writes one',
    );
  }
  const source = resolve(opts.storePath);
  const out = resolve(opts.outPath);
  if (!existsSync(source)) refuse(`no telemetry store at ${source}`);
  if (existsSync(out)) refuse(`${out} already exists; the export never overwrites a file`);
  if (!existsSync(dirname(out))) refuse(`the directory for ${out} does not exist`);

  const db = openCipherDb(source, { key: opts.storeKey, readonly: true });
  try {
    try {
      db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    } catch (err) {
      refuse(`the live store at ${source} does not open under the store key: ${(err as Error).message}`);
    }
    try {
      db.prepare('VACUUM INTO ?').run(out);
    } catch (err) {
      // A VACUUM INTO that fails part way can leave a partial file.
      try {
        unlinkSync(out);
      } catch {
        // Nothing was written, which is what we want.
      }
      refuse(`VACUUM INTO ${out} failed: ${(err as Error).message}; nothing was kept`);
    }
  } finally {
    db.close();
  }

  // From here the copy exists. Anything that goes wrong while verifying or
  // finishing it removes it, a refusal or an unexpected error alike, so a
  // failed run leaves no unverified file and a retry is not refused by one
  // (Codex P2 on #358).
  const rows: Record<string, number> = {};
  try {
    if (headerOf(out).equals(PLAINTEXT_HEADER)) {
      refuse(`the copy at ${out} has a plaintext SQLite header`);
    }

    let keylessOpened = false;
    try {
      const bare = openCipherDb(out, { readonly: true });
      try {
        bare.prepare('SELECT COUNT(*) FROM sqlite_master').get();
        keylessOpened = true;
      } finally {
        bare.close();
      }
    } catch {
      // The expected outcome: without the key the copy is not a database.
    }
    if (keylessOpened) refuse(`the copy at ${out} opened without a key`);

    const copy = openCipherDb(out, { key: opts.storeKey, readonly: true });
    try {
      const check = String(copy.pragma('quick_check', { simple: true }));
      if (check !== 'ok') refuse(`the copy at ${out} failed quick_check: ${check}`);
      const tables = copy
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
        .all() as Array<{ name: string }>;
      for (const { name } of tables) {
        rows[name] = (copy.prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get() as { n: number }).n;
      }
    } finally {
      copy.close();
    }

    chmodSync(out, 0o600);
  } catch (err) {
    try {
      unlinkSync(out);
    } catch {
      // Already gone is what we want.
    }
    const why = err instanceof Error ? err.message : String(err);
    refuse(`${why}; the copy was removed`);
  }

  const total = Object.values(rows).reduce((a, b) => a + b, 0);
  return { source, out, rows, total, ciphered: true };
}
