/**
 * F29: `review` holds the tools that decide what is waiting for a decision:
 * the quarantine queue and the proposal queue. The reviewer role holds it and
 * nothing else; a tenant (a human-held brain) holds it beside `client`.
 */
export type ToolPolicyScope = 'client' | 'review' | 'ops' | 'admin';

export interface ToolPolicyCostClass {
  kind: 'read' | 'write';
  perItem?: {
    argument: string;
    multiplier: number;
  };
}

export interface ToolPolicy {
  requiresPrincipal: boolean;
  scope: ToolPolicyScope;
  costClass: ToolPolicyCostClass;
  /**
   * F29: the agent role is not granted a scope. It is granted the tools that
   * carry this flag, and no others, so a new tool is invisible to an agent
   * credential until somebody writes `agent: true` on it.
   */
  agent?: boolean;
}

/**
 * Explicit MCP policy contract. Every registered tool has exactly one entry.
 * Per-item metadata is declarative here; weighted debit is implemented by the
 * dependent ADJ-F-026 row, not by this manifest.
 */
export const TOOL_POLICIES = {
  memory_search: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' }, agent: true },
  memory_set_preference: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' } },
  memory_add: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' }, agent: true },
  memory_confirm: { requiresPrincipal: true, scope: 'review', costClass: { kind: 'write' } },
  memory_reject: { requiresPrincipal: true, scope: 'review', costClass: { kind: 'write' } },
  memory_get: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  review_list: { requiresPrincipal: true, scope: 'review', costClass: { kind: 'read' } },
  review_decide: { requiresPrincipal: true, scope: 'review', costClass: { kind: 'write' } },
  proposal_list: { requiresPrincipal: true, scope: 'review', costClass: { kind: 'read' } },
  proposal_decide: { requiresPrincipal: true, scope: 'review', costClass: { kind: 'write' } },
  memory_stats: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  brain_export: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  memory_freeze: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' } },
  memory_unfreeze: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' } },
  memory_pause: { requiresPrincipal: true, scope: 'admin', costClass: { kind: 'write' } },
  memory_history: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  memory_correct: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' } },
  memory_tags: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' } },
  memory_search_tag: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  memory_hubs: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  memory_hub_members: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  memory_cold_storage: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  memory_resurrect: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' } },
  memory_archive: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' } },
  memory_unarchive: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' } },
  memory_meta: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  self_play_run: { requiresPrincipal: true, scope: 'ops', costClass: { kind: 'write' } },
  self_play_latest: { requiresPrincipal: true, scope: 'ops', costClass: { kind: 'read' } },
  hub_candidates: { requiresPrincipal: true, scope: 'ops', costClass: { kind: 'read' } },
  hub_promote: { requiresPrincipal: true, scope: 'ops', costClass: { kind: 'write' } },
  interference_run: { requiresPrincipal: true, scope: 'ops', costClass: { kind: 'write' } },
  memory_autopsy: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  stone_search_turns: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  stone_get_conversation: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  stone_list_conversations: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  stone_get_neighbors: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  temporal_search: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  temporal_range: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  temporal_by_subject: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  temporal_timeline: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  temporal_add_events: {
    requiresPrincipal: true,
    scope: 'client',
    costClass: { kind: 'write', perItem: { argument: 'events', multiplier: 1 } },
  },
  temporal_event_count: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'read' } },
  memory_get_config: { requiresPrincipal: false, scope: 'client', costClass: { kind: 'read' }, agent: true },
  memory_delete_user: { requiresPrincipal: true, scope: 'client', costClass: { kind: 'write' } },
} satisfies Record<string, ToolPolicy>;

export function getToolPolicy(name: string): ToolPolicy | undefined {
  return Object.hasOwn(TOOL_POLICIES, name) ? TOOL_POLICIES[name as keyof typeof TOOL_POLICIES] : undefined;
}
