/**
 * S291 / F-007: the switch that decides whether an exhaust file carries the
 * user's own words, as opposed to whether it is written at all.
 *
 * THE TWO ARE NOT THE SAME SWITCH, and conflating them is what put the
 * engine's users' questions on disk by default.
 *
 * S108 ruled that a RECORDING switch defaults on, because the cost of
 * recording is disk and the cost of not recording is a question that can never
 * be asked about a run that already happened
 * (`scripts/check-recording-armed.mjs`). That ruling is right and it stands.
 * What it did not decide is what goes INTO the record.
 * `docs/erasure-reach.md` then described three exhaust writers as "behind flags
 * that are off by default", and two of the three were on:
 * `THOMPSON_SHADOW_ENABLED` defaults true and wrote the user's full query to
 * the backup directory, and the abstention gate log defaults on and wrote 80
 * characters of the query to stdout, which systemd appends to an unrotated
 * file. Neither is reached by an erasure.
 *
 * So the recording stays armed and the content does not. Every writer keeps
 * emitting its row; the field that carries claim, query or answer text is
 * replaced by a hash of it, which is enough to group and to join a row against
 * itself and is not enough to read back what somebody said. A bench that needs
 * the text arms this flag and gets it.
 *
 * The production guard is the other half. A bench host arming this is making a
 * decision about its own data; a production host arming it is making that
 * decision about everybody else's, so boot refuses. The escape hatch exists
 * because dogfood is a production-shaped deployment whose only user is the
 * operator, and it prints on every boot: an exception nobody sees is a
 * fail-open path.
 */

import { createHash } from 'node:crypto';

/** Arms the content-bearing fields in the exhaust writers and the log stream. */
export const CONTENT_CAPTURE_FLAG = 'DEMIURGE_BENCH_CONTENT_CAPTURE';

/** The deliberate exception, for a deployment whose only user is its operator. */
export const CONTENT_CAPTURE_OVERRIDE_FLAG = 'DEMIURGE_ALLOW_CONTENT_CAPTURE';

/**
 * Whether user text may be written into an exhaust file or a log line.
 *
 * Read at the call site rather than cached, because the benches flip it
 * per-run through the profile tables in `src/benchmark/lib/bench-env.ts`.
 */
export function contentCaptureArmed(): boolean {
  return process.env[CONTENT_CAPTURE_FLAG] === 'true';
}

/**
 * What a writer emits in place of the text.
 *
 * Twelve hex characters of sha256. Enough to tell two queries apart and to
 * group a run's rows by the question that produced them, which is what the
 * shadow logs are for. Not enough to read the question back, which is the
 * point. Deliberately short: a full digest of a short query invites a
 * dictionary attack, and nothing downstream needs the extra bits.
 */
export function contentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/**
 * The text itself when capture is armed, otherwise undefined.
 *
 * Writers spread this into the row so the FIELD disappears rather than
 * appearing empty. An empty string in a `query` column reads as a query that
 * was empty; an absent column reads as what it is.
 */
export function capturedText(text: string): string | undefined {
  return contentCaptureArmed() ? text : undefined;
}

/**
 * Refuse to boot a production host with content capture armed.
 *
 * The same shape as assertWebhookConfig and the BENCH_MODE guard in
 * `src/write/index.ts`: a flag whose cost falls on somebody other than the
 * person who set it does not get to be a warning.
 */
export function assertContentCaptureOffInProduction(log?: {
  warn(obj: Record<string, unknown>, msg: string): void;
}): void {
  if (!contentCaptureArmed()) return;
  if (process.env.NODE_ENV !== 'production') return;

  if (process.env[CONTENT_CAPTURE_OVERRIDE_FLAG] === 'true') {
    log?.warn(
      { flag: CONTENT_CAPTURE_FLAG, override: CONTENT_CAPTURE_OVERRIDE_FLAG },
      'CONTENT CAPTURE IS ARMED IN PRODUCTION under an explicit override. Queries and claim text ' +
        'are being written to the exhaust files and the log stream, and no erasure reaches them.',
    );
    return;
  }

  throw new Error(
    `${CONTENT_CAPTURE_FLAG} is set in production. It puts the user's own questions and claim text ` +
      `into the shadow logs and the process log stream, which no erasure reaches ` +
      `(docs/erasure-reach.md). Unset it, or set ${CONTENT_CAPTURE_OVERRIDE_FLAG}=true on a ` +
      `deployment whose only user is the operator.`,
  );
}

/**
 * What a log line may say about a query.
 *
 * The write path already logs ids rather than claim text, which is what
 * `docs/erasure-reach.md` recorded. The retrieval path did not: the latency
 * SLO warning carried the whole query at `warn`, and entity-split carried
 * the query plus the extracted entity names at `info`, with the default level
 * at `info` and the systemd unit appending stdout and stderr to files nothing
 * rotates and no erasure reaches.
 *
 * Spread this into the log object. The field is `queryHash` unless a bench
 * armed capture, so a support question like "did this query go slow" is still
 * answerable and "what did they ask" is not.
 */
export function loggableQuery(query: string): { queryHash: string; query?: string } {
  const captured = capturedText(query);
  const hash = contentHash(query);
  return captured === undefined ? { queryHash: hash } : { queryHash: hash, query: captured };
}

/**
 * B6: what a log line may say about any other text a user wrote or a model
 * wrote about it: a claim, an episode title, a subject, a free-text reason, a
 * model reply that may quote the claim.
 *
 * `loggableQuery` with the field name as a parameter. Spread it into the log
 * object: `{ ...loggableContent('title', title) }` logs the field name with
 * "Hash" appended and, only when a bench armed capture, the text itself.
 */
export function loggableContent(name: string, text: string): Record<string, string> {
  const out: Record<string, string> = { [`${name}Hash`]: contentHash(text) };
  const captured = capturedText(text);
  if (captured !== undefined) out[name] = captured;
  return out;
}

/**
 * What a log line may say about terms pulled out of a query.
 *
 * Entity names are the user's words with the sentence removed, so they are
 * content and the count is not.
 */
export function loggableTerms(terms: readonly string[]): { termCount: number; terms?: readonly string[] } {
  return contentCaptureArmed() ? { termCount: terms.length, terms } : { termCount: terms.length };
}
