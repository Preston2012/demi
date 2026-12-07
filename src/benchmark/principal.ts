/**
 * Packet J (F2/F8): the principal benchmark runners act as.
 *
 * CoreDispatch no longer defaults its `userId` to `'system'`, so every caller
 * names the tenant it is acting for. Benchmarks really do run on the system
 * partition, and that is a decision rather than an omission, so it is declared
 * once here instead of appearing as a bare string in seventeen runners.
 *
 * If a bench ever needs to seed or read as a specific tenant, it passes that
 * tenant rather than this.
 */
export const BENCH_PRINCIPAL = 'system';
