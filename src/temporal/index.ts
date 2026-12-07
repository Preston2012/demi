/**
 * Temporal Event Store.
 * Structured SVO (Subject-Verb-Object) events with ISO 8601 timestamps.
 * Enables precise temporal reasoning: event ordering, date arithmetic,
 * "who did X first", "what happened after Y".
 *
 * Chronos research shows temporal events = 58.9% of LME gains.
 * Our LME error analysis: 53% of errors are temporal reasoning failures.
 */

import { randomUUID } from 'node:crypto';
import { createLogger } from '../config.js';
import type Database from 'better-sqlite3-multiple-ciphers';
import { notOwnerArchivedPredicate, trustedMemoryReadPredicate } from '../repository/read-eligibility.js';

const log = createLogger('temporal');

// --- Schema ---

export const TEMPORAL_MIGRATIONS = `
CREATE TABLE IF NOT EXISTS temporal_events (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  verb TEXT NOT NULL,
  object TEXT,
  event_datetime TEXT,
  event_end_datetime TEXT,
  event_type TEXT NOT NULL DEFAULT 'event',
  granularity TEXT NOT NULL DEFAULT 'day',
  confidence REAL NOT NULL DEFAULT 1.0,
  source_conversation_id TEXT,
  source_message_sequence INTEGER,
  source_memory_id TEXT,
  raw_temporal_expression TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  user_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_temporal_datetime
  ON temporal_events(event_datetime) WHERE event_datetime IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_temporal_subject
  ON temporal_events(subject);

CREATE INDEX IF NOT EXISTS idx_temporal_type
  ON temporal_events(event_type);

CREATE INDEX IF NOT EXISTS idx_temporal_source_conv
  ON temporal_events(source_conversation_id) WHERE source_conversation_id IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS temporal_events_fts USING fts5(
  subject,
  verb,
  object,
  raw_temporal_expression UNINDEXED,
  content=temporal_events,
  content_rowid=rowid,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS temporal_fts_insert AFTER INSERT ON temporal_events BEGIN
  INSERT INTO temporal_events_fts(rowid, subject, verb, object, raw_temporal_expression)
  VALUES (new.rowid, new.subject, new.verb, new.object, new.raw_temporal_expression);
END;

CREATE TRIGGER IF NOT EXISTS temporal_fts_delete AFTER DELETE ON temporal_events BEGIN
  INSERT INTO temporal_events_fts(temporal_events_fts, rowid, subject, verb, object, raw_temporal_expression)
  VALUES ('delete', old.rowid, old.subject, old.verb, old.object, old.raw_temporal_expression);
END;
`;

// --- Types ---

export type EventType = 'event' | 'state_change' | 'preference' | 'commitment' | 'relationship' | 'achievement';
export type Granularity = 'exact' | 'day' | 'week' | 'month' | 'year' | 'relative';

export interface TemporalEvent {
  id: string;
  subject: string;
  verb: string;
  object?: string;
  eventDatetime?: string; // ISO 8601
  eventEndDatetime?: string; // for duration events
  eventType: EventType;
  granularity: Granularity;
  confidence: number;
  sourceConversationId?: string;
  sourceMessageSequence?: number;
  sourceMemoryId?: string;
  rawTemporalExpression?: string; // "last Tuesday", "in March 2024"
  createdAt?: string;
}

// --- Store ---

/**
 * F29 trust model: what makes an event servable.
 *
 * An event is free text (subject, verb, object) that dispatch.search puts in
 * front of the model as a dated timeline. Until F29 the table had no tenant
 * column, no read took a tenant, and no read looked at the memory an event is
 * anchored to. Any credential could write an event, and the next temporal
 * question from ANY tenant got it, whether or not its source memory had ever
 * been approved.
 *
 * Every read now takes the caller and joins the source memory. An event is
 * served only when that memory belongs to the caller, is not deleted and passes
 * the trust predicate, and when the event's own user_id is the caller's or NULL.
 * NULL is a row written before the column existed (or by the low-level
 * addEvent with no user): it has no tenant of its own, so the join to a memory
 * the caller owns is the only thing that can vouch for it. An event with no
 * source memory matches no join and is never served.
 */
const SERVABLE_FROM = `
  FROM temporal_events te
  JOIN memories m
    ON m.id = te.source_memory_id
   AND m.user_id = @userId
   AND m.deleted_at IS NULL
   AND ${trustedMemoryReadPredicate('m')}
   AND ${notOwnerArchivedPredicate('m')}`;
const OWNED = `(te.user_id = @userId OR te.user_id IS NULL)`;

export class TemporalStore {
  private db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
    this.db.exec(TEMPORAL_MIGRATIONS);
    // F29: a store created before the column existed gains it here. Nothing is
    // backfilled: a legacy row keeps NULL and is served only through the join
    // to its source memory (see SERVABLE_FROM), so no statement has to read
    // memories across tenants to guess an owner.
    const cols = this.db.pragma('table_info(temporal_events)') as { name: string }[];
    if (!cols.some((c) => c.name === 'user_id')) {
      this.db.exec(`ALTER TABLE temporal_events ADD COLUMN user_id TEXT`);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_temporal_user ON temporal_events(user_id)`);
    log.info('Temporal event store initialized');
  }

  /**
   * Insert a temporal event. `userId` stamps the owner; the dispatch path
   * always passes it. Without it the row is written the legacy way, ownerless.
   *
   * The id is the caller's, and the table's key is the id alone. An id that
   * already exists under the same owner is ignored, as before (a repeat of the
   * same event). An id that exists under a DIFFERENT owner used to be ignored
   * too, which let one tenant hold an id so that another tenant's event with
   * that id never landed, in silence. That event is now stored under an id the
   * store makes, so both exist and neither tenant can tell the other chose
   * the same name.
   */
  addEvent(event: TemporalEvent, userId?: string): void {
    const owner = userId ?? null;
    let id = event.id;
    const existing = this.db.prepare(`SELECT user_id AS owner FROM temporal_events WHERE id = ?`).get(id) as
      { owner: string | null } | undefined;
    if (existing) {
      if (existing.owner === owner) return;
      id = randomUUID();
    }
    this.db
      .prepare(
        `
      INSERT INTO temporal_events
        (id, subject, verb, object, event_datetime, event_end_datetime,
         event_type, granularity, confidence, source_conversation_id,
         source_message_sequence, source_memory_id, raw_temporal_expression, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        id,
        event.subject,
        event.verb,
        event.object || null,
        event.eventDatetime || null,
        event.eventEndDatetime || null,
        event.eventType,
        event.granularity,
        event.confidence,
        event.sourceConversationId || null,
        event.sourceMessageSequence ?? null,
        event.sourceMemoryId || null,
        event.rawTemporalExpression || null,
        owner,
      );
  }

  /** Batch insert events for one owner. */
  addEvents(events: TemporalEvent[], userId: string): number {
    const insert = this.db.transaction((evts: TemporalEvent[]) => {
      let count = 0;
      for (const e of evts) {
        try {
          const before = this.db
            .prepare(`SELECT 1 AS hit FROM temporal_events WHERE id = ? AND user_id IS ?`)
            .get(e.id, userId);
          this.addEvent(e, userId);
          if (!before) count++;
        } catch (err) {
          log.warn({ id: e.id, err }, 'Failed to insert temporal event');
        }
      }
      return count;
    });
    const count = insert(events);
    log.info({ count, total: events.length }, 'Temporal events batch inserted');
    return count;
  }

  /** Search events by text (FTS5), for one caller. */
  searchEvents(query: string, limit: number, userId: string): TemporalEvent[] {
    const sanitized = query
      .replace(/['’]s\b/g, '')
      .replace(/[^a-zA-Z0-9\s]/g, '')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 2)
      .join(' OR ');

    if (!sanitized || !userId) return [];

    const rows = this.db
      .prepare(
        `
      SELECT te.*
      ${SERVABLE_FROM}
      JOIN temporal_events_fts fts ON fts.rowid = te.rowid
      WHERE temporal_events_fts MATCH @match
        AND ${OWNED}
      ORDER BY fts.rank
      LIMIT @limit
    `,
      )
      .all({ match: sanitized, limit, userId }) as Record<string, unknown>[];

    return rows.map(this.rowToEvent);
  }

  /** Get events in a datetime range, for one caller. */
  getEventsInRange(startDatetime: string, endDatetime: string, limit: number, userId: string): TemporalEvent[] {
    if (!userId) return [];
    const rows = this.db
      .prepare(
        `
      SELECT te.*
      ${SERVABLE_FROM}
      WHERE te.event_datetime >= @start AND te.event_datetime <= @end
        AND ${OWNED}
      ORDER BY te.event_datetime ASC
      LIMIT @limit
    `,
      )
      .all({ start: startDatetime, end: endDatetime, limit, userId }) as Record<string, unknown>[];

    return rows.map(this.rowToEvent);
  }

  /** Get events for a specific subject, for one caller. */
  getEventsBySubject(subject: string, limit: number, userId: string): TemporalEvent[] {
    if (!userId) return [];
    const rows = this.db
      .prepare(
        `
      SELECT te.*
      ${SERVABLE_FROM}
      WHERE LOWER(te.subject) = LOWER(@subject)
        AND ${OWNED}
      ORDER BY te.event_datetime ASC NULLS LAST
      LIMIT @limit
    `,
      )
      .all({ subject, limit, userId }) as Record<string, unknown>[];

    return rows.map(this.rowToEvent);
  }

  /** Get one caller's events ordered by datetime (timeline view). */
  getTimeline(limit: number, userId: string): TemporalEvent[] {
    if (!userId) return [];
    const rows = this.db
      .prepare(
        `
      SELECT te.*
      ${SERVABLE_FROM}
      WHERE te.event_datetime IS NOT NULL
        AND ${OWNED}
      ORDER BY te.event_datetime ASC
      LIMIT @limit
    `,
      )
      .all({ limit, userId }) as Record<string, unknown>[];

    return rows.map(this.rowToEvent);
  }

  /** How many events one caller can be served. */
  getEventCount(userId: string): number {
    if (!userId) return 0;
    const row = this.db
      .prepare(
        `
      SELECT COUNT(*) AS count
      ${SERVABLE_FROM}
      WHERE ${OWNED}
    `,
      )
      .get({ userId }) as { count: number };
    return row.count;
  }

  /** Get one caller's events by conversation. */
  getEventsByConversation(conversationId: string, userId: string): TemporalEvent[] {
    if (!userId) return [];
    const rows = this.db
      .prepare(
        `
      SELECT te.*
      ${SERVABLE_FROM}
      WHERE te.source_conversation_id = @conversationId
        AND ${OWNED}
      ORDER BY te.source_message_sequence ASC, te.event_datetime ASC
    `,
      )
      .all({ conversationId, userId }) as Record<string, unknown>[];

    return rows.map(this.rowToEvent);
  }

  private rowToEvent(r: Record<string, unknown>): TemporalEvent {
    return {
      id: r.id as string,
      subject: r.subject as string,
      verb: r.verb as string,
      object: r.object as string | undefined,
      eventDatetime: r.event_datetime as string | undefined,
      eventEndDatetime: r.event_end_datetime as string | undefined,
      eventType: r.event_type as EventType,
      granularity: r.granularity as Granularity,
      confidence: r.confidence as number,
      sourceConversationId: r.source_conversation_id as string | undefined,
      sourceMessageSequence: r.source_message_sequence as number | undefined,
      sourceMemoryId: r.source_memory_id as string | undefined,
      rawTemporalExpression: r.raw_temporal_expression as string | undefined,
      createdAt: r.created_at as string | undefined,
    };
  }
}
