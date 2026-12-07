# Erasure reach

Every place a memory's content comes to rest, and whether a right-to-erasure
request reaches it. One line each: where it is, what of the user's content is
in it, and either the code that deletes it or what would have to change for
that code to exist.

Written for CC Packet K, change 3 (F-007), and extended by CC Packet N (S291),
which built the half packet K listed. The rule it exists to enforce is the one
`docs/principal-gaps.md` set for packet I: a resting place is either deleted or
listed here, and the two sets do not overlap. Nothing on this page is waved
away, assumed empty, or described as deleted because a neighbouring thing is.

TWO THINGS THIS PAGE GOT WRONG, corrected in place below and recorded here
because the corrections are the more useful half. It called the three exhaust
writers "behind flags that are off by default" and two of them were on:
`THOMPSON_SHADOW_ENABLED` is `strictBool(true)` and the abstention gate log is
`onByDefault`, both flipped by S108 under the rule that recording defaults on,
and nothing re-read this page when that happened. And it leaned on SQLCipher at
rest as the mitigation for freed pages without saying when the store is keyed.
A page that names every resting place still has to be re-read against the
defaults it assumes.

B6 (S323) re-read it and corrected one of those corrections. The S291 wording
said a default deployment has plaintext freed pages because
`VAULT_DB_ENCRYPTION_ENABLED` defaults to false. That flag only moves where the
key comes from, to the vault; the store is keyed whenever a key resolves,
including from `DEMIURGE_DB_KEY`, and a production boot refuses to start
without that variable unless the store is `:memory:` (`src/config.ts`). The
freed-pages section below now says so.

Read it with one fact in view. MSP-3 is a public claim, and the sentence it
makes is that the content is gone. A copy nobody deleted does not become gone
by not being counted.

## The verification, which is the part worth knowing about

`deleteUserCascade` in `src/repository/sqlite/index.ts` does not report success
on trust. It captures the tenant's memory ids before anything is removed, runs
the erasure map, then reads the tenant back through `collectErasureResidue` and
throws inside the transaction if anything survived, which rolls the whole
erasure back. A table that is absent is reported as absent rather than counted
as zero, because a renamed table would otherwise report a clean erasure while
holding every row.

Everything below inherits that standard or says plainly that it does not.

## Reached

### The main store

`deleteUserCascade` covers it: `memories` and the whole `MEMORY_ERASURE_MAP`
(tags, versions, hub links, structural tags, spot checks, memory and inhibition
edges, procedures, hub stats, priming cache, entity index, assertion triples
and slot keys, supersession edges, claim links, the current-fact cache, claims),
pending supersessions (`pending_supersessions`, by memory id and by user),
the proposal queue (`memory_proposals`, by user: a proposal is the tenant's
text held outside `memories`, so a tenant with proposals and no memory row
still has something to erase), then episodes, state packs, summaries, raw STONE (`conversations`,
`conversation_messages`, `extraction_log`, `materializations`), the five vector
mirrors, the write idempotency ledger, the per-user chain head, and the audit
log, with a deletion tombstone recorded so the chain verifier can tell an
intentional delete from a tamper.

Cold storage is a `storage_tier` value on `memories` rather than a separate
table, so it is covered by the row delete and needs no separate step.

### The telemetry database

`config.telemetryDbPath` is a SECOND SQLite file, and the cascade above never
opens it. It held a queryable copy of the tenant's content that survived every
erasure:

- `retrievals.query`, the user's question verbatim, truncated at 500 characters
  (`src/telemetry/trace.ts`), beside `user_id`. Since PROD-02 (T-668) the row
  keeps only `query_sha`, the sha256 of the whole question; the text is written
  only when diagnostics capture (`DEMIURGE_BENCH_CONTENT_CAPTURE`) is armed,
  which boot refuses in production without the override. The retention sweep
  (at boot, then every 24 hours) blanks the text 7 days after the row was
  written, whatever `TELEMETRY_RETENTION_DAYS` is, so armed text can live up to
  8 days; with capture off it blanks every stored text at once, which clears
  what the engine wrote before the change on the first sweep after the
  upgrade. Only the column is blanked: the row, its `query_sha` and its
  candidates stay until the row retention removes them. Blanking a column does
  not take the words out of the file (measured: they were still in
  `telemetry.db` after the UPDATE and a checkpoint, with `secure_delete` on),
  so a sweep that blanked at least one row checkpoints, runs VACUUM and
  checkpoints again, best-effort, as the tenant erasure does. The operator
  prune (CLI `prune-old`, `POST /admin/telemetry/prune`) deletes rows and does
  not blank text; the sweep does. What it does not reach: a telemetry copy
  already written elsewhere (an export made before the upgrade, a backup bundle
  that includes telemetry) keeps its text until that copy is opened by an
  upgraded engine and swept, or is removed.
- `retrievals.candidates_json`, which carries a `claim_excerpt` per candidate.
  That is memory text.
- `bodies.body_json`, request and response bodies, redacted and capped but
  content-bearing, joined to the tenant through `trace_id`.
- `decisions.inputs_json`, `refusals.reason` and `refusals.evidence_json`,
  `cache_events.key_excerpt`, `errors.message` and `errors.stack_trace`.

Closed by `deleteUserTelemetry` in `src/telemetry/storage.ts`, called from
`deleteUser` in `src/core/dispatch.ts`. Every telemetry table carries
`trace_id` and `traces` carries `user_id`, so the delete is by the tenant's
trace set plus, for the tables that have one, a direct `user_id` predicate,
which catches rows whose trace row was already pruned by retention.

It is a no-op when telemetry is disabled, and it reports per-table counts
rather than a boolean.

A plain DELETE was not enough, and finding that out is what made the test
worth writing. SQLite leaves the row's bytes readable in the freed page until
something overwrites them, so a grep of the file after an erasure still found
the claim text. The store now opens with `secure_delete = ON`, which zeroes
pages as they are freed, and the erasure checkpoints the WAL and VACUUMs, which
rewrites the file from the live rows and so reaches pages that were freed
before the pragma was ever set. The test greps the bytes on disk, WAL included,
rather than counting rows: a delete that reports rows removed and leaves the
text in place is the exact failure being checked for.

### One memory, deleted by its owner (T-652, PROD-01)

`deleteMemory` now calls `hardDelete`, which purges the memory inside the
audited-write envelope: the purge, the read-back, the tombstone and one
`deleted` audit entry commit together or not at all. A soft delete left the
claim in every table, so it is no longer used.

Purged: the `memories` row with its FTS entry, `memory_versions`, both vector
mirrors including `memories_vec_bit`, tags, triples, slot keys, the entity
index, fact facets, temporal events and their FTS entries (a new delete trigger
clears those; the repository installs it at open, before the startup purge, with
TemporalStore's own DDL), the `external_ref` (it lives on the row), and the
memory's `write_idempotency` rows.

STONE: the claim, raw claim and prior-version texts are removed from
`conversation_messages`, and so from `stone_messages_fts`, by text and tenant.
A text another memory of the tenant still carries, as its claim, raw claim or
an earlier version, is kept, rejected memories included. Nothing is ever purged
by conversation.

The read-back runs inside the transaction. Any survivor rolls the delete back
and the route answers 500. It covers `temporal_events_fts` too: that index is
external-content and keeps no memory id, so each purged event is matched by its
own text and rowid, which only a stale index entry can answer.

Kept: the audit entry (id, `deleted`, the caller's reason, so callers must not
put the claim in the reason), a `memory_tombstones` row (id, tenant, time, no
text), and one hashed line in `memory-delete.ledger`.

The tombstone refuses a replay or restore of the deleted id. It does not refuse
the same claim said again, which is a new memory with a new id.

`memory-delete.salt` is 32 random bytes as hex, mode 0600, written once, never
rewritten and never inside the store. The repository writes it when it opens a
store, not at the first deletion, so a bundle written before any deletion still
carries it and gets the lineage check below. Idempotency keys are stored as
`HMAC(salt, userId, key)`. Existing plaintext keys are rehashed once at open,
guarded by a `system_metadata` marker.

The deletion head (T-670) is a count of the ledger's entries and a hash chained
over them in order, kept beside the ledger in `memory-delete.head` and so in
every bundle. It holds no id, no text and no salt; the lineage is named by a
one-way fingerprint of the salt. It does reveal how many deletions the store has
made and a stable lineage id, so treat the offsite copy as low-sensitivity, not
public. `currentDeletionHead(dataDir)` reads it from a store (checked against
the ledger); `createBackup()` returns it as `deletionHead` and also keeps the
newest one it has seen for each lineage in `deletion-head.<saltFp>.newest`
beside the bundles (`saltFp` is the lineage id inside the head), replacing a
lineage's record only with a head whose ledger extends it. A destination shared
by several stores keeps one file each, and one store's backup never displaces
another's. An unreadable kept file is preserved, the update declined with a
warning, and a restore refuses until it is repaired or removed: it never reads
as "no head". A bundle with no salt has no lineage, so the deletions any head
records are evidence the restore cannot verify. Onto a target that has state
(whose own lineage is also compared with its ledger as usual) it is refused when
a supplied head, or a head kept beside the bundles for ANY lineage, records
deletions; the refusal names the kept file it rests on. Onto a target with no
state it is refused whether or not any head records deletions (T-667, in the
salt comparison below), and a refusal that rests on a kept head names the file.
The ways past are `restoreWithoutDeletionState`, or, when a kept head is what
blocks it, restoring from a directory
that holds only this store's bundles and its own `deletion-head.<saltFp>.newest`.
In a directory shared by several stores this is a false refusal when the head
that blocks it belongs to another store, and it is accepted: it fails closed and
has those remedies, and any narrower rule would reopen the saltless bypass. An
unreadable kept file of any lineage blocks a saltless restore.

When the bundle's and the target's ledgers share a salt they are merged: if one
extends the other the longer is laid down as it is, otherwise the bundle's
entries followed by the target's entries the bundle lacks, counted with
multiplicity (a deletion recorded twice at one instant stays two entries, so the
count never drops below what a head records).

A restore of a bundle with a salt-matching target (or of a bundle with no salt
onto a target that has state) REFUSES, naming the current-state supply (the source's ledger and head) and
`restoreWithoutDeletionState`, when:

- the ledger it would lay down is behind or diverges from ANY known head: every
  known head binds, so the supplied head and the kept head are each compared and
  a fork in one cannot outvote the other;
- the target's or the bundle's ledger contradicts the head recorded beside it
  (truncated, reordered or edited).

Ways forward: put the source's current ledger in the target (reconcile the
target's `memory-delete.ledger` with the source's, then remove
`memory-delete.head` so it is rewritten from the reconciled ledger), or pass
`restoreWithoutDeletionState`, which is logged and sets
`memoryDeletionStateUnverified`. Supplying a head never clears a behind or
diverged refusal; it only adds evidence. When a deletion is recorded against a
ledger that already contradicts its head, the head is left as it is (and an
error is logged) so the evidence is not erased; the deletion still goes into
the ledger.
Nothing about the head file ever fails a deletion whose ledger line is down: if
`memory-delete.head` cannot be read, replaced or written (a full volume, changed
permissions), the head is left as it is, an error is logged, the deletion
stands, and the head lags the ledger, which reads as consistent; the next
deletion or backup brings it up, and a failed write leaves no temporary file.
Two things do fail a deletion: a salt that is malformed or cannot be written,
and a ledger line that is not down whole. The line is appended and fsynced in
full (and the directory too when the append creates the ledger). A failed or
short append is cut back, but only the bytes that are this call's own: when the
cut succeeds, a full disk leaves no fragment for the next line to land on; when
the cut itself fails, or another process appended in the gap, the bytes stay,
the ledger no longer parses, and the next deletion and the next open refuse
until it is repaired (a line another writer appended is never dropped). A
ledger that no longer parses after the append refuses the deletion with nothing
purged. Every writer of the ledger holds one exclusive cross-process lock for the
whole append, verify and cut-back: an exclusive transaction on the dedicated
SQLite file memory-delete.lock.db (it holds no data), which SQLite takes as a
kernel file lock. The kernel releases it when the holder exits or is killed, so
there is no stale lock to judge, and a restarted server (PID 1 again in a
container, or a new host name) is never mistaken for the holder. A busy lock is
waited on (SQLite's busy timeout, synchronous on the calling thread, only while
a live writer is mid-append; the cap is 2 s [unmeasured: a configured cap, LOCK_TIMEOUT_MS at src/security/memory-tombstone.ts:40, not a measured wait]), then the deletion fails closed
with an error, nothing recorded and nothing purged. The file is created mode
0600 and, when a root process (the audit cron) creates it, handed to the owner
of the data directory so the server can open it. It is not part of a bundle. A backup computes the head from the ledger and keeps and returns it even
when the head file cannot be written, then tries to bring the file up, logging
an error if it cannot; the bundle then carries a head that lags its ledger.

With no head known anywhere the salt is the only evidence, as before;
`deletionHeadChecked` in the result says which. Do not promote
`RestoreResult.deletionHead` to the newest offsite head when
`memoryDeletionStateUnverified` is true or `deletionHeadChecked` is false.
Bundles and stores from before T-670 carry no `memory-delete.head`: the bundle
format is unchanged (`DEMIBAK1`), the head is derived from their ledger (which
cannot show a truncation that already happened), and they restore as before
unless a known head says they are behind. A post-T-670 store whose head file was
deleted reads the same way.

The head recorded on the host is evidence against accidents (a stale sync, a
truncated file), not a defence against an adversary on the host, who can rewrite
ledger and head together. Only a head held off the host binds that case.

The offsite copy is operator tooling, and the engine only emits and consumes the
head:

- Push each backup's `deletionHead` (about 150 bytes), or the file
  `deletion-head.<saltFp>.newest`, off the host with the bundles, to storage outside the
  host's blast radius.
- Make it append-only or versioned, so a stale head cannot overwrite a newer one.
- `demiurge-restore` has no head flag yet. The channel it does have is the
  bundle's own directory: put `deletion-head.<saltFp>.newest` (the newest offsite copy)
  beside the bundle before restoring and the provider reads it.
- Exposure window: a deletion made after the last pushed head is not protected
  against a stale restore, so the push cadence (ideally per deletion, at least
  per backup) is the window.

A restore never takes the target's word for deletions it cannot vouch for. The
bundle carries the source's salt and ledger as they stood when it was written;
what the source deleted afterwards lives only in the source's own two files.
So the restore compares salts before the swap:

- Target salt equals the bundle's (the same host, or a restore of it): the
  target's ledger is merged over the bundle's and laid down. The next open
  purges the memories the ledger names. A salt proves a lineage, not that the
  target's ledger is current (T-670), so this case also checks the deletion
  head, below.
- Target has no salt (a fresh host, the cross-host flow) or another host's
  salt: the restore REFUSES and touches nothing, because the memories deleted
  on the source after the bundle cannot be established. The operator puts the
  source's current `memory-delete.salt` and `memory-delete.ledger` in the
  target directory and runs the restore again, which is then the first case.
  When those files are gone (the source host is lost), `restoreWithoutDeletionState`
  restores with the bundle's own state, logs a warning, and sets
  `memoryDeletionStateUnverified` in the result. On the restore CLI it is
  `--restore-without-deletion-state`, and the help text says what is lost.
- Bundle has no salt (written before T-652, or from a directory no repository
  of this version ever opened): nothing in it is hashed, so there is no lineage
  to check, and the restore is never reported as verified (T-667).
  - Target has no deletion state either: the restore REFUSES
    (`SaltlessRestoreError`) and touches nothing, whether or not any head
    records deletions, because nothing can establish what the source deleted
    after the bundle. No known head is not evidence that nothing was deleted: a
    fresh host keeps no heads. The operator puts the source's current
    `memory-delete.salt`, `memory-delete.ledger` and `memory-delete.head` in
    the target directory and runs the restore again, which is then the next
    case. When those files are gone, `restoreWithoutDeletionState` restores
    unchecked, logs a warning, and the result reads
    `memoryDeletionStateUnverified: true` with
    `memoryDeletionStateUnverifiedBecause: 'override'`.
  - Target has deletion state: the target's state goes down, checked against
    the known heads as above, and the next open purges the memories its ledger
    names. Nothing ties the bundle to that lineage, so the result reads
    `memoryDeletionStateUnverified: true` with
    `memoryDeletionStateUnverifiedBecause: 'saltless-bundle'`: the target's
    deletions hold, and a deletion made only on another store the bundle came
    from is not known here.

The first open after an upgrade purges every row with `deleted_at` set. Account
erasure deletes the tenant's `memory_tombstones` rows.

### Signed audit snapshots

`src/boot.ts` writes a snapshot of EVERY user's audit rows to
`config.backupPath` every `auditSnapshotIntervalHours`, and the
verify-audit-chain cron writes more. Until B6 each was a plaintext JSON dump,
`details` included, at whatever mode the umask gave it. Nothing pruned them on
erasure until F-007, so a deleted tenant's audit trail survived in every
snapshot taken before the delete.

A snapshot is HMAC-signed over its whole body. Redacting one tenant out of it
breaks the signature the file exists to carry, so there is no "delete the rows
and keep the file" option that is not a lie about what the signature covers.
`purgeSnapshotsForUser` in `src/repository/audit-log.ts` removes the snapshot
files that hold rows for that tenant, and returns the filenames it removed so
the deletion is reportable rather than silent.

B6 changed three things. The entries are sealed under a subkey of the store
key and the file is written 0600, so the copy on disk is no more readable than
the store (format 2; with no store key the file keeps chain links only). Each
file names its tenants by keyed tag, so the purge finds a tenant's files
without opening them. And the purge now reaches the cron's files: the cron
writes under `AUDIT_SNAPSHOT_KEY ?? SNAPSHOT_KEY` into
`AUDIT_SNAPSHOT_DIR ?? BACKUP_PATH`, and the erasure used to scan
`SNAPSHOT_KEY` in `BACKUP_PATH` only, so on a host that set the
`AUDIT_SNAPSHOT_*` pair the cron's snapshots survived every erasure.
`src/repository/audit-snapshot-targets.ts` is now the one resolver: both
writers take their target from it and the erasure takes the union.

Format 1 snapshots written before B6 stay plaintext until
`scripts/migrate-audit-snapshots.ts` seals or purges them. The erasure still
reads and removes them in the meantime.

A file whose signature does not verify under any writer key is kept in place
and named. It is either corrupt or tampered, and deleting it would destroy the
evidence of that.

### The vault

`src/security/vault/default-local.ts` stores one encrypted record per secret in
an append-only JSONL file. Deleting a secret appended
`{ ...record, tombstoned: true }`, which wrote a SECOND copy of the ciphertext
and left the first one in the file. The delete was a flag, not an erasure.

The tombstone now carries the ref, the algorithm tag and the time, and nothing
that can be decrypted, and the delete compacts the file so no line carrying a
deleted ref's envelope survives. Replay treats a tombstone as absorbing, so no
later line can un-delete a ref, and a line that cannot be parsed refuses the
load instead of being skipped: a swallowed tombstone line was a deletion that
silently vanished on the next restart.

A ledger at `<vault>.tombstones` records every deleted ref and when, and is
applied after the replay. It is what survives the vault file being replaced by
an older copy.

### Backup bundles, for vault secrets

`restoreBackup` reads the live deletion ledgers before it swaps the directory
and carries forward every deletion that postdates the bundle, so a restore from
before a deletion no longer resurrects the secret. The refs are named in the
result either way, and `restoreDeletedSecrets` is the explicit opt-in for an
operator who means to recover the pre-deletion state. A ledger that cannot be
read refuses the restore rather than being stepped over.

### Backup bundles, for everything else

`src/security/backup/local-backup.ts` writes passphrase-sealed, compressed
tarballs of the whole data directory, and `restoreBackup` replaces that
directory wholesale. A bundle written before an account erasure carried the
tenant's memories, audit rows and episodes back in full.

Closed by an erasure ledger with the same shape as the vault's, at
`<dataDir>/erasure.ledger`: `recordErasure` in `src/security/erasure-ledger.ts`
is called from `deleteUser` once the cascade has committed, `restoreBackup`
reads it before the swap and lays the live state back down after, and
`applyPendingErasures` at boot re-runs the cascade for any ledger tenant the
restored store still holds. The provider has a data directory and no database
handle, so the restore and the next start are two halves of one mechanism.

AN ENTRY IS `sha256(salt || userId)`, NOT THE USER ID. A list of everyone who
ever asked to be forgotten is itself a record about them. The hash still
answers the only question the boot path asks, because the restored store
carries its own `user_id` values and can hash each one to look for a match, and
it does not answer "who asked to be forgotten" for anybody reading the file.
The restore result reports a COUNT for the same reason.

Retention is the other half of that trade, and it is why the file carries two
water marks. Entries are pruned past `ERASURE_LEDGER_RETENTION_DAYS` (90), so
an erasure record does not become a permanent record about somebody who asked
for none. `latest` is the newest erasure ever recorded and is never pruned.
`pruned` is the newest one retention removed, and a restore from a bundle older
than that mark REFUSES: the entry that would have re-applied it is gone, so the
only honest answers are to stop or to be told to go ahead.
`restoreErasedTenants` is that instruction, and it is named in the result
either way.

The engine still cannot edit a sealed bundle in place: it is one AES-256-GCM
stream with a trailing auth tag, and rewriting it means decrypting, editing and
re-sealing with a passphrase the engine does not hold. The fix is at restore
time for that reason. The operator's own off-host copies (rclone, rsync, a USB
stick) are outside the engine entirely and stay a limit rather than a gap that
code closes.

### Bench and shadow exhaust

Three append-only files can carry query or answer text:

- `thompson-shadow.jsonl` (`src/retrieval/thompson.ts`), shadow rankings.
- `adjudication-telemetry.<date>.jsonl`
  (`src/telemetry/adjudication-telemetry.ts`), the Stage 2 training corpus.
- The abstention shadow log (`src/answer/answer.ts`), written to stdout under
  `DEMIURGE_ABSTENTION_SHADOW_LOG`, so where it comes to rest is whatever the
  bench runner or the unit file redirected it to.

This page previously called all three flag-gated and off by default. Two were
on. The Thompson shadow log wrote the user's FULL, untruncated query to
`config.backupPath` on every retrieval, and the abstention gate wrote 80
characters of the question to stdout, which the systemd unit appends to
`engine.log`. Neither file has a tenant column, so no erasure ever reached
either one.

Closed by separating the recording switch from the content switch. S108's rule
that a recording switch defaults on is right and stands: every one of these
still writes its row. What the row carries changed. The query becomes
`queryHash`, the gate verdict's `q` becomes `qHash`, and the adjudication
corpus's `raw_window_text`, `claim_text`, `claim_subject`,
`existing_memory_subjects` and `rationale` are dropped in favour of a
`claim_text_hash`. A bench that needs the text arms
`DEMIURGE_BENCH_CONTENT_CAPTURE`, which every profile in
`src/benchmark/lib/bench-env.ts` sets, and boot REFUSES to start with it armed
under `NODE_ENV=production` unless `DEMIURGE_ALLOW_CONTENT_CAPTURE` is set too,
in which case it says so on every boot.

`scripts/check-content-capture.mjs` is what keeps it closed. It fails when a
content-bearing field reaches one of those writers without the guard, and when
`boot.ts` stops calling the production check, because the defect this whole
section records is a default that moved with nothing watching it.

The files themselves are still files the engine does not own the lifecycle of,
so the rest is retention rather than a delete path:
`pruneExhaustArtifacts` sweeps `thompson-shadow.jsonl*` and
`adjudication-telemetry.*.jsonl` out of `config.backupPath` past
`EXHAUST_RETENTION_DAYS` (7), at boot and daily after. It removes by AGE and
never by tenant, which is the honest distinction: these rows never had a
`user_id` and a per-tenant sweep over them would be a claim the schema cannot
support.

### Process logs

The write path logs ids rather than claim text (`src/write/index.ts` logs
`{ id, action, trustClass }`), which is what this page said, and the rest of
the engine did not. `src/retrieval/index.ts` logged the whole query at `warn`
on every retrieval past the latency SLO, `src/retrieval/entity-split.ts`
logged the query plus every extracted entity name at `info`, and `plan-shim.ts`,
`entity-expansion.ts`, `stone/reextract.ts` and `autopsy/index.ts` each logged
the query in some form. The default level is `info`, so most of those were live
in a default deployment, into files with no rotation and no erasure reaching
them.

Those sites go through `loggableQuery` and `loggableTerms`
(`src/config/content-capture.ts`) now: a hash and a count at `info` and `warn`,
the words only when a bench arms content capture.
`tests/unit/s291-log-stream-carries-no-query.test.ts` sweeps those files and
fails on a new log call that hands the query straight to the logger.

B6 found the same shape for claim text. Entity names pulled from stored claims
were logged at `info`, the consensus evaluator's reply (which can quote the
claim) at `warn`, unresolved temporal phrases from the claim at `info`, and
free-text reject, delete and review reasons sat inside message strings. Those
sites now go through `loggableTerms` and `loggableContent`, and the logger
itself censors `claim`, `rawClaim`, `content`, `details`, `title`, `summary`,
`entityNames` and `responseSnippet` to a hash, so a site that forgets the
helpers still writes no claim text.
`tests/unit/b6-log-stream-carries-no-content.test.ts` runs the real logger and
reads its stderr.

And the stream is rotated. `systemd/demiurge.logrotate` is installed by
`scripts/install.sh` to `/etc/logrotate.d/demiurge`, daily with 14 kept,
`copytruncate` because the unit appends to an open descriptor. An install that
cannot place it says so rather than skipping in silence.

What is still the operator's: where a rotated file goes afterwards. A copy
swept off-host by their own tooling is outside the engine, the same way the
backup bundles' off-host copies are.

## Reached when the operator asks for it

A third heading rather than a fudge of the first two. This resting place has a
switch, the switch is off by default, and the page would be lying in either
direction if it filed it under reached or under not reached with no mention of
the other state.

### Freed pages in the main store

`deleteUserCascade` removes the rows and SQLite leaves their bytes readable in
the freed pages until something overwrites them. Packet K found this in the
telemetry store, where the first version passed its row counts and failed its
grep, and closed it there with `secure_delete = ON` plus a VACUUM on erasure.

The mitigation this page names for the memory store is SQLCipher at rest,
which makes a freed page ciphertext. That holds whenever the store is keyed,
which is whenever a key resolves: `DEMIURGE_DB_KEY`, or the vault key source
when `VAULT_ENABLED` and `VAULT_DB_ENCRYPTION_ENABLED` are both set. A
production boot refuses to start without `DEMIURGE_DB_KEY` unless the store is
`:memory:`. An unkeyed deployment (non-production) has claim text in its freed
pages, not ciphertext. The S291 wording tied this to
`VAULT_DB_ENCRYPTION_ENABLED` alone, which overstated the default; B6
corrected it.

`ERASURE_VACUUM_ENABLED` is the switch. With it on, the store opens with
`secure_delete = ON` and `deleteUserCascade` checkpoints the WAL and VACUUMs
after the transaction commits, which is what reaches pages freed before the
pragma was ever set. `tests/integration/f-007-freed-pages.test.ts` greps the
bytes on both arms.

It is off by default and that is a decision rather than an oversight.
`secure_delete` costs write amplification on a store whose write path is the
hot path, and a VACUUM takes an exclusive lock for as long as it takes to
rewrite the whole database. Telemetry is a small append-only store where both
are affordable; this one is not, and choosing it for one tenant chooses it for
every other tenant at the same time. What changed is that an operator who wants
byte-level erasure sets a variable instead of editing the erasure path.

## Not reached, and what would change it

### What a per-memory delete leaves (T-652)

- Ledger lines carry no tenant and are not pruned. Retention is a separate row
  tied to backup retention.
- FTS segment bytes and freed pages: see the freed-pages section and
  `ERASURE_VACUUM_ENABLED`.
- Temporal FTS ghosts left by `temporal_events` deletes made before the trigger
  existed, such as an account erasure run on an older version. The startup
  purge itself now runs after the trigger is installed, so it leaves none.
- A bundle written before T-652, or before this version first opened the
  store, carries no salt. The restore refuses it onto a target with no deletion
  state and never reports it as verified (T-667). What is left is what the
  operator accepts by name: restored with `restoreWithoutDeletionState`, or
  onto a target whose deletion state is not the source's, it brings back what
  the source deleted after the bundle, and the result and the log say the
  restore is unverified. Copying the source's current salt, ledger and head
  into the target first closes it.
- Rejected memories: reject is a status change and keeps the claim. A
  reject-then-add correction leaves the old claim as a second, rejected memory
  that needs its own delete.
- `cache.db`, telemetry and episodes are unchanged from their sections.

### `cache.db`

The shared cache (`src/cache/cache-store.ts`, `fixtures/cache/cache.db` unless
`DEMIURGE_CACHE_DB` says otherwise) holds the claims the extractor pulled out
of a conversation and the titles and summaries written from an episode's
claims. Since B6 it opens under the store key, and a keyed production boot
refuses a plaintext cache file. It has no tenant column, so no erasure can
select a tenant's rows in it, and `deleteUserCascade` does not open it.

What would change it: a `user_id` column on `extraction_cache` and
`episode_title_cache` written at put time, then a delete by tenant in the
cascade's telemetry step. The extraction key is a hash of the prompt, so rows
written before that column cannot be attributed, and what to do with them is
its own ruling: clearing the cache is affordable but costs paid re-extraction
on the next ingest of the same text.

### `temporal_events`, for rows written before S291

The table has no tenant column at all. `deleteUserCascade` reaches its rows
through `source_memory_id`, so an event with no source memory has nothing to
scope it by and survives every erasure.

THE VERIFICATION CANNOT CATCH IT EITHER, and that is the part worth knowing.
`RESIDUE_CHECKS` asks `WHERE source_memory_id IN (...)`, the same predicate the
delete used, so an orphan row is invisible to the check that exists to catch a
survivor. The table is present, so it is not reported absent either: it reports
zero, and zero is wrong. `tests/integration/f-007-temporal-orphan-survives.test.ts`
pins exactly that.

The forward half is closed without a schema change. `temporal_add_events`
required a principal to CALL it and never passed one to the write, so the rows
it created could not be scoped to anybody. The principal goes through now, and
an event is refused unless its `sourceMemoryId` resolves to a memory that
principal owns. Every row written from here on is reachable by construction.

What would change it for the rows already there: a `user_id` column plus a
migration, which is the same schema decision the six `temporal_*` tools need.
The `ALTER` belongs inside `src/temporal/index.ts` after
`exec(TEMPORAL_MIGRATIONS)` rather than in `migrations.ts`, because
`runMigrations` runs before `TemporalStore` creates the table, so a guarded
`ALTER` placed there would skip on a fresh database and not land until the
second boot. The backfill reads `memories.user_id` through `source_memory_id`,
following the Packet 0 pattern at `migrations.ts:766-810`. Orphan rows backfill
to NULL, and what to do with a NULL-owner event is its own ruling: deleting
them is a deletion nobody asked for and keeping them is this line staying on
this page.

F29 added the column, and did not backfill it. `TemporalStore` adds `user_id`
after `exec(TEMPORAL_MIGRATIONS)`, every event written through dispatch is
stamped with its owner, and every read takes the caller and joins the source
memory (owned by the caller, not deleted, approved). A row written before the
column exists keeps NULL and is served only through that join, so an orphan
(no source memory) is never served to anyone. It is still not erased: the
account cascade reaches events through `source_memory_id` as before, and the
ruling on NULL-owner orphans above is still open.
