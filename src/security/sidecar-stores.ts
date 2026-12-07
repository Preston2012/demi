/**
 * B6: the sidecar stores stay behind the store key, or boot says why not.
 *
 * Two SQLite files sit beside the memory store and hold text from it:
 * telemetry.db (the user's question, an excerpt of every claim retrieved for
 * it) and cache.db (the claims extracted from a conversation, the titles and
 * summaries written from an episode's claims). Both open under the store key.
 * Neither checked that the file on disk is the encrypted one: the cache
 * silently opened a plaintext file without its key (S78 #3124, for bench
 * hosts), and the telemetry store failed later with "file is not a
 * database", which reads like corruption rather than a plaintext file.
 *
 * This is the boot-time half of the egress policy in src/security/egress.ts,
 * shaped like assertContentCaptureOffInProduction: a keyed production
 * deployment with a plaintext sidecar refuses to boot and names the file and
 * the fix. Outside production it warns and carries on, because a bench host's
 * warm plaintext cache is that host's own decision. With no store key there
 * is nothing to match: the store itself is plaintext.
 */

import { isPlaintextSqliteFile, plaintextSidecarMessage, sharedCachePath } from '../cache/cache-store.js';

interface SidecarConfig {
  dbEncryptionKey?: string | undefined;
  telemetryEnabled: boolean;
  telemetryDbPath: string;
}

export function assertSidecarsCiphered(
  config: SidecarConfig,
  log?: { warn(obj: Record<string, unknown>, msg: string): void },
): void {
  if (!config.dbEncryptionKey) return;

  const sidecars: Array<{ what: string; path: string }> = [{ what: 'The cache', path: sharedCachePath() }];
  if (config.telemetryEnabled) sidecars.push({ what: 'The telemetry store', path: config.telemetryDbPath });

  const plaintext = sidecars.filter((s) => isPlaintextSqliteFile(s.path));
  if (plaintext.length === 0) return;

  const message = plaintext.map((s) => plaintextSidecarMessage(s.what, s.path)).join('\n');
  if (process.env.NODE_ENV === 'production') {
    throw new Error(message);
  }
  log?.warn({ plaintextSidecars: plaintext.map((s) => s.path) }, message);
}
