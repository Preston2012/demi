/**
 * W0: the client-side spend ledger, and the only place a provider key is read.
 *
 * WHY IT OWNS THE KEY RATHER THAN WRAPPING THE FETCH. A ledger placed around
 * the HTTP call meters the calls that go through it and says nothing about the
 * ones that do not, which is a meter, not a gate. Measured before this was
 * written: 24 files in this repo read a provider key env var, and six scripts
 * carry their own `fetch` straight at a provider URL, bypassing client.ts
 * entirely. A cap in client.ts would have left six unmetered spend paths and
 * reported a total that looked complete.
 *
 * A paid call cannot be made without the key. So the key is the choke point,
 * and this module is the only thing that hands one out. `check-key-egress.mjs`
 * enforces that: any file that both reads a provider key variable and names a
 * provider URL, other than this one, fails the build. New bypasses stop being
 * something anyone has to remember.
 *
 * THE HARD STOP IS A REFUSAL, NOT A WARNING. `acquire` throws once the recorded
 * spend for a provider reaches its cap. A caller that has not obtained a key
 * cannot call, so the stop is structural rather than advisory.
 *
 * WHAT IT DOES NOT CLAIM. This ledger counts what this machine recorded. It is
 * not the provider's number, and the two can disagree: a call that leaves and
 * whose response is lost still costs money and may never be recorded here. That
 * is why the mandate's falsifier compares the run total against the provider
 * dashboard and rebuilds the ledger on a disagreement over five percent, and
 * why `summary()` reports `unpricedCalls` separately instead of folding an
 * unknown price into the total as a zero. An unknown cost and a zero cost are
 * different facts.
 *
 * SECRETS. The key value is returned to the caller and never logged, never
 * written to the ledger file, and never placed in an error message. The ledger
 * records the provider name, the model, token counts and a price. Nothing else.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { costUsd } from './pricing.js';

export type Provider = 'openai' | 'anthropic' | 'google' | 'xai' | 'mistral' | 'deepseek';

/** The env variable holding each provider's key. The single definition. */
const KEY_VAR: Readonly<Record<Provider, string>> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GOOGLE_API_KEY',
  xai: 'XAI_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
};

/**
 * The env variable holding each provider's cap, in USD per UTC calendar month.
 *
 * Anthropic carries a default because its balance auto-reloads, so an unbounded
 * run there can spend past the balance rather than stopping at it. OpenAI and
 * the rest default to unset, which means uncapped, and `summary()` says so out
 * loud rather than letting an absent cap read as a satisfied one.
 */
const CAP_VAR: Readonly<Record<Provider, string>> = {
  openai: 'DEMIURGE_SPEND_CAP_OPENAI',
  anthropic: 'DEMIURGE_SPEND_CAP_ANTHROPIC',
  google: 'DEMIURGE_SPEND_CAP_GOOGLE',
  xai: 'DEMIURGE_SPEND_CAP_XAI',
  mistral: 'DEMIURGE_SPEND_CAP_MISTRAL',
  deepseek: 'DEMIURGE_SPEND_CAP_DEEPSEEK',
};

// S293. Every provider carries a default, so a key added to a host is capped
// the day it arrives. The anthropic default alone left four providers with
// keys on both hosts and no cap at all. Preston set 25 USD a month for each on
// 2026-09-21; golden-config pins the same figures so a host cannot drift.
const DEFAULT_CAP: Partial<Record<Provider, number>> = {
  openai: 25,
  anthropic: 25,
  google: 25,
  xai: 25,
  mistral: 25,
  deepseek: 25,
};

export interface SpendRow {
  ts: string;
  provider: Provider;
  model: string;
  tokensIn: number;
  tokensOut: number;
  /** null when the model has no price entry. Never coerced to 0. */
  costUsd: number | null;
  runId: string | null;
  stage: string | null;
}

export interface ProviderSummary {
  provider: Provider;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  /** Sum of the priced calls only. */
  costUsd: number;
  /** Calls whose model had no price entry. Their cost is unknown, not zero. */
  unpricedCalls: number;
  /** null means no cap is configured, which means uncapped. */
  capUsd: number | null;
}

/** Thrown by `acquire` when a provider has reached its cap. Never caught here. */
export class SpendCapReached extends Error {
  constructor(
    readonly provider: Provider,
    readonly spent: number,
    readonly cap: number,
  ) {
    super(
      `SPEND CAP REACHED for ${provider}: ${spent.toFixed(4)} USD recorded against a cap of ` +
        `${cap.toFixed(2)} USD. No key is issued past the cap, so this call cannot be made. ` +
        `Raise ${CAP_VAR[provider]} deliberately or stop.`,
    );
    this.name = 'SpendCapReached';
  }
}

/** Thrown when a provider key is absent. Carries the variable name, never a value. */
export class KeyMissing extends Error {
  constructor(readonly provider: Provider) {
    super(`${KEY_VAR[provider]} not set`);
    this.name = 'KeyMissing';
  }
}

const spend: Map<Provider, ProviderSummary> = new Map();
let runId: string | null = null;
let stage: string | null = null;
let loadedFrom: string | null = null;

// S293. A CAP IS A MONTHLY BUDGET. The totals below belong to one UTC calendar
// month, and the first call in a new month starts them again. Before this a cap
// was a running total with no window, so a durable ledger would have stopped a
// provider for good once its lifetime spend reached the cap. Preston's ruling
// was a budget per month. The clock is injectable so the rollover is testable.
let windowMonth: string | null = null;
let clock: () => Date = () => new Date();

function monthOf(d: Date): string {
  return d.toISOString().slice(0, 7);
}

function rollWindow(): void {
  const m = monthOf(clock());
  if (windowMonth !== m) {
    spend.clear();
    windowMonth = m;
  }
}

function blank(provider: Provider): ProviderSummary {
  return {
    provider,
    calls: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    unpricedCalls: 0,
    capUsd: capFor(provider),
  };
}

function capFor(provider: Provider): number | null {
  const raw = process.env[CAP_VAR[provider]];
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    // A malformed cap is refused rather than treated as absent. An unparseable
    // cap that silently became "uncapped" would be the worst of both.
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`${CAP_VAR[provider]} is not a non-negative number: ${JSON.stringify(raw)}`);
    }
    return n;
  }
  return DEFAULT_CAP[provider] ?? null;
}

function bucket(provider: Provider): ProviderSummary {
  rollWindow();
  let b = spend.get(provider);
  if (!b) {
    b = blank(provider);
    spend.set(provider, b);
  }
  // Re-read the cap each time so a cap raised mid-process takes effect, and so
  // a malformed cap is refused at the point of use rather than at import.
  b.capUsd = capFor(provider);
  return b;
}

/** Label subsequent rows with a run and stage, so a summary can be cut by either. */
export function setRunContext(nextRunId: string | null, nextStage: string | null = null): void {
  runId = nextRunId;
  stage = nextStage;
}

/** Current stage label, for callers that set it per pipeline step. */
export function setStage(nextStage: string | null): void {
  stage = nextStage;
}

/**
 * The only supported way to obtain a provider key.
 *
 * Refuses when the recorded spend has reached the cap, so the refusal happens
 * BEFORE the credential is read rather than after, which is the difference
 * between a control and a log line.
 */
export function acquire(provider: Provider): string {
  return acquireWith(provider, () => process.env[KEY_VAR[provider]]);
}

/**
 * The same contract for a caller whose key does not live in process.env.
 *
 * The reader is a function rather than a value so the cap is checked BEFORE the
 * credential is read, exactly as in `acquire`. Passing the key in already would
 * mean the caller had read it before the ledger got a say, which is the
 * difference between a control and a receipt.
 *
 * Written for slot-key-eval.cjs, which reads its key from the .env of whichever
 * checkout it is pointed at. Any caller in that shape uses this rather than
 * reaching for process.env itself, and check-key-egress.mjs is what stops the
 * second option being available.
 */
export function acquireWith(provider: Provider, read: () => string | null | undefined): string {
  const b = bucket(provider);
  if (b.capUsd !== null && b.costUsd >= b.capUsd) {
    throw new SpendCapReached(provider, b.costUsd, b.capUsd);
  }
  const key = read();
  if (!key) throw new KeyMissing(provider);
  return key;
}

/** True when a key is present, without reading or returning it. Cheap, uncapped. */
export function hasKey(provider: Provider): boolean {
  return !!process.env[KEY_VAR[provider]];
}

/**
 * Record one completed call. Called after the response is parsed, with the
 * token counts the provider reported.
 */
export function record(
  provider: Provider,
  model: string,
  tokensIn: number | undefined,
  tokensOut: number | undefined,
): SpendRow {
  const b = bucket(provider);
  const inTok = tokensIn ?? 0;
  const outTok = tokensOut ?? 0;
  const cost = costUsd(model, inTok, outTok);
  b.calls += 1;
  b.tokensIn += inTok;
  b.tokensOut += outTok;
  if (cost === null) b.unpricedCalls += 1;
  else b.costUsd += cost;

  const row: SpendRow = {
    ts: clock().toISOString(),
    provider,
    model,
    tokensIn: inTok,
    tokensOut: outTok,
    costUsd: cost,
    runId,
    stage,
  };
  const path = process.env.DEMIURGE_SPEND_LEDGER;
  if (path) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, JSON.stringify(row) + '\n');
    } catch {
      // A ledger file that cannot be written must not take down the run, but it
      // also must not pass silently, because the in-process cap still holds and
      // the operator needs to know the durable copy is missing.
      process.emitWarning(`spend ledger append failed for ${path}`);
    }
  }
  return row;
}

/** Per-provider totals for this process, plus whatever was loaded from disk. */
export function summary(): ProviderSummary[] {
  return [...spend.values()].map((b) => ({ ...b, capUsd: capFor(b.provider) }));
}

/** Flat totals across providers, for a run summary block. */
export function totals(): {
  calls: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  unpricedCalls: number;
  ledgerLoadedFrom: string | null;
} {
  const s = summary();
  return {
    calls: s.reduce((a, b) => a + b.calls, 0),
    tokensIn: s.reduce((a, b) => a + b.tokensIn, 0),
    tokensOut: s.reduce((a, b) => a + b.tokensOut, 0),
    costUsd: s.reduce((a, b) => a + b.costUsd, 0),
    unpricedCalls: s.reduce((a, b) => a + b.unpricedCalls, 0),
    ledgerLoadedFrom: loadedFrom,
  };
}

/**
 * Seed the in-process totals from an existing ledger file.
 *
 * WHY THIS MATTERS FOR THE CAP. Without it the cap resets every time a process
 * starts, so a $25 cap becomes $25 per invocation and a loop of short runs
 * spends without limit. A cap that resets is not a cap. Call this at start-up
 * in any context where the cap is meant to hold across runs.
 */
export function loadFrom(path: string): number {
  if (!existsSync(path)) {
    loadedFrom = null;
    return 0;
  }
  rollWindow();
  const month = windowMonth;
  let n = 0;
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    let row: SpendRow;
    try {
      row = JSON.parse(line) as SpendRow;
    } catch {
      continue;
    }
    if (!row.provider || !(row.provider in KEY_VAR)) continue;
    // Earlier months stay in the file as history and do not count against
    // this month's budget.
    if (typeof row.ts !== 'string' || row.ts.slice(0, 7) !== month) continue;
    const b = bucket(row.provider);
    b.calls += 1;
    b.tokensIn += row.tokensIn ?? 0;
    b.tokensOut += row.tokensOut ?? 0;
    if (row.costUsd === null || row.costUsd === undefined) b.unpricedCalls += 1;
    else b.costUsd += row.costUsd;
    n += 1;
  }
  loadedFrom = path;
  return n;
}

/** Test-only reset. Not exported through the package entry point. */
export function __resetForTests(): void {
  spend.clear();
  runId = null;
  stage = null;
  loadedFrom = null;
  windowMonth = null;
  clock = () => new Date();
}

/** Test-only clock, so the monthly rollover can be proven without waiting a month. */
export function __setClockForTests(next: () => Date): void {
  clock = next;
}

/** The env variable names, so a gate can assert nothing else reads them. */
export const PROVIDER_KEY_VARS: readonly string[] = Object.values(KEY_VAR);
export const PROVIDER_CAP_VARS: readonly string[] = Object.values(CAP_VAR);
