/**
 * S324: which key opens the engine's stores, decided in one place.
 *
 * Boot resolved it in step 0: the vault key source's 'db' key when the vault
 * is on and owns the database key, otherwise DEMIURGE_DB_KEY. The CLI read
 * DEMIURGE_DB_KEY alone, so on a vault-keyed host a CLI command that opens the
 * telemetry store would open it under no key or the wrong one. Both now take
 * the key from here. The telemetry export (src/telemetry/export.ts) refuses
 * when this resolves nothing, because a copy with no key is plaintext.
 */

import { EnvKeySource } from './env-key-source.js';
import { FileKeySource } from './file-key-source.js';
import { KmsKeySource } from './kms-key-source.js';
import type { KeySource } from './types.js';

export function makeKeySource(kind: 'file' | 'env' | 'kms', keyDir: string | undefined): KeySource {
  switch (kind) {
    case 'file':
      return new FileKeySource(keyDir);
    case 'env':
      return new EnvKeySource();
    case 'kms':
      return new KmsKeySource();
  }
}

interface StoreKeyConfig {
  dbPath: string;
  dbEncryptionKey?: string | undefined;
  vaultEnabled: boolean;
  vaultDbEncryptionEnabled: boolean;
}

/**
 * The store key, hex. `keySource` is the vault key source when the vault is
 * on; pass null when it is off.
 */
export function resolveStoreKey(config: StoreKeyConfig, keySource: KeySource | null): string | undefined {
  if (config.vaultEnabled && keySource && config.vaultDbEncryptionEnabled && config.dbPath !== ':memory:') {
    return keySource.getKey('db').toString('hex');
  }
  return config.dbEncryptionKey;
}
