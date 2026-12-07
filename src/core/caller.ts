/**
 * F29 trust model: who a caller is, and what that lets it reach.
 *
 * Until F29 the engine knew two kinds of credential, the operator's and "a
 * client token", and a client token could read a brain, write to it with any
 * trust inputs it liked, read that brain's quarantine and approve rows out of
 * it. That is fine when a human holds the token. Every model-driven agent is getting
 * its own brain, each takes in outside content, and an agent is steerable: text
 * it reads can lead it to make any call its credential allows. So the reader
 * and the reviewer have to be different credentials (Preston, 2026-11-15: a
 * brain's quarantine is reviewed by a human or model reviewer,
 * never by the agent whose brain it is).
 *
 * ROLES. A role comes from the credential and from nothing else.
 *   operator  the deployment: the shared key, the admin token, stdio.
 *   tenant    a brain whose credential a HUMAN holds. It keeps everything a
 *             client token had before F29, review included. Giving this role
 *             to a credential a model holds removes every protection here.
 *   agent     a brain whose credential a MODEL holds. It can search, and it can
 *             propose. Nothing else.
 *   reviewer  decides what is waiting for a decision on one brain: quarantined
 *             rows and proposals. It is also held by a model, which reads the
 *             text it reviews, so it cannot touch a row that is already
 *             approved: no correct, no delete, no reject of an approved row.
 *
 * THE GATE. A transport never holds the raw dispatch. It holds gateDispatch's
 * answer, an object with the same shape in which every method is either the
 * raw one, a restricted one, or a refusal. ACCESS classifies every CoreDispatch
 * method. It is typed Record<keyof CoreDispatch, Access>, so a new dispatch
 * method does not compile until somebody classifies it, and a key the table
 * does not hold is refused at run time for every role. The MCP manifest
 * (tool-policy.ts) is a second, independent statement of the same thing for
 * tools; a test holds the two in step.
 */
import type { CoreDispatch } from './dispatch.js';
import { DemiurgeError } from '../errors.js';

export const CREDENTIAL_ROLES = ['operator', 'tenant', 'agent', 'reviewer'] as const;
export type CredentialRole = (typeof CREDENTIAL_ROLES)[number];

/** The roles a client token entry may name. The operator is never a client token. */
export const CLIENT_TOKEN_ROLES = ['tenant', 'agent', 'reviewer'] as const;
export type ClientTokenRole = (typeof CLIENT_TOKEN_ROLES)[number];

export function isCredentialRole(value: unknown): value is CredentialRole {
  return typeof value === 'string' && (CREDENTIAL_ROLES as readonly string[]).includes(value);
}

export function isClientTokenRole(value: unknown): value is ClientTokenRole {
  return typeof value === 'string' && (CLIENT_TOKEN_ROLES as readonly string[]).includes(value);
}

export interface Caller {
  userId: string;
  role: CredentialRole;
  /** Which holder of the role this is (a reviewer's name). Optional. */
  name?: string;
}

/** `reviewer:alice`, or the bare role when the credential has no name. */
export function actorLabel(caller: { role: CredentialRole; name?: string }): string {
  return caller.name ? `${caller.role}:${caller.name}` : caller.role;
}

/**
 * Who may call a dispatch method.
 *   agent     agent, tenant, operator
 *   client    tenant, operator
 *   review    reviewer, tenant, operator
 *   operator  operator only
 */
export type Access = 'agent' | 'client' | 'review' | 'operator';

const ACCESS_ROLES: Record<Access, ReadonlySet<CredentialRole>> = {
  agent: new Set<CredentialRole>(['agent', 'tenant', 'operator']),
  client: new Set<CredentialRole>(['tenant', 'operator']),
  review: new Set<CredentialRole>(['reviewer', 'tenant', 'operator']),
  operator: new Set<CredentialRole>(['operator']),
};

export function roleMay(role: CredentialRole, access: Access): boolean {
  return Object.hasOwn(ACCESS_ROLES, access) && ACCESS_ROLES[access].has(role);
}

/**
 * Every CoreDispatch method, classified. Read this as the whole trust model.
 *
 * `agent` holds two methods, and the gate changes both for an agent: search
 * loses its conversation id, its clock override and its STONE store, and
 * addMemory becomes proposeMemory.
 *
 * correctMemory, deleteMemory and deleteUser are `client`, not `review`: they
 * change or remove approved facts, and the reviewer role is held by a model.
 */
export const ACCESS: Record<keyof CoreDispatch, Access> = {
  search: 'agent',
  addMemory: 'agent',

  getPendingReviews: 'review',
  confirmMemory: 'review',
  rejectMemory: 'review',
  listProposals: 'review',
  decideProposal: 'review',

  setPreference: 'client',
  getMemory: 'client',
  correctMemory: 'client',
  deleteMemory: 'client',
  deleteUser: 'client',
  getStats: 'client',
  exportBrain: 'client',
  freezeMemory: 'client',
  unfreezeMemory: 'client',
  getVersionHistory: 'client',
  getMemoryTags: 'client',
  setMemoryTags: 'client',
  searchByTag: 'client',
  getHubs: 'client',
  getHubMembers: 'client',
  getColdStorage: 'client',
  resurrectMemory: 'client',
  archiveMemory: 'client',
  unarchiveMemory: 'client',
  getMetaMemoryStats: 'client',
  runAutopsy: 'client',
  stoneSearchTurns: 'client',
  stoneGetConversation: 'client',
  stoneListConversations: 'client',
  stoneGetNeighbors: 'client',
  temporalSearch: 'client',
  temporalRange: 'client',
  temporalBySubject: 'client',
  temporalTimeline: 'client',
  temporalAddEvents: 'client',
  temporalEventCount: 'client',

  // No transport offers these to anyone but the operator. proposeMemory is
  // here on purpose: a transport reaches it only through the gate's addMemory,
  // which supplies the writer from the credential.
  proposeMemory: 'operator',
  answer: 'operator',
  ingest: 'operator',
  shutdown: 'operator',
  getGlobalPause: 'operator',
  setGlobalPause: 'operator',
  runSelfPlay: 'operator',
  getLatestSelfPlayRun: 'operator',
  runInterferenceBatch: 'operator',
  getHubCandidates: 'operator',
  promoteToHub: 'operator',
};

/** A refusal by the gate. Its own type so a transport can answer 403. */
export class CallerForbiddenError extends DemiurgeError {
  constructor(method: string, role: string) {
    super(`${method} is not available to the ${role} role`, 'CALLER_FORBIDDEN', 403);
  }
}

/**
 * Where each dispatch method takes the tenant it acts for.
 *
 *   number   the index of the positional `userId` argument.
 *   'input'  the tenant rides inside the input object as `user_id`.
 *   null     the method names no tenant (operator-only, or process-wide).
 *
 * C-01: the tenant is the credential's and nothing else's. The gate fills the
 * slot from the authenticated principal for every method, and GatedDispatch
 * below drops the slot from the signature a transport sees, so no route or tool
 * can pass a tenant at all. The table is typed Record<keyof CoreDispatch, ...>:
 * a new dispatch method does not compile until somebody says where its tenant
 * goes.
 */
export const USER_SLOT = {
  search: 3,
  addMemory: 'input',

  getPendingReviews: 1,
  confirmMemory: 2,
  rejectMemory: 2,
  listProposals: 1,
  decideProposal: 2,

  setPreference: 2,
  getMemory: 1,
  correctMemory: 3,
  deleteMemory: 2,
  deleteUser: 0,
  getStats: 0,
  exportBrain: 0,
  freezeMemory: 1,
  unfreezeMemory: 1,
  getVersionHistory: 1,
  getMemoryTags: 1,
  setMemoryTags: 2,
  searchByTag: 2,
  getHubs: 1,
  getHubMembers: 2,
  getColdStorage: 1,
  resurrectMemory: 1,
  archiveMemory: 2,
  unarchiveMemory: 2,
  getMetaMemoryStats: 0,
  runAutopsy: 4,
  stoneSearchTurns: 2,
  stoneGetConversation: 1,
  stoneListConversations: 1,
  stoneGetNeighbors: 3,
  temporalSearch: 2,
  temporalRange: 3,
  temporalBySubject: 2,
  temporalTimeline: 1,
  temporalAddEvents: 1,
  temporalEventCount: 0,

  proposeMemory: 1,
  answer: null,
  ingest: null,
  shutdown: null,
  getGlobalPause: null,
  setGlobalPause: null,
  runSelfPlay: null,
  getLatestSelfPlayRun: null,
  runInterferenceBatch: null,
  getHubCandidates: null,
  promoteToHub: null,
} as const satisfies Record<keyof CoreDispatch, number | 'input' | null>;

type DropAt<T extends readonly unknown[], I extends number, Acc extends unknown[] = []> = T extends readonly [
  infer H,
  ...infer R,
]
  ? Acc['length'] extends I
    ? [...Acc, ...R]
    : DropAt<R, I, [...Acc, H]>
  : Acc;

type WithoutTenant<K extends keyof CoreDispatch> = CoreDispatch[K] extends (...args: infer A) => infer R
  ? (typeof USER_SLOT)[K] extends number
    ? (...args: DropAt<A, (typeof USER_SLOT)[K]>) => R
    : CoreDispatch[K]
  : never;

/**
 * What a transport holds: CoreDispatch with the tenant argument removed. The
 * three review methods also lose the reviewer's name and the review options,
 * which the gate takes from the credential.
 */
export type GatedDispatch = {
  [K in Exclude<keyof CoreDispatch, 'confirmMemory' | 'rejectMemory' | 'decideProposal'>]: WithoutTenant<K>;
} & {
  confirmMemory(id: string, reason: string | undefined): Promise<void>;
  rejectMemory(id: string, reason: string | undefined): Promise<void>;
  decideProposal(
    id: string,
    decision: Parameters<CoreDispatch['decideProposal']>[1],
  ): ReturnType<CoreDispatch['decideProposal']>;
};

/** The input with its tenant set to the credential's, whatever it carried. */
function stampTenant(input: unknown, userId: string): unknown {
  const base = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  return { ...base, user_id: userId };
}

/**
 * Wrap one raw method so the tenant slot is filled from the credential. The
 * transport's arguments fill the positions around the slot; nothing a
 * transport passes can land in the slot.
 */
function bindTenant(
  key: keyof CoreDispatch,
  fn: (...args: unknown[]) => unknown,
  raw: CoreDispatch,
  userId: string,
): (...args: unknown[]) => unknown {
  const slot = USER_SLOT[key] as number | 'input' | null;
  const bound = fn.bind(raw);
  if (slot === 'input') {
    return (input: unknown, ...rest: unknown[]) => bound(stampTenant(input, userId), ...rest);
  }
  if (typeof slot === 'number') {
    return (...args: unknown[]) => {
      const filled = args.slice(0, slot);
      while (filled.length < slot) filled.push(undefined);
      return bound(...filled, userId, ...args.slice(slot));
    };
  }
  return bound;
}

/**
 * The dispatch a transport is allowed to hold for one caller.
 *
 * Built as a plain object from the dispatch's own keys: a key ACCESS does not
 * classify, or a role it does not admit, gets a function that throws. There is
 * no fall-through to the raw object.
 *
 * C-01: the tenant is never an argument. Every method that names one is
 * wrapped so the credential's userId goes into its slot (USER_SLOT), whatever
 * the transport carried.
 */
export function gateDispatch(raw: CoreDispatch, caller: Caller): GatedDispatch {
  if (!isCredentialRole(caller.role)) {
    throw new Error(`unknown credential role: ${String(caller.role)}`);
  }
  const role = caller.role;
  const label = actorLabel(caller);
  const refuse = (method: string) => (): never => {
    throw new CallerForbiddenError(method, role);
  };

  const gated: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    const access = Object.hasOwn(ACCESS, key) ? ACCESS[key as keyof CoreDispatch] : undefined;
    const fn = (raw as unknown as Record<string, unknown>)[key];
    if (access === undefined || typeof fn !== 'function' || !roleMay(role, access)) {
      gated[key] = refuse(key);
    } else {
      gated[key] = bindTenant(key as keyof CoreDispatch, fn as (...args: unknown[]) => unknown, raw, caller.userId);
    }
  }

  // --- The methods whose behaviour depends on who is calling. ---

  if (roleMay(role, 'review')) {
    // The reviewer's name comes from the credential. The reviewer role decides
    // pending rows only.
    const review = { by: label, pendingOnly: role === 'reviewer' };
    gated.confirmMemory = (id: string, reason: string | undefined) =>
      raw.confirmMemory(id, reason, caller.userId, review);
    gated.rejectMemory = (id: string, reason: string | undefined) =>
      raw.rejectMemory(id, reason, caller.userId, review);
    gated.decideProposal = (id: string, decision: Parameters<CoreDispatch['decideProposal']>[1]) =>
      raw.decideProposal(id, decision, caller.userId, label, review);
  }

  if (role === 'agent') {
    // An agent's write is a proposal. The write pipeline never sees it, so no
    // argument of an agent's memory_add is a trust input: source, confidence,
    // isInhibitory and the rest are not read.
    gated.addMemory = (input: unknown) => raw.proposeMemory(input, caller.userId, label);
    // An agent's search names no conversation (the compression router injects
    // a STONE conversation whole), sets no clock (an as-of time changes which
    // facts read as current), and gets no STONE store (re-extraction reads
    // raw text that no trust predicate covers).
    gated.search = (
      query: string,
      limit: number | undefined,
      _conversationId: string | undefined,
      _nowIso?: string,
      injectionOverride?: Parameters<CoreDispatch['search']>[5],
    ) => raw.search(query, limit, undefined, caller.userId, undefined, injectionOverride, { stone: false });
  } else if (roleMay(role, 'agent')) {
    // Tenant and operator: the ordinary write. Options are not a transport's
    // to pass, so the gate drops whatever came second.
    gated.addMemory = (input: unknown) => raw.addMemory(stampTenant(input, caller.userId));
  }

  return gated as unknown as GatedDispatch;
}
