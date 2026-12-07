/**
 * The paths that answer without a credential.
 *
 * WHY THIS IS A FILE. The exempt health path was written literally in three
 * places: the auth hook in server.ts, the rate-limit hook in server.ts, and the
 * route registration in routes.ts. Three copies of one decision is how a
 * decision gets applied to one writer and not the rest, which is the shape that
 * produced the /metrics flag that never worked, recorded a few lines below the
 * auth hook: admin-routes chose whether to attach a guard while server.ts had
 * already refused the request, so the public branch was unreachable and the
 * flag did nothing in either position.
 *
 * S105 added `/health` because a monitoring probe on the conventional path got
 * `{"error":"Unauthorized"}` rather than a 404, since the auth hook runs before
 * route matching. That reads to an operator as a broken credential on a healthy
 * service. Found during the first restore drill ever run against a backup.
 *
 * KEEP THIS LIST MINIMAL. Every entry is a route reachable with no credential.
 * The payload behind these is deliberately status and timestamp only: the rich
 * diagnostic view, with consensus evaluators and transports and session counts,
 * stays at /admin/health behind the admin token.
 *
 * Exact match only, never a prefix. A prefix exemption on `/health` would also
 * exempt anything that normalises to it after the hook has run.
 */
export const PUBLIC_HEALTH_PATHS: readonly string[] = ['/api/v1/health', '/health'];

/** True when the path answers without a credential. Exact match by design. */
export function isPublicHealthPath(path: string): boolean {
  return PUBLIC_HEALTH_PATHS.includes(path);
}
