/**
 * .cjs twin of src/db/cipher-open.ts, for the plain-JS research and ops scripts
 * that cannot import a TS module.
 *
 * The pragma sequence below must stay byte-identical in meaning to the TS
 * original. scripts/check-cipher-open.mjs asserts that both files exist, that
 * each applies `key` before `cipher_compatibility = 4`, and that no third copy
 * of the sequence has appeared anywhere else in the repo.
 *
 * Read src/db/cipher-open.ts for what actually breaks an open. Short version,
 * and it is NOT the order: the key must be hex wrapped as x'...', because a bare
 * string is treated as a passphrase and derived into a different key, and the
 * dialect is cipher_compatibility = 4 rather than cipher='sqlcipher' + legacy=4.
 * Both wrong forms report "file is not a database" as though the store were
 * corrupt. A matrix in that file records which variants work and which fail.
 */
/*
 * S106: taken LAZILY, inside the call, and only when the caller supplied no
 * driver. As a top-level require this line defeated the `driver` parameter
 * documented immediately below it: the module resolved against THIS checkout on
 * import, so a checkout without its own node_modules could not load the helper
 * at all and died with MODULE_NOT_FOUND before a single argument was parsed.
 * That is the opposite of what --root exists to do. Measured on CAX21, where
 * demiurge-d-eval and demiurge-feval carry no node_modules.
 */
function defaultDriver() {
  return require('better-sqlite3-multiple-ciphers');
}

/**
 * `driver` exists because three research scripts deliberately load the driver
 * from ANOTHER checkout's node_modules (they take a --root and probe the
 * dogfood store). Forcing them onto this repo's copy to share the pragma order
 * would have changed which native binding opens the file, which is a real
 * difference and not a cosmetic one. So the helper separates the two questions:
 * the caller still chooses the driver, the helper still owns the order.
 *
 * @param {string} path
 * @param {{key?: string, readonly?: boolean, extraPragmas?: string[], driver?: any}} [opts]
 */
/** B6 / A4b: same shape check as the TS definition, before interpolation. */
const KEY_SHAPE = /^[0-9a-f]{64}$/i;

function openCipherDb(path, opts) {
  const o = opts || {};
  if (o.key && !KEY_SHAPE.test(o.key)) {
    throw new Error(`openCipherDb: the key must be 64 hex characters (32 bytes); got ${o.key.length} characters`);
  }
  const Database = o.driver || defaultDriver();
  const db = new Database(path, o.readonly ? { readonly: true } : {});
  if (o.key) {
    // The x'...' wrapping is the load-bearing part, not the order.
    db.pragma(`key = "x'${o.key}'"`);
    db.pragma('cipher_compatibility = 4');
  }
  for (const p of o.extraPragmas || []) db.pragma(p);
  return db;
}

module.exports = { openCipherDb };
