/**
 * `demiurge-restore` entry point.
 *
 * Restores engine databases from an encrypted backup bundle. Prompts for the
 * passphrase, decrypts and extracts the bundle, and atomically swaps it into
 * the data directory. The databases are verified to open under the live keys
 * implicitly: a passphrase mismatch between the recovery bundle (keys) and the
 * backup bundle surfaces as a decrypt failure here.
 *
 * Optional `--manage-service` stops the systemd unit before the swap and starts
 * it afterward. It is off by default so the command is safe to run in tests and
 * on hosts where systemd is not in play.
 *
 * Spec: docs/internal/WEDGE_4_6_CLIENT_SURFACE_DESIGN.md section 5.4.
 *
 * Usage:
 *   demiurge-restore --bundle <path> [--data-dir <dir>] [--force] [--manage-service]
 *     [--restore-deleted-secrets] [--restore-erased-tenants] [--restore-without-deletion-state]
 */

/* eslint-disable no-console */

import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { parseArgs, promptPassphrase, isEntryPoint } from './lib.js';
import { LocalBackupProvider } from '../security/backup/index.js';

function manageService(action: 'stop' | 'start'): void {
  const res = spawnSync('systemctl', [action, 'demiurge.service'], { stdio: 'inherit' });
  if (res.status !== 0) {
    console.warn(`systemctl ${action} demiurge.service returned ${res.status ?? 'error'}.`);
  }
}

const USAGE = [
  'Usage: demiurge-restore --bundle <path> [--data-dir <dir>] [--force] [--manage-service]',
  '         [--restore-deleted-secrets] [--restore-erased-tenants] [--restore-without-deletion-state]',
  '',
  '  --restore-deleted-secrets         bring back vault secrets deleted after the bundle was written.',
  '  --restore-erased-tenants          bring back accounts erased after the bundle was written.',
  '  --restore-without-deletion-state  restore although the memory deletions made after the bundle cannot',
  '                                    be established: the bundle is older than the deletion ledger (it',
  '                                    carries no memory-delete.salt) and the data directory holds none,',
  "                                    or the data directory holds no state or another host's, or its",
  '                                    ledger is behind the newest known deletion head.',
  '                                    What is lost: every memory an owner deleted on the source after the',
  '                                    bundle was written comes back and stays, with no record that it was',
  '                                    deleted. The restore is logged and reported as UNVERIFIED.',
  "                                    Prefer: copy the source's current memory-delete.salt,",
  '                                    memory-delete.ledger and memory-delete.head into the data directory',
  '                                    and run the restore again without this flag.',
].join('\n');

async function main(): Promise<number> {
  const args = parseArgs(process.argv);
  const bundle = typeof args['bundle'] === 'string' ? args['bundle'] : undefined;
  const dataDir =
    typeof args['data-dir'] === 'string' ? args['data-dir'] : (process.env.DEMIURGE_DATA_DIR ?? '/var/lib/demiurge');
  const force = args['force'] === true || args['force'] === 'true';
  const withService = args['manage-service'] === true || args['manage-service'] === 'true';
  const restoreDeletedSecrets = args['restore-deleted-secrets'] === true || args['restore-deleted-secrets'] === 'true';
  const restoreErasedTenants = args['restore-erased-tenants'] === true || args['restore-erased-tenants'] === 'true';

  const restoreWithoutDeletionState =
    args['restore-without-deletion-state'] === true || args['restore-without-deletion-state'] === 'true';

  if (args['help'] || !bundle) {
    console.log(USAGE);
    return bundle ? 0 : 1;
  }

  const passphrase = await promptPassphrase('Recovery passphrase: ');
  const provider = new LocalBackupProvider(dataDir, dirname(bundle), passphrase);

  if (withService) manageService('stop');
  try {
    const result = await provider.restoreBackup(bundle, {
      targetDataDir: dataDir,
      force,
      restoreDeletedSecrets,
      restoreErasedTenants,
      restoreWithoutDeletionState,
    });
    console.log(`Restored to ${result.restoredTo}.`);
    if (result.previousDataMovedTo) {
      console.log(`Previous data moved to ${result.previousDataMovedTo} (remove once verified).`);
    }

    // F-010 and S291: what the restore did with the deletions that postdate
    // the bundle. Printed either way. An operator who is told only "restored"
    // cannot tell a recovery that kept its erasures from one that undid them.
    if (result.deletionsAfterBundle && result.deletionsAfterBundle.length > 0) {
      const refs = result.deletionsAfterBundle.join(', ');
      console.log(
        result.deletedSecretsRestored
          ? `Restored ${result.deletionsAfterBundle.length} secret(s) deleted after this bundle: ${refs}.`
          : `Kept ${result.deletionsAfterBundle.length} secret deletion(s) that postdate this bundle: ${refs}.`,
      );
    }
    if (result.tenantsErasedAfterBundle !== undefined && result.tenantsErasedAfterBundle > 0) {
      console.log(
        result.erasedTenantsRestored
          ? `Restored ${result.tenantsErasedAfterBundle} account erasure(s) that postdate this bundle: ` +
              `those tenants are back in the store.`
          : `Kept ${result.tenantsErasedAfterBundle} account erasure(s) that postdate this bundle. ` +
              `They are re-applied on the next engine start.`,
      );
    }
    // T-667: a restore whose memory deletion state could not be verified says so, and says which kind.
    if (result.memoryDeletionStateUnverified) {
      console.log(
        result.memoryDeletionStateUnverifiedBecause === 'saltless-bundle'
          ? 'UNVERIFIED: this bundle carries no memory deletion salt, so nothing ties it to the deletion ' +
              'state in the data directory. That state was kept and its deletions are re-applied on the ' +
              'next engine start; a memory deleted only on another store this bundle came from is not known here.'
          : 'UNVERIFIED: restored with --restore-without-deletion-state. The memory deletions made on the ' +
              'source after this bundle was written could not be established, and those memories may be back in the store.',
      );
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    if (withService) manageService('start');
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

export { main };
