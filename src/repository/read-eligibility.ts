/**
 * F-020 + B5: one refusal-first policy for live memory read surfaces.
 *
 * trust_class is the canonical semantic status vocabulary. review_status is
 * workflow metadata derived from trust_class at persistence boundaries by
 * status-vocabulary.ts, and it is not an independent authorization signal.
 *
 * WHY THE review_status CLAUSE STAYS ANYWAY. Being derived is not the same as
 * being impossible. assertMemoryStatusPair runs on the write surfaces B5
 * overrides, so it governs rows written through them from B5 forward. It says
 * nothing about rows already in a live store, and nothing about a path that
 * reaches the table without going through those overrides. Dropping the clause
 * therefore turns any pre-existing trust_class='auto-approved' with
 * review_status='rejected' row into an injectable one, and
 * tests/unit/injection-trust-eligibility.test.ts asserts exactly that pair is
 * refused before budget allocation. A derived invariant is worth enforcing at
 * the boundary that writes it and still checking at the boundary that reads it.
 *
 * SECOND REASON, AND IT IS NOT OBVIOUS. sqlite/tenant-scope-debt.json freezes
 * the statements that run without tenant qualification, keyed by a hash of the
 * SQL TEXT. This predicate is interpolated into several of them. Editing the
 * string here silently un-declares those statements, and the tenant boundary
 * then refuses reads that are on the debt list by intent. That is what took
 * getBySubject down on the B5 branch: not a tenant bug, a changed hash. If this
 * predicate ever does need to change, regenerate the debt file in the same
 * commit with scripts/regen-tenant-scope-debt.ts and check the count did not
 * grow.
 */
export const TRUSTED_MEMORY_READ_PREDICATE =
  "trust_class IN ('confirmed', 'auto-approved') AND review_status != 'rejected'";

export function trustedMemoryReadPredicate(alias?: 'm'): string {
  if (!alias) return TRUSTED_MEMORY_READ_PREDICATE;
  return TRUSTED_MEMORY_READ_PREDICATE.replace(/\b(trust_class|review_status)\b/g, `${alias}.$1`);
}

export interface TrustedMemoryReadFields {
  readonly trustClass: string;
  readonly reviewStatus: string;
}

export function isTrustedMemoryReadEligible(memory: TrustedMemoryReadFields): boolean {
  return (
    (memory.trustClass === 'confirmed' || memory.trustClass === 'auto-approved') && memory.reviewStatus !== 'rejected'
  );
}

/**
 * T-909: the owner archive. A row the owner archived (storage_tier 'archive',
 * with interference_status 'archived' beside it) is out of circulation: it is
 * not searched, injected, counted as live, tagged, hubbed or put on a timeline.
 * It is still stored, still readable by id, and still exported, marked archived.
 *
 * This is a second predicate and not part of TRUSTED_MEMORY_READ_PREDICATE on
 * purpose. The trust predicate answers "was this row approved", a statement the
 * tenant-scope debt file hashes into several statements, and the archive is a
 * different question: "did the owner take this out of circulation". Every
 * serving read composes both. READ-PATHS.md lists where each one sits.
 */
export const NOT_OWNER_ARCHIVED_PREDICATE = "storage_tier != 'archive'";

export function notOwnerArchivedPredicate(alias?: 'm'): string {
  if (!alias) return NOT_OWNER_ARCHIVED_PREDICATE;
  return NOT_OWNER_ARCHIVED_PREDICATE.replace(/\bstorage_tier\b/g, `${alias}.storage_tier`);
}

export function isOwnerArchived(memory: { storageTier?: string | null }): boolean {
  return memory.storageTier === 'archive';
}
