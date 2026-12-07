import type { IMemoryRepository } from '../repository/interface.js';
import { createLogger } from '../config.js';
import { engineNow } from '../retrieval/engine-now.js';

const logger = createLogger('circuit-breaker');

export interface CircuitBreaker {
  /** Check if injection is locked due to inactivity for one tenant. */
  isLocked(userId: string): Promise<boolean>;
  /** Get days since the tenant's last activity. */
  daysSinceLastActivity(userId: string): Promise<number>;
}

export interface CircuitBreakerConfig {
  /** Days of inactivity before locking injection. Default 30. */
  lockAfterDays: number;
}

const DEFAULT_CB_CONFIG: CircuitBreakerConfig = {
  lockAfterDays: 30,
};

export function createCircuitBreaker(
  repo: IMemoryRepository,
  config: Partial<CircuitBreakerConfig> = {},
): CircuitBreaker {
  const cfg = { ...DEFAULT_CB_CONFIG, ...config };

  return {
    async isLocked(userId: string): Promise<boolean> {
      const days = await this.daysSinceLastActivity(userId);
      // A tenant with no memories at all has nothing that can be stale, and the
      // breaker exists to stop injecting stale memories. Before B5 the global
      // activity key was set by any write from any tenant, so an empty store
      // never locked; deriving activity per tenant turned every first search
      // into a refusal for a tenant who had simply not written yet. Reading
      // that as inactivity is wrong in the direction that blocks correct use.
      // countAll is optional on purpose: a partial repository mock that cannot
      // answer leaves the old careful behaviour in place rather than
      // opening on a missing method.
      if (days === Infinity && typeof repo.countAll === 'function') {
        const total = await repo.countAll(userId);
        if (total === 0) return false;
      }
      const locked = days >= cfg.lockAfterDays;
      if (locked) {
        logger.warn(`Circuit breaker LOCKED: ${days} days since last activity (threshold: ${cfg.lockAfterDays})`);
      }
      return locked;
    },

    async daysSinceLastActivity(userId: string): Promise<number> {
      const lastActivity = await repo.getLastActivityTimestamp(userId);
      if (!lastActivity) return Infinity;

      const lastDate = new Date(lastActivity);
      if (isNaN(lastDate.getTime())) return Infinity;

      // The same clock the write path uses. A bench run pins BENCH_NOW_ISO and
      // its writes land with that created_at, so comparing them against the
      // wall clock made every pinned run read as years of inactivity and lock
      // itself on its first search. One clock for both sides or the comparison
      // is meaningless.
      return (Date.parse(engineNow()) - lastDate.getTime()) / (1000 * 60 * 60 * 24);
    },
  };
}
