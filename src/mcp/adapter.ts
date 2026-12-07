import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CoreDispatch } from '../core/dispatch.js';
import type { MemoryRecord, PartialInjectionConfig } from '../schema/memory.js';
import { ValidationError } from '../errors.js';
import { TOOL_DEFINITIONS, getToolDefinition, getToolPolicy } from './tool-definitions.js';
import type { ToolPolicyScope } from './tool-policy.js';
import { getDeploymentInjectionConfig } from '../inject/steering.js';
import { createLogger } from '../config.js';
import { withTrace, recordError } from '../telemetry/index.js';
import { checkRateLimit, scopeKeyToRole } from '../security/rate-limit.js';
import { gateDispatch, isCredentialRole, type CredentialRole, type GatedDispatch } from '../core/caller.js';

// Identity comes from the caller's credential, never from tool arguments. Each
// transport resolves a principal and passes it in: the HTTP routes take the one
// the REST server's onRequest hook resolved, and stdio names
// MCP_SYSTEM_PRINCIPAL. tool-definitions.ts declares no `user_id` property in
// any inputSchema, but MCP clients can still attach extra fields, so
// sanitizeArgs strips them from every incoming args object before dispatch
// sees it.
//
// B5, S323: the credential also decides which tools a caller may use. The tool
// policy manifest declares a scope and requiresPrincipal for every tool, and
// the call handler below refuses a tool whose scope the caller's credential
// does not grant, or one that requires a principal the caller does not have,
// before the limiter or dispatch sees the call.

const log = createLogger('mcp-adapter');

/**
 * Packet J (F2/F8): the MCP transports resolve a principal and pass it in.
 * This sentinel remains for the ops and bench entry points that genuinely act
 * as the system partition, and it is no longer a DEFAULT: createMcpServer
 * takes the principal as a required argument, so a caller that wants the
 * system partition names it. Leaving it defaulted here would have moved the
 * default one layer up rather than deleting it, which is the whole finding.
 */
export const MCP_SYSTEM_PRINCIPAL = 'system';

/**
 * B5, S323: the kind of credential a caller presented. The operator is the
 * stdio transport and the shared API key, the deployment's own secret. A client
 * token is a tenant. Every transport names one, and none is defaulted, because
 * a default here would grant by omission.
 */
/** F29: the credential with the name its token entry carries, for audit details. */
export interface McpCaller {
  role: CredentialRole;
  name?: string;
}

/** A role, or a role with the holder's name. Every transport names one. */
export type McpCredential = CredentialRole | McpCaller;

/**
 * The scopes each credential is granted, and the one table the bind site
 * reads. Admin is the operator's alone: memory_pause writes one engine-wide key
 * that every tenant reads back, so a tenant holding it holds a control over
 * every other tenant. Ops is the operator's alone too (Preston, S323,
 * 2026-10-03): its five tools act on the system partition or on every tenant
 * (self_play_run, self_play_latest, hub_candidates, hub_promote,
 * interference_run), so the internal-tools switch is not the only thing between
 * a tenant and the others. The tenant-scoped reads F-004S made of the four
 * STONE tools, and memory_autopsy, which passes the principal, carry client
 * scope in the manifest, so tenants keep them. The shared key stays an
 * operator credential, admin included, until A2 settles what it is for.
 */
/*
 * F29: four credentials (src/core/caller.ts). A tenant is what a client token
 * was: a brain a human holds, review included. A reviewer holds `review` and
 * nothing else. An agent is granted no scope at all: it gets the tools the
 * manifest flags `agent: true`, which are search, add (stored as a proposal)
 * and the config read.
 */
const GRANTED_SCOPES: Record<CredentialRole, ReadonlySet<ToolPolicyScope>> = {
  operator: new Set<ToolPolicyScope>(['client', 'review', 'ops', 'admin']),
  tenant: new Set<ToolPolicyScope>(['client', 'review']),
  reviewer: new Set<ToolPolicyScope>(['review']),
  agent: new Set<ToolPolicyScope>(),
};

/**
 * The credential an HTTP request presented, read from the principal the REST
 * server's onRequest hook resolved. A request that resolved none gets the least
 * the bind site grants.
 */
export function mcpCredentialFor(
  principal: { viaClientToken: boolean; role?: CredentialRole; name?: string } | undefined,
): McpCaller {
  // F29: the role the auth hook resolved. A request with no principal, or a
  // principal with no role, gets `agent`, the least there is.
  const role = principal && isCredentialRole(principal.role) ? principal.role : 'agent';
  return { role, ...(principal?.name ? { name: principal.name } : {}) };
}

/**
 * Strip any caller-supplied identity fields from an args object so they
 * cannot leak into dispatch/write pipelines. Returns a new object, does
 * not mutate the input.
 */
function sanitizeArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!args) return {};
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { user_id, userId, ...rest } = args as Record<string, unknown>;
  return rest;
}

function getRateLimitUnits(
  costClass: { perItem?: { argument: string; multiplier: number } },
  args: Record<string, unknown>,
): number {
  const perItem = costClass.perItem;
  if (!perItem) return 1;

  const items = args[perItem.argument];
  if (!Array.isArray(items)) return 1;

  return items.length * perItem.multiplier;
}

export function createMcpServer(dispatch: CoreDispatch, principal: string, credential: McpCredential): Server {
  const role = typeof credential === 'string' ? credential : credential?.role;
  const name = typeof credential === 'string' ? undefined : credential?.name;
  // Tests and JavaScript callers are not type-checked, so a credential the
  // table does not hold is refused here rather than read as an empty grant.
  const granted = Object.hasOwn(GRANTED_SCOPES, String(role)) ? GRANTED_SCOPES[role] : undefined;
  if (!granted) throw new Error(`unknown MCP credential: ${String(role)}`);
  const isGranted = (toolName: string): boolean => {
    const policy = getToolPolicy(toolName);
    if (policy === undefined) return false;
    return role === 'agent' ? policy.agent === true : granted.has(policy.scope);
  };
  // F29: tool calls get the gated dispatch and nothing else; this is the only
  // line below that reads the raw one. The manifest check and the gate are two
  // statements of one policy, and a call has to pass both.
  const gated = gateDispatch(dispatch, { userId: principal, role, ...(name ? { name } : {}) });

  const server = new Server({ name: 'demiurge', version: '1.0.0' }, { capabilities: { tools: {} } });

  // List tools
  // Hide internal/dev tools from the product surface unless explicitly enabled.
  const exposeInternalTools = process.env.DEMIURGE_MCP_INTERNAL_TOOLS === 'true';

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    // B5: a caller is shown only the tools its credential is granted.
    tools: TOOL_DEFINITIONS.filter((t) => (exposeInternalTools || t.audience !== 'internal') && isGranted(t.name)).map(
      (t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }),
    ),
  }));

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name: requestedName, arguments: args } = request.params;
    // PR 399 (Opus check H2): a tool name is caller text. One that is not a short
    // string naming a tool in the manifest is refused with a fixed sentence that
    // does not echo it, and is recorded under a fixed tag, so a 900 KB name costs
    // the same to retain as a short one.
    const known =
      typeof requestedName === 'string' &&
      requestedName.length <= MCP_TOOL_NAME_MAX_CHARS &&
      getToolPolicy(requestedName) !== undefined;
    const name = known ? requestedName : UNKNOWN_TOOL_TAG;
    // Internal tools are not part of the product surface; treat as unknown when hidden.
    if (!exposeInternalTools && getToolDefinition(name)?.audience === 'internal') {
      return refusedCall('Unknown tool');
    }
    log.debug({ tool: name }, 'Tool call received');

    // Wedge 1.5 Phase 2: wrap every MCP tool call in a trace. withTrace
    // short-circuits to fn() when telemetry is disabled.
    //
    // Packet H T0.1: the trace carries the resolved principal. `traces.user_id`
    // was null on every production row, so joining a decision back to whose
    // write it was returned nothing, and an attribution error was possible at
    // all. The principal is the authenticated identity, never args (sanitizeArgs
    // strips user_id), so this cannot be spoofed by a hostile client.
    return withTrace({ entry: 'mcp', user_id: principal, tags: { tool: name } }, async () => {
      try {
        // Wedge 1.5 Phase 3: rate-limit MCP tools at dispatch chokepoint.
        // Inside withTrace (so the rate_limit_event captures trace_id) but
        // before the actual handler runs. Cost class comes only from the
        // declared tool policy manifest; names are never interpreted.
        const toolPolicy = getToolPolicy(name);
        if (!known || !toolPolicy) {
          throw new Error('Unknown tool');
        }
        // B5: the manifest is enforced here, before the limiter or dispatch
        // sees the call, so a refused caller spends no token and reaches
        // nothing. The scope comes from the credential, never from the tool.
        if (toolPolicy.requiresPrincipal && !principal) {
          throw new Error(`${name} requires a principal`);
        }
        if (!isGranted(name)) {
          throw new Error(
            role === 'agent'
              ? `${name} is not available to the agent role`
              : `${name} requires ${toolPolicy.scope} scope`,
          );
        }
        const sanitizedArgs = sanitizeArgs(args);
        // Opus check L4: the manifest's maxLength is enforced here, so the claim
        // a tool schema makes is the adapter's own and not only the engine's.
        // The refusal names the parameter and never the value.
        checkDeclaredLengths(name, sanitizedArgs);
        const rateLimitUnits = getRateLimitUnits(toolPolicy.costClass, sanitizedArgs);
        for (let unit = 0; unit < rateLimitUnits; unit += 1) {
          const decision = checkRateLimit(scopeKeyToRole(principal, role), toolPolicy.costClass.kind, {
            endpoint: `mcp:${name}`,
            telemetry_user_id: principal,
          });
          if (!decision.allowed) {
            throw new Error(`Rate limit exceeded for ${name}. Retry after ${decision.retry_after_seconds}s.`);
          }
        }

        const result = await routeToolCall(gated, name, sanitizedArgs);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error({ tool: name, err }, 'Tool error');
        recordError({
          error_type: err instanceof Error ? err.constructor.name : 'unknown',
          message,
          tags: { tool: name },
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
          isError: true,
        };
      }
    });
  });

  return server;
}

async function routeToolCall(dispatch: GatedDispatch, name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case 'memory_search': {
      const injectionOverride = parseInjectionOverride(args.injection);
      const result = await dispatch.search(
        requireString(args, 'query'),
        optionalNumber(args, 'limit'),
        optionalString(args, 'conversationId'),
        undefined,
        injectionOverride,
      );
      return {
        memories: result.payload.memories,
        contextText: result.contextText,
        conflicts: result.payload.conflicts,
        framing: result.payload.framing,
        steering: result.payload.steering,
        answerStyle: result.payload.answerStyle,
        metadata: result.payload.metadata,
      };
    }

    case 'memory_add':
      // Identity from the credential, not args (args.user_id was stripped).
      return dispatch.addMemory(args);

    case 'memory_set_preference':
      return dispatch.setPreference(requireString(args, 'dimension'), requireString(args, 'value'));

    case 'memory_confirm':
      await dispatch.confirmMemory(requireId(args, 'memoryId'), optionalString(args, 'reason'));
      return { success: true };

    case 'memory_reject':
      await dispatch.rejectMemory(requireId(args, 'memoryId'), optionalString(args, 'reason'));
      return { success: true };

    case 'memory_get':
      return dispatch.getMemory(requireId(args, 'memoryId'));

    case 'review_list':
      return dispatch.getPendingReviews(optionalNumber(args, 'limit'));

    case 'review_decide': {
      const action = requireString(args, 'action');
      const memoryId = requireId(args, 'memoryId');
      const reason = optionalString(args, 'reason');

      // F29: the two words the schema names, and nothing else. Anything that
      // was not "promote" used to be read as a reject.
      if (action === 'promote') {
        await dispatch.confirmMemory(memoryId, reason);
      } else if (action === 'reject') {
        await dispatch.rejectMemory(memoryId, reason);
      } else {
        throw new Error('action must be "promote" or "reject"');
      }
      return { success: true };
    }

    case 'proposal_list': {
      const proposals = await dispatch.listProposals(optionalNumber(args, 'limit'));
      return { proposals, count: proposals.length };
    }

    case 'proposal_decide': {
      const action = requireString(args, 'action');
      if (action !== 'accept' && action !== 'decline') {
        throw new Error('action must be "accept" or "decline"');
      }
      // The reviewer's name is not an argument: the gate takes it from the
      // credential.
      return dispatch.decideProposal(requireId(args, 'proposalId'), {
        claimHash: requireId(args, 'claimHash'),
        action,
        reason: optionalString(args, 'reason'),
        editedClaim: optionalString(args, 'editedClaim'),
      });
    }

    case 'memory_stats':
      return dispatch.getStats();

    case 'brain_export': {
      const iterable = await dispatch.exportBrain();
      const memories: MemoryRecord[] = [];
      for await (const record of iterable) {
        memories.push(record);
      }
      return { memories, count: memories.length };
    }

    // --- Novel tools ---

    case 'memory_freeze':
      await dispatch.freezeMemory(requireId(args, 'memoryId'));
      return { success: true };

    case 'memory_unfreeze':
      await dispatch.unfreezeMemory(requireId(args, 'memoryId'));
      return { success: true };

    case 'memory_pause': {
      const paused = args.paused;
      if (typeof paused === 'boolean') {
        await dispatch.setGlobalPause(paused);
        return { paused };
      }
      return { paused: await dispatch.getGlobalPause() };
    }

    case 'memory_history':
      return dispatch.getVersionHistory(requireId(args, 'memoryId'));

    case 'memory_correct':
      await dispatch.correctMemory(
        requireId(args, 'memoryId'),
        requireString(args, 'newClaim'),
        requireString(args, 'reason'),
      );
      return { success: true };

    case 'memory_tags': {
      const memId = requireId(args, 'memoryId');
      const tags = args.tags as string[] | undefined;
      if (tags && Array.isArray(tags)) {
        await dispatch.setMemoryTags(memId, tags);
        return { memoryId: memId, tags };
      }
      return { memoryId: memId, tags: await dispatch.getMemoryTags(memId) };
    }

    case 'memory_search_tag':
      return dispatch.searchByTag(requireString(args, 'tag'), optionalNumber(args, 'limit'));

    case 'memory_hubs':
      return dispatch.getHubs(optionalNumber(args, 'limit'));

    case 'memory_hub_members':
      return dispatch.getHubMembers(requireId(args, 'hubId'), optionalNumber(args, 'limit'));

    case 'memory_cold_storage':
      return dispatch.getColdStorage(optionalNumber(args, 'limit'));

    case 'memory_resurrect':
      return (await dispatch.resurrectMemory(requireId(args, 'memoryId'))).resurrected
        ? { success: true }
        : { success: true, resurrected: false };

    case 'memory_archive':
      await dispatch.archiveMemory(requireId(args, 'memoryId'), optionalString(args, 'reason'));
      return { success: true };

    case 'memory_unarchive':
      await dispatch.unarchiveMemory(requireId(args, 'memoryId'), optionalString(args, 'reason'));
      return { success: true };

    case 'memory_meta':
      return dispatch.getMetaMemoryStats();

    case 'self_play_run':
      return dispatch.runSelfPlay();

    case 'self_play_latest':
      return dispatch.getLatestSelfPlayRun();

    case 'hub_candidates':
      return dispatch.getHubCandidates();

    case 'hub_promote':
      return dispatch.promoteToHub(requireId(args, 'memoryId'), optionalString(args, 'hubType'));

    case 'interference_run':
      return dispatch.runInterferenceBatch();

    case 'memory_autopsy': {
      const q = args.query as string;
      const expected = args.expected as string;
      const predicted = args.predicted as string;
      const searchTerms = (args.searchTerms as string[]) || [];
      return dispatch.runAutopsy(q, expected, predicted, searchTerms);
    }

    // --- STONE tools ---

    case 'stone_search_turns':
      return dispatch.stoneSearchTurns(requireString(args, 'query'), optionalNumber(args, 'limit'));

    case 'stone_get_conversation':
      return dispatch.stoneGetConversation(requireString(args, 'conversationId'));

    case 'stone_list_conversations':
      return dispatch.stoneListConversations(optionalNumber(args, 'limit'));

    case 'stone_get_neighbors':
      return dispatch.stoneGetNeighbors(
        requireString(args, 'conversationId'),
        (args.sequenceNumber as number) ?? 0,
        optionalNumber(args, 'window'),
      );

    // --- Temporal tools ---

    case 'temporal_search':
      return dispatch.temporalSearch(requireString(args, 'query'), optionalNumber(args, 'limit'));

    case 'temporal_range':
      return dispatch.temporalRange(
        requireString(args, 'startDatetime'),
        requireString(args, 'endDatetime'),
        optionalNumber(args, 'limit'),
      );

    case 'temporal_by_subject':
      return dispatch.temporalBySubject(requireString(args, 'subject'), optionalNumber(args, 'limit'));

    case 'temporal_timeline':
      return dispatch.temporalTimeline(optionalNumber(args, 'limit'));

    case 'temporal_add_events':
      // S291: the principal was already required to CALL this tool
      // (tool-policy.ts) and was never passed to it. It decides whether the
      // event can be erased with the account, so it goes through now.
      return dispatch.temporalAddEvents(args.events as any[]);

    case 'temporal_event_count':
      return dispatch.temporalEventCount();

    case 'memory_get_config':
      return {
        server: { name: 'demiurge', version: '1.0.0' },
        injectionDefault: getDeploymentInjectionConfig(),
      };

    case 'memory_delete_user': {
      if ((args as Record<string, unknown> | undefined)?.confirm !== true) {
        throw new Error(
          'memory_delete_user requires confirm: true. This permanently deletes all memories for this user.',
        );
      }
      return dispatch.deleteUser();
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** Start MCP server on stdio transport. */
export async function startMcpServer(dispatch: CoreDispatch): Promise<Server> {
  // The stdio transport is the ops entry point and genuinely acts as the
  // system partition. Named rather than defaulted, per packet J, and it is the
  // operator, per B5: only the process that owns the engine's stdin reaches it.
  const server = createMcpServer(dispatch, MCP_SYSTEM_PRINCIPAL, 'operator');
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info('MCP server started on stdio');
  return server;
}

// --- Input helpers ---

function requireString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== 'string' || val.length === 0) {
    throw new Error(`Missing required string parameter: ${key}`);
  }
  return val;
}

/** An id-shaped argument (a UUID, a sha256 hex, a hub id) is at most this many characters. */
const MCP_ID_MAX_CHARS = 128;
/** The longest tool name the manifest holds, with room to spare. */
const MCP_TOOL_NAME_MAX_CHARS = 128;
/** The tag a call to an unknown or oversized tool name is recorded under. */
const UNKNOWN_TOOL_TAG = 'unknown';

/**
 * PR 399 (Opus check H2): an id is bounded before any lookup, and the refusal
 * names the parameter and never the value, so a megabyte id is neither looked
 * up nor echoed into an error, a log line or telemetry.
 */
function requireId(args: Record<string, unknown>, key: string): string {
  const val = requireString(args, key);
  if (val.length > MCP_ID_MAX_CHARS) {
    throw new Error(`${key}: a string of at most ${MCP_ID_MAX_CHARS} characters`);
  }
  return val;
}

/** Refuse a string argument longer than the maxLength its tool's input schema declares. */
function checkDeclaredLengths(tool: string, args: Record<string, unknown>): void {
  const properties = (
    getToolDefinition(tool)?.inputSchema as { properties?: Record<string, { maxLength?: unknown }> } | undefined
  )?.properties;
  if (!properties) return;
  for (const [key, spec] of Object.entries(properties)) {
    const limit = spec?.maxLength;
    const value = args[key];
    if (typeof limit === 'number' && typeof value === 'string' && value.length > limit) {
      throw new ValidationError(`${key}: a string of at most ${String(limit)} characters`, key);
    }
  }
}

function refusedCall(message: string): { content: { type: 'text'; text: string }[]; isError: true } {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true };
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'string') {
    throw new Error(`Parameter ${key} must be a string`);
  }
  return val;
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'number') {
    throw new Error(`Parameter ${key} must be a number`);
  }
  return val;
}

/**
 * Parse the optional per-request `injection` argument into a
 * PartialInjectionConfig. Only known boolean/enum fields are read; anything else
 * is ignored. Returns undefined when absent so dispatch falls back to the
 * deployment default. This is layer selection, not identity.
 */
function parseInjectionOverride(raw: unknown): PartialInjectionConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const out: PartialInjectionConfig = {};
  if (typeof o.framing === 'boolean') out.framing = o.framing;
  if (typeof o.answerStyle === 'boolean') out.answerStyle = o.answerStyle;
  if (o.format === 'structured' || o.format === 'context-string') out.format = o.format;
  if (o.steering && typeof o.steering === 'object') {
    const s = o.steering as Record<string, unknown>;
    const steering: { interactionPrefs?: boolean; continuity?: boolean } = {};
    if (typeof s.interactionPrefs === 'boolean') steering.interactionPrefs = s.interactionPrefs;
    if (typeof s.continuity === 'boolean') steering.continuity = s.continuity;
    out.steering = steering;
  }
  return out;
}
