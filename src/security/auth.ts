/**
 * Wedge 1.5 Phase 2: single auth abstraction with scope.
 *
 * Three token scopes:
 *   - API_KEY:    production read/write endpoints. Required for /api/v1/*
 *   - ADMIN_TOKEN: admin/telemetry endpoints. Optional, only set when admin
 *                  surfaces are enabled (Phase 3).
 *   - BENCH_TOKEN: bench-mode bypass token. Optional, only honored when
 *                  BENCH_MODE=true is set in env.
 *
 * All comparisons are constant-time via crypto.timingSafeEqual.
 *
 * Phase 2 wires API_KEY behavior through this module (replacing the
 * inline check in src/rest/server.ts). ADMIN_TOKEN + BENCH_TOKEN are
 * defined here but not yet referenced by other modules; Phase 3 surfaces
 * them on admin REST routes.
 */

import { timingSafeEqual } from 'node:crypto';

import { isClientTokenRole, type ClientTokenRole, type CredentialRole } from '../core/caller.js';

export type AuthScope = 'api' | 'admin' | 'bench';

export interface AuthConfig {
  apiKey: string;
  adminToken?: string;
  benchToken?: string;
  benchModeEnabled: boolean;
}

/**
 * A resolved client token: an opaque token bound to a userId and, since F29, to
 * a role (src/core/caller.ts). config.ts requires the role, so a deployment
 * cannot boot with an unlabelled token. The field is optional in this type
 * only because code that never went through config (a test, a script) can
 * still build an entry without one; resolvePrincipal reads that as `agent`,
 * the least a client token can be, so a missing label never grants.
 */
export interface ClientToken {
  token: string;
  userId: string;
  role?: ClientTokenRole;
  /** Which holder of the role this is. Written into audit details. */
  name?: string;
}

/** Config for principal resolution: the shared key plus the client registry. */
export interface PrincipalConfig {
  apiKey: string;
  clientTokens?: ClientToken[];
  /**
   * S96: the admin token, offered ONLY by callers on an admin path.
   *
   * The global onRequest hook accepted the API key and client tokens and
   * nothing else, while every /admin/* route is guarded by requireAdmin, which
   * accepts the ADMIN_TOKEN and nothing else. One Authorization header cannot
   * satisfy both, so the entire admin surface answered 401 before its own guard
   * ever ran. Setting DEMIURGE_ADMIN_TOKEN on production did not help: it moved
   * the refusal from 403 wrong_scope to 401 Unauthorized and the surface stayed
   * unreachable, which is how this was found.
   *
   * The field is optional and the call site passes it only for /admin/* paths,
   * so scope separation is preserved: an admin token still cannot act on
   * /api/v1/*, and an API key still cannot pass requireAdmin.
   */
  adminToken?: string;
}

/** The identity resolved from a credential. */
export type Principal =
  | { ok: true; userId: string; viaClientToken: boolean; role: CredentialRole; name?: string }
  | { ok: false; reason: 'missing' | 'invalid' };

/**
 * Verify a Bearer token against the configured token for the requested scope.
 *
 * Returns:
 *   { ok: true } when the token matches the expected scope token
 *   { ok: false, reason } otherwise
 */
export function verifyBearer(
  header: string | undefined,
  scope: AuthScope,
  cfg: AuthConfig,
): { ok: true } | { ok: false; reason: 'missing' | 'invalid' | 'wrong_scope' } {
  if (!header) return { ok: false, reason: 'missing' };

  let expected: string | undefined;
  switch (scope) {
    case 'api':
      expected = cfg.apiKey;
      break;
    case 'admin':
      if (!cfg.adminToken) return { ok: false, reason: 'wrong_scope' };
      expected = cfg.adminToken;
      break;
    case 'bench':
      if (!cfg.benchModeEnabled) return { ok: false, reason: 'wrong_scope' };
      if (!cfg.benchToken) return { ok: false, reason: 'wrong_scope' };
      expected = cfg.benchToken;
      break;
  }

  const expectedHeader = `Bearer ${expected}`;
  if (header.length !== expectedHeader.length) {
    return { ok: false, reason: 'invalid' };
  }
  try {
    const match = timingSafeEqual(Buffer.from(header), Buffer.from(expectedHeader));
    return match ? { ok: true } : { ok: false, reason: 'invalid' };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

/**
 * Resolve the principal (userId) from a Bearer credential for the 'api' scope.
 * The shared apiKey resolves to 'system' (legacy/admin/ops, unchanged). A client
 * token resolves to its bound userId with viaClientToken=true. Identity comes
 * ONLY from the verified credential, never from request args. All comparisons
 * are constant-time. Admin/bench scopes remain handled by verifyBearer.
 */
export function resolvePrincipal(header: string | undefined, cfg: PrincipalConfig): Principal {
  if (!header) return { ok: false, reason: 'missing' };

  const sharedHeader = `Bearer ${cfg.apiKey}`;
  if (header.length === sharedHeader.length) {
    try {
      if (timingSafeEqual(Buffer.from(header), Buffer.from(sharedHeader))) {
        return { ok: true, userId: 'system', viaClientToken: false, role: 'operator' };
      }
    } catch {
      // fall through to client tokens
    }
  }

  // S96: only present when the caller is on an admin path. Undefined and empty
  // are both rejected before any comparison, so an unset ADMIN_TOKEN can never
  // be satisfied by `Bearer undefined` or by an empty credential.
  if (cfg.adminToken) {
    const adminHeader = `Bearer ${cfg.adminToken}`;
    if (header.length === adminHeader.length) {
      try {
        if (timingSafeEqual(Buffer.from(header), Buffer.from(adminHeader))) {
          return { ok: true, userId: 'system', viaClientToken: false, role: 'operator' };
        }
      } catch {
        // fall through to client tokens
      }
    }
  }

  for (const ct of cfg.clientTokens ?? []) {
    const expected = `Bearer ${ct.token}`;
    if (header.length !== expected.length) continue;
    try {
      if (timingSafeEqual(Buffer.from(header), Buffer.from(expected))) {
        return {
          ok: true,
          userId: ct.userId,
          viaClientToken: true,
          role: isClientTokenRole(ct.role) ? ct.role : 'agent',
          ...(typeof ct.name === 'string' && ct.name.length > 0 ? { name: ct.name } : {}),
        };
      }
    } catch {
      // try the next token
    }
  }

  return { ok: false, reason: 'invalid' };
}
