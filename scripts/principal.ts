/**
 * Packet J (F2/F8): the principal diagnostic and harness scripts act as.
 *
 * CoreDispatch no longer defaults its `userId` to `'system'`. These scripts
 * genuinely operate on the system partition, so they say so once here rather
 * than repeating a bare string at every call.
 */
export const SCRIPT_PRINCIPAL = 'system';
