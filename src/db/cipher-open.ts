/**
 * The ONE place an encrypted store is opened.
 *
 * WHY THIS EXISTS. The SQLCipher open sequence was copy-pasted into 17 places in
 * this repo and defined in none. Get it wrong and better-sqlite3 reports
 * "file is not a database", which reads like a corrupted store and sends people
 * to check the disk. It cost two wrong diagnoses on 2026-08-24 alone.
 *
 * WHAT ACTUALLY BREAKS IT, measured rather than assumed. The first draft of this
 * comment asserted that the ORDER of `key` and `cipher_compatibility` was the
 * trap, the negative control in tests/unit/cipher-open.test.ts refused to throw,
 * and a matrix against a real v4 store returned this:
 *
 *   WORKS   key, then cipher_compatibility        (what the engine has always done)
 *   WORKS   cipher_compatibility, then key        (the order the comment called fatal)
 *   WORKS   key alone, no cipher_compatibility
 *   WORKS   a query issued BEFORE the key
 *   FAILS   key as a bare string instead of x'HEX'
 *   FAILS   cipher='sqlcipher' + legacy=4, the other dialect
 *   FAILS   no key at all
 *
 * So order is NOT load-bearing on the read path, and the comment that said it
 * was would have taught the next person something false. The two real traps are:
 *
 *   1. THE KEY MUST BE HEX, WRAPPED AS x'...'. Passed as a bare string it is
 *      treated as a passphrase and run through key derivation, producing a
 *      different key and the same "file is not a database" message. This is what
 *      actually bit, twice.
 *   2. THE DIALECT IS `cipher_compatibility = 4`. The `cipher='sqlcipher'` plus
 *      `legacy=4` spelling is a different SQLCipher dialect and fails on these
 *      stores. Reaching for it is the other thing that actually bit.
 *
 * SCOPE OF THAT MATRIX: it opened an EXISTING v4 store for reading.
 * `cipher_compatibility = 4` is kept on the write path regardless, because the
 * page format is fixed when a store is created and nothing here measured
 * creation against an older reader. Do not read "not needed for reading" as
 * "safe to drop".
 *
 * The key is read by the caller from config, in process, and never travels
 * through argv or a shell variable (G-008). This function never logs it.
 *
 * scripts/check-cipher-open.mjs fails the build if a hand-rolled copy appears,
 * and asserts each definition uses the hex wrapping and the v4 dialect name.
 * The .cjs twin at scripts/lib/cipher-open.cjs carries the same sequence for the
 * plain-JS scripts and is checked identically.
 */
import Database from 'better-sqlite3-multiple-ciphers';

export interface CipherOpenOptions {
  /** 64-char hex key. Omit or pass undefined for an unencrypted store. */
  key?: string | undefined;
  readonly?: boolean;
  /** Applied after the cipher pragmas, in order, e.g. journal_mode. */
  extraPragmas?: string[];
}

/**
 * B6 / A4b: the shape the key must have before it is interpolated into the
 * pragma. Config validates DEMIURGE_DB_KEY the same way, but this is the door
 * every keyed store goes through, so it checks for itself rather than trusting
 * that every caller came through config. A quote in the key would otherwise
 * close the pragma string, and anything that is not 64 hex characters opens a
 * store under a key nobody meant.
 */
const KEY_SHAPE = /^[0-9a-f]{64}$/i;

/**
 * Open a SQLite store, applying the SQLCipher pragmas when a key is supplied.
 * Returns the handle; the caller closes it.
 */
export function openCipherDb(path: string, opts: CipherOpenOptions = {}): Database.Database {
  if (opts.key && !KEY_SHAPE.test(opts.key)) {
    // The key itself is never echoed: only its length, which is enough to tell
    // a trailing newline or a short read apart from a wrong value.
    throw new Error(`openCipherDb: the key must be 64 hex characters (32 bytes); got ${opts.key.length} characters`);
  }
  const db = new Database(path, opts.readonly ? { readonly: true } : {});
  if (opts.key) {
    // The x'...' wrapping is the load-bearing part. See the matrix above.
    db.pragma(`key = "x'${opts.key}'"`);
    db.pragma('cipher_compatibility = 4');
  }
  for (const p of opts.extraPragmas ?? []) db.pragma(p);
  return db;
}
