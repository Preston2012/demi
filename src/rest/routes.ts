import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PUBLIC_HEALTH_PATHS } from './public-paths.js';
import { REQUEST_BODY_LIMIT_BYTES } from './limits.js';
import type { CoreDispatch } from '../core/dispatch.js';
import { PROPOSAL_REASON_MAX_CHARS, SEARCH_LIMIT_MAX, SEARCH_QUERY_MAX_CHARS } from '../core/dispatch.js';
import type { Config } from '../config.js';
import type { MemoryRecord } from '../schema/memory.js';
import { UserIdSchema, SYSTEM_USER_ID } from '../schema/memory.js';
import type { SseSessionManager } from '../mcp/sse-routes.js';
import { DemiurgeError } from '../errors.js';
import { gateDispatch, isCredentialRole, type Caller, type GatedDispatch } from '../core/caller.js';
import { withTrace, recordError } from '../telemetry/index.js';
import { z } from 'zod';

/**
 * Packet 0: every user-scoped route requires a `user_id`. Writes carry it
 * in the body, reads in the query string. The route layer validates with
 * UserIdSchema (charset + length), then delegates to dispatch which scopes
 * SQL by user_id at the repository layer.
 *
 * The paths in PUBLIC_HEALTH_PATHS are exempt.
 * MCP transport (/sse, /messages) is on a separate auth path and runs as
 * user_id='system' for now (Claude Desktop / Claude.ai connectors).
 */

const SearchBodySchema = z.object({
  user_id: UserIdSchema,
  query: z.string().min(1).max(SEARCH_QUERY_MAX_CHARS),
  limit: z.coerce.number().int().min(1).max(SEARCH_LIMIT_MAX).optional(),
});

const ConfirmRejectBodySchema = z.object({
  user_id: UserIdSchema,
  reason: z.string().max(PROPOSAL_REASON_MAX_CHARS).optional(),
});

/**
 * S92: correct is a first-class operation on the MCP surface (memory_correct)
 * and was missing from REST entirely, while confirm and reject were present.
 * Every local tool speaks REST, so the asymmetry meant the one operation that
 * supersedes a claim in place, with a version snapshot and a refreshed vector,
 * was unreachable from the tooling that needs it most.
 */
const CorrectBodySchema = z.object({
  user_id: UserIdSchema,
  new_claim: z.string().min(1, 'new_claim is required'),
  reason: z.string().min(1, 'reason is required').max(PROPOSAL_REASON_MAX_CHARS),
});

const DeleteBodySchema = z.object({
  user_id: UserIdSchema,
  reason: z.string().min(1, 'reason is required').max(PROPOSAL_REASON_MAX_CHARS),
});

const ReviewDecideBodySchema = z.object({
  user_id: UserIdSchema,
  action: z.enum(['promote', 'reject']),
  reason: z.string().max(PROPOSAL_REASON_MAX_CHARS).optional(),
});

// F29: a reviewer's decision on a proposal. No reviewer field: the name comes
// from the credential.
const ProposalDecideBodySchema = z.object({
  user_id: UserIdSchema,
  claim_hash: z.string().min(1, 'claim_hash is required'),
  action: z.enum(['accept', 'decline']),
  reason: z.string().max(PROPOSAL_REASON_MAX_CHARS).optional(),
  edited_claim: z.string().min(1).optional(),
});

/**
 * F29: the caller a request speaks as, from the principal the auth hook
 * resolved. A request that somehow carries none, or a principal with no role,
 * is an agent: the least there is.
 */
function callerOf(req: FastifyRequest): Caller {
  const p = req.principal;
  return {
    userId: p?.userId ?? '',
    role: p && isCredentialRole(p.role) ? p.role : 'agent',
    ...(p?.name ? { name: p.name } : {}),
  };
}

/**
 * Extract user_id from a request, body for writes, query for reads.
 * Returns null when absent so each route can 400 with a consistent message.
 */
function extractUserIdFromQuery(req: FastifyRequest): string | null {
  const fromQuery = (req.query as Record<string, unknown>)?.user_id;
  return typeof fromQuery === 'string' && fromQuery.length > 0 ? fromQuery : null;
}

/**
 * Wedge 1.5 Phase 2 helper: wrap a dispatch call in a trace with error capture.
 * When telemetry is disabled, withTrace short-circuits to fn() directly.
 *
 * Packet H T0.1: `userId` is threaded onto the trace. It was absent, so
 * `traces.user_id` was null on every production row and no decision could be
 * joined back to whose request produced it. Every route below resolves a user
 * id before it dispatches, so the value is always available at the call site.
 */
async function traceDispatch<T>(endpoint: string, method: string, fn: () => Promise<T>, userId?: string): Promise<T> {
  return withTrace({ entry: 'rest', user_id: userId, tags: { endpoint, method } }, async () => {
    try {
      return await fn();
    } catch (err) {
      recordError({
        error_type: err instanceof Error ? err.constructor.name : 'unknown',
        message: err instanceof Error ? err.message : String(err),
        endpoint,
      });
      throw err;
    }
  });
}

/**
 * REST routes. Thin adapter over CoreDispatch.
 * No business logic, every route delegates to dispatch.
 */

export function registerRoutes(
  app: FastifyInstance,
  // F29: named so that nothing below can use it by accident. Every handler
  // takes its dispatch from gateFor(req), which is the only line that reads
  // this parameter; a test holds that.
  rawDispatch: CoreDispatch,
  // A7: sseManager + config used to feed the rich health response; that
  // moved to /admin/health, so the REST surface no longer needs them.
  // Parameters kept for back-compat with existing callers (server.ts).
  _sseManager?: SseSessionManager,
  _config?: Config,
): void {
  const gateFor = (req: FastifyRequest): GatedDispatch => gateDispatch(rawDispatch, callerOf(req));

  // Global error handler, maps DemiurgeError statusCodes to HTTP
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof DemiurgeError) {
      return reply.status(error.statusCode).send(error.toJSON());
    }

    // C10: an oversized body is a refusal, not a server fault. Fastify raises
    // FST_ERR_CTP_BODY_TOO_LARGE with statusCode 413 when a request exceeds
    // bodyLimit, and the custom JSON parser in server.ts sets statusCode 400
    // on malformed JSON. Both were landing here, matching neither branch, and
    // going out as 500 Internal server error. The caller could not tell a body
    // it sent too large from the engine falling over, and the cap it broke was
    // named nowhere in the response.
    const err = error as { statusCode?: unknown; message?: unknown };
    const status = typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (status === 413) {
      return reply.status(413).send({
        error: 'request body too large',
        limit_bytes: REQUEST_BODY_LIMIT_BYTES,
      });
    }
    if (status >= 400 && status < 500) {
      const message = typeof err.message === 'string' && err.message ? err.message : 'Bad request';
      return reply.status(status).send({ error: message });
    }

    return reply.status(500).send({ error: 'Internal server error' });
  });

  // A7: minimal public health probe. No auth required, but also no config
  // leakage. The rich diagnostic payload (consensus evaluators, MCP
  // transports, session counts) lives at /admin/health behind the admin
  // token; this endpoint must stay scrape-safe for monitoring tools that
  // don't carry credentials.
  // Registered from PUBLIC_HEALTH_PATHS so the routes that exist and the paths
  // the auth hook exempts cannot drift apart. `/health` is here because the
  // hook answers before route matching, so a probe on the conventional path got
  // a 401 rather than a 404 and read as a broken credential on a live service.
  for (const healthPath of PUBLIC_HEALTH_PATHS) {
    app.get(healthPath, async () => ({
      status: 'ok',
      timestamp: new Date().toISOString(),
    }));
  }

  // Search memories (per-user)
  app.post('/api/v1/memory/search', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const parsed = SearchBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
    }

    return traceDispatch(
      '/api/v1/memory/search',
      'POST',
      () => dispatch.search(parsed.data.query, parsed.data.limit, undefined),
      callerOf(req).userId,
    );
  });

  // Add memory (user_id + external_ref carried in body and validated by the
  // write pipeline's own Zod parser; we still require user_id at the route
  // boundary for fast-fail).
  app.post('/api/v1/memory', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userIdParse = UserIdSchema.safeParse(body.user_id);
    if (!userIdParse.success) {
      return reply.status(400).send({ error: 'user_id required and must match /^[a-zA-Z0-9._:@-]+$/' });
    }
    const result = await traceDispatch(
      '/api/v1/memory',
      'POST',
      () => dispatch.addMemory(req.body),
      callerOf(req).userId,
    );
    // 200 for external_ref idempotency hits, 201 for new resources. F29: 202
    // for a proposal, which is accepted for review and is not a memory yet.
    const status = result.action === 'duplicate' ? 200 : result.action === 'proposed' ? 202 : 201;
    return reply.status(status).send(result);
  });

  // Get single memory (user_id in query)
  app.get('/api/v1/memory/:id', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const userId = extractUserIdFromQuery(req);
    const userIdParse = UserIdSchema.safeParse(userId);
    if (!userIdParse.success) {
      return reply.status(400).send({ error: 'user_id query param required' });
    }
    const { id } = req.params as { id: string };
    return traceDispatch('/api/v1/memory/:id', 'GET', () => dispatch.getMemory(id), callerOf(req).userId);
  });

  // Confirm memory
  app.post('/api/v1/memory/:id/confirm', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const parsed = ConfirmRejectBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
    }
    const { id } = req.params as { id: string };
    await traceDispatch(
      '/api/v1/memory/:id/confirm',
      'POST',
      () => dispatch.confirmMemory(id, parsed.data.reason),
      callerOf(req).userId,
    );
    return { success: true };
  });

  // Reject memory
  app.post('/api/v1/memory/:id/reject', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const parsed = ConfirmRejectBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
    }
    const { id } = req.params as { id: string };
    await traceDispatch(
      '/api/v1/memory/:id/reject',
      'POST',
      () => dispatch.rejectMemory(id, parsed.data.reason),
      callerOf(req).userId,
    );
    return { success: true };
  });

  // T-909: the owner archive and its inverse. Reversible, works on a confirmed
  // row, which reject refuses and delete purges for good.
  app.post('/api/v1/memory/:id/archive', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const parsed = ConfirmRejectBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
    }
    const { id } = req.params as { id: string };
    await traceDispatch(
      '/api/v1/memory/:id/archive',
      'POST',
      () => dispatch.archiveMemory(id, parsed.data.reason),
      callerOf(req).userId,
    );
    return { success: true };
  });

  app.post('/api/v1/memory/:id/unarchive', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const parsed = ConfirmRejectBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
    }
    const { id } = req.params as { id: string };
    await traceDispatch(
      '/api/v1/memory/:id/unarchive',
      'POST',
      () => dispatch.unarchiveMemory(id, parsed.data.reason),
      callerOf(req).userId,
    );
    return { success: true };
  });

  // Correct a memory in place: version snapshot, claim update, vector refresh.
  // The supersede-in-place path, as distinct from reject, which says the claim
  // was wrong rather than superseded.
  app.post('/api/v1/memory/:id/correct', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const parsed = CorrectBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
    }
    const { id } = req.params as { id: string };
    await traceDispatch(
      '/api/v1/memory/:id/correct',
      'POST',
      () => dispatch.correctMemory(id, parsed.data.new_claim, parsed.data.reason),
      callerOf(req).userId,
    );
    return { success: true };
  });

  // Delete one memory for good: the row and everything derived from it are
  // purged and only an id-only tombstone stays. Distinct from reject, which
  // says the claim was wrong and refuses on a confirmed row, and from the
  // tenant-wide delete below. A reason is required: a delete with no stated
  // cause is the one that nobody can explain later.
  app.post('/api/v1/memory/:id/delete', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const parsed = DeleteBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
    }
    const { id } = req.params as { id: string };
    await traceDispatch(
      '/api/v1/memory/:id/delete',
      'POST',
      () => dispatch.deleteMemory(id, parsed.data.reason),
      callerOf(req).userId,
    );
    return { success: true };
  });

  // Review queue. Identity must be explicit in the query or stamped there by
  // the authenticated scoped-client-token preHandler.
  app.get('/api/v1/review', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const { limit } = req.query as { limit?: string };
    const userId = extractUserIdFromQuery(req);
    if (!userId) {
      return reply.status(400).send({ error: 'user_id query param required' });
    }
    const parsedLimit = limit ? parseInt(limit, 10) : undefined;
    const results = await traceDispatch(
      '/api/v1/review',
      'GET',
      () => dispatch.getPendingReviews(parsedLimit),
      callerOf(req).userId,
    );
    return { memories: results, count: results.length };
  });

  // Review decision
  app.post('/api/v1/review/:id/decide', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const parsed = ReviewDecideBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'action must be "promote" or "reject"' });
    }
    const { id } = req.params as { id: string };

    await traceDispatch(
      '/api/v1/review/:id/decide',
      'POST',
      async () => {
        if (parsed.data.action === 'promote') {
          await dispatch.confirmMemory(id, parsed.data.reason);
        } else {
          await dispatch.rejectMemory(id, parsed.data.reason);
        }
      },
      callerOf(req).userId,
    );
    return { success: true };
  });

  // F29: the proposal queue (what agent credentials asked to store). Review
  // class: the gate refuses these for an agent and for anything unlabelled.
  app.get('/api/v1/proposals', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const { limit } = req.query as { limit?: string };
    const userId = extractUserIdFromQuery(req);
    if (!userId) {
      return reply.status(400).send({ error: 'user_id query param required' });
    }
    const parsedLimit = limit ? parseInt(limit, 10) : undefined;
    const proposals = await traceDispatch(
      '/api/v1/proposals',
      'GET',
      () => dispatch.listProposals(Number.isFinite(parsedLimit) ? parsedLimit : undefined),
      callerOf(req).userId,
    );
    return { proposals, count: proposals.length };
  });

  app.post('/api/v1/proposals/:id/decide', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const parsed = ProposalDecideBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
    }
    const { id } = req.params as { id: string };
    return traceDispatch(
      '/api/v1/proposals/:id/decide',
      'POST',
      () =>
        dispatch.decideProposal(id, {
          claimHash: parsed.data.claim_hash,
          action: parsed.data.action,
          reason: parsed.data.reason,
          editedClaim: parsed.data.edited_claim,
        }),
      callerOf(req).userId,
    );
  });

  // Stats. Identity must be explicit in the query or credential-stamped.
  app.get('/api/v1/stats', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const userId = extractUserIdFromQuery(req);
    if (!userId) {
      return reply.status(400).send({ error: 'user_id query param required' });
    }
    return traceDispatch('/api/v1/stats', 'GET', () => dispatch.getStats(), callerOf(req).userId);
  });

  // Brain export. Identity must be explicit in the query or credential-stamped.
  app.get('/api/v1/export', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const userId = extractUserIdFromQuery(req);
    if (!userId) {
      return reply.status(400).send({ error: 'user_id query param required' });
    }
    return traceDispatch(
      '/api/v1/export',
      'GET',
      async () => {
        const iterable = await dispatch.exportBrain();
        const memories: MemoryRecord[] = [];
        for await (const record of iterable) {
          memories.push(record);
        }
        return { memories, count: memories.length };
      },
      callerOf(req).userId,
    );
  });

  // Account deletion: cascade-wipe a user's memories + audit + episodes +
  // state_packs + summaries. System user is protected.
  app.delete('/api/v1/users/:user_id/memories', async (req: FastifyRequest, reply: FastifyReply) => {
    const dispatch = gateFor(req);
    const { user_id } = req.params as { user_id: string };
    const parsed = UserIdSchema.safeParse(user_id);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid user_id' });
    }
    if (user_id === SYSTEM_USER_ID) {
      return reply.status(403).send({ error: 'Cannot delete system user' });
    }
    // The gate erases the credential's own tenant, so the tenant named in the
    // path is a statement of intent that must match it. A mismatch is refused
    // here, on the routed params, whatever the scope hook did or did not see.
    const callerUserId = callerOf(req).userId;
    if (user_id !== callerUserId || callerUserId === SYSTEM_USER_ID) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    const counts = await traceDispatch(
      '/api/v1/users/:user_id/memories',
      'DELETE',
      () => dispatch.deleteUser(),
      callerUserId,
    );
    return reply.status(200).send({ ...counts, success: true });
  });
}
