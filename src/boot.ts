import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { FastifyInstance } from 'fastify';
import { loadConfig, createLogger } from './config.js';
import type { Config } from './config.js';
import type { IMemoryRepository } from './repository/interface.js';
import { SqliteMemoryRepository } from './repository/sqlite/index.js';
import { initialize as initializeEmbeddings, dispose as disposeEmbeddings } from './embeddings/index.js';
import { createCoreDispatch } from './core/dispatch.js';
import { initStorage } from './telemetry/index.js';
import { StoneStore } from './stone/index.js';
import { TemporalStore } from './temporal/index.js';
import type { CoreDispatch } from './core/dispatch.js';
import { startMcpServer } from './mcp/index.js';
import { createRestServer } from './rest/index.js';
import { openCipherDb } from './db/cipher-open.js';
import { snapshotWriteLogFields, writeSnapshotIfChanged } from './repository/audit-snapshot-writer.js';
import { engineSnapshotTarget, erasureSnapshotTargets } from './repository/audit-snapshot-targets.js';
import { assertWebhookConfig } from './security/alert-webhook.js';
import { bootApplyWeightTuner } from './learn/weight-tuner.js';
import { AuditAction } from './schema/audit.js';
import { dirname, join } from 'node:path';

import { applyPendingErasures, erasureDataDir } from './security/erasure-ledger.js';
import { pruneExhaustArtifacts } from './security/exhaust-retention.js';
import { sweepTelemetryRetention } from './telemetry/retention.js';
import { assertContentCaptureOffInProduction } from './config/content-capture.js';
import { configureSharedCache } from './cache/cache-store.js';
import { assertSidecarsCiphered } from './security/sidecar-stores.js';
import { bindVault, DefaultLocalVault } from './security/vault/index.js';
import { makeKeySource, resolveStoreKey } from './security/vault/store-key.js';
import type { KeySource } from './security/vault/index.js';
import { availableProviders } from './llm/provider-availability.js';
import { loadFrom as loadSpendLedger } from './llm/spend-ledger.js';
import { offByDefault } from './config/flag-defaults.js';
import { censusPromotions } from './write/cardinality-census.js';
import { installCensusPromotions, getCensusPromotions } from './write/subject-cardinality.js';

/**
 * Demiurge runtime handle.
 * Returned by boot() for testing and signal handler wiring.
 */
export interface Runtime {
  config: Config;
  repo: IMemoryRepository;
  dispatch: CoreDispatch;
  mcpServer: Server;
  restServer: FastifyInstance;
  shutdown(): Promise<void>;
}

/**
 * Boot the Demiurge system.
 *
 * Initialization order:
 * 1. Config (Zod + env vars)
 * 2. SQLite repository (DB, migrations, sqlite-vec, FTS5)
 * 3. Embeddings (ONNX model preload, non-fatal if missing)
 * 4. Core dispatch (wires retrieval, write, inject, learn layers)
 * 5. MCP server (stdio transport)
 * 6. REST server (Fastify on localhost)
 *
 * On failure: rolls back everything that was initialized.
 */
export async function boot(): Promise<Runtime> {
  const config = loadConfig();
  const log = createLogger('boot');
  log.info('Demiurge boot starting');

  // Flag dependency validation (N-2: REEXTRACT requires STONE)
  if (process.env.REEXTRACT_ENABLED === 'true' && process.env.STONE_ENABLED !== 'true') {
    throw new Error('REEXTRACT_ENABLED requires STONE_ENABLED=true. STONE tables must exist for re-extraction.');
  }

  // W4 Track E: validate LLM provider availability at boot. Detect which
  // provider API keys are configured and log the set once. With zero keys the
  // engine cannot answer anything, so fail loudly here rather than lazily at
  // first query. Every cell chain is filtered to this set at call time, so a
  // single-vendor deployment (e.g. Claude-only, brain #3019) still resolves.
  const providers = availableProviders();
  if (providers.size === 0) {
    throw new Error(
      'No LLM provider API keys configured. Set at least one of ANTHROPIC_API_KEY, OPENAI_API_KEY, ' +
        'GOOGLE_API_KEY, XAI_API_KEY, DEEPSEEK_API_KEY, MISTRAL_API_KEY.',
    );
  }
  log.info({ providers: [...providers] }, 'LLM providers configured');

  // S293. THE SPEND CAPS HOLD ACROSS RESTARTS. spend-ledger.ts keeps its totals
  // in the process, and its own comment says to seed them from the ledger at
  // start-up or the cap resets with every process. Nothing did: loadFrom was
  // called by one research script and the unit test, never here, so on both
  // live hosts every restart set recorded spend back to zero. Seeded here,
  // before any caller can acquire a key, and only for the current month.
  const spendLedgerPath = process.env.DEMIURGE_SPEND_LEDGER;
  if (spendLedgerPath) {
    const rows = loadSpendLedger(spendLedgerPath);
    log.info({ path: spendLedgerPath, rowsThisMonth: rows }, 'Spend ledger seeded for this month');
  } else {
    log.warn(
      'DEMIURGE_SPEND_LEDGER is unset: spend is not recorded durably, so every restart starts the ' +
        'monthly caps from zero. Set it to a path in persistent storage.',
    );
  }

  // A8: fail-closed webhook configuration. If WEBHOOK_URL is set, the
  // receiver MUST be able to verify signatures via WEBHOOK_SECRET. Boot
  // throws here rather than silently shipping unsigned alerts into a
  // production pipeline. Set ALLOW_UNSIGNED_WEBHOOKS=true for local dev.
  assertWebhookConfig();

  // S291 / F-007: content capture puts the user's own question and claim text
  // into append-only files that no erasure reaches. A bench host arming it is
  // deciding about its own fixtures; a production host arming it is deciding
  // about everybody else's, so this refuses rather than warns.
  assertContentCaptureOffInProduction(log);

  let repo: SqliteMemoryRepository | null = null;
  let embeddingsLoaded = false;
  let mcpServer: Server | null = null;
  let restServer: FastifyInstance | null = null;
  let snapshotTimer: ReturnType<typeof setInterval> | null = null;
  let exhaustSweepTimer: ReturnType<typeof setInterval> | null = null;
  let telemetrySweepTimer: ReturnType<typeof setInterval> | null = null;

  try {
    // 0. W4.5 Vault: resolve the KeySource BEFORE repo.initialize() so the
    // DB encryption key can be sourced from disk / env / kms before the
    // SQLCipher pragmas run. When VAULT_ENABLED=false this block is a
    // no-op and the S50 DEMIURGE_DB_KEY env path keeps working unchanged.
    let resolvedKeySource: KeySource | null = null;
    if (config.vaultEnabled) {
      resolvedKeySource = makeKeySource(config.vaultKeySource, config.vaultKeyDir);
      // S324: the one resolver; the CLI opens the stores through it too.
      config.dbEncryptionKey = resolveStoreKey(config, resolvedKeySource);
      log.info(
        { source: resolvedKeySource.sourceName, dbEncryption: config.vaultDbEncryptionEnabled },
        'Vault KeySource resolved',
      );
    }

    // 0b. B6: the sidecar stores open under the store key the step above
    // resolved. The cache used to read DEMIURGE_DB_KEY from the environment
    // and nothing else, so a vault-keyed deployment wrote a plaintext cache of
    // its users' extracted claims beside an encrypted store. Hand it the key,
    // then refuse a keyed production boot whose sidecar file on disk is
    // plaintext, before anything writes to it.
    configureSharedCache({ dbEncryptionKey: config.dbEncryptionKey });
    assertSidecarsCiphered(config, log);

    // 1. Database + migrations
    repo = new SqliteMemoryRepository(config);
    await repo.initialize();
    log.info('SQLite repository initialized');

    // 1-0. S291 / F-007: apply the erasure ledger before the engine serves
    // anything. restoreBackup lays the ledger down and cannot do more than
    // that, because it holds a data directory and no database handle, so this
    // is where a restore from before an account erasure stops resurrecting the
    // tenant. The vault does the same thing with its tombstones at load.
    //
    // A failure here stops the boot on purpose: an engine that could not
    // re-apply an erasure would come up serving the tenant who asked to be
    // forgotten, and the operator needs to hear that as a refusal rather than
    // read it later in a log line.
    const erasureDir = erasureDataDir(config.dbPath);
    if (erasureDir !== null) {
      const erasureApplied = await applyPendingErasures(erasureDir, repo, config.erasureLedgerRetentionDays, log);
      if (erasureApplied.ledgerEntries > 0) {
        log.info({ ...erasureApplied }, 'Erasure ledger applied');
      }
    }

    // 1a-0. Packet H tier 1d, gate 2: derive extra single-valued subjects from
    // the store. Default OFF; the hardcoded registry is a floor the census can
    // only widen, never lower. Run once at boot rather than per-write: the
    // census is a full scan of current rows, and a cardinality that changed
    // mid-process would make two identical writes behave differently.
    if (offByDefault(process.env.DEMIURGE_CARDINALITY_CENSUS)) {
      try {
        const promotions = censusPromotions(repo.getDatabase());
        installCensusPromotions(promotions);
        log.info({ promoted: [...getCensusPromotions()] }, 'cardinality census applied');
      } catch (err) {
        // A census failure must not stop the engine booting: the fallback is
        // the hardcoded registry, which is the behaviour with the flag off.
        log.warn({ err }, 'cardinality census failed, falling back to the hardcoded registry');
      }
    }

    // 1a. W4.5 Vault: bind the provider AFTER repo.initialize(), the vault
    // writes to a JSONL file, not the DB, so it doesn't need the handle.
    if (config.vaultEnabled && resolvedKeySource) {
      const vaultPath = config.vaultFilePath ?? join(dirname(config.dbPath), 'vault.jsonl');
      const provider = new DefaultLocalVault(resolvedKeySource, vaultPath);
      bindVault(provider, resolvedKeySource);
      log.info({ vaultPath, provider: provider.providerName }, 'Vault provider bound');
      try {
        await repo.appendAuditLog(
          {
            memoryId: null,
            action: AuditAction.VAULT_KEY_SOURCE_LOADED,
            details: JSON.stringify({
              source: resolvedKeySource.sourceName,
              dbEncryption: config.vaultDbEncryptionEnabled,
              extractionDetection: config.vaultExtractionDetectionEnabled,
              injectionDetection: config.vaultInjectionDetectionEnabled,
              provider: provider.providerName,
            }),
          },
          'system',
        );
      } catch (err) {
        log.error({ err }, 'Failed to write vault-key-source-loaded audit entry');
      }
    }

    // Wedge 1.5 Phase 2: initialize telemetry storage (no-op when TELEMETRY_ENABLED=false)
    initStorage({
      dbPath: config.telemetryDbPath,
      enabled: config.telemetryEnabled,
      flushIntervalMs: config.telemetryFlushIntervalMs,
      ringBufferSize: config.telemetryRingBufferSize,
      dbEncryptionKey: config.dbEncryptionKey,
    });
    // C-14/WC-11: body capture stores (redacted) request/response bodies in
    // the telemetry DB. That must never be a silent state. Warn on the
    // config-schema value, whose z.coerce.boolean() mis-parse means ANY set
    // value (including 'false') trips it: deliberately loud until WC-1
    // fixes the parse; the capture path itself uses the strict parse.
    if (config.telemetryBodyCapture) {
      log.warn(
        'TELEMETRY_BODY_CAPTURE is set: request/response bodies are captured ' +
          '(redacted) into the telemetry DB when the value is exactly "true". ' +
          'Unset it unless you are debugging.',
      );
    }

    // 1b. STONE store, A4 (S71): always initialized. Audit log integrity is
    // structural; can't be gated on env. STONE_ENABLED retained as a feature
    // flag for retrieval-side expansion (compression-router, episode boost),
    // not store existence.
    const stoneStore: StoneStore = new StoneStore(repo.getDatabase());
    log.info('STONE store initialized (A4: unconditional)');

    // 1c. Temporal event store (hardcoded ON S69, every bench profile set
    // TEMPORAL_ENABLED='true', so this is the validated production state).
    const temporalStore: TemporalStore = new TemporalStore(repo.getDatabase());
    log.info('Temporal event store initialized');

    // 2. Embedding model (non-fatal, degrades to lexical-only + hash dedup)
    try {
      await initializeEmbeddings(config.modelPath);
      embeddingsLoaded = true;
      log.info('Embedding model loaded');
    } catch (err) {
      log.warn({ err }, 'Embedding model not loaded, vector search disabled');
    }

    // 2b. B1c: weight tuner auto-apply (flag-gated, OFF by default).
    // Runs the offline analyzer against the trace DB and applies
    // recommendations through three safety gates: minSampleSize (default
    // 500), minConfidence (default 'medium'), maxDeltaPerComponent
    // (default 0.05). Mutates the in-process `config` weights only -
    // does NOT modify any file on disk. A single audit-log entry
    // records the deltas for forensic visibility.
    if (process.env.WEIGHT_TUNER_AUTO_APPLY === 'true') {
      log.warn(
        { window: process.env.WEIGHT_TUNER_WINDOW_DAYS ?? '7' },
        'WEIGHT_TUNER_AUTO_APPLY=true, boot will scan telemetry and may shift retrieval weights',
      );
      const tunerResult = bootApplyWeightTuner(
        {
          lexicalWeight: config.lexicalWeight,
          vectorWeight: config.vectorWeight,
          provenanceWeight: config.provenanceWeight,
          freshnessWeight: config.freshnessWeight,
          confirmedBonus: config.confirmedBonus,
          contradictionPenaltyBase: config.contradictionPenaltyBase,
          contradictionPenaltyMax: config.contradictionPenaltyMax,
          freshnessHalfLifeDays: config.freshnessHalfLifeDays,
        },
        config.telemetryDbPath,
        (path) => {
          // W4.5: when DB encryption is on, the snapshot reader must apply
          // the same SQLCipher key pragmas as the main repo (S50 dialect),
          // otherwise the readonly open fails on an encrypted telemetry DB.
          // S102: via openCipherDb, the single definition of the dialect.
          return openCipherDb(path, {
            readonly: true,
            key: path === ':memory:' ? undefined : config.dbEncryptionKey,
          });
        },
      );
      for (const line of tunerResult.audit) log.info({ tuner: true }, line);
      if (tunerResult.changed) {
        // Apply the merged weights in-process so dispatch picks them up.
        config.lexicalWeight = tunerResult.applied.lexicalWeight;
        config.vectorWeight = tunerResult.applied.vectorWeight;
        config.provenanceWeight = tunerResult.applied.provenanceWeight;
        config.freshnessWeight = tunerResult.applied.freshnessWeight;
        config.confirmedBonus = tunerResult.applied.confirmedBonus;
        config.contradictionPenaltyBase = tunerResult.applied.contradictionPenaltyBase;
        config.contradictionPenaltyMax = tunerResult.applied.contradictionPenaltyMax;
        config.freshnessHalfLifeDays = tunerResult.applied.freshnessHalfLifeDays;
        try {
          await repo.appendAuditLog(
            {
              memoryId: null,
              action: AuditAction.WEIGHT_TUNER_APPLIED,
              details: JSON.stringify({ applied: tunerResult.applied, audit: tunerResult.audit }),
            },
            'system',
          );
        } catch (err) {
          log.error({ err }, 'Failed to write weight-tuner audit entry (config still applied)');
        }
      }
    }

    // 3. Core dispatch
    const dispatch = createCoreDispatch(repo, config, stoneStore, temporalStore);
    log.info('Core dispatch ready');

    // 4. MCP server (stdio)
    mcpServer = await startMcpServer(dispatch);
    log.info('MCP server started on stdio');

    // 5. REST server (localhost) + SSE MCP transport
    const restResult = await createRestServer(dispatch, config);
    restServer = restResult.app;
    const sseManager = restResult.sseManager;
    log.info({ host: config.host, port: config.port }, 'REST server listening (SSE + Streamable HTTP MCP enabled)');

    // 6. Snapshot scheduler (if key configured)
    let lastSnapshotAt: string | null = null;
    const snapshotTarget = engineSnapshotTarget(config);
    if (snapshotTarget) {
      const intervalMs = config.auditSnapshotIntervalHours * 3600000;
      const takeSnapshot = async () => {
        try {
          // R29 WB-4 (F-D6-2): snapshot the REAL chain, gated on any-chain
          // activity so empty instances never sign an empty payload. The
          // snapshot covers every user's entries (createSnapshot signs the
          // whole body), not just 'system'.
          //
          // B6: sealed under the store key resolved in step 0, so the vault
          // key source reaches the snapshot the same way it reaches the store.
          // With no store key the snapshot is chain-only.
          //
          // S324: the cron's write path, so a snapshot is written only when
          // the chain moved since the newest file in the directory (the cron
          // shares it on prod), and retention runs after each write.
          const entries = await repo!.getAllAuditEntries();
          const written = writeSnapshotIfChanged(entries, snapshotTarget, {
            storeKey: config.dbEncryptionKey,
            verifyKeys: erasureSnapshotTargets(config).keys,
            policy: config.auditSnapshotRetention,
          });
          if (written.written) lastSnapshotAt = new Date().toISOString();
          if (written.reason !== 'empty-chain') {
            log.info(
              { lastSnapshotAt, ...snapshotWriteLogFields(written) },
              written.written ? 'Audit snapshot saved' : 'Audit snapshot not written, chain unchanged',
            );
          }
          if (written.unclassified.length > 0) {
            log.error(
              { dir: snapshotTarget.dir, unclassified: written.unclassified },
              'Audit snapshot retention kept files whose names it cannot classify',
            );
          }
        } catch (err) {
          log.error({ err }, 'Snapshot failed');
        }
      };
      snapshotTimer = setInterval(takeSnapshot, intervalMs);
      log.info({ intervalHours: config.auditSnapshotIntervalHours }, 'Snapshot scheduler started');
    }

    // 6b. S291 / F-007: sweep the exhaust files in the backup directory.
    //
    // thompson-shadow.jsonl and the adjudication corpus are append-only, carry
    // no tenant column, and so no erasure reaches them. docs/erasure-reach.md
    // ruled that the honest answer is a retention policy on the directory
    // rather than a delete path over files the engine does not own the
    // lifecycle of, and this is that policy running rather than being
    // described. Unconditional, unlike the snapshot scheduler above: a
    // deployment with no snapshot key still writes the shadow log.
    const sweepExhaust = (): void => {
      try {
        const swept = pruneExhaustArtifacts(config.backupPath, config.exhaustRetentionDays);
        if (swept.removed.length > 0) {
          log.info(
            { removed: swept.removed, kept: swept.kept.length, retentionDays: config.exhaustRetentionDays },
            'Exhaust retention sweep removed bench artifacts',
          );
        }
      } catch (err) {
        log.error({ err }, 'Exhaust retention sweep failed');
      }
    };
    sweepExhaust();
    exhaustSweepTimer = setInterval(sweepExhaust, 24 * 3600000);
    log.info({ retentionDays: config.exhaustRetentionDays }, 'Exhaust retention sweep scheduled');

    // 6c. S324 (T-036): the engine prunes its own telemetry store to
    // TELEMETRY_RETENTION_DAYS, on the storage's own handle, and logs the rows
    // removed per table. Nothing applied the setting before, and the host job
    // that was meant to prune read a file this engine never wrote.
    const sweepTelemetry = (): void => {
      void sweepTelemetryRetention(config.telemetryRetentionDays, log);
    };
    sweepTelemetry();
    telemetrySweepTimer = setInterval(sweepTelemetry, 24 * 3600000);
    log.info({ retentionDays: config.telemetryRetentionDays }, 'Telemetry retention sweep scheduled');

    log.info('Demiurge boot complete');

    // Shutdown handler
    async function shutdown(): Promise<void> {
      log.info('Shutdown initiated');

      // Stop snapshot scheduler
      if (snapshotTimer) clearInterval(snapshotTimer);
      if (exhaustSweepTimer) clearInterval(exhaustSweepTimer);
      if (telemetrySweepTimer) clearInterval(telemetrySweepTimer);

      // Close SSE sessions before shutting down the server
      try {
        await sseManager.closeAll();
        log.info('SSE sessions closed');
      } catch (err) {
        log.error({ err }, 'SSE session close error');
      }

      // Stop accepting new requests
      try {
        await restServer!.close();
        log.info('REST server closed');
      } catch (err) {
        log.error({ err }, 'REST server close error');
      }

      try {
        await mcpServer!.close();
        log.info('MCP server closed');
      } catch (err) {
        log.error({ err }, 'MCP server close error');
      }

      // Flush dispatch buffers (Thompson shadow log)
      try {
        await dispatch.shutdown();
        log.info('Dispatch shutdown complete');
      } catch (err) {
        log.error({ err }, 'Dispatch shutdown error');
      }

      // Release ONNX session
      if (embeddingsLoaded) {
        try {
          await disposeEmbeddings();
          log.info('Embedding model released');
        } catch (err) {
          log.error({ err }, 'Embedding dispose error');
        }
      }

      // Close database last
      try {
        await repo!.close();
        log.info('Database closed');
      } catch (err) {
        log.error({ err }, 'Database close error');
      }

      log.info('Shutdown complete');
    }

    return { config, repo, dispatch, mcpServer, restServer, shutdown };
  } catch (err) {
    log.fatal({ err }, 'Boot failed, rolling back');

    // Reverse teardown of anything that was initialized
    if (restServer) await restServer.close().catch(() => {});
    if (mcpServer) await mcpServer.close().catch(() => {});
    if (embeddingsLoaded) await disposeEmbeddings().catch(() => {});
    if (repo) await repo.close().catch(() => {});

    throw err;
  }
}
