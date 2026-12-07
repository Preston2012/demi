# Changelog

All notable changes to Demiurge will be documented in this file.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning: [SemVer](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Pre-release hardening toward the first public tag. The `1.0.0` tag is
cut at go-live (the version `package.json` already declares and
`SECURITY.md` assumes); until then, changes accumulate here.

### Changed

- Client tokens carry a role, and the engine refuses to boot without one (F29).
  Each `DEMIURGE_CLIENT_TOKENS` entry names `role`: `tenant` (a brain a human
  holds; unchanged behaviour), `agent` (a brain a model holds) or `reviewer`.
  An agent credential can search and can propose: its `memory_add` stores a
  proposal, not a memory, and nothing it sends (`source`, `confidence`,
  `isInhibitory`, the rest) is read as a trust input. A reviewer credential
  lists and decides proposals and quarantined rows (`proposal_list`,
  `proposal_decide`, `review_list`, `review_decide`) and cannot touch an
  approved fact. Label every existing token before upgrading; a token for a
  human-held brain is `tenant`. See `docs/roles.md`. The first boot adds two tables
  (`memory_proposals`, `pending_supersessions`) and one column
  (`temporal_events.user_id`). Every column of a proposal row has a size bound that the
  database enforces with two triggers, a decision `reason` longer than 1000 characters is
  refused, and an accept that died before it wrote returns to the queue after five minutes.

### Fixed

- A quarantined write no longer invalidates the approved facts it would
  supersede; the supersession is recorded and applied when the row is confirmed
  (F29, H1 of the S415 Wall review). Temporal events are scoped to their owner
  and served only when their source memory is approved. The plan executor's
  triple readers take the trust predicate. A quarantined copy of a claim no
  longer pre-empts an approved write of it. The STONE claim log takes approved
  claims only. An SSE session accepts posts only from the credential that
  opened it.
- Telemetry no longer keeps the user's question (T-668, PROD-02).
  `retrievals.query` held up to 500 characters of every question beside
  `user_id`; the row now keeps only `query_sha`. The text is written only when
  diagnostics capture (`DEMIURGE_BENCH_CONTENT_CAPTURE`) is armed, and the
  retention sweep blanks it 7 days after the row was written, whatever
  `TELEMETRY_RETENTION_DAYS` is. With capture off the sweep blanks every stored
  text, so the first sweep after the upgrade (at boot) clears what earlier
  versions wrote, logs the count as `queryTextCleared`, and rewrites the
  telemetry file (checkpoint, VACUUM, checkpoint) so the words are not left in
  its pages. A telemetry copy made before the upgrade (an export, a backup
  bundle that includes telemetry) is not reached.
- A restore of a bundle that carries no memory deletion salt (written before
  T-652, or from a directory no repository opened) onto a target that holds no
  deletion state is refused (T-667, `SaltlessRestoreError`), with the target
  untouched, whether or not any head records deletions. It used to go down
  unchecked with no `memoryDeletionStateUnverified` in the result, so a memory
  deleted after the bundle came back and the restore read as verified. The ways
  past are the source's current `memory-delete.salt`, `memory-delete.ledger`
  and `memory-delete.head` in the target, or `restoreWithoutDeletionState`,
  which `demiurge-restore` now takes as `--restore-without-deletion-state`
  with help text that says what is lost. A saltless bundle is never reported
  as verified: the result reads `memoryDeletionStateUnverified: true` with the
  new `memoryDeletionStateUnverifiedBecause` (`'override'`, or
  `'saltless-bundle'` when the target's own deletion state was kept). This
  changes a default: a restore that used to succeed silently now needs the
  source's deletion files or the flag.
- A restore no longer treats a matching memory-delete salt as proof that the
  target's deletion ledger is current (T-670, Codex P2 on PR 387). A deletion
  head (entry count plus a hash chain) is kept beside the ledger and in every
  bundle; a restore is refused when the ledger it would lay down is behind or
  diverges from any known head (the supplied one and the one kept beside the
  bundles each bind), or contradicts its own recorded head, naming
  the current-state supply and `restoreWithoutDeletionState` as the ways
  forward. A backup no longer replaces the kept head with a fork, a deletion
  recorded against a contradicting ledger no longer rewrites the head, and a
  bundle with no salt is checked too (a saltless bundle onto an empty target is
  refused when a known head records deletions). The heads kept beside the
  bundles are per lineage, and an unreadable one is preserved and refuses a
  restore rather than reading as no head. The offsite copy of the head is operator
  tooling; see docs/erasure-reach.md. A head file that cannot be written never
  fails a deletion whose ledger line is down (the head lags the ledger, an
  error is logged, and a backup still keeps and returns the head computed from
  the ledger); the ledger line itself is appended whole and fsynced, a failed
  or short append is cut back (only this call's own bytes, so a line another
  process appended in the gap is never dropped), the directory is fsynced when
  the append creates the ledger, and a ledger that no longer parses after the
  append refuses the deletion. Every ledger writer holds one exclusive
  cross-process lock (an exclusive SQLite transaction on memory-delete.lock.db,
  released by the kernel when the holder dies) for the whole append and
  cut-back, and fails closed with a clear error when a live writer holds it.
- CI now tests on Node 24, matching the `engines` requirement
  (`>=24.7.0`); the ML-KEM-gated vault tests run in CI instead of
  silently skipping (cold-audit C-1).
- `scripts/setup.sh` downloads the BGE-small-en-v1.5 embedding model,
  completing the documented cold start (C-3).
- README names one embedding model (BGE-small, the config default) and
  labels the performance table as targets with a pointer to the
  committed scorecard (C-2, C-4).
- `unhandledRejection` now flushes telemetry and exits 1 instead of
  serving from unknown state (C-5).
- Telemetry body capture passes through `redactObject()` at its single
  emitter and warns loudly at boot when enabled (C-14).
- Coverage thresholds enforced in CI at measured floors (C-9).
- `ALLOW_UNSIGNED_WEBHOOKS=true` is rejected under
  `NODE_ENV=production` (C-17).
