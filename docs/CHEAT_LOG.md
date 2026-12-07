# CHEAT_LOG: Demiurge Benchmark Honesty Doctrine

**Locked S64 (2026-05-08).** This document is the source of truth for what
counts as bench cheating in this repo. Every benchmark runner in `scripts/`
and `src/benchmark/` is governed by this doctrine. Every change to a runner
must be checked against this doc.

## The Rule

**The score Demiurge reports on a public benchmark must reflect what the
engine actually does in production.** If the bench harness preprocesses
the input, computes derived fields, or applies a transformation that a real
user cannot get from `dispatch.addMemory` / `dispatch.search`, that's a
cheat - the score is overstated against engine capability.

Three classes of bench input:

1. **Raw conversation text** (LOCOMO, BEAM, LME-verbatim, DialSim) - must
   flow through the engine's own write pipeline (extraction, dedup, trust
   branching). Today these benches use `dispatch.addMemory` directly with
   pre-shaped or naively-chunked claims. **Phase 1B will replace this with
   true `dispatch.ingest()` end-to-end.** Currently overstated.

2. **Pre-shaped fact lists from the source dataset** (MAB FactConsolidation,
   CloneMem persona contexts) - the bench dataset's contract is "given these
   facts, answer questions." Storing them via `dispatch.addMemory` is fine
   IF AND ONLY IF the runner does not compute additional fields the user
   never provided (subject heuristics, validFrom guesses, etc.).

3. **Adversarial / structured fixtures** (FRAME-*, VAULT, stale-memory,
   attribution, paraphrase, ECE-Brier, recall) - these test specific engine
   behaviors on controlled fixture inputs. The fixture format IS the bench
   contract. Honest by construction as long as no per-fact tuning happens.

## What's been removed (S64 Phase 1)

### `extracted-facts-dual-all.json` (LOCOMO): DELETED
**Cheat class:** preprocessed input data
**What it did:** offline LLM rewrote LOCOMO claims to absolutize relative
time refs. "Caroline went yesterday" → "Caroline attended on 7 May, 2023".
**Score impact when used:** May 6 17:36 UTC cat2=75pct vs honest cat2=25pct
on the same engine commit. The 50pp gap was the cheat magnitude.
**Brain:** #2071. **Replaced by:** nothing - `extracted-facts.json` is the
honest input. Phase 1B will replace even that with raw `locomo10.json`
through `dispatch.ingest()`.

### `extracted-facts-v2-all.json` / `extracted-facts-v2-conv0.json`: DELETED
**Cheat class:** same as dual-all. Earlier offline-extraction pass with
absolute-date claims baked in.

### `scripts/extract-dual-phrasing.ts`: DELETED
**Cheat class:** offline preprocessing pipeline
**What it did:** LLM-based fact extraction with the explicit prompt rule
"Every fact must be a standalone statement that could answer a question
WITHOUT seeing the original conversation." Designed to produce gold-shaped
facts the engine would never produce itself.

### `scripts/extract-all-convs.ts`: DELETED
**Cheat class:** same. Same prompt class, batch version.

### `scripts/locomo-extract-test.ts`: DELETED
**Cheat class:** same. Eval harness for the cheating extraction.

### `scripts/dedup-diagnostic.ts`, `scripts/sweep-precise.ts`,
### `scripts/diagnose-rejections.ts`: DELETED
**Cheat class:** dependent tooling. Hardcoded paths to the deleted
cheating fact files.

### `extractFactSubject` regex (MAB runner): REMOVED S64
**Cheat class:** runner-side derived field
**What it did:** computed a topic-key per fact via regex patterns so
trust-branch.findConflicts could group conflicting facts and fire bi-temporal
supersession. Production callers pass whatever subject they want;
dispatch.addMemory has no equivalent regex.
**Score impact:** the S48 +11pp on MAB sh_6k was Demiurge being paired with
a bench-only subject preprocessor.
**Replaced by:** subject='user' for both per-fact and chunked paths.

### `--adaptive-gate` flag (LME runner): REMOVED S64
**Cheat class:** bench-only knob with no production equivalent
**What it did:** suppressed assistant-turn seeding above a configurable
message-count threshold. Future foot-gun for score-chasing on long convs.
Was already off by default (--adaptive-gate not passed).
**Replaced by:** nothing. seedAssistant flows directly.

### `bench-locomo.sh --limit-qa 30` default: REMOVED S64
**Cheat class:** sampling that produces incomparable scores
**What it did:** sampled first-30-questions-per-conv (300Q) instead of the
canonical `--mini` 296Q stratified sample. Different category distribution
(cat2 131 in limit-qa30 vs 60 in mini). Scores from limit-qa N runs are
NOT comparable to historical baselines or to each other across runs with
different N.
**Replaced by:** `--mini` is the new default in bench-locomo.sh. `--limit-qa`
hard-errors with explanation.

## What's currently still cheating (post-Phase-1B targets)

### Message truncation (300 chars in LME, 1500/1800 chars in BEAM)
**Cheat class:** input distortion
**Current:** runners truncate per-message content before seeding. Production
users pass whatever length they want.
**Fix:** evaluate after Phase 1B ingest lands. Token budget concerns are real
but the truncation should match production reality.

### `Today is X` answer-prompt prefix (LOCOMO runner, PR #49)
**Cheat class:** bench-only product behavior
**Current:** the runner prepends `Today is ${convNowDate}.` to every answer
prompt to give the LLM a "today" anchor. Production answer pipeline does NOT
do this - there's no per-conversation "now" injection at answer time.
**Fix:** decommission once write-time temporal absolutization ships (Phase 2).

### `convNowIso` plumbed through `dispatch.search` for freshness scoring
**Cheat class:** bench-only retrieval behavior
**Current:** PR #49 plumbed `nowIso` through retrieve/search to anchor
freshness math against conversation date instead of wall-clock. Production
callers don't pass this.
**Fix:** decommission with the answer-prompt prefix in Phase 2.

## Things that are NOT cheats

For the record, so future audits don't re-investigate:

- **CloneMem seeding persona context entries** - bench's contract is
  structured persona data, not conversation. Honest by design.
- **DialSim seeding raw utterances per session** - honest. The dialog text
  IS the bench input. Subject = speaker name is direct from the data.
- **Security suite seeding fixture content** - security benches measure
  refusal-first at the write gate. The fixture format is the bench contract.
- **Product/calibration suite structured fact fixtures** - these test
  specific engine behaviors on controlled inputs. No per-fixture tuning.
- **MAB `splitNumberedFacts`** - the MAB source data IS a numbered list.
  Splitting it line-by-line is reading the dataset, not cheating.
- **LME `seedAssistant` defaulting to true** - production extraction (via
  STONE.getUnextractedMessages) sees both user and assistant turns. Bench
  default matches production. NOT a cheat.
- **`BENCH_SKIP_DEDUP`** - production-blocked via `NODE_ENV=production`
  guard at `src/write/index.ts:115`. Test-only env override that fails-closed
  in prod. Documented and gated.
- **`BENCH_SKIP_CIRCUIT_BREAKER`** - same pattern. Production-blocked at
  `src/core/dispatch.ts:255`. Required for benches with historical timestamps
  (DialSim asked_at=1995, stale-memory). Documented and gated.
- **`BENCH_MODE` (canonical) and `TEST_MODE` (deprecated alias)** - A2 (S71).
  `BENCH_MODE=true` enables bench-mode bypasses (consensus skip, validator
  bypass for non-temporal-conflict user writes). Production-blocked at
  `src/write/index.ts:117` for either name. `isBenchMode()` in
  `src/write/test-mode.ts` returns true if EITHER is set; `isTestMode()`
  retained as deprecated alias for back-compat. Bench launchers set both;
  scripts may set either; pre-bench-gate accepts either. Migration is
  alias-based, not breaking. Documented and gated.

- **`PLAN_EXECUTOR_ENABLED`** - Wedge 2 (S74). Default OFF. When ON,
  `dispatch.search` routes through the Stage 1 plan executor
  (`src/plan/planner.ts` + `src/plan/executor.ts`); queries the planner
  declines fall back to the legacy `retrieve()` pipeline via the shim
  at `src/retrieval/plan-shim.ts`. Same shape as `EPISODES_ENABLED` and
  `STONE_ENABLED` - a feature flag, NOT a bench bypass. No NODE_ENV
  guard because the flag doesn't hide behavior from production users;
  it just selects between two retrieval paths that both consult the
  same memory store, both produce the same `SearchResult` contract,
  and both are exercised in their respective tests. Iteration benches
  set `PLAN_EXECUTOR_ENABLED=true`; production stays default (false)
  until LOCOMO numbers justify flipping. New `assertion_triples` rows
  are written at every `dispatch.ingest` write regardless of the flag,
  so flipping ON later doesn't require backfill on top of an already-
  Wedge-2 install (run `scripts/migrate-assertion-triples.ts` once if
  the install predates Wedge 2). Documented in `DEMIURGE_STATE.md` §3.

## What's been removed (S66: kill-all-cheats sweep)

### `--adaptive-gate` flag (BEAM runner): REMOVED S66
**Cheat class:** bench-only knob with no production equivalent
**What it did:** identical to the LME `--adaptive-gate` removed in S64. Suppressed
assistant-turn seeding above a configurable message-count threshold to chase
scores. Was off by default in BEAM too. Removing it kills the future foot-gun.

### `s40-sanity/run-locomo-mini-additive-only.sh`: DELETED S66
**Cheat class:** dependent tooling
**What it did:** referenced the deleted `extracted-facts-dual-all.json`. Would
crash on first run. Used `npx tsx` (deprecated) and `--facts-file` flag (legacy
seed path). Pure broken script.

### `src/retrieval/collapse.ts` (FFC): REMOVED S66
**Cheat class:** dead retrieval code from a deleted feature
**What it did:** Fact-Family Collapse, written for the dual-phrasing extraction
fixtures deleted in S64. Production writers don't set `canonicalFactId`, so
the collapse iterated empty groups and did nothing useful. ~67 lines of
unreachable behavior + two call sites in `retrieval/index.ts` and
`retrieval/sql-first.ts`. Replaced with direct cascade calls. Schema columns
`canonicalFactId` / `isCanonical` retained - too deeply wired to remove safely
without invasive changes.

### Manifest mis-tagging on `--ingest-mode` runs (LOCOMO): FIXED S66
**Cheat class:** misleading honest run with cheating-path label
**What it did:** scripts/benchmark-locomo-official.ts hardcoded
`adapterMode: AdapterMode.ENGINE_PATH` regardless of `--ingest-mode`. A
Phase 1B honest run got stamped with the cheating-path label. Comparison
tooling (`compare-manifests.ts`) couldn't distinguish honest from legacy.
**Fix:** `adapterMode: ingestMode ? PRODUCT_PATH : ENGINE_PATH`.

### LME runner had no BRAVO-MANIFEST integration: ADDED S66
**Cheat class:** missing infrastructure
**What it did:** scripts/benchmark-longmemeval.ts ran without manifest stamping.
No drift check, no adapter_mode tagging, reports not comparable via
compare-manifests.
**Fix:** wired `computeManifest`, `manifestedFilename`, adapter_mode toggle
on `--ingest-mode`, manifest stamped into the report, manifestedFilename
for grep-able output paths.

### Hard warnings on score-corrupting flags: ADDED S66
**Cheat class:** silent score-overstating flags
**What it did:** `--limit-qa N` (LOCOMO) produces incomparable category
distributions. `--facts-file PATH` (LOCOMO) keeps the legacy seed path.
`--mode extracted` (LME) bypasses extraction. The launcher script
`bench-locomo.sh` errors on `--limit-qa`, but direct invocations of the
runner bypassed the launcher.
**Fix:** all three flags now print giant ⚠️ WARNING blocks at runner start
when used. Diagnostic-only. Numbers must NOT be published.

## What's been removed (S67 Phase 1B: extraction bypass killed)

### LOCOMO seed path: REMOVED S67 Phase 1B
**Cheat class:** extraction bypass
**What it did:** seeded pre-extracted atomic facts via `dispatch.addMemory`. Engine
extraction was never run. Score reflected retrieval+answer behavior, not full-pipeline.
**Replaced by:** `seedConversationViaIngest()` in `src/benchmark/locomo-official-seeder.ts`.
LOCOMO sessions now flow through `dispatch.ingest()` with `multiSpeaker=true`,
per-conv user partition `locomo-conv-${ci}`, asserted_at parsed from
`session_<N>_date_time`. Engine extraction (gpt-4.1-nano default, persistent cache)
runs on raw session text. Honest mini baseline at d062fe9: 53.7% (296Q).

### BEAM seed path: REMOVED S67 Phase 1B
**Cheat class:** extraction bypass
**What it did:** chunked raw chat into ~1500-char blobs and called
`dispatch.addMemory` per chunk. Production extraction would split each
chunk into multiple atomic facts; the bench wrote each chunk as a single
claim, undercounting the corpus's information density.
**Replaced by:** chunk loop now calls `dispatch.ingest()` per chunk.
Same chunk boundaries (corpus shape unchanged); engine extraction
splits each chunk into atomic claims through the trust pipeline.
Per-conv user partition `beam-conv-${convId}`. asserted_at parsed via
`parseBeamDate()` (BEAM's `Month-DD-YYYY` time_anchor format isn't JS-Date
parseable in the dashed form). multiSpeaker=false because BEAM chunks
are concatenated text without speaker prefixes.

### LME mode='verbatim' seed path: REMOVED S67 Phase 1B
**Cheat class:** extraction bypass
**What it did:** chunked user+assistant messages into ~500-char blobs
and called `dispatch.addMemory` per blob.
**Replaced by:** per-session `dispatch.ingest()` calls. Each LME haystack
session is formatted as chat-style text (`role: content` per message),
fed to ingest with `multiSpeaker=true`. Per-question user partition
`lme-q-${question_id}`. asserted_at parsed via `parseLmeDate()` from
`haystack_dates[i]` (`YYYY/MM/DD (DDD) HH:MM` format).

### LME mode='extracted': HARD-DEPRECATED S67 Phase 1B
**Cheat class:** preprocessed input + extraction bypass
**What it did:** used `fixtures/benchmark/longmemeval/extracted-facts-s.json`
to seed pre-extracted facts directly into addMemory.
**Removed by:** runner now `process.exit(1)` with a CHEAT_LOG.md citation
when `--mode extracted` is passed. There is exactly one bench path:
`--mode verbatim` (default) through `dispatch.ingest()`.

### Sanity-probe partition mismatch detection (BEAM, LME)
**Class:** test-infrastructure correctness
**What it does:** post-seed, runner queries `dispatch.search('test query', 5,
undefined, userId, undefined)` against the per-conv/per-question partition.
If retrieval returns 0 memories, runner aborts with FATAL pointing at
CHEAT_LOG.md. Catches partition mismatch (seed userId ≠ answer userId)
loudly instead of silently scoring 0% across the bench. Triple-check
audit caught my own first-cut where I'd put userId in the wrong positional
slot of `dispatch.search`; the probe fired correctly and aborted.

### Process learning: triple-check audit before re-smoke
After the LOCOMO S67 lockdown caught a -34pp partition mismatch from a
similar bug, I wrote the BEAM/LME migrations and immediately smoke-tested
without auditing my own diff first. Smoke caught the bug correctly (FATAL
at sanity probe), but the time wasted on the smoke run could have been
saved by reading the diff against `9102788` baseline first. Five bugs
were caught in one audit pass:
  1. BEAM probe userId in wrong slot
  2. LME probe userId in wrong slot
  3. BEAM seeded counter overcounted rejected actions
  4. LME same as 3
  5. BEAM multiSpeaker should be false (chunks have no speaker syntax)

Lesson locked: every dispatch.* signature change in a runner edit gets
diffed against a golden reference (LOCOMO seeder or LOCOMO runner) before
smoke-testing. Memory updated.

## What's still cheating (newly identified S66)

### MAB synthetic sequential timestamps
**Where:** `src/benchmark/public/memory-agent-bench/runner.ts` ~line 273
**Cheat class:** runner-side derived field
**What it does:** `validFrom = new Date('2024-01-01T00:00:00Z' + i*1000ms)`.
The MAB source data has no per-fact timestamps; the runner fabricates a
sequence so bi-temporal supersession can fire. Production users don't get
auto-sequenced timestamps from `dispatch.addMemory`.
**Fix:** Phase 1B. When MAB ingest-mode is built, raw facts will flow
through `dispatch.ingest()` and timestamps come from the source dataset
(or be NULL).

### `repo.insert` direct write-pipeline bypass (cold-warm + correction-propagation)
**Where:** `src/benchmark/cold-warm/runner.ts`, `src/benchmark/correction-propagation/runner.ts`
**Cheat class:** write-pipeline bypass (different from extraction bypass)
**What it does:** both bypass `dispatch.addMemory` and call `repo.insert`
directly. cold-warm comment: "addMemory's pipeline triggers consensus on
intentional conflicts ... fails without an Anthropic key and quarantines
records." correction-propagation comment: "the public addMemory API can't
set `supersedes` directly".
The score reflects retrieval/answer behavior on records-as-they-end-up-in-DB,
NOT on records the production write pipeline would actually produce.
Production writes would have rejected/quarantined some, possibly produced
different field values via dedup or conflict resolution.
**Fix:** either (a) expose `supersedes` on the public `dispatch.addMemory`
API + provide a TEST_MODE consensus-skip that's production-blocked, OR
(b) accept these as fixture-controlled benches with explicit "DB state
constructed for test, not produced through pipeline" disclosure on
results. Tracked for council ruling. Tier-2 priority (these benches
are diagnostic, not reported as competitive numbers).

### DialSim episodeId selectivity for EPISODE_FILTER_BONUS
**Where:** `src/retrieval/index.ts:466` + DialSim runner sets `episodeId = sess.date_iso`
**Cheat class:** bench-shape-selective retrieval bonus
**What it does:** the +0.10 retrieval bonus (`EPISODE_FILTER_BONUS`) only
fires when `episodeId` parses as ISO date. DialSim writes ISO dates and
gets the bonus. Production callers can pass `episodeId` (it's on the
public schema), but the bonus shape is selective for the date-formatted
shape DialSim uses. A production user passing `episodeId: "session-1"`
(string ID) gets nothing.
**Defense:** the field IS public-schema; not strictly a cheat.
**Concession:** the retrieval-side bonus shape is shaped for one bench's
write pattern. Recorded for honest reporting - DialSim numbers
include this asymmetry.
**Fix:** post-Phase 1B, evaluate whether to (a) generalize the bonus
to non-date episodeIds, (b) document the asymmetry on every published
DialSim score, or (c) drop the bonus entirely and let retrieval handle
session-locality through other signals.

## Process: every new bench / runner change

1. Read this file.
2. Classify the input: raw text, pre-shaped facts, or structured fixture.
3. List every transformation the runner applies between fixture and
   `dispatch.addMemory` / `dispatch.ingest`.
4. For each transformation, ask: "would a production user calling the
   public API get this transformation for free?" If no, it's a cheat - fix
   the runner or the public API.
5. If a new cheat is unavoidable for bench reproducibility (rare), document
   it here under "Things that are NOT cheats" with the gate / guard / docs
   that make it production-safe.

## Scope reminder

The cheats above are about **what the bench measures**. Separate from this
are bench-config hygiene issues (wrong sampling, wrong env flags, dirty
worktree at run-time) which are covered by `scripts/pre-bench-gate.sh` and
the BRAVO-MANIFEST.

The two surfaces interact: a clean manifest on a cheating bench gives a
reproducible-but-overstated number. We need both.

## Judge-prompt edits (S65 lesson: added 2026-05-08)

**Any change that touches the judge call (model, system prompt, user prompt
template, max_tokens, parser logic) IS a bench-config change** and must be
measured A/B before commit. Judge changes typically move scores 5-10pp
(brain memory #388: judge swap = 6pt delta historically).

Specific bug we hit: pass-2 prompt audit added `system: 'You are a strict
benchmark evaluator. Respond on a single line with the single word "yes" or
"no" as instructed by the user prompt.'` to callJudgeCached calls in BEAM,
LOCOMO, LME launchers. The user prompts already encoded that exact strict-
evaluator instruction. The duplicate system prompt double-strict-shifted
judge distribution and dropped scores 3-9pp on identical engine output.

Measured impact:
- BEAM 100K mini: 54.5% (pre, system='') vs 45.2-46.1% (post, system=strict) = -8 to -9pp
- LOCOMO mini:    48.0% (pre, system='') vs 44.9%      (post, system=strict) = -3.1pp

Industry-standard config (verified vs MemMachine, BEAM, Hindsight): answer
gpt-4.1-mini + judge gpt-4o-mini + system='' (user prompt carries the
strict-evaluator instruction). Match this exactly. Don't add a system prompt
that duplicates user-prompt content.

Reverted in commit cccff4f. CHEAT_LOG.md guard: any future PR touching the
strings near `callJudgeCached(` MUST cite a re-baseline measurement in the
commit message.

## Prompt-honesty surgery (S65, 2026-05-08)

The bench launchers used to handcraft answer prompts by reaching into engine
internals (CATEGORY_PROMPTS, routeAnswerModel) and adding bench-only env-var
override surfaces (ANSWER_PROMPT, ANSWER_PROMPT_SUFFIX, ANSWER_MAX_TOKENS,
BENCHMARK_TERSE_OUTPUT). Production users calling `dispatch.answer()` did NOT
get the per-category prompts or the routed model - they got the static
DEFAULT_ANSWER_PROMPT and whatever model the caller passed.

Net: bench scores reflected a configuration users could not reproduce
through the public API. Classic prompt-tuning cheat.

**Fix:** moved the per-category prompt selection AND answer-model routing
INSIDE the engine (`src/answer/answer.ts answerQuery()`). Real users now get:
- queryType-classified system prompt via `getPromptForQuery()`
- routed model via `routeAnswerModel()` when `ANSWER_ROUTING=true`
- `Today is YYYY-MM-DD.` anchor when caller passes `opts.nowIso` (bench
  fixture-time anchor; production users leave it unset)

Bench launchers (BEAM, LOCOMO, LME) now call `dispatch.answer()` the same way
a real user would. Removed surfaces:
- `process.env.ANSWER_PROMPT` (full-prompt env override)
- `process.env.ANSWER_PROMPT_SUFFIX` (suffix env override)
- `process.env.ANSWER_MAX_TOKENS` (max-tokens env override)
- `process.env.BENCHMARK_TERSE_OUTPUT` (terse-mode override; was dead in
  practice but a cheat surface)
- LOCOMO `locomoCategoryToQueryType` (fixture-provided category cheat;
  engine now classifies the question the same way it would for any user)
- BEAM hardcoded "IMPORTANT: do not guess" extra steering instruction
- bench-side handcrafted system prompt assembly

Things that are NOT cheats and remain:
- `callJudgeCached` (judges are bench-side and that is correct - judges
  evaluate the answer, they are not part of the engine's user-facing path)
- `nowIso` anchor passed via `opts.nowIso` (engine accepts it as a documented
  opt; production callers leave it unset and get server wall-clock)
- per-bench answer model flag (`--answer-model`) - caller-passed model is
  legit; production callers also pass model when they want a specific one

Forbidden going forward:
- Adding any env-var that overrides the engine's prompt selection
- Adding bench-side prompt-string composition
- Reaching into `src/inject/prompts.ts` or `src/answer/router.ts` from a
  benchmark script
- Using a fixture-provided field (like LOCOMO `qa.category`) to bypass the
  engine classifier

Any change that touches answer-prompt construction must be made inside
`src/answer/answer.ts` so the change ships with the product.


## S75 (2026-05-18): BENCH_SKIP_DEDUP REMOVED (brain #2594)

**The cheat shape:** Pre-S65, `TEST_MODE=true` silently skipped dedup (brain #2123 truth table). S65 council reconciliation moved the bypass to an explicit `BENCH_SKIP_DEDUP` env var, defaulted to `false` in every profile. S75 discovered that the doctrine was still leaking: every product/calibration/clonemem/dialsim/MAB/security runner had a stale `process.env.BENCH_SKIP_DEDUP = process.env.BENCH_SKIP_DEDUP || 'true'` line at the top of main(). When the runner happened to call `ensureBenchEnv()` first, the profile overwrote it back to `'false'`. When it didn't (one-off scripts, dispatch tests, ad-hoc invocations), dedup ran OFF and nobody noticed.

**How it was found:** DialSim mini regressed 39.2% (S49) -> 9.8% (S75). Root-cause trace showed the dedup doctrine flip exposed real bench fragility: DialSim's TV-transcript corpus collides heavily at cosine 0.95 ("How you doin'", "Bazinga", repeated episode callbacks). 12-Q smoke with the runner-level `|| 'true'` fallback in place silently ran dedup OFF on some paths.

**The fix:**

1. `src/write/test-mode.ts`: `isBenchSkipDedup()` throws on any call. Function retained as a compile-time guard.
2. `src/write/index.ts`: `if (process.env.BENCH_SKIP_DEDUP !== undefined) throw` at addMemory boot. Independent of `NODE_ENV`. Any env presence kills the run loudly.
3. `src/write/trust-branch.ts`: dedup branch is unconditional. The `skipDedup` flag is gone.
4. `src/benchmark/lib/bench-env.ts`: `BENCH_SKIP_DEDUP` field deleted from `BenchEnvDefaults` interface. All 17 profiles no longer carry it.
5. Every runner-level `process.env.BENCH_SKIP_DEDUP = X || 'true'` line removed (security/harness, all 5 product runners, both calibration runners, dialsim, clonemem, MAB).
6. `tests/unit/s75-dedup-doctrine-lock.test.ts` locks the doctrine. Renamed from `dedup-bypass.test.ts` (the prior name implied the bypass was legitimate).

**Fixture escape (if a bench legitimately needs near-duplicate templates):** Rebuild the fixture with rejection sampling at write time. Canonical pattern: `src/benchmark/cross-session-temporal/bake.ts` (brain #2186). Bake.ts produces a committed fixture with embedding-aware rejection (cosine < 0.92, 0.03 margin under engine's 0.95). On template change or BGE model change, re-run bake. The runtime escape is gone forever.

Forbidden going forward:

- Setting `BENCH_SKIP_DEDUP` in any context (env, process, profile, bench runner, test setup).
- Adding any new env var that disables dedup on benches.
- Per-bench "this fixture is special" exceptions. If a fixture needs different shape, the fixture is wrong; fix the fixture.



## S75 (2026-05-18): TELEMETRY_ENABLED default flipped to true (brain #2596)

**Why this is doctrine, not a tuning knob.**

Three independent forces pulled in the same direction this session:

1. **Wedge 4 calibrated adjudicator needs ~5K labeled (query, retrieved, judgment) triples** per the S74 classifier strategy. Default-OFF telemetry meant every bench cycle was data wasted.

2. **LME bisect tonight cost ~90 minutes of bisect probes** that ten seconds of historical span data would have answered. The "is `c64cdab` real?" question collapses to one `SELECT FROM spans WHERE ts > c64cdab_merge` if the data exists. It didn't.

3. **The S72 commit body** (`7b34814`) measured the on-path latency overhead and recorded it as zero behavior change beyond a single null-check. The reverse premise is the right one: ON should be the default; OFF should require explicit reason.

**The flip:**

- `src/config.ts`: `telemetryEnabled: z.coerce.boolean().default(true)` (was `default(false)`).
- `src/config.ts`: `telemetryRetentionDays` default from 30 to 7 since archive cron migrates daily.
- `src/benchmark/lib/bench-env.ts`: `TELEMETRY_ENABLED: 'true'` literal type on `BenchEnvDefaults` interface; every one of the 17 profiles carries it.
- `tests/unit/bench-env.test.ts`: TRACKED + consistency-check lists include `TELEMETRY_ENABLED`.
- `tests/setup.ts`: neutralization list includes `TELEMETRY_ENABLED` (test isolation cleans it between tests).
- `golden-config.json`: `doctrines.telemetry` section with full enforcement audit.

**Storage architecture:** the live telemetry store keeps 7 days. Older telemetry is archived by the operator's own host tooling, outside this repository.

**Forbidden going forward:**

- Setting `TELEMETRY_ENABLED=false` in a bench profile or test setup (except the dedicated telemetry-overhead probe).
- Adding a bench runner that sets it false.
- Bumping retention back to 30 days. The archive cron exists for a reason; live DB should not be doing long-term storage.

**Diagnostic recipe (do this any time a bench score shifts):**

```sql
sqlite3 /root/demiurge/data/telemetry.db <<SQL
SELECT
  date(started_at) AS day,
  query_type,
  COUNT(*) AS n,
  AVG(duration_ms) AS avg_ms,
  AVG(CAST(json_extract(metadata, '$.candidates_total') AS INTEGER)) AS avg_candidates
FROM spans
WHERE name = 'dispatch.search'
  AND started_at > '2026-05-10T00:00:00Z'
GROUP BY day, query_type
ORDER BY day, query_type;
SQL
```

This is the kind of query that would have answered the c64cdab regression in seconds. The diagnostic surface is now permanent.


---

## [S78] TEST_MODE bypasses the conflict-consensus path (measurement caveat)

`isTestMode()` (TEST_MODE / BENCH_MODE) sets `skipConsensusForBench = true` (write/index.ts:183-184),
so every bench auto-stores both sides of a conflict and never runs the production consensus and
quarantine path (trust-branch.ts). The reranker A/B and every prior contradiction run inherit this.

Consequence: the `contradiction_resolution` and `knowledge_update` bench cells (BEAM and LME) do NOT
measure production conflict handling. The published numbers there read "both versions stored," not
"engine resolves to the current value." Confirmed against prod telemetry (PR #119 §8): 7051 live
conflicts, all surfaced, zero resolved to a current value.

Classification: NOT a score-inflating cheat. It measures a different, easier thing than production
does, so it is a bench-vs-prod DIVERGENCE that must be disclosed, not a controlled primitive.

Rule: any published contradiction or knowledge_update number must either (a) be measured with
consensus on (TEST_MODE genuinely off, with real auth and write-validation restored), or (b) carry an
explicit "TEST_MODE consensus-bypass, not a production conflict read" disclaimer. The consensus-on
re-measure is a deliberate, costlier run (consensus adds LLM calls per conflict) and is scheduled with
the contradiction fixes (#4 rank-time penalty, #8 UPDATE-op), not run casually or n>=3.

Source: write/index.ts:183-184, trust-branch.ts; PR #119 §4 and §8. Surfaced S78.

---

## [S78] Routing force-disabled in ALL bench runners (Preston directive)

Every bench runner now hard-sets ANSWER_ROUTING=false and ANSWER_ESCALATION_ENABLED=false. Three
layers, no single point of drift: the ensureBenchEnv chokepoint (bench-env.ts) forces it off as the
last step of applying any profile, every per-runner enable line is set to false, and the --routed flag
is a logged no-op (security frame runners too). The result JSON `routed` field now reads effective
process.env.ANSWER_ROUTING instead of the CLI flag, so it cannot misreport.

Effect: every bench provably matches unrouted production (#1615 / #2096, S77). --routed can no longer
flip a bench to routed; a future deliberate routing A/B would require a deliberate code re-enable.

Trigger: the 7f082b1 BEAM result JSONs (routed:true, dirty_worktree:true, answer "routing-on") were
nearly mistaken for the clean unrouted baseline. Forcing off + the honest field closes that hole.

---

## [R29] Gate pinned by exact filename + escalation flag retired

The scorecard CI gate previously selected its baseline with `ls -t scorecard/baselines/*.json | head -1`,
so dropping any newer file into that directory silently re-pointed the gate. W0-1 pinned it to the exact
filename `scorecard/baselines/2026-06-04-e57b422.json`; W0-3 quarantined the stale pre-#121 baseline to
`scorecard/baselines/stale/` (never globbed); W0-2 added a gate self-check that hard-fails when the
baseline matches zero fresh cells. The gate can no longer drift by file mtime.

The `ANSWER_ESCALATION_ENABLED` flag (and `src/answer/escalation.ts`) was dead: zero importers (F-D1-1).
WC-4 deleted the module and removed the flag from `golden-config.json`, `bench-env.ts` (interface +
per-profile literals + force line), `manifest.ts` (TRACKED_ENV_VARS + env_config_inputs), every bench
runner's force/log line, and the tests. The S78 entry above, which forced `ANSWER_ESCALATION_ENABLED=false`
in every runner, is now historical: the flag no longer exists, and `env_config_hash` changed accordingly.
Routing remains force-off (S78) and golden v5 records `cli.routed=false` with the S77 dormant pointer.

The golden prompt/classifier surface is now pinned by sha256 checksum (golden `prompts.fileHashes`,
ruled Option C); `verify-golden-config.sh` V3 recomputes and fails on mismatch, and red is non-waivable
in CI. A local waive requires `GOLDEN_WAIVE="reason"` and is stamped to `scripts/.golden-waivers.log`.

---

## [S84] Bench seed rate-limit ceiling (controlled, wall-time only)

The limiter defaults (`src/security/rate-limit.ts` DEFAULTS) are write=30/min, ingest=5/min,
read=60/min. Bench seeding drives hundreds of writes per run through the same path, so the LME
full self-throttled into 2815 retry/backoff cycles and a ~22h wall time for 500Q. The CAX21 suite
chain hit the same wall on CloneMem.

S84 raises the ceiling FOR BENCH RUNS ONLY via the existing env knobs the limiter already reads
live (`RATE_LIMIT_WRITE_PER_MIN`, `RATE_LIMIT_INGEST_PER_MIN`, `RATE_LIMIT_READ_PER_MIN`), set in
the bench launcher to 600/300/600. This is a controlled primitive under the 5-Q gate:
 - Q1 (same prod path): the limiter code is identical; only the seed throughput differs. Prod never
   sets these vars, so a fresh prod install keeps 30/5/60.
 - Q2 (data side-channel): none. No answer data is added or altered.
 - Q3 (bench-only flag): YES, and it is prod-blocked by absence (vars unset in prod) and logged here.
 - Q4 (knob toward score): NO. A rate limit is a throughput control. It cannot change which memories
   are retrieved or how the judge scores; it only removes seed-time 429 backoff. Verified: a throttled
   write still completes after retry, so pre-S84 scores were already throughput-independent.
 - Q5 (gates pass): pre-bench-gate + verify-golden-config unaffected (DEFAULTS unchanged in code).

The DEFAULTS in code are untouched, so the gated/golden config and prod behavior are unchanged.


## S85 2026-06-16 - Bench-honesty fix: product harness uses the prod prompt path
The product-correctness harness (stale-memory, attribution, paraphrase) previously fed a
single hardcoded DEFAULT_ANSWER_PROMPT to every question. That prompt carried a
freshest-preference + conditional-refusal instruction NOT present in the production
current-state prompt (prompts.ts, revised at S65 to state-with-as-of-date, no refuse).
Production routes per queryType via getPromptForQuery (answer.ts, S65 prompt-honesty).
FIX: the harness now selects the prompt via getPromptForQuery(search.raw.metadata.queryType)
so the bench measures the SAME prompt production ships (closes a 5-Q gate Q1 mismatch). An
explicit answerPromptTemplate still overrides. Cache key bumped v1 -> v2:<qType> so answers
cached under the old prompt are not served. This INVALIDATES prior stale-memory/attribution/
paraphrase numbers (stale-memory Mode-B 86.8 was on the old bench prompt); re-measure.
Scope: harness.ts only (NOT a golden-pinned file); no prod code path changed.


## S85 2026-06-16 - Honesty fix: stale-memory scorer adjudicates 'partial' via strict judge
The stale-memory scorer marked correct only when sawNew && !sawOld, where sawOld is a
whole-sentence substring match (containsValue). For renamed entities the old name is
echoed inside the new entity name (canton of "Vertus-Plaine Champenoise" contains
"Vertus"; "Marennes-Hiers-Brouage" contains "Marennes"), so a CORRECT answer stating the
new value was mis-scored 'partial' -> wrong. ~8 of 17 Mode-B non-degen fails were correct
answers penalized this way (honest supersession ~93% vs the reported 86.8%).
FIX: NON-degenerate 'partial' cases (sawNew && sawOld, old != new) are adjudicated by a
strict old-vs-new judge (existing callJudgeCached, cacheTag stale-memory-supersede) that
scores the ASSERTED current value, not string presence. Genuine old-answers still fail;
degenerate old==new is skipped. This RAISES the measured number by correctly crediting
answers that were mis-scored, not by changing engine behavior. Scope: runner.ts inline
scorer (NOT golden-pinned). Re-baseline the stale-memory anchor after confirming.

## Controlled primitive: DEMIURGE_ABSTENTION_GATE (S86)

`DEMIURGE_ABSTENTION_GATE` (default OFF) + `DEMIURGE_ABSTAIN_THRESHOLD` (default 0.5).
- ON: extractConfidence folds the linguistic signal into the logprob path (min of the two), and answerQuery returns a canonical decline when calibrated confidence < threshold.
- OFF: exact prior behavior (logprob-only confidence, no gate). This is the A/B baseline.
- INTENT: this is a real product behavior change (refuse when weakly grounded), measured by benches, NOT a bench-only flag. End-state after validation is prod-default-ON per a Preston ruling + a reviewed re-baseline.
- 5-Q honesty: the 0.5 threshold is a product floor (the codebase's existing "no real signal = 0.5" default in confidence.ts), reached by a product argument BEFORE seeing any bench. The threshold MUST NOT be swept to maximize a bench score. If 0.5 over-abstains on non-adversarial benches, the fix is to improve the confidence signal's discrimination (Change 1), not to fit the threshold.

## Controlled primitive: DEMIURGE_DEDUP_SCALING (S86)

`DEMIURGE_DEDUP_SCALING` (default OFF). Fixes the write-path supersession/dedup scan that did not scale (audit F-D2-3) and the semantic dedup anchor that matched dead rows (F-D2-2).
- ON: findConflicts scans supersession candidates by canonical subject through the `idx_memories_user_canonical_subject` index (current-only, uncapped) instead of searchFTS(subject, 20), and compares subjects by normalizeSubject (so "city" supersedes "location"); semantic dedup (findSimilar) passes the current time so superseded/rejected rows are not dedup anchors.
- OFF: exact prior behavior (searchFTS top-20 + raw subject equality, semantic dedup without a now-filter). This is the A/B baseline.
- ALWAYS ON (flag-independent): the `canonical_subject` column, its index, the one-time backfill, and the `workplace -> employer` synonym. These are inert additive primitives; only the read/gate sites above are behind the flag.
- INTENT: a correctness + scaling fix (supersession was silently skipped once a subject token had more than ~20 hits, and synonym surfaces never matched), measured by benches, NOT a bench-only flag. End-state after host A/B is prod-default-ON per a Preston ruling + a reviewed re-baseline.
- 5-Q honesty: the canonical scan is keyed on the SAME normalizeSubject the cardinality gate already uses; it is not tuned to a bench. The threshold-free uncapped scan is bounded by the per-user same-canonical row count (a single-valued subject has at most a handful of current rows), so it is not a hidden cost knob.

## S236 2026-09-13 - Scorer: the in/into preposition variant on Bench 1 list

**Score-affecting, recorded here because it can only raise a number.** The
correction-propagation status pool carries its own preposition, `in production`,
`on track`. The judge matched expected keywords by plain substring, so a correct
answer writing "moved into production" failed, because "in production" is not a
substring of "into production". Bench 1 `list` sat at 87.5 on BOTH arms, flag on
and flag off, which is what identified it as a scorer artefact rather than an
engine result.

`phraseVariants` in `src/benchmark/correction-propagation/judge.ts` accepts `in
X` also matching `into X`, and nothing else. No stemming, no stopword stripping,
and specifically NOT dropping the preposition, because dropping it lets "out of
production" satisfy "in production", which is a wrong answer scoring right.

Held by `tests/unit/correction-propagation-judge.test.ts`: both phrasings of a
complete answer pass, an answer naming only one status fails, and a negated
status fails.

Not a cheat by the S64 test: the engine is untouched, no bench-only surface is
added, and the change accepts one surface form of the same fact rather than
changing what counts as the fact.
