# Demiurge

**Trust-first memory for AI agents.**

Demiurge gives an AI agent durable memory across sessions, built on one inversion: every incoming memory is untrusted until it earns a place. The write path rejects by default, and storage requires positive evidence of quality. A memory an agent will act on is treated as a claim to be adjudicated, not a fact to be filed.

It speaks MCP and REST, stores to SQLite, embeds locally, encrypts at rest, and runs on a 4 GB ARM machine that costs about $6 a month.

The paper describing the design, its results and its corrections is in [`docs/paper/`](docs/paper/) and on [Academia.edu](https://independent.academia.edu/PrestonWinters3).

---

## What changed since the June 2026 release

This repository previously mirrored engine commit `bea5522` (June 2026). It now carries the engine as of December 2026. The main changes:

- **Agent writes need a reviewer.** Credentials carry a role. An `agent` credential can search and propose. Its writes are stored as proposals, and nothing it sends (source, confidence, validity dates, tags) is read as a trust input. A `reviewer` credential, the tenant or the operator must accept a proposal before it becomes a memory, and the decision is bound to a hash of the exact text that was read. A reviewer that edits a proposal cannot confirm its own edit. See [`docs/roles.md`](docs/roles.md).
- **Quarantine means never shown.** One trust predicate is applied on every read path in the engine's inventory of statements that read memories, each with a control test. Eight read paths that previously served quarantined or rejected rows are closed.
- **Every write door is screened.** Corrections and provenance fields now pass the same injection screen as new writes, and input is length-capped before it is screened.
- **Tenants are isolated end to end.** The tenant principal is carried from the transport to the database handle. Call sites that still lack one are listed in [`docs/principal-gaps.md`](docs/principal-gaps.md), and a check in the engine's CI keeps that list from growing.
- **Deletes reach derived copies.** Erasure reads the tenant back after it runs and rolls back if anything on its map survived. Restores refuse to bring back deleted memories. Every place a memory's content rests, and whether erasure reaches it, is listed in [`docs/erasure-reach.md`](docs/erasure-reach.md), including the places it does not reach yet.
- **The read side can decline.** The framing returned with every search can say a question is answerable, thin, or should be declined. The floors were derived from labeled control queries, not chosen by hand.
- **Telemetry keeps hashes, not questions.** Question text is stored only when diagnostic capture is explicitly enabled, and is blanked after seven days.
- **Audit hashes bind row and tenant identity** for writes since September 2026, and a reversible owner archive removes rows from retrieval without deleting them.

The full list is in [`docs/CHANGELOG.md`](docs/CHANGELOG.md).

## What this repository holds

The engine source (`src/`), its operational and benchmark scripts (`scripts/`), and its documentation (`docs/`), published under the curation rules of the engine's release script. The test suite (3,536 tests at this snapshot), the dataset-derived benchmark fixtures and the engine's internal records stay in the private engine repository, where they run in CI on every change.

Two consequences. The benchmark scripts run only once you supply the datasets yourself; the fixtures they expect are not here. And the optional calibrated adjudicator (off by default) reads its reason-code definitions from `data/track-a-eval/reason-code-definitions.md`, which is not published, so leave `CALIBRATED_ADJUDICATOR_ENABLED` unset.

## How it works

- **Write path.** Schema validation, a deterministic content and injection screen, local embedding (BGE-small-en-v1.5, 384 dimensions, ONNX), deduplication by exact hash and then cosine similarity at 0.97, and trust branching into auto-confirm, auto-store with a sampled spot check, quarantine, or reject. Conflicts can escalate to a vote among evaluator models from different providers.
- **Storage.** SQLite with sqlite-vec and FTS5. The store is encrypted whenever a key resolves, with ChaCha20-Poly1305 from the SQLite multiple-ciphers library. This is not the SQLCipher file format. A production start refuses to boot without `DEMIURGE_DB_KEY`.
- **Read path.** No model calls by default. The scorer adds vector similarity, normalized BM25 and an entity boost. Conflicting facts are resolved by when each was true, not when it was written, and unresolved conflicts are shown as conflicts. An optional read-time injection screen, off by default, inspects everything that enters the injected context.
- **Audit.** A per-tenant hash chain, with snapshots sealed under a key derived from the store key and signed.

## Roles

| Role | Held by | Reaches |
|---|---|---|
| operator | the deployment (shared key, admin token, stdio) | everything |
| tenant | a person | read, write, and review of its own quarantine |
| agent | a model | search, and add, which stores a proposal |
| reviewer | a person or model that reviews one tenant's store | list and decide proposals and quarantined rows |

A tenant's store is protected only if its agent holds an `agent` credential and nothing stronger. Details and limits are in [`docs/roles.md`](docs/roles.md).

## In daily use

The author has run Demiurge as his own working memory since spring 2026, across his engineering and writing. On 6 December 2026 that store held 8,384 memories. Almost every write in it comes from a trusted operator credential, so this use exercises storage, retrieval, audit and erasure far more than the agent-proposal path.

## Benchmarks

Full-corpus runs from 12 and 13 June 2026, answer model `gpt-4.1-mini`, judge `gpt-4o-mini`, no answer routing, through the engine's own ingest and extraction.

| Benchmark | Score | Basis |
|---|---|---|
| LOCOMO (full) | 57.3% | 882 of 1,540 scored (446 adversarial questions excluded, as is standard), commit `bea5522` |
| LongMemEval (full) | 48.0% | 240 of 500, commit `bea5522` |
| BEAM 100K | 45.9% | 400 questions, partial credit, commit `bea5522` with uncommitted changes in the working tree |
| BEAM 500K | 47.3% | 700 questions, partial credit, same run conditions as BEAM 100K |
| MemoryAgentBench (sh_6k) | 65.0% | 65 of 100, runner did not record a commit |
| CloneMem | 96.2% | 179 of 186, runner did not record a commit |

How to read these:

- **They describe the June engine.** The engine has changed since, and no benchmarks were re-run for this release.
- **Disclosed departures from a plain user call.** The BEAM runner capped each message at 1,800 characters. The MemoryAgentBench runner gave the dataset's facts synthetic, sequential validity times. The conversational runners pass each conversation's own date as "today" through a documented option.
- **Earlier figures are retracted.** The April 2026 scores (LOCOMO 60.2%, LongMemEval 62.4%, BEAM 100K 62.7%) came from benchmark-only paths, such as offline pre-extracted facts and routing to a second answer model. [`docs/CHEAT_LOG.md`](docs/CHEAT_LOG.md) lists every path we removed and the rules that now govern published numbers.
- **Product and safety suites** (paraphrase 91.9%; injection 200/200; identity spoofing 150/150; encryption at rest 52/53) and their qualifications are reported in the paper. The attribution figure of 39.6% and the calibration error of 0.100 published earlier are retired. The first measured the harness, not the engine. The second came from one synthetic fixture.

## Quick start

```bash
git clone https://github.com/Preston2012/demi.git
cd demi
bash scripts/setup.sh        # deps, build, and the BGE-small ONNX model
# edit .env: DEMIURGE_API_KEY (min 32 chars), DEMIURGE_DB_KEY (openssl rand -hex 32)
docker compose up
```

Single container, one process, binds to localhost. Running from source (`npm start`) requires Node.js 24.7 or later; the Docker image brings its own runtime. Without the ONNX model, Demiurge falls back to lexical-only search.

### Connect an MCP client

Streamable HTTP is served at `/mcp` and takes the token in an `Authorization: Bearer` header. For example, with Claude Code:

```bash
claude mcp add demiurge --transport http https://your-domain.com/mcp \
  --header "Authorization: Bearer YOUR_TOKEN"
```

A token in the query string is accepted only when opening the SSE stream (`GET /sse?token=...`), for clients that cannot set headers; every other path needs the header, so tokens stay out of proxy logs. A client that can do neither needs a proxy that adds the header.

Give a model an `agent` credential, not the operator key.

## Security

See [`SECURITY.md`](SECURITY.md) for the encrypted-store boundary, what still leaves in plaintext and why, and how to report a vulnerability.

## License

MIT. See [`LICENSE`](LICENSE).

A request, not a license term: please do not use this code or its documentation to train AI models.

## Author

**Preston Winters** · [@Preston2012](https://github.com/Preston2012) · [Academia.edu](https://independent.academia.edu/PrestonWinters3)
