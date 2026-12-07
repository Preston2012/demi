/**
 * Vector-metric conversions. One implementation, imported by everything that
 * turns a stored distance into a similarity.
 *
 * WHY THIS FILE EXISTS (S91 A14/A36, Packet H tier 1).
 *
 * `memories_vec` is a vec0 table created with no `distance_metric`, so its
 * metric is sqlite-vec's default, L2. Four call sites independently converted
 * that distance to a "similarity", and no two of them agreed:
 *
 *   - `1 - distance`        (searchVector, findSimilarBySubject)
 *   - `1 - distance / 2`    (episode retrieval, described as "approximate
 *                            cosine from L2 for normalized vectors")
 *   - `1 - distance / dim`  (the binary/Hamming path, a genuinely different
 *                            metric and correctly separate)
 *
 * `1 - distance` is not a cosine and is not close to one. Every embedding this
 * engine stores is L2-normalized to a unit vector by `encode()`, and for unit
 * vectors:
 *
 *   d = ||a - b|| = sqrt(2 - 2 cos)   =>   cos = 1 - d^2 / 2
 *
 * so the dedup gate, written as `1 - d >= 0.95` and documented as a cosine
 * threshold of 0.95, was really `cos >= 0.99875`. That is the measured
 * behaviour: 6,405 production write decisions produced 2 catches, both at
 * similarity exactly 1.0, and no paraphrase was ever caught. `1 - d / 2` is a
 * different wrong answer -- it happens to be monotonic in cos, so it ranks
 * correctly and reads plausibly, which is why it survived.
 *
 * The conversion is exact, not an approximation, for unit vectors.
 */

/**
 * True cosine similarity from an L2 distance between two UNIT vectors.
 *
 * Clamped to [-1, 1]: float error in the stored fp32 vectors can push d
 * slightly outside [0, 2], and a similarity of 1.0000001 breaks any downstream
 * comparison that assumes a bounded range.
 *
 * Precondition: both vectors are L2-normalized. `encode()` guarantees this for
 * everything the engine stores. A caller holding un-normalized vectors gets a
 * meaningless number, exactly as it would from a raw dot product.
 */
export function l2DistanceToCosine(distance: number): number {
  const cos = 1 - (distance * distance) / 2;
  if (cos > 1) return 1;
  if (cos < -1) return -1;
  return cos;
}

/**
 * The inverse: the L2 distance between unit vectors at a given cosine.
 *
 * Used to express a cosine threshold on the L2 scale, and to state in tests
 * what a given cosine SHOULD come back as, rather than asserting a conversion
 * against itself.
 */
export function cosineToL2Distance(cosine: number): number {
  const clamped = cosine > 1 ? 1 : cosine < -1 ? -1 : cosine;
  return Math.sqrt(2 - 2 * clamped);
}

/**
 * The distance metric a vec0 table was created with.
 *
 * `l2` is sqlite-vec's default and what every float vector table in this engine
 * used before Packet H tier 1b. `cosine` is what they are created with now.
 * Both are carried explicitly rather than assumed, because a store that was
 * created before the migration and opened by an older binary must still score
 * correctly rather than silently returning a number on the wrong scale -- which
 * is the exact failure mode this whole change exists to remove.
 */
export type VecMetric = 'l2' | 'cosine';

/**
 * Cosine similarity from a vec0 MATCH distance, whichever metric the table has.
 *
 * On a `cosine` table sqlite-vec returns cosine DISTANCE, so the similarity is
 * `1 - distance` -- the very expression the engine used against an L2 table for
 * its whole life, which is why it read as plausible. On an `l2` table the
 * conversion is the quadratic one.
 *
 * Verified equal to 1e-6 across both table types in
 * tests/integration/packet-h-vec-cosine-migration.test.ts. That equality is the
 * acceptance criterion for the migration: it is a geometry change that must
 * move no score.
 */
export function vecDistanceToCosine(distance: number, metric: VecMetric): number {
  if (metric === 'cosine') {
    const cos = 1 - distance;
    if (cos > 1) return 1;
    if (cos < -1) return -1;
    return cos;
  }
  return l2DistanceToCosine(distance);
}
