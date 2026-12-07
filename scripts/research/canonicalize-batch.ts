#!/usr/bin/env tsx
/**
 * Packet D: NDJSON bridge from the CommonJS acceptance harness to the ESM
 * vocabulary.
 *
 * scripts/research/slot-key-eval.cjs is deliberately CommonJS and outside the
 * TypeScript build, because it loads the dogfood install's native SQLCipher
 * module by absolute path. The vocabulary is ESM TypeScript in src/. Copying the
 * table into the harness would make the MEASURED vocabulary and the DEPLOYED
 * vocabulary two different artifacts, at which point the acceptance numbers
 * describe something that is not what runs in production, and the whole exercise
 * is void. So the harness spawns this once per run instead.
 *
 * Touches no database, so it never needs the SQLCipher key and the ESM/CJS
 * boundary stays trivial.
 *
 * Protocol, one JSON object per line in and one per line out, in order:
 *   in   {"subject": string, "predicate": string, "memorySubject"?: string,
 *         "mode"?: "vocabulary" | "grammar"}
 *   out  {"slot", "confidence", "tier", "entityKey", "entityReason", "key"}
 *
 * Packet E adds `mode` and `tier`. The default, "vocabulary", runs
 * `coerceToVocabulary`, which is what an LLM's answer needs: the model was given
 * a CLOSED list, so its output is validated for membership first and only then
 * rescued through the synonym ladder. "grammar" keeps `canonicalPredicate`
 * alone, for measuring a free-text predicate the way Packet D did.
 *
 * Both models under test emitted slots outside the closed list (`owner`,
 * `service`, `host`, `deployment_commit`). `tier` reports which rung answered,
 * so the harness can print how often coercion fired: acceptance criterion 1
 * ("zero off-vocabulary slots after validation") is true by construction once
 * this runs, and the coercion count is the figure that actually informs.
 *
 * `key` is null whenever the composition refused, which is the same refusal the
 * write path applies, so a measured key and a stored key can never disagree.
 *
 * `memorySubject` IS passed here, unlike on the write path. There the triple
 * subject equals the memory subject by construction (decomposeClaim sets it), so
 * the verbatim title rule would be a tautology. Here the subject was extracted
 * independently by an LLM, so the comparison is real evidence and is exactly
 * what acceptance criterion 4 measures.
 */

import { createInterface } from 'node:readline';
import { SLOT_VOCABULARY } from '../../src/plan/slot-vocabulary.js';
import { classifyEntitySurface } from '../../src/plan/entity-resolve.js';
import {
  UNRESOLVED_ENTITY,
  buildSlotKey,
  canonicalPredicate,
  coerceToVocabulary,
} from '../../src/plan/slot-vocabulary.js';

/**
 * Packet E. `--dump-vocabulary` prints SLOT_VOCABULARY and exits.
 *
 * The harness used to read a `slot-vocabulary.json` that was never committed,
 * so `vocab` mode could not run at all without a hand step that the header
 * described and nobody had done. Committing a copy would reintroduce exactly the
 * drift this bridge exists to prevent, so the harness derives the list from the
 * deployed constant instead, through the same process that canonicalizes.
 */
if (process.argv.includes('--dump-vocabulary')) {
  process.stdout.write(`${JSON.stringify(SLOT_VOCABULARY)}\n`);
  process.exit(0);
}

interface InputLine {
  subject?: unknown;
  predicate?: unknown;
  memorySubject?: unknown;
  mode?: unknown;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  const trimmed = line.trim();
  if (trimmed.length === 0) continue;

  let parsed: InputLine;
  try {
    parsed = JSON.parse(trimmed) as InputLine;
  } catch (err) {
    // Never fall back to a guess. A bad line is reported as one, in the spirit
    // of the harness header's rule that a degraded run must never read as clean.
    process.stdout.write(
      `${JSON.stringify({ error: `unparseable_input: ${err instanceof Error ? err.message : String(err)}` })}\n`,
    );
    continue;
  }

  const subject = typeof parsed.subject === 'string' ? parsed.subject : '';
  const predicate = typeof parsed.predicate === 'string' ? parsed.predicate : '';
  const memorySubject = typeof parsed.memorySubject === 'string' ? parsed.memorySubject : undefined;
  const grammarMode = parsed.mode === 'grammar';

  const slot = grammarMode
    ? { ...canonicalPredicate(predicate), tier: 'grammar' as const }
    : coerceToVocabulary(predicate);
  const surface = classifyEntitySurface(subject, memorySubject);
  const entityKey = surface.ok ? surface.canonicalKey : UNRESOLVED_ENTITY;
  const entityReason = surface.ok ? 'accepted' : surface.reason;

  process.stdout.write(
    `${JSON.stringify({
      slot: slot.slot,
      confidence: slot.confidence,
      tier: slot.tier,
      entityKey,
      entityReason,
      // Null whenever the DEPLOYED composition refused, which is the same refusal
      // the write path applies, so a measured key and a stored key cannot disagree.
      key: buildSlotKey(entityKey, slot),
    })}\n`,
  );
}
