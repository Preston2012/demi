# Principal gaps

Every call site that reads or writes tenant rows and has no principal to give.
One line each: the symbol, why it has none, and what would have to carry it.

Written for CC Packet I. The rule it exists to enforce is that a call site is
either fixed or listed here, and the two sets do not overlap. Nothing on this
page is defaulted, widened or silenced to make it go away.

Read it with one fact in view: the tenant scope debt list measures statements
that reach the `memories` table. `MEMORY_TABLE` in
`src/repository/sqlite/tenant-qualified.ts` matches that word and nothing else,
so `episodes`, `temporal_events`, the vault index, the STONE tables and
telemetry are outside the boundary entirely. Most of this page is outside it.
A debt count of zero would mean the memories table is scoped. It would not mean
the principal is carried.

## Deliberately unscoped, and correct

These cross tenants on purpose. They need an admin-scoped surface, not a
principal, and the work is to make the audience explicit rather than to thread a
value through.

- `getAllAuditEntries` (`src/repository/interface.ts`): the full ordered chain
  for cron verification. Spanning tenants is the point, because a hash chain
  with a tenant filter is not a chain. Nothing in the type system or at runtime
  restricts it to an admin caller, so any holder of `IMemoryRepository` can call
  it. Would need an admin-only repository view, not a userId.
- `src/boot.ts` `takeSnapshot` and `src/cron/verify-audit-chain.ts`
  `runVerifyAuditChain`: the two callers of the above. Neither has a principal
  anywhere in scope and neither should. `runVerifyAuditChain` is structurally
  typed to the two methods it needs, which is the closest thing in the tree to
  an admin surface and the pattern worth generalising.
- `getConstraints`, `insertConstraint`, `deactivateConstraint`: the
  `memory_constraints` table has no tenant column. Engine configuration rather
  than tenant data. Tenanting it is a schema decision, not a threading one.
- `insertSelfPlayRun`, `updateSelfPlayRun`, `insertSelfPlayResult`,
  `getSelfPlayResults`, `getLatestSelfPlayRun`: `self_play_runs` and
  `self_play_results` are untenanted evaluation tables.
- `setMetadata`, `getMetadata`: engine key-value. See `global_pause` below for
  the one key where that is not true.

## Threading gaps with a caller that could supply one

Ordinary work, larger than this packet.

- The hub block: `getHubById`, `getHubsByIds`, `createHub`, `linkToHub`,
  `unlinkFromHub`, `getHubLinks`, `getHubLinksForMany`,
  `incrementHubAccessCount`. `memory_hubs` and `hub_links` have no tenant
  column, so `linkToHub` can attach any memory id to any hub. `getHubs` and
  `getHubMembers` beside them require a principal, which is the asymmetry to
  resolve. Needs a column plus a migration before the signatures can change.
- `createVersion`: writes `memory_versions` with no ownership check, while
  `getVersionHistory` reads it through an `EXISTS` check against `memories`.
  The read is scoped and the write is not.
- `getAuditLog(memoryId)`: selects by `memory_id` with no `user_id`, and the
  `AuditEntry` it returns drops `userId` entirely, unlike `getAllAuditEntries`.
  Any caller holding a memory id reads its audit trail.
- `flagForSpotCheck`: `INSERT OR IGNORE INTO spot_checks` keyed on memory id.
- `getCausalChain`: walks `getById` without passing a principal, so it lands on
  the `'system'` default. A non-system caller gets an empty chain and a system
  caller walks freely. Its two prepared statements were deleted in this packet
  because they had no caller; the walk itself remains.
- `insertEpisodeFact`, `insertEpisodeVec`, `insertTriples`, `populateFacets`:
  writes whose ownership is the foreign key to a row that does carry one. The
  reads beside them are scoped now. The writes are reachable only from paths
  that already hold the principal, so this is threading rather than schema.
- The seven R11 stubs (`updateStatePack`, `buildStatePackInjection`,
  `buildSummaryInjection`, `retrieveBridgeFacts`, `populateBridgeFact`,
  `backfillBridgeFacts`, `runPostSeedHooks`): dead, returning empty. Listed
  because reimplementing one reintroduces an unscoped surface silently.

## The optional principal, which was the B2 finding, and is closed

Twenty-nine methods on `IMemoryRepository` declared `userId?: string`, and the
SQLite implementation resolved an omitted one to `'system'` through a parameter
default. Omitting the argument was a type-clean cross-partition read or write.

They are required now, and the twenty-seven implementation defaults are gone.

### What it actually cost

This page used to say making them required "changes most of `src/`", and that
sentence is why nobody costed the row. It was wrong. Measured at S291 and again
on the branch that closed it:

- A clean tree typechecks at 0 errors.
- Making the twenty-nine required, and nothing else, reports **15**.
- Two of those are `TS1016`, a required parameter following an optional one:
  `getInhibitoryMemories(subject?, userId?)` and
  `buildEpisodesForSubjects(subjects, apiKey?, userId?)`. Both took
  `string | undefined` in the leading position rather than a reorder, which is
  the shape the triple readers already use to keep a required principal last.
- The other **13** were real call sites in 7 files.
- Removing the implementation defaults exposed **3 more** the interface change
  alone could not see, because they call the concrete class rather than the
  seam: `getCausalChain` inside the repository, the `telemetry doctor` count,
  and one benchmark runner. The true number is 16, not 13.

Of the 16, three were deleted rather than fixed, because they were dead surface.
The rest carry a real principal or name `SYSTEM_SCOPE`.

`exactOptionalPropertyTypes` is still off in `tsconfig.json`, and turning it on
would not have fixed this, because the parameter was declared optional: the type
system had been told this was fine.

### The three incidents that earned the row

Kept because they are the evidence, not the history:

- `src/repository/interface.ts`, the `getActiveInhibitions` doc comment: one
  tenant's inhibitory memory could suppress another tenant's candidates,
  invisibly.
- `src/retrieval/entity-split.ts` and `src/retrieval/entity-expansion.ts`, each
  recording the same defect being fixed by adding the parameter that was missing.

### Three of them were not defaults at all

`getBySubject`, `getRecentCorrections` and `getRecentEpisode` did not resolve a
falsy principal to the system partition. They branched to a SECOND query with no
`user_id` predicate at all, returning every tenant's matching rows in one result
set. The steering layer called all three on every retrieval through
`fetchInteractionPrefs` and `fetchContinuity`, which declared their own principal
optional while their only production caller held a required one.

Two tests asserted this as the contract: one expected a principal-less
`getRecentCorrections` to return two tenants' current values, and one expected a
principal-less `getRecentEpisode` to return "most recent overall". An episode is
an LLM-written account of a tenant's conversation and it feeds the steering
layer's current focus, so "most recent overall" was one tenant's session summary
reaching another tenant's prompt. The branches are deleted and the tests now
assert that a tenant who stored nothing sees nothing.

### The sweeps that never crossed tenants

`exportPage` filters `WHERE user_id = @userId` and `getById` filters
`AND user_id = @userId`, so the omitted principal did not open these paths up, it
pinned them to the system partition. Four batch call sites read as though they
swept the whole store and never did:

- `src/learn/self-play.ts` generated its queries from system rows only.
- `src/learn/hub-computation.ts` has never seen a tenant's memory as a hub
  candidate, and `promoteToHub` cannot promote one. The hub READ surface in
  `src/mcp/adapter.ts` is already principal-scoped, so the two halves disagree.
  Open.
- `src/learn/interference-batch.ts` carried a comment stating the sweep "crosses
  tenants on purpose" and that `exportAll` "stays unscoped". Both were false. Its
  per-row owner handling was written for rows that never arrive, and its
  `skippedNoOwner` guard is unreachable because `rowToRecord` coerces a missing
  `user_id` to `'system'` on hydration. The comment is corrected; the guard is
  kept, because the coercion is the thing that should go.
- `src/benchmark/facet-backfill.ts` was deleted, see below.

Making any of these genuinely cross-tenant changes what gets swept for every
tenant in the store, so they name `SYSTEM_SCOPE` and stay as they were. Open.

### Dead surface, deleted

An optional principal on a method nobody calls is dead surface carrying a live
defect. Four of them:

- `getPromotionCandidates`: no production call site, only the interface, the
  implementation, the prepared statement and two test mocks.
- `expandEpisodeContext` (`src/retrieval/episode-context.ts`): no callers,
  unwired when `EPISODE_CONTEXT_ENABLED` was killed at S24. It read
  `getBySubject` with no tenant and spliced the result into a candidate set, so
  rewiring it would have spliced another tenant's rows into a caller's answer.
- `DecayTracker.recordAccess`, the singular one: no callers.
- `backfillFacets` (`src/benchmark/facet-backfill.ts`): no callers.

### Still open after this

- `getCausalChain` takes no principal at all, so its walk can only name the
  system scope and a tenant's causal chain is unreachable through it. It has no
  production caller either. It needs a principal on the signature.
- `recordToRow` in `src/repository/sqlite/index-base.ts` coerces a record's
  missing `userId` to `'system'` on the INSERT path. `insert` takes no principal
  parameter, so it is not one of the twenty-nine, and removing the coercion would
  reject writes that succeed today. It is the last silent `'system'` on the write
  path.
- `rowToRecord` in `src/repository/sqlite/row-mapping.ts` does the same on
  hydration. That one is legitimate for columns predating the migration, and it
  is what makes the interference sweep's owner guard unreachable.

### The access counts that were never written

`dispatch.search` called `decayTracker.recordAccessBatch(ids)` without the
`userId` that was required and in scope on the same method, so every retrieval's
access-count update landed on the system partition and the real owners'
`accessCount` and `lastAccessed` never advanced. Freshness scoring and the
interference sweep's staleness test both read those columns. Fixed, and it is the
one deliberate behaviour change in the packet that closed this row.

## Identity, where the gap is policy rather than code

- `enforceClientTokenScope` (`src/rest/server.ts`): CLOSED for the shared key
  by A2. A shared-key caller acts as `system` on `/api/v1/*` and nothing else:
  a `user_id` naming any other user is refused with 403, as for a client token.
  The check is still limited to paths under `/api/v1/`; the MCP transports take
  the principal from the credential and strip `user_id` from tool arguments.
- `src/mcp/tool-policy.ts`, the `ops` scope: CLOSED at S323 for client tokens.
  B5 enforces the manifest at the bind site, and Preston ruled on 2026-10-03
  that `ops` is the operator's alone, so a client token is granted `client`
  only and is refused `hub_candidates`, `hub_promote`, `self_play_run`,
  `self_play_latest` and `interference_run` even when a deployment turns
  internal tools on. The four STONE tools and `memory_autopsy`, tenant-scoped
  reads that pass the principal, carry `client` scope so tenants keep them
  (`tests/integration/s323-ops-operator-only.test.ts`). What stays open is the
  operator side: the shared key is an operator credential, `admin` included,
  until A2 settles what it is for (see `enforceClientTokenScope` above).
- `src/mcp/sse-routes.ts`: the principal is bound once when the stream opens
  and stored with the session. Later posts carrying that session id are
  dispatched against the stored server with no check that the caller's
  credential matches the one that opened it.
- `src/rest/admin-routes.ts` `/metrics`: the auth hook accepts any valid
  credential without branching on `viaClientToken`, so an ordinary tenant token
  reads deployment-wide counts, refusals, throttles and total spend from
  `src/telemetry/query.ts`. The rate limiter skips the path as well, and the
  path is absent from `PUBLIC_HEALTH_PATHS` while being exempted from auth when
  `PROMETHEUS_REQUIRE_AUTH` is off.

## The dispatcher, where the principal exists and is dropped

`routeToolCall` receives a principal and does not pass it for these. Each needs
the dispatch method to take one first, so the gap is in `CoreDispatch` rather
than at the call.

- `self_play_run`, `self_play_latest`: untenanted tables, see above.
- `hub_candidates`, `hub_promote`: the hub block, see above.
- `interference_run`: now carries each row's owner internally, but the tool
  still starts a sweep across every tenant. Its scope check, `ops`, is the
  operator's alone since S323 (see the `ops` entry above), so the sweep is no
  longer a tenant's to start; the dropped principal remains for the operator.
- The six `temporal_*` tools: `src/temporal/index.ts` has no `user_id` anywhere
  and `CoreDispatch` declares all six with no principal. These are product
  surface, not internal. Schema change plus threading, and the largest single
  item on this page.

### Closed by B5 (S323): the manifest is enforced where the tools bind

`src/mcp/tool-policy.ts` declared `scope` and `requiresPrincipal` for every
tool, and nothing read either field. So `memory_pause`, declared `admin`, was
on every client token's tool list. It writes one engine-wide `global_pause` key
that every other tenant read back.

`createMcpServer` now takes the caller's credential beside the principal:
`operator` for stdio and the shared key, `client-token` for a tenant. Before the
limiter or dispatch sees a call, it refuses a tool whose scope that credential
is not granted, and a tool that requires a principal when the caller has none.
The tool list shows only granted tools. The HTTP routes derive the credential
from the principal the REST server resolved, and they stopped naming `'system'`
for a request that resolved none. The adapter's header comment, which still
said MCP ran as `'system'` on the dispatch defaults, now describes what
happens.

`memory_pause` is the operator's alone. Its key is still engine-wide. When the
flag was written, nothing in `src/` read it. It is now read on every write
operation (PR 399 fix round): while it is set, memory writes, proposals, review
decisions, corrections, deletes and the other row-state writes refuse with
`GLOBAL_PAUSE_ACTIVE`, reads stay available, and the operator clears it with
the same tool. A tenant dimension on metadata, which this page used to
prescribe, is not the remedy: the flag belongs to the operator, by scope.

### Closed by packet J

The `'system'` default on `CoreDispatch` is gone. Nineteen methods declared
`userId: string = 'system'` and twenty declared `userId?: string` on the
interface, so a caller selected the system partition by saying nothing. All are
required now, `createMcpServer` takes its principal instead of defaulting it,
and the four legacy no-principal STONE overloads are deleted because each sat
beside a runtime guard that always threw for exactly the call the type
advertised. Where a parameter ahead of the principal was optional it is now
`T | undefined`, so the slot is passed rather than skipped.
`tests/unit/f2-f8-no-default-principal.test.ts` refuses a reintroduction.

Benchmarks and scripts now name the tenant they act for, through
`BENCH_PRINCIPAL` (`src/benchmark/principal.ts`) and `SCRIPT_PRINCIPAL`
(`scripts/principal.ts`). Both are `'system'`, which is what they were doing
already. The difference is that it is now a declaration in one place rather
than an omission in roughly a hundred.

### Still open after packet J, and why

- `addMemory(input: unknown)` (`src/core/dispatch.ts`): the principal is read
  out of the payload, `input.user_id ?? 'system'`, because the method takes no
  principal parameter at all. This is B2 itself, the cooperative channel, not a
  defaulted argument. Closing it changes the method's shape and every REST and
  MCP caller that hands it a whole body, so it is larger than this packet.
  Would need `addMemory(input, userId)` with the body field refused rather than
  read.
- `ingest(opts)` (`src/core/dispatch.ts`, at the STONE write and at the
  episode build): same shape as `addMemory` and the same fix. `opts.user_id ??
  'system'` twice.
- `src/mcp/adapter.ts` `MCP_SYSTEM_PRINCIPAL`: still `'system'`, still the
  value the stdio transport passes. It is no longer a default, so a caller
  states it, but the stdio entry point has no credential to resolve a principal
  from. Would need the ops surface to carry an identity, which is a deployment
  decision rather than a threading one.
- `src/learn/review-queue.ts` `getPending(limit = 50, userId = 'system')`: one
  layer below dispatch, and unreachable with an absent principal now that
  `getPendingReviews` requires one. Listed rather than changed because it is a
  different interface with its own callers, and because a defaulted principal
  that nothing can reach today is still a defaulted principal tomorrow.

### Closed by AF-C09b (S323): the lexical path

`searchLexical` (`src/retrieval/lexical.ts`) declared `userId: string =
'system'`. Three callers above it also let a caller reach that default by
saying nothing. `retrieve()` resolved `deps?.userId ?? 'system'`.
`expandEntityQuery` defaulted its own parameter, so the S91 fix that added it
still meant the system partition on omission. The plan shim's
`PlanShimDeps.userId` was optional, with two `?? 'system'` fallbacks.

Every production caller already passed a principal, so this was latent, not
live. All four now require one. `searchLexical`, `retrieve()` and the plan
shim refuse a call that arrives without one, and they do it before any search
runs. `tests/unit/f2-f8-no-default-principal.test.ts` refuses a
reintroduction anywhere on the path, from the repository call up to
`dispatch.search` and `runAutopsy`, which already required one.

Two callers relied on the default, and they now name their partition:
self-play passes `SYSTEM_SCOPE`, and the ECE-Brier calibration runner passes
`BENCH_PRINCIPAL`.

### Still open after AF-C09b, and why

These have the same shape outside the lexical path. They are listed rather
than fixed, so the row did not widen.

- `searchVector` (`src/retrieval/vector.ts`): `userId: string = 'system'`.
  Every caller passes a principal: `retrieve()`, `entitySplitRetrieval` and
  `runAutopsy`. `retrieve()` now refuses before either leg runs, so nothing
  reaches the default today.
- `entitySplitRetrieval` (`src/retrieval/entity-split.ts`): `userId: string =
  'system'`, kept "so the signature stays back-compatible". Its one caller
  passes the principal.
- `classifyTrust` (`src/write/trust-branch.ts`): `userId: string = 'system'`,
  which reaches `repo.searchFTS` directly on the flag-off conflict scan. Its one
  caller passes `parsed.user_id ?? 'system'`, which is the `addMemory`
  cooperative channel listed above.
- `answerQuery` (`src/answer/answer.ts`): `AnswerOpts.userId` is optional, and
  its `SearchCapableDispatch` declares `search(..., userId?: string)`. So the
  answer path can call `dispatch.search` with no principal, even though
  `CoreDispatch.search` requires one. Only benches reach it, because no MCP or
  REST route calls `dispatch.answer`. A call with no principal is now refused at
  the plan shim instead of answered from the system partition, but the type
  still advertises the omission.

## Module state and async paths

- `src/security/vault/default-local.ts`: `encrypt` takes a `VaultContext`
  carrying `userId` and discards it, and the stored record has no owner field
  despite the file header describing one. `decrypt` checks only that the caller
  is not a cloud LLM and never compares `caller.userId` to anything, because
  there is nothing to compare it to. `exists` takes no caller at all. Any tenant
  holding a ref decrypts it. Needs an owner on the record plus a migration of
  existing refs, so it cannot be a signature change alone.
- `src/security/read-defense/l3-verdict-cache.ts`: keyed on a content hash and
  a prompt fingerprint, with no tenant. `applyL3Defense` takes no principal and
  is called fire-and-forget from `dispatch`, so the scan, its telemetry and its
  cache write all carry none.
- `src/materializer/index.ts`: CLOSED by A9. An adjudicator throw now rejects
  with policy `fallback` and is not cached, where it used to fall open to
  `accept`. The cache key was also untenanted and was fixed in packet I.
- `src/write/subject-cardinality.ts` `censusPromoted`: a set derived from a
  store-wide census that then governs per-write decisions for every tenant. The
  author states the reason at the declaration: it is read from the write hot
  path, the retrieval side and the steering layer, none of which holds a
  repository handle.
- `src/retrieval/thompson.ts` `betaParams`: bandit state keyed on memory id
  only, learned across tenants.
- `src/llm/spend-ledger.ts`: one global spend map with no tenant dimension.

`src/security/rate-limit.ts` is the counter-example and the model: its buckets
are keyed through `limiterKeyFor`, which distinguishes a client token from the
shared key and includes the user id in both.
