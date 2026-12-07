import { AsyncLocalStorage } from 'node:async_hooks';
import type { IMemoryRepository } from '../repository/interface.js';

/**
 * PR 399 (Codex P2 on fa6b2d4): the operator's stand-down covers reads too.
 *
 * Under global_pause a read stays available, but a read may not change durable
 * state. Reads used to carry side effects of their own: search bumped
 * access_count and last_accessed (and a hub's access count), listProposals
 * reopened stale accepts, exportBrain appended an audit row. Fixing each read
 * would leave the next read that grows a side effect to reintroduce the hole,
 * so the fix sits in the one path every read uses, the repository handle.
 *
 * Dispatch runs every read inside readOnlyScope while the pause is set. The
 * repository handle dispatch holds (guardRepository) turns each mutating
 * method into a no-op inside that scope, and the one read that wrote as part
 * of reading (listProposals) is told to answer without writing. The scope is an
 * AsyncLocalStorage context, so it follows a fire-and-forget write the read
 * started and does not touch a concurrent call outside it. A read gives the
 * same answer it gives unpaused.
 */
export const readOnlyScope = new AsyncLocalStorage<{ readOnly: true }>();

export function inReadOnlyScope(): boolean {
  return readOnlyScope.getStore()?.readOnly === true;
}

/**
 * The repository methods that change durable state, by verb. A method whose
 * name starts with one of these is skipped inside a read-only scope. The
 * classification is checked against every method of the SQLite repository by
 * tests/integration/global-pause-write-paths.test.ts, so a new method has to be
 * named a mutator or a reader before the suite passes.
 */
export const REPOSITORY_MUTATOR = new RegExp(
  '^(?:increment|update|insert|append|flag|record|set|create|link|unlink|delete|softDelete|hardDelete|move|resurrect|archive|unarchive|' +
    'deactivate|reopen|decline|approve|freeze|unfreeze|amend|backfill|populate|rebuild|decide|buildEpisodes|' +
    'runPostSeedHooks)',
);

/** The methods that only read, by verb. */
export const REPOSITORY_READER =
  /^(?:get|find|search|list|count|has|retrieve|build(?!Episodes)|export|initialize|close|runInTransaction|proposalEditorUnknown)/;

/**
 * A view of the repository that does not write while a read-only scope is
 * active. Outside the scope every call goes straight through.
 */
export function guardRepository(repo: IMemoryRepository): IMemoryRepository {
  return new Proxy(repo, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      const method = value as (...args: unknown[]) => unknown;
      const mutator = REPOSITORY_MUTATOR.test(prop);
      return function guarded(this: unknown, ...args: unknown[]) {
        if (inReadOnlyScope()) {
          if (mutator) return Promise.resolve(undefined);
          // The reads that fold a write into reading say so through an option.
          if (prop === 'listProposals') return method.call(target, args[0], args[1], { readOnly: true });
        }
        void receiver;
        return method.apply(target, args);
      };
    },
  });
}
