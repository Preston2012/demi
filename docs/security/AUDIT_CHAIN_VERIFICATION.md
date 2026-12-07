# Audit chain verification: install + operation

The audit log is an append-only, per-user hash chain (see
`src/repository/audit-log.ts`). Integrity is checked two ways:

- **On demand:** `demiurge verify-chain` (or `demiurge telemetry verify-audit-chain`).
  Verify-only, no side effects. Exit 0 = clean, 2 = integrity failure, 3 = crash.
- **Continuously:** a systemd timer runs the same code path hourly and, when
  `AUDIT_SNAPSHOT_KEY` or `SNAPSHOT_KEY` is set, writes an HMAC-signed
  snapshot when the chain has moved (see Snapshots below).

Verification is epoch-aware (R29 WB-3): pre-epoch rows are checked as one global
chain, post-epoch rows per user, and the one-time epoch marker is validated
first. Dangling references left by intentional deletions are tolerated only when
covered by the deletion tombstone manifest (`audit_tombstones`).

## Snapshots: two writers, one write path, retention (S324)

Two writers produce snapshots:

- the engine's own timer (`src/boot.ts`), every `AUDIT_SNAPSHOT_INTERVAL_HOURS`
  (default 24) when `SNAPSHOT_KEY` is set, into `BACKUP_PATH`;
- this timer's cron (`src/cron/verify-audit-chain.ts`), hourly, under
  `AUDIT_SNAPSHOT_KEY` (else `SNAPSHOT_KEY`) into `AUDIT_SNAPSHOT_DIR` (else
  `BACKUP_PATH`).

Both resolve their target in `src/repository/audit-snapshot-targets.ts`, the
resolver the account erasure also reads, and both write through
`writeSnapshotIfChanged` (`src/repository/audit-snapshot-writer.ts`):

- **Written on change.** A snapshot is written only when the live chain's
  `lastHash` or `chainLength` differs from the newest snapshot already in the
  directory (format 1 or 2). The newest file counts only if its signature
  verifies under a key either writer uses, so a damaged or planted file never
  stops a write. Each run logs `audit snapshot written` or `audit snapshot not
  written` with the head and the newest file's name. An empty chain writes
  nothing.
- **Retention in the writer.** After each write, the directory keeps the
  newest snapshot per UTC hour for 48 hours, per UTC day for 30 days, per ISO
  week (Monday to Sunday) for 26 weeks and per UTC month for 12 months, and
  always the newest. Each window counts the current bucket as its first.
  Files are classified by the UTC time in their name
  (`audit-snapshot-YYYY-MM-DDTHH-mm-ss-sssZ.json`). A file with that prefix
  whose name carries no time is kept, named in the log on every run (written
  or not), and the cron exits 4.
- **Override.** `AUDIT_SNAPSHOT_RETENTION=hourly=48,daily=30,weekly=26,monthly=12`
  (the default). All four tiers, whole numbers, nothing else: anything that
  does not parse stops the engine and the cron at config load.

**A directory that already holds a pile.** The first snapshot written after
this reaches a host applies retention to everything already in the
directory. Read what it will do first, with the same function:

```bash
npx tsx scripts/migrate-audit-snapshots.ts --src /app/backups --mode retain
# then, with a backup of the directory:
npx tsx scripts/migrate-audit-snapshots.ts --src /app/backups --mode retain --apply --i-have-a-backup PATH
```

Keep the snapshot keys for as long as the oldest kept snapshot
(`docs/security/KEY_LIFECYCLE.md`); with the defaults that is twelve months.

## Ordering (important)

Install the timer ONLY after the WB-1..WB-4 migration has been merged and run on the
host (so `chain_head`, the epoch marker, and the tombstone manifest exist). The
migration runs automatically on the first engine boot after deploy. Reconciliation
item #23.

## Files

- `scripts/stone-verify-cron.service` (one-shot unit)
- `scripts/stone-verify-cron.timer` (hourly, 300s jitter, `Persistent=true`)
- `scripts/stone-verify-cron.sh` (wrapper: `node dist/cron/verify-audit-chain.js`)

The units assume `WorkingDirectory=/root/demiurge` and
`EnvironmentFile=/root/demiurge/.env`. Adjust paths per host if the checkout
differs (CAX21 dogfood lives at `/root/demiurge-dogfood`).

## Install (run on BOTH hosts: CAX11 prod, CAX21 dogfood)

```bash
# 1. Build is current (dist/cron/verify-audit-chain.js exists)
npm run build

# 2. Confirm a snapshot key is set in the host .env if you want snapshots
#    (a manual `demiurge verify-chain` does not need it). The timer signs with
#    AUDIT_SNAPSHOT_KEY, else SNAPSHOT_KEY, and writes to AUDIT_SNAPSHOT_DIR,
#    else config.backupPath. Since B6 the entries are sealed under the store
#    key (DEMIURGE_DB_KEY), and an account erasure scans every directory and
#    key either writer uses (src/repository/audit-snapshot-targets.ts).
grep -qE '^(AUDIT_SNAPSHOT_KEY|SNAPSHOT_KEY)=.' /root/demiurge/.env || echo 'WARN: no snapshot key; timer will verify-only'

# 3. Install the unit files (edit WorkingDirectory/EnvironmentFile first if the
#    checkout path differs on this host).
cp scripts/stone-verify-cron.service /etc/systemd/system/
cp scripts/stone-verify-cron.timer   /etc/systemd/system/

# 4. Enable + start the timer
systemctl daemon-reload
systemctl enable --now stone-verify-cron.timer

# 5. Verify it is scheduled and run once now
systemctl list-timers stone-verify-cron.timer --no-pager
systemctl start stone-verify-cron.service
journalctl -u stone-verify-cron.service --no-pager -n 30
```

A clean run logs `audit chain verified clean (epoch-aware)`. An integrity failure
logs `AUDIT CHAIN INTEGRITY FAILURE`, fires the `audit_chain_failure` webhook, and
exits 2 (the timer surfaces this in `systemctl status`). A clean chain whose
snapshot directory holds a snapshot-named file retention cannot classify logs
`audit snapshot retention kept files whose names it cannot classify` and exits 4.

## Manual check

```bash
demiurge verify-chain            # exit 0 clean, 2 on failure
# or, equivalently:
demiurge telemetry verify-audit-chain
```
