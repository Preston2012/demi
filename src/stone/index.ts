/**
 * STONE: immutable raw conversation store.
 * Tier 1 of the three-tier architecture.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createLogger } from '../config.js';
import type Database from 'better-sqlite3-multiple-ciphers';

const log = createLogger('stone');

export const STONE_MIGRATIONS = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  logical_id TEXT,
  user_id TEXT,
  source TEXT NOT NULL DEFAULT 'unknown',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  participant_id TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS conversation_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  user_id TEXT,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  sequence_number INTEGER NOT NULL,
  timestamp TEXT NOT NULL,
  token_count INTEGER,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id)
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_seq
  ON conversation_messages(conversation_id, sequence_number);

CREATE INDEX IF NOT EXISTS idx_messages_timestamp
  ON conversation_messages(timestamp);

CREATE TABLE IF NOT EXISTS extraction_log (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  user_id TEXT,
  message_range_start INTEGER NOT NULL,
  message_range_end INTEGER NOT NULL,
  extracted_at TEXT NOT NULL DEFAULT (datetime('now')),
  memory_ids TEXT NOT NULL,
  extraction_model TEXT,
  extraction_prompt_hash TEXT,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id)
);

CREATE INDEX IF NOT EXISTS idx_extraction_conv
  ON extraction_log(conversation_id);

CREATE VIRTUAL TABLE IF NOT EXISTS stone_messages_fts USING fts5(
  content,
  conversation_id UNINDEXED,
  role UNINDEXED,
  sequence_number UNINDEXED,
  content=conversation_messages,
  content_rowid=rowid,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS stone_fts_insert AFTER INSERT ON conversation_messages BEGIN
  INSERT INTO stone_messages_fts(rowid, content, conversation_id, role, sequence_number)
  VALUES (new.rowid, new.content, new.conversation_id, new.role, new.sequence_number);
END;

CREATE TRIGGER IF NOT EXISTS stone_fts_delete AFTER DELETE ON conversation_messages BEGIN
  INSERT INTO stone_messages_fts(stone_messages_fts, rowid, content, conversation_id, role, sequence_number)
  VALUES ('delete', old.rowid, old.content, old.conversation_id, old.role, old.sequence_number);
END;
`;

export interface Conversation {
  id: string;
  source: string;
  startedAt: string;
  endedAt?: string;
  participantId?: string;
  metadata?: Record<string, unknown>;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  sequenceNumber: number;
  timestamp: string;
  tokenCount?: number;
  metadata?: Record<string, unknown>;
}

export interface ExtractionRecord {
  id: string;
  conversationId: string;
  messageRangeStart: number;
  messageRangeEnd: number;
  extractedAt: string;
  memoryIds: string[];
  extractionModel?: string;
  extractionPromptHash?: string;
}

export class StoneStore {
  private static readonly tenantContext = new AsyncLocalStorage<string>();
  private db: Database.Database;

  static runAsUser<T>(userId: string, fn: () => T): T {
    return StoneStore.tenantContext.run(userId, fn);
  }

  constructor(db: Database.Database) {
    this.db = db;
    this.db.exec(STONE_MIGRATIONS);
    this.migrateTenantColumns();
    log.info('STONE store initialized');
  }

  private migrateTenantColumns(): void {
    const ensureColumn = (table: string, column: string, definition: string): void => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    };

    ensureColumn('conversations', 'logical_id', 'TEXT');
    ensureColumn('conversations', 'user_id', 'TEXT');
    ensureColumn('conversation_messages', 'user_id', 'TEXT');
    ensureColumn('extraction_log', 'user_id', 'TEXT');

    this.db.exec(`
      UPDATE conversations SET logical_id = id WHERE logical_id IS NULL;
      UPDATE conversations
         SET user_id = participant_id
       WHERE user_id IS NULL AND participant_id IS NOT NULL;
      UPDATE conversation_messages
         SET user_id = (SELECT c.user_id FROM conversations c WHERE c.id = conversation_messages.conversation_id)
       WHERE user_id IS NULL;
      UPDATE extraction_log
         SET user_id = (SELECT c.user_id FROM conversations c WHERE c.id = extraction_log.conversation_id)
       WHERE user_id IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_user_logical
        ON conversations(user_id, logical_id) WHERE user_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_user_conv_seq
        ON conversation_messages(user_id, conversation_id, sequence_number);
      CREATE INDEX IF NOT EXISTS idx_extraction_user_conv
        ON extraction_log(user_id, conversation_id);
    `);
  }

  private userId(explicit?: string): string | undefined {
    return explicit ?? StoneStore.tenantContext.getStore();
  }

  private physicalConversationId(logicalId: string, userId: string): string {
    return `tenant:${Buffer.from(userId, 'utf8').toString('base64url')}:${logicalId}`;
  }

  private resolveConversationId(logicalId: string, explicitUserId?: string): { physicalId: string; userId?: string } {
    const userId = this.userId(explicitUserId);
    if (!userId) return { physicalId: logicalId };

    const existing = this.db
      .prepare(`SELECT id FROM conversations WHERE user_id = ? AND logical_id = ? LIMIT 1`)
      .get(userId, logicalId) as { id: string } | undefined;

    return {
      physicalId: existing?.id ?? this.physicalConversationId(logicalId, userId),
      userId,
    };
  }

  private mapConversation(row: Record<string, unknown>): Conversation {
    return {
      id: (row.logical_id ?? row.id) as string,
      source: row.source as string,
      startedAt: row.started_at as string,
      endedAt: (row.ended_at as string | null) ?? undefined,
      participantId: (row.participant_id as string | null) ?? undefined,
      metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    };
  }

  private mapMessage(row: Record<string, unknown>): ConversationMessage {
    return {
      id: row.id as string,
      conversationId: (row.logical_conversation_id ?? row.conversation_id) as string,
      role: row.role as 'user' | 'assistant' | 'system',
      content: row.content as string,
      sequenceNumber: row.sequence_number as number,
      timestamp: row.timestamp as string,
      tokenCount: (row.token_count as number | null) ?? undefined,
      metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    };
  }

  createConversation(conv: Conversation, explicitUserId?: string): void {
    const { physicalId, userId } = this.resolveConversationId(conv.id, explicitUserId);
    this.db
      .prepare(
        `INSERT INTO conversations
           (id, logical_id, user_id, source, started_at, ended_at, participant_id, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        physicalId,
        conv.id,
        userId ?? null,
        conv.source,
        conv.startedAt,
        conv.endedAt || null,
        conv.participantId || userId || null,
        conv.metadata ? JSON.stringify(conv.metadata) : null,
      );
  }

  appendMessage(msg: ConversationMessage, explicitUserId?: string): void {
    const { physicalId, userId } = this.resolveConversationId(msg.conversationId, explicitUserId);
    this.db
      .prepare(
        `INSERT INTO conversation_messages
           (id, conversation_id, user_id, role, content, sequence_number, timestamp, token_count, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id,
        physicalId,
        userId ?? null,
        msg.role,
        msg.content,
        msg.sequenceNumber,
        msg.timestamp,
        msg.tokenCount || null,
        msg.metadata ? JSON.stringify(msg.metadata) : null,
      );
  }

  getMessages(conversationId: string, explicitUserId?: string): ConversationMessage[] {
    const { physicalId, userId } = this.resolveConversationId(conversationId, explicitUserId);
    const rows = this.db
      .prepare(
        `SELECT cm.*, COALESCE(c.logical_id, c.id) AS logical_conversation_id
           FROM conversation_messages cm
           JOIN conversations c ON c.id = cm.conversation_id
          WHERE cm.conversation_id = ?
            AND ${userId ? 'cm.user_id = ? AND c.user_id = ?' : 'cm.user_id IS NULL AND c.user_id IS NULL'}
          ORDER BY cm.sequence_number ASC`,
      )
      .all(...(userId ? [physicalId, userId, userId] : [physicalId])) as Record<string, unknown>[];
    return rows.map((r) => this.mapMessage(r));
  }

  getMessageRange(
    conversationId: string,
    start: number,
    end: number,
    explicitUserId?: string,
  ): ConversationMessage[] {
    const { physicalId, userId } = this.resolveConversationId(conversationId, explicitUserId);
    const rows = this.db
      .prepare(
        `SELECT cm.*, COALESCE(c.logical_id, c.id) AS logical_conversation_id
           FROM conversation_messages cm
           JOIN conversations c ON c.id = cm.conversation_id
          WHERE cm.conversation_id = ?
            AND cm.sequence_number BETWEEN ? AND ?
            AND ${userId ? 'cm.user_id = ? AND c.user_id = ?' : 'cm.user_id IS NULL AND c.user_id IS NULL'}
          ORDER BY cm.sequence_number ASC`,
      )
      .all(...(userId ? [physicalId, start, end, userId, userId] : [physicalId, start, end])) as Record<
      string,
      unknown
    >[];
    return rows.map((r) => this.mapMessage(r));
  }

  logExtraction(record: ExtractionRecord, explicitUserId?: string): void {
    const { physicalId, userId } = this.resolveConversationId(record.conversationId, explicitUserId);
    this.db
      .prepare(
        `INSERT INTO extraction_log
           (id, conversation_id, user_id, message_range_start, message_range_end, memory_ids, extraction_model, extraction_prompt_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        physicalId,
        userId ?? null,
        record.messageRangeStart,
        record.messageRangeEnd,
        JSON.stringify(record.memoryIds),
        record.extractionModel || null,
        record.extractionPromptHash || null,
      );
  }

  getUnextractedMessages(conversationId: string, explicitUserId?: string): ConversationMessage[] {
    const { physicalId, userId } = this.resolveConversationId(conversationId, explicitUserId);
    const extracted = this.db
      .prepare(
        `SELECT MAX(message_range_end) AS max_end
           FROM extraction_log
          WHERE conversation_id = ?
            AND ${userId ? 'user_id = ?' : 'user_id IS NULL'}`,
      )
      .get(...(userId ? [physicalId, userId] : [physicalId])) as { max_end: number | null } | undefined;
    const startFrom = (extracted?.max_end ?? -1) + 1;
    const rows = this.db
      .prepare(
        `SELECT cm.*, COALESCE(c.logical_id, c.id) AS logical_conversation_id
           FROM conversation_messages cm
           JOIN conversations c ON c.id = cm.conversation_id
          WHERE cm.conversation_id = ?
            AND cm.sequence_number >= ?
            AND ${userId ? 'cm.user_id = ? AND c.user_id = ?' : 'cm.user_id IS NULL AND c.user_id IS NULL'}
          ORDER BY cm.sequence_number ASC`,
      )
      .all(...(userId ? [physicalId, startFrom, userId, userId] : [physicalId, startFrom])) as Record<
      string,
      unknown
    >[];
    return rows.map((r) => this.mapMessage(r));
  }

  getConversation(id: string, explicitUserId?: string): Conversation | null {
    const { physicalId, userId } = this.resolveConversationId(id, explicitUserId);
    const row = this.db
      .prepare(`SELECT * FROM conversations WHERE id = ? AND ${userId ? 'user_id = ?' : 'user_id IS NULL'}`)
      .get(...(userId ? [physicalId, userId] : [physicalId])) as Record<string, unknown> | undefined;
    return row ? this.mapConversation(row) : null;
  }

  listConversations(limit = 50, explicitUserId?: string): Conversation[] {
    const userId = this.userId(explicitUserId);
    const rows = this.db
      .prepare(
        `SELECT * FROM conversations
          WHERE ${userId ? 'user_id = ?' : 'user_id IS NULL'}
          ORDER BY started_at DESC LIMIT ?`,
      )
      .all(...(userId ? [userId, limit] : [limit])) as Record<string, unknown>[];
    return rows.map((r) => this.mapConversation(r));
  }

  getMessageCount(conversationId: string, explicitUserId?: string): number {
    const { physicalId, userId } = this.resolveConversationId(conversationId, explicitUserId);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM conversation_messages
          WHERE conversation_id = ? AND ${userId ? 'user_id = ?' : 'user_id IS NULL'}`,
      )
      .get(...(userId ? [physicalId, userId] : [physicalId])) as { count: number };
    return row.count;
  }

  getTotalTokens(conversationId: string, explicitUserId?: string): number {
    const { physicalId, userId } = this.resolveConversationId(conversationId, explicitUserId);
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(token_count), 0) AS total FROM conversation_messages
          WHERE conversation_id = ? AND ${userId ? 'user_id = ?' : 'user_id IS NULL'}`,
      )
      .get(...(userId ? [physicalId, userId] : [physicalId])) as { total: number };
    return row.total;
  }

  searchMessages(
    query: string,
    limit = 20,
    explicitUserId?: string,
  ): Array<ConversationMessage & { rank: number }> {
    const sanitized = query
      .replace(/['\u2019]s\b/g, '')
      .replace(/[^a-zA-Z0-9\s]/g, '')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 2)
      .join(' OR ');
    if (!sanitized) return [];

    const userId = this.userId(explicitUserId);
    const rows = this.db
      .prepare(
        `SELECT cm.*, COALESCE(c.logical_id, c.id) AS logical_conversation_id, fts.rank
           FROM stone_messages_fts fts
           JOIN conversation_messages cm ON cm.rowid = fts.rowid
           JOIN conversations c ON c.id = cm.conversation_id
          WHERE stone_messages_fts MATCH ?
            AND ${userId ? 'cm.user_id = ? AND c.user_id = ?' : 'cm.user_id IS NULL AND c.user_id IS NULL'}
          ORDER BY fts.rank
          LIMIT ?`,
      )
      .all(...(userId ? [sanitized, userId, userId, limit] : [sanitized, limit])) as Array<
      Record<string, unknown> & { rank: number }
    >;

    return rows.map((r) => ({ ...this.mapMessage(r), rank: r.rank }));
  }

  getNeighborMessages(
    conversationId: string,
    sequenceNumber: number,
    windowBefore = 2,
    windowAfter = 2,
    explicitUserId?: string,
  ): ConversationMessage[] {
    const start = Math.max(0, sequenceNumber - windowBefore);
    const end = sequenceNumber + windowAfter;
    return this.getMessageRange(conversationId, start, end, explicitUserId);
  }

  getConversationSummary(
    id: string,
    explicitUserId?: string,
  ): (Conversation & { messageCount: number; totalTokens: number }) | null {
    const conv = this.getConversation(id, explicitUserId);
    if (!conv) return null;
    return {
      ...conv,
      messageCount: this.getMessageCount(id, explicitUserId),
      totalTokens: this.getTotalTokens(id, explicitUserId),
    };
  }
}