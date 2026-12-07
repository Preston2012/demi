import type { CredentialRole } from '../core/caller.js';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { isPublicHealthPath } from './public-paths.js';
import { isCanonicalTarget } from './canonical-target.js';
import { REQUEST_BODY_LIMIT_BYTES } from './limits.js';
import type { CoreDispatch } from '../core/dispatch.js';
import type { Config } from '../config.js';
import { registerRoutes } from './routes.js';
import { registerSseRoutes } from '../mcp/sse-routes.js';
import type { SseSessionManager } from '../mcp/sse-routes.js';
import { registerStreamableHttpRoute } from '../mcp/streamable-http-route.js';
import { createLogger } from '../config.js';
import { resolvePrincipal } from '../security/auth.js';
import {
  checkRateLimit,
  classifyAction,
  checkAuthFailureBucket,
  recordAuthFailure,
  limiterKeyFor,
} from '../security/rate-limit.js';
import { getStorage, newUuid } from '../telemetry/index.js';
import type { AuthEvent } from '../telemetry/index.js';
import { registerAdminRoutes } from './admin-routes.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Resolved client identity, set by the onRequest auth hook (deployment surface). */
    principal?: { userId: string; viaClientToken: boolean; role: CredentialRole; name?: string };
  }
}

const log = createLogger('rest-server');

export interface RestServerResult {
  app: FastifyInstance;
  sseManager: SseSessionManager;
}

/**
 * Create and start the REST server.
 * Binds to 127.0.0.1 by default (security: no external access without tunnel/proxy).
 */
/**
 * Client-token scoping: authorize any explicit REST user_id against the
 * credential principal before a route handler runs. A foreign explicit tenant
 * is denied instead of being silently rewritten. Missing body/query user_id
 * values are still stamped with the credential principal so scoped clients do
 * not need to send a cooperative identity channel.
 *
 * S83: applies ONLY to /api/v1/* routes. MCP transports (/mcp, /sse,
 * /messages) carry JSON-RPC envelopes that the MCP SDK validates with strict
 * schemas; stamping user_id into those corrupted every message (-32700
 * "Invalid JSON-RPC message") and silently killed all claude.ai connector
 * handshakes. MCP routes thread the principal, and since B5 the credential it
 * came from, via createMcpServer(dispatch, principal, credential) instead, so
 * the stamp is both harmful and unnecessary there.
 *
 * A2: the shared key is checked too. It used to return early here, so a
 * shared-key caller could act as any tenant while the README promised it
 * could not. It now acts as 'system' and nothing else: a user_id naming
 * another user is refused, and an omitted one is stamped 'system'.
 */
export function enforceClientTokenScope(req: FastifyRequest): boolean {
  if (!req.principal) return true;
  // The scope test reads the ROUTED path, the pattern the router matched, so
  // the decision is made on the route that will run. The raw request target is
  // the fallback only where no route matched; canonical-target.ts has already
  // refused every target that is not in canonical form.
  const path = req.routeOptions?.url ?? req.url.split('?')[0]!;
  if (!path.startsWith('/api/v1/')) return true;

  const uid = req.principal.userId;
  const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
  const query = req.query && typeof req.query === 'object' ? (req.query as Record<string, unknown>) : null;
  const params = req.params && typeof req.params === 'object' ? (req.params as Record<string, unknown>) : null;

  // Authorization is a check, not a rewrite. Inspect every identity carrier
  // before mutating any of them so a denied request remains unchanged.
  for (const carrier of [body, query, params]) {
    if (carrier && Object.prototype.hasOwnProperty.call(carrier, 'user_id') && carrier.user_id !== uid) {
      return false;
    }
  }

  // Body and query user_id are stamped from the credential for every caller,
  // the shared key included (as 'system'), so no caller needs to repeat it.
  if (body) body.user_id = uid;
  if (query) query.user_id = uid;
  if (params && Object.prototype.hasOwnProperty.call(params, 'user_id')) {
    params.user_id = uid;
  }

  return true;
}

export async function createRestServer(dispatch: CoreDispatch, config: Config): Promise<RestServerResult> {
  // C-15: bodyLimit is Fastify's default 1MiB, declared explicitly so the
  // cap is a stated decision rather than an inherited default.
  // C-16: no CORS plugin is registered, deliberately: the server is
  // localhost-only and emits no CORS headers, so browsers cross-origin
  // get secure-by-default denial.
  const app = Fastify({ logger: false, bodyLimit: REQUEST_BODY_LIMIT_BYTES });

  // Tolerate an empty body on application/json requests. Clients (axios,
  // fetch defaults) often send Content-Type: application/json on a bodyless
  // DELETE; the default parser rejects an empty body, which surfaced as a 500.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === undefined || body === null || (typeof body === 'string' && body.trim() === '')) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      (err as any).statusCode = 400;
      done(err as Error, undefined);
    }
  });

  // Defense in depth: a request target that is not in canonical form is
  // refused before authentication or any handler sees it, so every path-based
  // decision below works on one spelling of a path.
  app.addHook('onRequest', async (req, reply) => {
    if (!isCanonicalTarget(req.raw.url ?? req.url)) {
      return reply.status(400).send({ error: 'Bad request' });
    }
  });

  // Wedge 1.5 Phase 2: scoped auth via security/auth.ts
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0]!;
    if (isPublicHealthPath(path)) return;

    // S96: /metrics is exempt ONLY when the operator has explicitly turned its
    // auth off. This hook is why the flag in admin-routes never worked: that
    // file chose whether to attach a route guard, while this one had already
    // refused the request, so its public branch was unreachable and the flag
    // did nothing in either position. The default is auth-required, which is
    // what every deployment has actually been doing, so nothing changes for a
    // host that has not opted out. The exemption is scoped to this one exact
    // path: /admin/* and everything else still authenticate.
    if (path === '/metrics' && !config.prometheusRequireAuth) return;

    // A1: query-string token (?token=...) is only honored for the SSE GET
    // path, where native browser EventSource cannot set Authorization
    // headers. Everywhere else, REST API, admin, metrics, streamable HTTP -
    // tokens MUST come via the Authorization header so they do not leak
    // into proxy logs, referer headers, or browser history.
    const isSseGetPath = path === '/sse' && req.method === 'GET';
    const queryToken = isSseGetPath ? (req.query as Record<string, string>).token : undefined;
    const authHeader = queryToken ? `Bearer ${queryToken}` : req.headers.authorization;

    // S96: the admin token is offered to the resolver ONLY on admin paths.
    //
    // Every /admin/* route is guarded by requireAdmin, which accepts the
    // ADMIN_TOKEN alone, while this hook accepted the API key alone, so the two
    // demanded mutually exclusive credentials from one header and the whole
    // admin surface answered 401 before its own guard ran. Passing the token
    // here for admin paths only keeps both layers: this hook still refuses an
    // admin token on /api/v1/*, and requireAdmin still refuses an API key on
    // /admin/*. The failed-auth throttle and the auth_events telemetry below
    // are untouched, so brute force against the admin surface is still counted.
    const onAdminPath = path.startsWith('/admin/');

    // A10 / S436: the failed-auth budget is checked BEFORE any bearer is
    // compared. Once an address has used up its failures, every bearer from it
    // is refused 429, valid or not, until the window refills. Checking only
    // after a failed resolution left online guessing uncapped: an address past
    // its budget got 429 for wrong candidates but a right one went straight
    // through, so the lockout told an attacker nothing it did not already have
    // to stop. Only a request whose bearer does NOT verify consumes budget (see
    // below), so legitimate traffic behind one shared address never burns it;
    // it can only be locked out by that address's own failures. The address is
    // the socket peer (req.ip with Fastify's trustProxy left off), so a client
    // cannot rotate it by sending X-Forwarded-For.
    const clientIp = req.ip || 'unknown';
    const lockout = checkAuthFailureBucket(clientIp);
    if (!lockout.allowed) {
      return reply
        .status(429)
        .header('Retry-After', String(lockout.retry_after_seconds))
        .send({ error: 'too many failed auth attempts', retry_after_seconds: lockout.retry_after_seconds });
    }

    const authResult = resolvePrincipal(authHeader, {
      apiKey: config.apiKey,
      clientTokens: config.clientTokens,
      adminToken: onAdminPath ? config.adminToken : undefined,
    });

    if (!authResult.ok) {
      // A10: record the failure so repeated bad attempts eventually trip
      // the per-IP bucket and downgrade subsequent 401s to 429s.
      const after = recordAuthFailure(clientIp);

      const storage = getStorage();
      if (storage?.isEnabled()) {
        const eventName = authResult.reason === 'missing' ? 'missing_token' : 'invalid_token';
        // S86 (#3428): the batched INSERT binds every named column, so the
        // payload must carry every key. Missing trace_id/user_id/ip_excerpt
        // crashed the flush with a missing-named-parameter error and
        // auth_events stayed empty from S80 onward.
        const ev: AuthEvent = {
          auth_id: newUuid(),
          trace_id: null,
          event: eventName,
          user_id: null,
          endpoint: path,
          reason: authResult.reason,
          ip_excerpt: clientIp ? String(clientIp).slice(0, 12) : null,
          created_at: new Date().toISOString(),
        };
        storage.enqueue({ kind: 'auth_event', payload: ev });
      }
      if (after.locked) {
        return reply
          .status(429)
          .header('Retry-After', String(after.retry_after_seconds))
          .send({ error: 'too many failed auth attempts', retry_after_seconds: after.retry_after_seconds });
      }
      return reply.status(401).send({ error: 'Unauthorized' });
    }

    // Deployment surface: stash the resolved principal for the routes and MCP
    // transports. viaClientToken=true means a scoped client; false means the
    // shared key (userId 'system').
    // F29: and the role the credential carries, which decides what the caller
    // gate lets this request reach (src/core/caller.ts).
    req.principal = {
      userId: authResult.userId,
      viaClientToken: authResult.viaClientToken,
      role: authResult.role,
      ...(authResult.name ? { name: authResult.name } : {}),
    };

    const storage = getStorage();
    if (storage?.isEnabled()) {
      // S92: this emitter omitted trace_id, user_id, reason and ip_excerpt
      // while its failure-path sibling above was fixed in S86 to carry them,
      // so every SUCCESSFUL auth was dropped at bind time and auth_events held
      // failures only. Measured on the dogfood host: 30 dropped inserts, one
      // per successful authentication since boot. The binder now null-fills a
      // missing optional column, and this side states the values it has.
      const ev: AuthEvent = {
        auth_id: newUuid(),
        trace_id: null,
        event: 'success',
        user_id: authResult.userId,
        endpoint: path,
        ip_excerpt: clientIp ? String(clientIp).slice(0, 12) : null,
        created_at: new Date().toISOString(),
      };
      storage.enqueue({ kind: 'auth_event', payload: ev });
    }
  });

  // Wedge 1.5 Phase 3: per-user token-bucket rate limiter. Runs regardless
  // of TELEMETRY_ENABLED, enforcement is independent of telemetry, only
  // event emission is gated.
  app.addHook('preHandler', async (req, reply) => {
    const path = req.url.split('?')[0]!;
    // Skip rate-limit on health, admin, and metrics endpoints
    if (isPublicHealthPath(path) || path.startsWith('/admin/') || path === '/metrics') return;

    // S84: bucket on the RESOLVED principal, never the cooperative x-user-id
    // header. Pre-S84, master-key drivers and gated client-token connectors
    // both fell into one shared 'anonymous' bucket and starved each other
    // (brain #3531/#3519).
    const principalKey = limiterKeyFor(req.principal);
    const action = classifyAction(req.method, path);
    const decision = checkRateLimit(principalKey, action, {
      endpoint: path,
      ...(req.principal ? { telemetry_user_id: req.principal.userId } : {}),
    });

    if (!decision.allowed) {
      // A3/Change 1: stop the chain on refusal, like the 401 above and the 403
      // below already do. See the note in admin-routes.ts requireAdmin.
      // C10: name the limit in the refusal. A caller told only to retry in N
      // seconds cannot tell what it exceeded, what it is allowed, or that the
      // number is per process rather than per deployment.
      return reply
        .status(429)
        .header('Retry-After', String(decision.retry_after_seconds))
        .header('X-RateLimit-Limit', String(decision.limit.per_minute))
        .header('X-RateLimit-Remaining', String(decision.remaining))
        .send({
          error: 'rate limit exceeded',
          retry_after_seconds: decision.retry_after_seconds,
          limit: decision.limit,
        });
    }
  });

  // Deployment surface: every /api/v1 request is locked to its credential's
  // userId: a client token's own, or 'system' for the shared key. An explicit
  // foreign user_id is a 403; an omitted body/query user_id is filled from the
  // already-resolved principal (A2).
  app.addHook('preHandler', async (req, reply) => {
    if (!enforceClientTokenScope(req)) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
  });

  // Request logging
  app.addHook('onResponse', async (req, reply) => {
    const logPath = req.url.split('?')[0];
    log.debug(`${req.method} ${logPath} ${reply.statusCode} ${reply.elapsedTime.toFixed(1)}ms`);
  });

  // SSE MCP transport routes
  const sseManager = registerSseRoutes(app, dispatch);

  // Streamable HTTP MCP transport route (claude.ai custom connectors)
  registerStreamableHttpRoute(app, dispatch);

  // REST API routes
  registerRoutes(app, dispatch, sseManager, config);

  // Wedge 1.5 Phase 3: admin telemetry endpoints + Prometheus /metrics.
  // A7: /admin/health (rich diagnostics) lives in this module so it shares
  // the admin auth guard with the rest of the telemetry surface.
  registerAdminRoutes(app, config, sseManager);

  await app.listen({ host: config.host, port: config.port });
  log.info(`REST server listening on ${config.host}:${config.port}`);

  return { app, sseManager };
}
