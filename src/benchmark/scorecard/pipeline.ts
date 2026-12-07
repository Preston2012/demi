/**
 * Product scorecard, ingest pipeline (S78).
 *
 * One entry point that turns a results directory into the fully-populated
 * NormalizedRecord list every downstream module reads: load → normalize →
 * attach config fingerprint → classify (unified taxonomy). Both the CLI and the
 * tests build records through here so they exercise the exact same path.
 */

import { loadArchive } from './loader.js';
import { normalize, type NormalizeOptions } from './normalize.js';
import { fingerprint } from './fingerprint.js';
import { classifyAll, type ClassifyOptions, type ClassifyResult } from './taxonomy.js';
import type { BenchFile, BenchId, ConfigFingerprint, NormalizedRecord, SkippedFile } from './types.js';

export interface BuildOptions extends NormalizeOptions, ClassifyOptions {
  /** Restrict to a single bench. */
  bench?: BenchId;
  /** Restrict to runs whose commit starts with this (short) sha. */
  commit?: string;
}

export interface BuildResult {
  records: NormalizedRecord[];
  files: BenchFile[];
  skipped: SkippedFile[];
  fingerprints: Map<string, ConfigFingerprint>;
  classify: ClassifyResult;
}

/** Build the normalized, fingerprinted, classified record set from a dir/file. */
export function buildRecords(dir: string, opts: BuildOptions): BuildResult {
  const { files: allFiles, skipped } = loadArchive(dir);

  const files = allFiles.filter((f) => {
    if (opts.bench && f.bench !== opts.bench) return false;
    if (opts.commit && !f.commit.startsWith(opts.commit) && !f.shortCommit.startsWith(opts.commit)) return false;
    return true;
  });

  const fingerprints = new Map<string, ConfigFingerprint>();
  const records: NormalizedRecord[] = [];
  for (const file of files) {
    const fp = fingerprint(file);
    fingerprints.set(fp.hash, fp);
    const recs = normalize(file, opts);
    for (const r of recs) r.fingerprint = fp.hash;
    records.push(...recs);
  }

  const classify = classifyAll(records, opts);
  return { records, files, skipped, fingerprints, classify };
}

/**
 * Select the report's current-state rows. Prefers the latest GOLDEN production
 * config per (bench, Q-tier) and keeps every run sharing that fingerprint, so
 * an experiment never leaks into the product number and repeats aggregate.
 * Variance and the time series read the full record set instead. A
 * (bench, Q-tier) with no golden run falls back to its latest run.
 */
/**
 * Select the latest run per (bench, qtier) whose config the BASELINE holds.
 *
 * The anti-regression gate compares like to like, and "like" is defined by the
 * baseline, not by a label. selectLatestRuns takes a fingerprint map for this
 * job, but two things defeated it. The gate never passed the map, so a single
 * treatment run committed to the archive became "the latest" and CI judged a
 * treatment against a baseline. And passing it would not have helped: S102
 * correctly tightened isGolden to require the retrieval weights and to treat an
 * unrecorded weight as not-golden, which makes every file written before weight
 * recording non-golden. Measured on the committed archive: 0 of 133 fingerprints
 * are golden, so the filter is inert and every caller falls back to latest-any.
 *
 * Depending on a label that nothing sets is how the protection went missing
 * twice. The baseline's own entries are the definition and they cannot drift
 * from it, so this selects against them directly.
 *
 * A (bench, qtier) with no run at any baseline config returns nothing, which the
 * gate reports as unjudgeable rather than passing over.
 */
export function selectLatestRunsAtBaselineConfig(
  records: NormalizedRecord[],
  baselineFingerprints: ReadonlySet<string>,
): NormalizedRecord[] {
  const latest = new Map<string, { ts: string; fp: string }>();
  for (const r of records) {
    if (!baselineFingerprints.has(r.fingerprint)) continue;
    const k = `${r.bench}|${r.qtier}`;
    const cur = latest.get(k);
    if (!cur || r.run_timestamp > cur.ts) latest.set(k, { ts: r.run_timestamp, fp: r.fingerprint });
  }
  return records.filter((r) => {
    const cur = latest.get(`${r.bench}|${r.qtier}`);
    return cur !== undefined && r.fingerprint === cur.fp && r.run_timestamp === cur.ts;
  });
}

export function selectLatestRuns(
  records: NormalizedRecord[],
  fingerprints?: Map<string, ConfigFingerprint>,
): NormalizedRecord[] {
  // Prefer the GOLDEN production config so an experiment (reranker/routing/model
  // A/B) can never become the product number. Pick the latest golden fingerprint
  // per (bench, Q-tier), then keep EVERY golden run sharing it (same config,
  // commit, fixtures) so the report aggregates all repeats, not one noisy draw.
  // A (bench, Q-tier) with no golden run falls back to its latest run.
  const isGoldenFp = (h: string): boolean => (fingerprints ? (fingerprints.get(h)?.is_golden ?? false) : true);

  const latestGoldenFp = new Map<string, { ts: string; fp: string }>();
  for (const r of records) {
    if (!isGoldenFp(r.fingerprint)) continue;
    const k = `${r.bench}|${r.qtier}`;
    const cur = latestGoldenFp.get(k);
    if (!cur || r.run_timestamp > cur.ts) latestGoldenFp.set(k, { ts: r.run_timestamp, fp: r.fingerprint });
  }

  const latestAnyTs = new Map<string, string>();
  for (const r of records) {
    const k = `${r.bench}|${r.qtier}`;
    const cur = latestAnyTs.get(k);
    if (!cur || r.run_timestamp > cur) latestAnyTs.set(k, r.run_timestamp);
  }

  return records.filter((r) => {
    const k = `${r.bench}|${r.qtier}`;
    const golden = latestGoldenFp.get(k);
    if (golden) return r.fingerprint === golden.fp;
    return latestAnyTs.get(k) === r.run_timestamp;
  });
}
