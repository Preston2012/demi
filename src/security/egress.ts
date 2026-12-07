/**
 * B6: the encrypted-store boundary. One egress policy for the engine's users'
 * words.
 *
 * SQLCipher protects the store at openCipherDb (src/db/cipher-open.ts). Claim,
 * details and title text also leaves the store through other doors: audit
 * snapshots on disk, the process log, the telemetry and cache sidecar files,
 * the exhaust JSONL. Each door used to make its own decision, and three of
 * them decided nothing, so the text left in plaintext.
 *
 * THE POLICY, one sentence: text that can carry what a user said either stays
 * in a store opened under the store key, or it passes through this module on
 * its way out, sealed under a key derived from the store key when the reader
 * needs it back, hashed when nobody does.
 *
 *   - SEAL: sealContent / openContent. AES-256-GCM under an HKDF-SHA256
 *     subkey of the store key, one subkey per purpose, the purpose bound in as
 *     associated data so an envelope written for one door cannot be opened as
 *     another. Used where the content must be recoverable by whoever holds the
 *     store key: audit snapshots.
 *   - HASH: contentHash and the loggable* helpers in
 *     src/config/content-capture.ts, re-exported here. Used where nobody needs
 *     the words back: log lines, exhaust rows. A bench arms content capture to
 *     get the words; production refuses to boot with it armed.
 *   - STAY: the sidecar stores (telemetry.db, cache.db) open under the store
 *     key itself, and boot refuses a keyed production deployment whose sidecar
 *     is plaintext (assertSidecarsCiphered in src/cache/cache-store.ts). S324:
 *     the archive copy of telemetry.db stays too. `demiurge telemetry export`
 *     (src/telemetry/export.ts) writes it with VACUUM INTO under the same key,
 *     reads it back, and refuses to leave a plaintext copy.
 *
 * WHY THE STORE KEY AND NOT A NEW ONE. Content outside the store is then
 * exactly as protected as content inside it, every production host already
 * holds that key (config refuses to boot without one), and a vault or KMS key
 * source reaches the sealed files through the same resolution it already
 * applies to the store. Rotating the store key means re-sealing what was
 * sealed under the old one, which scripts/migrate-audit-snapshots.ts does
 * when it is given the old key (DEMIURGE_OLD_DB_KEY), as step 8 of
 * docs/security/key-rotation.md says.
 *
 * The key never leaves this module as anything but a derived subkey, and no
 * error message here carries it.
 */

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

export {
  contentHash,
  capturedText,
  contentCaptureArmed,
  loggableContent,
  loggableQuery,
  loggableTerms,
} from '../config/content-capture.js';

/** The doors that seal. A new door adds its name here, so the set is visible. */
export type SealPurpose = 'audit-snapshot';

export interface SealedContent {
  /** Envelope version. */
  v: 1;
  alg: 'aes-256-gcm';
  /** Which door wrote it. Bound into the ciphertext as associated data. */
  purpose: SealPurpose;
  /** base64, 12 bytes. */
  iv: string;
  /** base64, 16 bytes. */
  tag: string;
  /** base64. */
  ct: string;
}

const KEY_SHAPE = /^[0-9a-f]{64}$/i;
const HKDF_SALT = Buffer.from('demiurge-egress-salt-v1', 'utf8');
const IV_LEN = 12;
const TAG_LEN = 16;

function subkey(storeKeyHex: string, purpose: SealPurpose): Buffer {
  if (!KEY_SHAPE.test(storeKeyHex)) {
    throw new Error(`egress: the store key must be 64 hex characters (32 bytes); got ${storeKeyHex.length} characters`);
  }
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(storeKeyHex, 'hex'), HKDF_SALT, Buffer.from(`demiurge-egress-v1:${purpose}`), 32),
  );
}

/** Seal text for one door under a subkey of the store key. */
export function sealContent(plaintext: string, storeKeyHex: string, purpose: SealPurpose): SealedContent {
  const key = subkey(storeKeyHex, purpose);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(purpose, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    v: 1,
    alg: 'aes-256-gcm',
    purpose,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
}

/**
 * Open an envelope written by sealContent. Throws when the envelope was
 * written for another door, under another key, or altered after sealing: GCM
 * authenticates the ciphertext and the purpose together, so none of those can
 * produce text.
 */
export function openContent(sealed: SealedContent, storeKeyHex: string, purpose: SealPurpose): string {
  if (sealed.v !== 1 || sealed.alg !== 'aes-256-gcm') {
    throw new Error(`egress: unknown envelope ${String(sealed.alg)} v${String(sealed.v)}`);
  }
  if (sealed.purpose !== purpose) {
    throw new Error(`egress: envelope was sealed for ${String(sealed.purpose)}, not ${purpose}`);
  }
  const key = subkey(storeKeyHex, purpose);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'), { authTagLength: TAG_LEN });
  decipher.setAAD(Buffer.from(purpose, 'utf8'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.ct, 'base64')), decipher.final()]).toString('utf8');
}

/**
 * A tenant's name on a file that must stay findable for erasure without
 * saying who it is about.
 *
 * Keyed, so a reader without the key cannot test a guess, and stable, so the
 * erasure path can compute the tag for the tenant it is erasing and find every
 * file that carries it without opening any of them. The key is the snapshot
 * signing key rather than the store key on purpose: erasure then keeps
 * working across a store key rotation, and the files it removes are the same
 * files it can verify.
 */
export function tenantTag(tagKey: string, userId: string): string {
  return createHmac('sha256', tagKey).update(`demiurge-tenant-tag-v1\0${userId}`, 'utf8').digest('hex');
}
