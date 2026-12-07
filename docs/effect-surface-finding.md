# The Effect Surface Is Unreachable

A finding, not a change. Nothing in the engine is modified by this document.

An external lab asked a simple question of this engine: when an operation
completes, what did it change. The engine cannot answer. It records the answer
carefully, under a per-user hash chain, in an append-only table, and then has
no way to say it out loud.

Packet K set the rule this is measured against:

> Enumerate every place a memory's content comes to rest. Delete from each, or
> name the place you cannot reach and what would change it. An unreachable copy
> named is honest; an unreachable copy unnamed is the claim failing quietly.

The effect record is an unreachable copy. Until now it was unnamed.

## What a caller is told

Five REST routes and seven MCP tools answer a mutation with `{ success: true }`
and nothing else. No identifier, no count, no before and after.

| surface | sites |
|---|---|
| `src/rest/routes.ts` | lines 205, 221, 239, 258, 299 |
| `src/mcp/adapter.ts` | lines 171, 175, 193, 212, 216, 237, 263 |

Those cover confirm, reject, correct, delete, review decide, freeze, unfreeze
and resurrect. A caller cannot distinguish an operation that changed four
records from one that changed none, because both answer identically.

Two exceptions prove it is a choice rather than a limit. `memory_add` returns
`AddMemoryResult` (`src/schema/memory.ts:406`), which names the record, the
outcome, the reason, and the ids the write conflicted with or superseded.
`deleteUser` returns cascade counts. Those two are exactly the shape a lab can
reconcile, and they are two operations out of the set.

## The effect data is computed, then dropped

`repo.amend()` returns `AmendResult` (`src/repository/interface.ts:492`),
carrying `memoryId`, `fromVersion`, `toVersion` and `reason`. That is a
complete before and after for an amendment.

`src/core/dispatch.ts:1373` calls it and discards the return value.
`correctMemory` (`src/core/dispatch.ts:1359`) carries no return annotation at
all, so its type is inferred from a body that ends on that discarded call. The
delta exists, is correct, and reaches nobody.

Most other mutating methods on `CoreDispatch` are declared `Promise<void>`
for the same reason: there was never a shape to return.

`insertWithAudit` is the sharper case, because it does not merely omit a shape.
`src/repository/interface.ts:102` declares it returning
`{ memoryId, audit, replayed }`, and the comment above it at
`src/repository/interface.ts:71` says the audit entry is returned so the caller
can log it. `src/write/index.ts:475` awaits it and keeps none of the three. The
hash-chained `AuditEntry` is produced inside the transaction and dropped one
frame later, and `replayed` goes with it, so a caller retrying with an
`external_ref` cannot learn whether their retry was the write or the replay.

## The record exists and has no reader

`audit_log` is append-only, hash-chained per user, tenant-scoped, with an
intentional-deletion manifest in `audit_tombstones` so an erasure reads as an
erasure rather than as tamper. Thirty-nine `AuditAction` values
(`src/schema/audit.ts:3`) give a precise vocabulary for what the engine did.

`getAuditLog` is declared at `src/repository/interface.ts:226` and implemented
at `src/repository/sqlite/index-base.ts:1516`. A search across `src/` returns
those two lines and nothing else. **It has no callers.** There is no
`/api/v1/audit` route, no audit MCP tool, and no audit field on any response.
The chain is reachable only by `demiurge verify-chain`, which reports integrity
and never contents, and by reading the SQLite file directly.

Two further obstacles sit behind the missing route. `ToolDefinition`
(`src/mcp/tool-registry.ts:6`) has no `outputSchema` field at all, so no MCP
tool has a machine-readable response contract. And the audit `details` column
is sometimes structured JSON, sometimes free text, sometimes null, so even
with a route it would need per-action discrimination that nothing declares.

## How the lab proved it rather than asserting it

`boundary-forge` now drives this engine's public route and reconciles what it
observes against what the engine claims. It reuses the canonical
`effect-ledger-v1` shape, whose own rule settles the question: a ledger row
requires an `oracle`, because an effect with no oracle is unobservable by
construction.

A bare `{ success: true }` supplies no oracle. The lab therefore reads the
audit chain directly, over a read-only SQLite connection, in a window bounded
by a high water mark taken before the call. That works, and it is the point:
the only way to learn what this engine did is to go around its API and read its
database. A lab can do that. A client cannot.

The lab records the claim as `identified: false` rather than inventing an
identifier, so the gap appears in the report instead of being papered over.

## What would close it

Two changes, neither large, both at a single chokepoint. Every REST endpoint
and every MCP tool already calls through `CoreDispatch`
(`src/core/dispatch.ts:62`), so there is one place to change rather than many.

1. Widen the `Promise<void>` returns to carry the effect data the repository
   layer already produces. `AmendResult` is the model and it already exists.
   Start with correct, delete, confirm and reject.
2. Expose `getAuditLog` through a tenant-scoped read, and give
   `ToolDefinition` an `outputSchema` so a response has a contract.

The precedent is in this repository. `src/llm/spend-ledger.ts:22` describes an
append-only ledger designed from the start to be reconciled against an outside
authority, and says plainly that an unknown cost and a zero cost are different
facts. That is the same posture an effect ledger needs. It was built for
dollars and never applied to memory.

## Why this is the finding rather than a partial adapter

The packet that commissioned this work said a gap like this is worth more than
a partial adapter, and it is right. An adapter that quietly synthesised the
missing identifiers would have produced a clean report and hidden the thing
worth knowing.

MSP-3 and MSP-8 are public claims about erasure and about amendment with
history preserved. Both are measured against a record the engine keeps and
cannot show. The engine writes the truth down under a hash chain and has no
mouth. That is the finding, and it is now named.
