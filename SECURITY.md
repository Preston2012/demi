# Security Policy

## Supported versions

demiurge does not yet ship versioned releases. Only `main` receives
security updates.

| Version | Supported          |
| ------- | ------------------ |
| `main`  | Yes                |
| Tags    | None published yet |

Once a `1.0.0` tag exists, this table will reflect the supported window
(intended policy: latest minor + one prior minor, plus the current
major).

## Reporting a vulnerability

Email `preston@baseline.marketing` with the subject line
`SECURITY: demiurge`. Include:

- A description of the issue and the impact you observed.
- The minimum reproducer you can produce (commit SHA, command, input).
- Whether the issue has been disclosed elsewhere.

You will receive an acknowledgment within **48 hours**. Please do not
open a public GitHub issue for a suspected vulnerability.

If `preston@baseline.marketing` does not respond within 7 days, file a
GitHub Security Advisory through the repository's Security tab as a
fallback.

## Disclosure policy

demiurge follows a **90-day coordinated disclosure** window from the
date of acknowledgment:

- A fix is targeted within the window appropriate to severity (see
  [`docs/security/disclosure.md`](docs/security/disclosure.md) for the
  full severity matrix).
- A public advisory is published via GitHub Security Advisory and, where
  applicable, a CVE is requested.
- Reporters are credited by name in the advisory unless they opt out.
- Embargoes are honored for active coordinated disclosure with other
  affected projects.

## Scope

In scope:

- The engine code under `src/`.
- The packaged CLI (`bin/demiurge`, `src/cli/`).
- The REST admin API (`src/rest/`).
- The MCP adapter (`src/mcp/`).
- The telemetry subsystem (`src/telemetry/`, `src/security/`).
- The bundled SBOM tooling and CI configuration that affects what ships.

Out of scope:

- Vulnerabilities in third-party dependencies - please report those to
  the upstream maintainers. demiurge tracks production dependency CVEs
  via `npm audit` in CI and the policy in
  [`docs/security/dependency-policy.md`](docs/security/dependency-policy.md).
- GitHub Actions workflow issues outside this repository's own
  `.github/workflows/`.
- Findings that require physical access to a deployment.
- Social engineering of maintainers or operators.
- Denial of service from a malicious operator with full admin
  credentials (the trust boundary stops at the admin token).

## Cryptographic notes

- The on-disk store is encrypted whenever a store key resolves: from
  `DEMIURGE_DB_KEY`, or from the vault key source when `VAULT_ENABLED` and
  `VAULT_DB_ENCRYPTION_ENABLED` are both set. With `NODE_ENV=production`
  the engine refuses to boot without `DEMIURGE_DB_KEY` unless `DB_PATH` is
  `:memory:`. The cipher is the default of `better-sqlite3-multiple-ciphers`:
  ChaCha20-Poly1305, with Poly1305 as the MAC and PBKDF2-SHA256 at 64,007
  iterations. Verified by reading `PRAGMA cipher`, `PRAGMA kdf_iter` and
  `PRAGMA legacy` off the running production and dogfood databases, not off
  a locally built one. The code sets `cipher_compatibility = 4` in
  `src/db/cipher-open.ts`, but that pragma only parameterizes the
  `sqlcipher` scheme and does not select it, so the files are NOT in
  SQLCipher format and SQLCipher CLI tooling cannot open them.
  `openCipherDb` refuses a key that is not 64 hex characters before it
  reaches the pragma. Key rotation is documented at
  [`docs/security/key-rotation.md`](docs/security/key-rotation.md).
- `:memory:` databases are not encrypted (they never touch disk).
- Webhook alerts are signed with HMAC-SHA256 using `WEBHOOK_SECRET`.

### The encrypted-store boundary

Text a user wrote, or a model wrote about it, leaves the store through
several doors. One policy covers them, in `src/security/egress.ts`: the text
stays in a store opened under the store key, or it is sealed under a key
derived from the store key, or it is replaced by a hash.

- **Sidecar stores.** `telemetry.db` (the question, an excerpt of each claim
  retrieved for it) and `cache.db` (claims extracted from a conversation,
  episode titles and summaries) open under the store key. Boot hands the
  resolved key to the cache, and refuses a keyed production boot whose
  cache or telemetry file on disk is plaintext, naming the file and the fix.
  Outside production it warns and opens the plaintext cache.
- **Audit snapshots.** The engine timer and the verify-audit-chain cron
  write snapshots of every tenant's audit rows. Since B6 the entries are
  sealed with AES-256-GCM under an HKDF-SHA256 subkey of the store key, the
  file is signed with HMAC-SHA256 over its whole body (ciphertext included)
  using `SNAPSHOT_KEY`, or `AUDIT_SNAPSHOT_KEY` for the cron, and written
  with mode 0600. Each file names its tenants by keyed tag, so an erasure
  finds a tenant's files without opening them and removes every file that
  carries the tenant, in every directory and under every key either writer
  uses. A file whose signature does not verify is named in the erasure
  result and kept, because deleting it would destroy the evidence. With no
  store key a snapshot keeps chain links only (hashes, timestamps, actions).
  Since S324 both writers go through one write path that writes a snapshot
  only when the chain head (lastHash and chain length) differs from the
  newest verified snapshot in the directory, and after each write keeps the
  newest per UTC hour for 48 hours, per UTC day for 30 days, per ISO week for
  26 weeks and per UTC month for 12 months, always including the newest
  (`AUDIT_SNAPSHOT_RETENTION`). A snapshot-named file retention cannot
  classify is kept and named.
- **Telemetry retention and archive copies.** The engine deletes telemetry
  older than `TELEMETRY_RETENTION_DAYS` (default 7) at boot and daily, and
  logs rows removed per table. `demiurge telemetry export` writes the archive
  copy with `VACUUM INTO` under the store key and refuses to leave a
  plaintext copy (S324).
- **Process logs.** The logger censors the fields `claim`, `rawClaim`,
  `content`, `details`, `title`, `summary`, `entityNames` and
  `responseSnippet` to a hash, at the top level and one level down. The
  call sites found logging a query, extracted terms, an episode title or
  subject, a model reply, or a free-text reason pass them through the hash
  helpers in `src/config/content-capture.ts`.
  `DEMIURGE_BENCH_CONTENT_CAPTURE` puts the text back for a bench, and boot
  refuses it under `NODE_ENV=production` without
  `DEMIURGE_ALLOW_CONTENT_CAPTURE`.
- **Exhaust files.** The Thompson shadow log, the abstention gate line and
  the adjudication corpus write hashes in place of query, claim, rationale
  and rule-hit text.
- **Telemetry redaction.** `src/security/redact.ts` removes secrets (by key
  name and value prefix) from request and response bodies passed to
  `recordBody`, and nothing in the engine calls `recordBody` today. It does
  nothing to claim or query text. The content columns of `telemetry.db` are
  protected by the store key, not by redaction.
- `scripts/check-content-capture.mjs` fails CI when a writer named there
  loses its guard, when the logger censor is removed, or when boot stops
  configuring the sidecars.

### What still leaves in plaintext, and why

- **The owner's export.** `GET /api/v1/export` and the MCP `brain_export`
  tool return the caller's own memories as JSON. That is the user's right to
  a copy; protecting it in transit is the deployment's TLS.
- **Model providers.** Extraction, episode titles, consensus and the
  adjudicator send claim text to the configured provider. That is the
  processing the engine exists to do, governed by the provider choice and
  the spend ledger, not storage.
- **Provider error text.** The LLM client's error messages carry up to 200
  characters of the provider's response body, which can echo the prompt.
  They reach the log stream through `err` fields, and the adjudication
  corpus keeps each provider attempt's error string.
- **Operator scripts run by hand.** `scripts/export-brain.sh` writes the
  export to a file in the working directory. The scripts under
  `scripts/research/` read a real store and write claim spans for labelling;
  their candidates file is ignored by git so it cannot be committed by
  accident. `scripts/backup.sh` uses the stock `sqlite3` CLI, which cannot
  open a keyed store; on an unkeyed store it copies plaintext into an
  unencrypted tarball. The sealed backup path is
  `src/security/backup/local-backup.ts`.
- **Subject names in two log lines.** With `DEMIURGE_CARDINALITY_CENSUS`
  on (it is off by default) the census logs the canonical subjects it
  promotes, at info. Subjects are keys rather than claims, and `subject` is
  too common a field name to censor everywhere.
- **Copies made outside the engine.** Rotated log files, snapshot archives,
  and telemetry archives made before S324 by host tooling outside this
  repository (those read a plaintext host file with the stock `sqlite3`).
  The engine cannot reach them.
- **Snapshots written before B6.** Format 1 snapshots stay plaintext on disk
  until `scripts/migrate-audit-snapshots.ts` seals or purges them. Erasure
  still reaches them.
- **Unkeyed deployments.** Without a store key (non-production, or
  `DB_PATH=:memory:`), the store and its sidecars are plaintext and
  snapshots are chain-only.
- **`cache.db` and erasure.** The cache is keyed but has no tenant column,
  so an erasure does not reach it. `docs/erasure-reach.md` keeps that list.
