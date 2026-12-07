import { SYSTEM_SCOPE, type IMemoryRepository } from '../repository/interface.js';
import { AuditAction } from '../schema/audit.js';
import { createLogger } from '../config.js';

const log = createLogger('interference');

/**
 * Interference-based forgetting: move stale, low-access memories
 * to cold storage. Not deletion. Resurrection query can bring them back.
 *
 * Criteria for cold storage:
 * - Not frozen (user explicitly preserved)
 * - Not permanent (earned their spot)
 * - Last accessed > threshold days ago
 * - Access count below threshold
 * - Not inhibitory (suppressors stay active)
 */

export interface InterferenceConfig {
  staleDays: number;
  minAccessCount: number;
  batchLimit: number;
}

const DEFAULT_CONFIG: InterferenceConfig = {
  staleDays: 60,
  minAccessCount: 3,
  batchLimit: 50,
};

export async function runInterferenceBatch(
  repo: IMemoryRepository,
  config: Partial<InterferenceConfig> = {},
): Promise<{ movedToCold: number }> {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const cutoffDate = new Date(Date.now() - cfg.staleDays * 24 * 60 * 60 * 1000).toISOString();

  let movedToCold = 0;
  let skippedNoOwner = 0;

  // S291 CORRECTION. This comment used to say the sweep crossed tenants on
  // purpose and that exportAll "stays unscoped". Neither was true. exportPage
  // filters `WHERE user_id = @userId`, and the omitted argument resolved to
  // 'system', so this sweep has only ever walked the system partition. The
  // per-row owner handling below was written for rows that never arrive.
  //
  // It is kept, and the scope is named rather than widened, because making the
  // sweep genuinely cross-tenant would change what gets moved to cold storage
  // for every tenant in the store. That is a behaviour change and it does not
  // belong in a typing commit. Recorded in docs/principal-gaps.md.
  for await (const record of repo.exportAll(SYSTEM_SCOPE)) {
    if (movedToCold >= cfg.batchLimit) break;
    if (record.interferenceStatus !== 'active') continue;
    if (record.isFrozen) continue;
    if (record.permanenceStatus === 'permanent') continue;
    if (record.isInhibitory) continue;
    if (record.accessCount >= cfg.minAccessCount) continue;
    if (record.lastAccessed > cutoffDate) continue;

    // MemoryRecord.userId is optional on the schema even though the column is
    // NOT NULL, so a record can reach here with no owner in the type. It is not
    // defaulted to 'system': a row whose owner this batch cannot name is a data
    // defect worth seeing, and writing it into the system partition to keep the
    // loop moving is how a defect becomes a silent reassignment.
    //
    // S291: nothing currently reaches this guard. rowToRecord coerces a missing
    // user_id to 'system' on hydration, so every record arrives with a truthy
    // owner. The guard stays because the coercion is the thing that should go,
    // not this.
    if (!record.userId) {
      skippedNoOwner += 1;
      continue;
    }

    await repo.moveToColdStorage(record.id, record.userId);
    await repo.appendAuditLog(
      {
        memoryId: record.id,
        action: AuditAction.MOVED_TO_COLD,
        details: `Stale: ${record.accessCount} accesses, last accessed ${record.lastAccessed}`,
      },
      record.userId,
    );

    movedToCold++;
  }

  if (skippedNoOwner > 0) {
    log.warn({ skippedNoOwner }, 'Interference batch skipped records that carry no owner');
  }
  log.info({ movedToCold, skippedNoOwner }, 'Interference batch complete');
  return { movedToCold };
}
