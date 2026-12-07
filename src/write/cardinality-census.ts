/**
 * Packet H tier 1d, gate 2: derive single-valued subjects from the store,
 * WITHOUT ever shrinking the hand-curated registry.
 *
 * THE ASYMMETRY THAT GOVERNS THIS FILE.
 *
 * `SINGLE_VALUED_SUBJECTS` in subject-cardinality.ts is 22 literals plus the 6
 * interaction dimensions, 28 keys, and everything outside it is treated as
 * multi-valued. That is refusal-first by design: an unregistered subject
 * accumulates values forever, which keeps a stale fact alive. A WRONG PROMOTION
 * does the opposite -- it makes a new value supersede an old one, and
 * supersession sets invalid_at, so promoting a genuinely multi-valued subject
 * destroys valid facts. "speaks Spanish" replacing "speaks English" is not a
 * missed improvement, it is data loss.
 *
 * The two error directions are therefore not symmetric and the thresholds below
 * are not centred. The census may only ADD, and it adds only on evidence that
 * would be hard to produce by accident.
 *
 * WHAT COUNTS AS EVIDENCE.
 *
 * For each canonical subject the census asks: across the users who hold this
 * subject at all, what fraction hold exactly ONE current value? A single-valued
 * attribute answers near 1.0 -- everyone has one location, one employer -- while
 * "hobbies" or "languages" answers near 0 as soon as any user has two. That
 * question is only meaningful over enough users and enough rows, hence the two
 * volume floors: one user with one memory answers it at 1.0 and means nothing.
 *
 * Deliberately NOT used as evidence: total row count alone (a popular
 * multi-valued subject scores high on volume), and the subject's name (that is
 * the vocabulary expansion this packet puts out of scope).
 *
 * Default OFF, behind DEMIURGE_CARDINALITY_CENSUS, so the hardcoded registry
 * remains the A/B baseline.
 */

import type Database from 'better-sqlite3-multiple-ciphers';
import { createLogger } from '../config.js';
import { trustedMemoryReadPredicate } from '../repository/read-eligibility.js';

const log = createLogger('cardinality-census');

/**
 * Minimum distinct users holding the subject before the one-value fraction is
 * believed at all. Below this the fraction is an anecdote: two users who both
 * happen to have moved once make "location" look multi-valued, and one user
 * with one hobby makes "hobbies" look single-valued.
 */
export const CENSUS_MIN_USERS = 5;

/**
 * Minimum current rows carrying the subject. Guards the same failure from the
 * other side: many users with one row each is still a thin sample.
 */
export const CENSUS_MIN_ROWS = 25;

/**
 * Fraction of holders who must have exactly one current value.
 *
 * Not 1.0: a genuinely single-valued attribute picks up occasional doubles from
 * extraction noise and from the very supersession failures this packet is
 * fixing, so demanding perfection would promote nothing on a real store. Not
 * 0.8 either: a wrong promotion destroys facts, so the bar sits where a subject
 * has to look overwhelmingly single-valued and a genuinely multi-valued one
 * cannot reach it without nearly every user coincidentally holding one value.
 */
export const CENSUS_MIN_SINGLE_FRACTION = 0.95;

export interface SubjectCensusRow {
  canonicalSubject: string;
  rows: number;
  users: number;
  usersWithExactlyOne: number;
  singleFraction: number;
  promoted: boolean;
  /** Why it was or was not promoted. Present on every row, including promotions. */
  reason: string;
}

/**
 * Measure every canonical subject in the store.
 *
 * Reads only CURRENT, undeleted, non-rejected rows: a superseded value is
 * evidence the subject already behaves single-valued, so counting dead rows
 * would make every working single-valued subject look multi-valued and invert
 * the signal entirely.
 */
export function runSubjectCensus(db: Database.Database): SubjectCensusRow[] {
  // One grouped read, aggregated in JS. The per-user counts are needed both to
  // count holders and to count holders-with-exactly-one, and a single SQL
  // statement doing both is harder to read than it is worth at this size.
  const perUser = db
    .prepare(
      `SELECT canonical_subject AS canonicalSubject, user_id AS userId, COUNT(*) AS n
       FROM memories
       WHERE canonical_subject IS NOT NULL
         AND canonical_subject != ''
         AND deleted_at IS NULL
         AND invalid_at IS NULL
         AND ${trustedMemoryReadPredicate()}
       GROUP BY canonical_subject, user_id`,
    )
    .all() as Array<{ canonicalSubject: string; userId: string; n: number }>;

  const bySubject = new Map<string, { rows: number; users: number; usersWithExactlyOne: number }>();
  for (const r of perUser) {
    const acc = bySubject.get(r.canonicalSubject) ?? { rows: 0, users: 0, usersWithExactlyOne: 0 };
    acc.rows += r.n;
    acc.users += 1;
    if (r.n === 1) acc.usersWithExactlyOne += 1;
    bySubject.set(r.canonicalSubject, acc);
  }

  const out: SubjectCensusRow[] = [];
  for (const [canonicalSubject, acc] of bySubject) {
    const singleFraction = acc.users === 0 ? 0 : acc.usersWithExactlyOne / acc.users;
    let reason: string;
    let promoted = false;

    if (acc.users < CENSUS_MIN_USERS) {
      reason = `only ${acc.users} users hold it, need ${CENSUS_MIN_USERS}`;
    } else if (acc.rows < CENSUS_MIN_ROWS) {
      reason = `only ${acc.rows} current rows, need ${CENSUS_MIN_ROWS}`;
    } else if (singleFraction < CENSUS_MIN_SINGLE_FRACTION) {
      reason = `${(singleFraction * 100).toFixed(1)} pct of holders have exactly one value, need ${(
        CENSUS_MIN_SINGLE_FRACTION * 100
      ).toFixed(1)} pct`;
    } else {
      promoted = true;
      reason = `${acc.usersWithExactlyOne}/${acc.users} holders have exactly one current value over ${acc.rows} rows`;
    }

    out.push({ canonicalSubject, ...acc, singleFraction, promoted, reason });
  }

  out.sort((a, b) => b.rows - a.rows);
  return out;
}

/**
 * The set of canonical subjects the census would promote.
 *
 * Returns ONLY the additions. The caller consults the hardcoded registry first,
 * so this function has no way to remove anything from it even if it wanted to
 * -- which is the point, and is why it returns a set of promotions rather than
 * a replacement registry.
 */
export function censusPromotions(db: Database.Database): Set<string> {
  const census = runSubjectCensus(db);
  const promoted = census.filter((r) => r.promoted);
  if (promoted.length > 0) {
    log.info(
      { promoted: promoted.map((r) => ({ subject: r.canonicalSubject, reason: r.reason })) },
      'cardinality census promoted subjects to single-valued',
    );
  }
  return new Set(promoted.map((r) => r.canonicalSubject));
}
