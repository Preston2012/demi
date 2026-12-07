import { DatabaseError } from '../errors.js';

const REVIEW_STATUS_BY_TRUST_CLASS = {
  confirmed: 'approved',
  'auto-approved': 'approved',
  quarantined: 'pending',
  rejected: 'rejected',
} as const;

export type CanonicalTrustStatus = keyof typeof REVIEW_STATUS_BY_TRUST_CLASS;
export type ReviewWorkflowStatus = (typeof REVIEW_STATUS_BY_TRUST_CLASS)[CanonicalTrustStatus];

export function reviewStatusForTrustClass(trustClass: string): ReviewWorkflowStatus {
  if (!(trustClass in REVIEW_STATUS_BY_TRUST_CLASS)) {
    throw new DatabaseError(`Unknown canonical memory status: ${trustClass}`);
  }
  return REVIEW_STATUS_BY_TRUST_CLASS[trustClass as CanonicalTrustStatus];
}

export function assertMemoryStatusPair(trustClass: string, reviewStatus: string): void {
  const expected = reviewStatusForTrustClass(trustClass);
  if (reviewStatus !== expected) {
    throw new DatabaseError(
      `Invalid memory status pair: trust_class=${trustClass} requires review_status=${expected}, got ${reviewStatus}`,
    );
  }
}
