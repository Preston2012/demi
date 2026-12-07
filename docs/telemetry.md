# Telemetry operator guide (Wedge 1.5)

This guide is for operators running demiurge in production. It explains
what telemetry the engine captures, where it goes, how to inspect it,
and the security knobs that govern it.

Telemetry is **OFF by default**. Enabling it costs measurable but
bounded overhead and writes to a separate database file.

## Enabling

Set in `.env` (or your secrets manager / `systemd EnvironmentFile=`):

```
TELEMETRY_ENABLED=true
TELEMETRY_DB_PATH=./data/telemetry.db   # default
```

Restart the engine. Telemetry tables are created on first boot via
`src/telemetry/migrations.ts`.

If `TELEMETRY_ENABLED` is unset or false, all instrumentation hooks
no-op (the call sites still execute but the writer is a sink).

## What gets captured

Twelve tables, all in the sidecar `telemetry.db`. Schemas in
[`src/telemetry/migrations.ts`](../src/telemetry/migrations.ts).

| Table                 | What it records                                |
| --------------------- | ---------------------------------------------- |
| `traces`              | Root request envelopes (search, answer, write) |
| `spans`               | Nested timing spans per trace                  |
| `decisions`           | Engine decision points (routing, gating)       |
| `conflicts`           | Detected information conflicts (read & write)  |
| `refusals`            | Refusal events from both gates                 |
| `llm_calls`           | Per-call LLM cost, tokens, latency             |
| `cache_events`        | Hit/miss/evict across all four cache layers    |
| `auth_events`         | Auth attempts (success and failure)            |
| `rate_limit_events`   | Rate-limit hits and 429 responses              |
| `errors`              | Unhandled / handled-but-logged errors          |
| `deprecation_events`  | Use of deprecated APIs                         |
| `bodies`              | Redacted request/response bodies (sampled)     |

Bodies are redacted via [`src/security/redact.ts`](../src/security/redact.ts)
before persistence. See "Redaction" below.

## Storage layout

- Telemetry lives in a separate SQLite database from the engine state
  (the AMB). They never share a file.
- Default path: `./data/telemetry.db`, overridable via
  `TELEMETRY_DB_PATH`.
- The DB is **not** SQLCipher-encrypted by default. Treat it as
  sensitive (it can contain redacted-but-still-revealing
  request/response excerpts). Mount it on encrypted-at-rest storage,
  back it up separately from the AMB.
- WAL is enabled (`TELEMETRY_WAL_MODE=true`, default).

## CLI inspection

```
demiurge telemetry <subcommand> [flags]
```

Subcommands wired in
[`src/cli/telemetry-commands.ts`](../src/cli/telemetry-commands.ts):

- `show-traces`, recent root traces with timing and outcome
- `show-decisions`, recent decision events
- `show-refusals`, recent refusal events from read or write gates
- `show-cost`, LLM cost aggregation over a window
- `show-errors`, recent error events grouped by kind
- `show-cache-rates`, hit/miss ratios per cache layer
- `show-rate-limits`, recent 429s and rate-limited users
- `prune-old --days N`, drop telemetry older than N days, the same prune
  the engine runs on its own (see Retention), with rows removed per table
- `export --out PATH`, copy the live store under the store key (see Retention)
- `verify-encryption`, sanity-check that the AMB's encryption is
  active (read-only probe)
- `verify-audit-chain`, verify the AMB hash chain for tamper detection

`bin/demiurge` is the operator-facing wrapper; it execs the compiled
CLI from `dist/cli/index.js`. Build (`npm run build`) before invoking.

## REST admin surface

All admin routes require `Authorization: Bearer $ADMIN_TOKEN` and are
defined in [`src/rest/admin-routes.ts`](../src/rest/admin-routes.ts):

- `GET /admin/telemetry/traces`
- `GET /admin/telemetry/decisions`
- `GET /admin/telemetry/refusals`
- `GET /admin/telemetry/cost`
- `GET /admin/telemetry/errors`
- `GET /admin/telemetry/cache-rates`
- `GET /admin/security/rate-limits`
- `POST /admin/telemetry/prune` (body: `{ "days": N }`)

`ADMIN_TOKEN` is validated by
[`src/security/auth.ts`](../src/security/auth.ts) with constant-time
comparison. A missing token returns 401; a present-but-wrong token
returns 403.

## Prometheus metrics

`GET /metrics` exposes counters and histograms in Prometheus
exposition format.

**It requires authentication by default, and it always did.** This page used to
say the endpoint was open by default. It never was: the global `onRequest` auth
hook answers 401 before the route runs, so the flag that was supposed to make it
public had no effect in either position. Verified on production: `/metrics` with
the API key returns 200, without it 401.

Authentication here means the same credential as the rest of the API, the
`DEMIURGE_API_KEY` or a client token. It is NOT the `ADMIN_TOKEN` gate that
`/admin/*` uses. Admin-scoping this route is not currently possible, because the
global hook in front of it does not accept the admin token, so demanding both
would make the endpoint unreachable rather than tighter.

To let an internal Prometheus scrape it without a credential, opt out
explicitly:

```
PROMETHEUS_REQUIRE_AUTH=false
```

That exempts `/metrics` and nothing else. `/admin/*`, `/api/v1/*` and every
other path still authenticate, and a path that merely begins with `/metrics`
is not exempt. All four of those statements are asserted in
`tests/integration/metrics-auth.test.ts`.

## Rate limiting

Per-user token bucket implemented in
[`src/security/rate-limit.ts`](../src/security/rate-limit.ts). Defaults:

| Limit kind | Default | Env override               |
| ---------- | ------- | -------------------------- |
| Reads      | 60/min  | `RATE_LIMIT_READ_PER_MIN`  |
| Writes     | 30/min  | `RATE_LIMIT_WRITE_PER_MIN` |
| Ingest     | 5/min   | `RATE_LIMIT_INGEST_PER_MIN`|

Burst capacity is 2x the per-minute rate. Excess requests get HTTP 429
with `Retry-After` set to the seconds until next available token.

Rate-limit events are written to the `rate_limit_events` table; query
via `demiurge telemetry show-rate-limits` or
`GET /admin/security/rate-limits`.

## Audit chain integrity

The AMB writes form a hash chain (each write's hash includes the prior
write's hash). Tampering breaks the chain and is detectable.

A systemd timer runs the chain verifier hourly:

- `scripts/stone-verify-cron.sh`, the verifier itself
- `scripts/stone-verify-cron.service`, systemd unit
- `scripts/stone-verify-cron.timer`, systemd timer

On verification failure the unit calls
[`src/cron/verify-audit-chain.ts`](../src/cron/verify-audit-chain.ts),
which dispatches a webhook alert (see below).

Manual run: `demiurge telemetry verify-audit-chain`.

## Webhook alerting

Five alert kinds are dispatched via
[`src/security/alert-webhook.ts`](../src/security/alert-webhook.ts):

- `audit_chain_broken`
- `encryption_disabled`
- `rate_limit_spike`
- `auth_failure_burst`
- `refusal_spike`

Configure with:

```
WEBHOOK_URL=https://your-incident-channel.example.com/hook
WEBHOOK_SECRET=<random hex, used for HMAC-SHA256 signing>
```

Every dispatch is signed with `X-Demiurge-Signature: sha256=<hex>`
over the request body using `WEBHOOK_SECRET`. The receiver must verify
the signature before acting on the payload.

If `WEBHOOK_URL` is unset, alerts are logged via pino at `warn` level
instead of dispatched.

## Retention

The engine applies it itself (S324). At boot and every 24 hours after, it
deletes telemetry older than `TELEMETRY_RETENTION_DAYS` (default 7) from
every table, children first, in one transaction, on the store's own handle
(which zeroes freed content as it frees it), and logs
`Telemetry retention sweep` with the rows removed per table, zeros included.
Rows, not bytes: SQLite keeps freed pages for reuse, so the file does not
shrink and its size is no measure of whether the prune ran. No external job
is needed, and none should prune the store.

For an ad-hoc prune, the CLI (`demiurge telemetry prune-old --days 14`) and
the REST endpoint (`POST /admin/telemetry/prune` with `{ "days": 14 }`) run
the same prune and return the same per-table counts.

To archive the store before rows age out, ask the engine for a copy:

```bash
demiurge telemetry export --out /path/telemetry-export.db
# in the Docker deployment:
docker exec demiurge node dist/cli/index.js telemetry export --out /tmp/telemetry-export.db
```

It writes a `VACUUM INTO` copy of the live store under the store key, reads
it back (no plaintext header, a keyless open fails, `quick_check` passes),
sets it to 0600, and prints JSON with the source path, the copy, and rows per
table. It refuses, and leaves no file, with no store key (the copy would be
plaintext), with telemetry off, with a missing store, or when `--out` exists.

## Overhead

The Phase 2 lock gate measured telemetry overhead at well under the
3.5% budget on LOCOMO mini. If you observe higher overhead in your
deployment, the most common cause is unsampled body capture on
high-throughput endpoints. Adjust `TELEMETRY_BODY_SAMPLE_RATE` (0.0 to
1.0, default 0.1).

## Redaction

[`src/security/redact.ts`](../src/security/redact.ts) strips known
secret-shaped substrings (API keys, bearer tokens, JWTs, email
addresses with adjacent context) from any body before it lands in
`bodies`. Redaction is applied at write time; no raw bodies are
persisted.

Operators should still treat `telemetry.db` as containing sensitive
data, redaction is best-effort, not a guarantee against information
disclosure to anyone with read access to the file.

## Disabling

Set `TELEMETRY_ENABLED=false` (or unset) and restart. Existing
`telemetry.db` stays where it is (the engine simply stops writing to it).
Delete the file manually if you want to reclaim disk.
