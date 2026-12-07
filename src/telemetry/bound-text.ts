/**
 * PR 399 (Opus check H2): every string a caller can steer is bounded at the
 * point where it is written to telemetry or to a log, as a class.
 *
 * An agent that called an unknown tool with a 900 KB name retained 2.7 MB per
 * call in telemetry.db (the trace tag and the error message each held the
 * name), and a reviewer that sent a 900 KB memory id retained 0.9 MB per call.
 * Telemetry is on by default and errors are sampled at 1.0, so one credential at
 * the write limit could fill the disk every tenant shares. Bounds at each call
 * site would be found missing one string at a time, so the sinks bound
 * everything that reaches them: the telemetry storage enqueue, the logger, and
 * the error base class.
 */

/** The most characters one string keeps at a sink. */
export const SINK_STRING_MAX_CHARS = 4096;
/** The most characters a captured body keeps (recordBody already cuts it at 16,384). */
export const SINK_BODY_MAX_CHARS = 16_512;
/**
 * The most characters a field named `*_json` keeps. Those fields hold JSON the
 * engine serialized itself, so cutting one mid-structure leaves text that does
 * not parse (the weight tuner skipped retrieval rows for it). Producers cap
 * their lists with boundedJson to stay under this, and a field that is still
 * over it is replaced by a valid marker, never cut.
 */
export const SINK_JSON_MAX_CHARS = 65_536;
/** The size boundedJson aims for, well inside the sink's limit. */
export const PRODUCER_JSON_MAX_CHARS = 32_768;
/** The most entries one array or object keeps at a sink. */
export const SINK_ENTRIES_MAX = 100;
/** How deep a value is walked; deeper values are replaced by a marker. */
const SINK_DEPTH_MAX = 6;

/** A string cut to `max` characters, with the number of characters dropped. */
export function boundText(text: string, max: number = SINK_STRING_MAX_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...[+${String(text.length - max)} chars]`;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Engine JSON that always parses and always fits: serialized whole when it is
 * within `max` characters, otherwise a list is halved until it fits (the
 * leading entries are the ranked ones), and a value that is not a list, or is
 * still too large, becomes `{"truncated":true}`.
 */
export function boundedJson(value: unknown, max: number = PRODUCER_JSON_MAX_CHARS): string {
  let text = JSON.stringify(value) ?? 'null';
  if (text.length <= max) return text;
  if (Array.isArray(value)) {
    let keep = value.length;
    while (keep > 1 && text.length > max) {
      keep = Math.floor(keep / 2);
      text = JSON.stringify(value.slice(0, keep));
    }
    if (text.length <= max) return text;
  }
  return JSON.stringify({ truncated: true, chars: text.length });
}

/** A `*_json` field that is over the sink's limit: a marker that parses, in place of text that would not. */
function jsonFieldMarker(text: string): string {
  return JSON.stringify({ truncated: true, chars: text.length });
}

/**
 * A copy of `value` with every string cut to `max` characters and every array
 * or object cut to SINK_ENTRIES_MAX entries. Plain data only: an Error, a
 * Buffer or any other class instance is returned as it is, because the sink
 * that serializes it has its own bound (see createLogger).
 */
export function boundDeep<T>(value: T, max: number = SINK_STRING_MAX_CHARS, depth = 0): T {
  if (typeof value === 'string') return boundText(value, max) as T;
  if (value === null || typeof value !== 'object') return value;
  if (depth >= SINK_DEPTH_MAX) return '[depth limit]' as T;
  if (Array.isArray(value)) {
    return value.slice(0, SINK_ENTRIES_MAX).map((item: unknown) => boundDeep(item, max, depth + 1)) as T;
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  let kept = 0;
  for (const key of Object.keys(value)) {
    if (kept >= SINK_ENTRIES_MAX) break;
    const entry = (value as Record<string, unknown>)[key];
    out[boundText(key, 256)] =
      key.endsWith('_json') && typeof entry === 'string' && max === SINK_STRING_MAX_CHARS
        ? entry.length <= SINK_JSON_MAX_CHARS
          ? entry
          : jsonFieldMarker(entry)
        : boundDeep(entry, max, depth + 1);
    kept += 1;
  }
  return out as T;
}
