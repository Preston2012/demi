/**
 * Product scorecard, config fingerprint (S78, spec §13.4).
 *
 * Variance grouping pools runs ONLY when their config is identical. Grouping by
 * commit alone is explicitly wrong: golden-config was not always enforced, so
 * two runs at the same commit can carry different flags. The fingerprint
 * combines the model pins, the flag set, the fixture version, the commit, and
 * the Q-tier into one stable hash that is the group key for sigma.
 *
 * Flag-set identity:
 *  - beam/locomo/lme carry a manifest with `env_config_hash`, a ready-made
 *    sha256 over the tracked flag set (ANSWER_ROUTING, max_rules, classifier
 *    commit, cli_flags, ...). Use it directly.
 *  - clonemem/mab/dialsim have no manifest; hash the behavioral fields of the
 *    `config` block (everything except the model pins and the size/scope tokens
 *    that are already captured by answer_model/judge_model and the Q-tier).
 */

import { createHash } from 'node:crypto';
import type { BenchFile, ConfigFingerprint } from './types.js';

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** config keys captured elsewhere in the fingerprint, excluded from the
 *  fallback flag hash so they are not double-counted (and so a size token does
 *  not leak into the flag identity). */
const CONFIG_KEYS_CAPTURED_ELSEWHERE = new Set(['answerModel', 'judgeModel', 'mode', 'tier', 'size', 'mini']);

function readStr(o: Record<string, unknown>, k: string): string | null {
  const v = o[k];
  return typeof v === 'string' ? v : null;
}

/** Stable hash of the behavioral config fields for a manifest-less bench. Keys
 *  are sorted so field order in the JSON cannot change the hash. */
function fallbackFlagHash(config: Record<string, unknown>): string {
  const canonical: Record<string, unknown> = {};
  for (const k of Object.keys(config).sort()) {
    if (CONFIG_KEYS_CAPTURED_ELSEWHERE.has(k)) continue;
    canonical[k] = config[k];
  }
  return 'cfg:' + sha256(JSON.stringify(canonical));
}

/** Golden = the production config: default answer/judge models and routing and
 *  reranker both off. Only golden runs feed the product scorecard, so an
 *  experiment (reranker/routing/model A/B) can never become the product number. */
function isGolden(file: BenchFile): boolean {
  const answer =
    readStr(file.config, 'answerModel') ??
    (typeof file.manifest?.model_pins?.answer === 'string' ? file.manifest.model_pins.answer : null);
  const judge =
    readStr(file.config, 'judgeModel') ??
    (typeof file.manifest?.model_pins?.judge === 'string' ? file.manifest.model_pins.judge : null);
  if (answer && answer !== 'gpt-4.1-mini') return false;
  if (judge && judge !== 'gpt-4o-mini') return false;
  const inp = (file.manifest?.env_config_inputs ?? {}) as Record<string, unknown>;
  const cfg = (file.config ?? {}) as Record<string, unknown>;
  const routing = String(inp.ANSWER_ROUTING ?? cfg.ANSWER_ROUTING ?? 'false');
  const reranker = String(inp.RERANKER_ENABLED ?? cfg.RERANKER_ENABLED ?? 'false');
  if (routing === 'true') return false;
  if (reranker === 'true') return false;

  // S102: the retrieval weights. Until now this function checked four things
  // and none of them was a retrieval weight, so a run at ANY weights counted as
  // the production number. The comment above says an experiment can never
  // become the product number; that held for model and routing experiments and
  // failed completely for retrieval experiments. The 2026-08-21 LOCOMO run at
  // lexical 0 / vector 1 / freshness 14 / overfetch 5 was marked golden and was
  // eligible to feed the product scorecard.
  //
  // The values are the engine's own zod defaults, which prod and dogfood both
  // resolve to. They are stated here rather than imported because this module
  // reads ARCHIVED files, including ones written before a default ever changed,
  // and it must judge each file against the golden of record rather than
  // against whatever today's binary happens to default to. If golden moves, a
  // reader wants old runs re-labelled deliberately, not silently.
  const GOLDEN_WEIGHTS: Record<string, string> = {
    LEXICAL_WEIGHT: '0.3',
    VECTOR_WEIGHT: '0.4',
    FRESHNESS_HALF_LIFE_DAYS: '180',
    CANDIDATE_OVERFETCH_MULTIPLIER: '3',
    HYBRID_FUSION_MODE: 'additive',
  };
  const CONFIG_ALIASES: Record<string, string> = {
    LEXICAL_WEIGHT: 'lexicalWeight',
    VECTOR_WEIGHT: 'vectorWeight',
    FRESHNESS_HALF_LIFE_DAYS: 'freshnessHalfLifeDays',
    CANDIDATE_OVERFETCH_MULTIPLIER: 'candidateOverfetchMultiplier',
    HYBRID_FUSION_MODE: 'hybridFusionMode',
  };
  for (const [envKey, want] of Object.entries(GOLDEN_WEIGHTS)) {
    // Prefer the manifest, which records the EFFECTIVE value. Fall back to the
    // config block for files written before the weights were tracked. A file
    // that states neither is UNKNOWN, and unknown is not golden: a run whose
    // retrieval configuration cannot be established must not be allowed to
    // become the product number just because nobody wrote it down.
    const raw = inp[envKey] ?? cfg[CONFIG_ALIASES[envKey] as string];
    if (raw === undefined || raw === null || raw === '') return false;
    if (Number.isFinite(Number(want)) && Number.isFinite(Number(raw))) {
      if (Number(raw) !== Number(want)) return false;
    } else if (String(raw) !== want) {
      return false;
    }
  }
  return true;
}

/** Compute the config fingerprint for one loaded file. */
export function fingerprint(file: BenchFile): ConfigFingerprint {
  const answer_model =
    readStr(file.config, 'answerModel') ??
    (typeof file.manifest?.model_pins?.answer === 'string' ? file.manifest.model_pins.answer : null);
  const judge_model =
    readStr(file.config, 'judgeModel') ??
    (typeof file.manifest?.model_pins?.judge === 'string' ? file.manifest.model_pins.judge : null);

  const flag_hash =
    typeof file.manifest?.env_config_hash === 'string'
      ? 'env:' + file.manifest.env_config_hash
      : fallbackFlagHash(file.config);

  const fixture_version =
    (typeof file.manifest?.fixture_version === 'string' ? file.manifest.fixture_version : null) ?? file.upstream;

  const ident = {
    bench: file.bench,
    answer_model,
    judge_model,
    flag_hash,
    fixture_version,
    commit: file.commit,
    qtier: file.qtier,
  };
  const hash = sha256(JSON.stringify(ident));

  return { ...ident, hash, is_golden: isGolden(file) };
}

/** Group loaded files by their config-fingerprint hash. */
export function groupFilesByFingerprint(files: BenchFile[]): Map<string, BenchFile[]> {
  const groups = new Map<string, BenchFile[]>();
  for (const f of files) {
    const fp = fingerprint(f);
    const arr = groups.get(fp.hash);
    if (arr) arr.push(f);
    else groups.set(fp.hash, [f]);
  }
  return groups;
}
