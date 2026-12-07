/**
 * Episode Writer: groups facts into narrative episodes.
 *
 * Algorithm:
 * 1. Load fact_facets for a set of facts
 * 2. Group by primary_subject
 * 3. Within subject: cluster by topic_key + temporal proximity
 * 4. Semantic coherence: avg pairwise cosine > 0.45
 * 5. Clusters of 3+ facts → episode
 * 6. LLM call (Haiku): generate title + summary
 * 7. Embed summary, insert episode + episode_facts + episode_vec
 *
 * Flag: EPISODES_ENABLED=true
 */

import { randomUUID as uuid } from 'node:crypto';
import { onByDefault } from '../config/flag-defaults.js';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { MemoryRecord } from '../schema/memory.js';
import type { FactFacet } from './facets.js';
import { encode, isInitialized } from '../embeddings/index.js';
import { createLogger } from '../config.js';
import { loggableContent } from '../config/content-capture.js';
import { callLLM } from '../llm/client.js';
import { getSharedCache } from '../cache/cache-store.js';
import { notOwnerArchivedPredicate, trustedMemoryReadPredicate } from '../repository/read-eligibility.js';

const log = createLogger('episodes');

const MIN_CLUSTER_SIZE = 3;
const COSINE_COHERENCE_THRESHOLD = 0.45;
const TEMPORAL_PROXIMITY_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface Episode {
  id: string;
  user_id: string;
  subject: string;
  title: string;
  summary: string;
  timeframe_start: string | null;
  timeframe_end: string | null;
  session_source: string | null;
  fact_count: number;
  created_at: string;
  updated_at: string;
}

export interface EpisodeFact {
  episode_id: string;
  fact_id: string;
  ordinal: number;
}

// --- Clustering ---

interface FactWithFacet {
  record: MemoryRecord;
  facet: FactFacet;
}

/**
 * Cluster facts by topic + temporal proximity within a subject.
 */
function clusterFacts(facts: FactWithFacet[]): FactWithFacet[][] {
  if (facts.length < MIN_CLUSTER_SIZE) return [];

  // Group by topic_key first
  const byTopic = new Map<string, FactWithFacet[]>();
  for (const f of facts) {
    const key = f.facet.topic_key || '__none__';
    if (!byTopic.has(key)) byTopic.set(key, []);
    byTopic.get(key)!.push(f);
  }

  const clusters: FactWithFacet[][] = [];

  for (const [_topic, topicFacts] of byTopic) {
    if (topicFacts.length < MIN_CLUSTER_SIZE) {
      // Too few for a topic cluster. Try temporal grouping.
      continue;
    }

    // Sort by creation time
    topicFacts.sort((a, b) => {
      const tA = a.facet.event_time || a.record.createdAt;
      const tB = b.facet.event_time || b.record.createdAt;
      return new Date(tA).getTime() - new Date(tB).getTime();
    });

    // Temporal proximity clustering within topic
    let current: FactWithFacet[] = [topicFacts[0]!];
    for (let i = 1; i < topicFacts.length; i++) {
      const prev = topicFacts[i - 1]!;
      const curr = topicFacts[i]!;
      const prevTime = new Date(prev.facet.event_time || prev.record.createdAt).getTime();
      const currTime = new Date(curr.facet.event_time || curr.record.createdAt).getTime();

      if (currTime - prevTime <= TEMPORAL_PROXIMITY_MS || isNaN(prevTime) || isNaN(currTime)) {
        // Same session/day, extend cluster
        current.push(curr);
      } else {
        if (current.length >= MIN_CLUSTER_SIZE) clusters.push(current);
        current = [curr];
      }
    }
    if (current.length >= MIN_CLUSTER_SIZE) clusters.push(current);
  }

  // Also try all no-topic facts as a single cluster
  const noTopic = byTopic.get('__none__');
  if (noTopic && noTopic.length >= MIN_CLUSTER_SIZE) {
    clusters.push(noTopic);
  }

  return clusters;
}

/**
 * Check semantic coherence of a cluster using pairwise cosine similarity.
 * Returns true if avg pairwise cosine > threshold.
 */
function checkCoherence(embeddings: (number[] | null)[]): boolean {
  const valid = embeddings.filter((e): e is number[] => e !== null && e.length > 0);
  if (valid.length < 2) return true; // Can't check, assume coherent

  let totalSim = 0;
  let pairs = 0;

  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      totalSim += cosineSimilarity(valid[i]!, valid[j]!);
      pairs++;
    }
  }

  if (pairs === 0) return true;
  return totalSim / pairs >= COSINE_COHERENCE_THRESHOLD;
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0,
    magA = 0,
    magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    magA += a[i]! * a[i]!;
    magB += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

// --- LLM title/summary generation ---

/** The model the title cache is keyed on. One source for the writer and for the purge below. */
export function episodeTitleModel(): string {
  return process.env.EPISODE_TITLE_MODEL || 'gpt-4o-mini';
}

/**
 * T-605: drop the cached title and summary written from this claim set. The
 * cache is keyed by a hash of subject and claims, so it cannot be searched for
 * a removed claim; it can only be asked to forget the exact set an episode was
 * built from. Best effort: the cache is a separate file that may be absent,
 * and an entry under another model or an older claim text is not reachable
 * from here (it can only be hit again by the identical claim set, which a
 * removed memory has left).
 */
export function forgetEpisodeTitles(subject: string, claims: string[]): void {
  try {
    getSharedCache().deleteEpisodeTitle(subject, claims, episodeTitleModel());
  } catch (err) {
    log.debug({ err }, 'Episode title cache purge skipped');
  }
}

/**
 * Generate episode title and summary via Haiku.
 * Falls back to deterministic generation if API is unavailable.
 */
export async function generateTitleAndSummary(
  subject: string,
  claims: string[],
  apiKey: string | undefined,
): Promise<{ title: string; summary: string }> {
  // S65 Sprint 1: Anthropic-specific apiKey gate replaced with
  // provider-agnostic check. If no LLM provider keys are configured at all,
  // skip the LLM call and go straight to deterministic fallback. Otherwise
  // try the engine callLLM (gpt-4o-mini default) and let the try/catch
  // below handle transient failures.
  void apiKey;
  const hasAnyProvider =
    !!process.env.OPENAI_API_KEY ||
    !!process.env.MISTRAL_API_KEY ||
    !!process.env.DEEPSEEK_API_KEY ||
    !!process.env.GOOGLE_API_KEY ||
    !!process.env.XAI_API_KEY ||
    !!process.env.ANTHROPIC_API_KEY;
  if (!hasAnyProvider) {
    return deterministicTitleSummary(subject, claims);
  }

  const model = episodeTitleModel();

  // S71 T4: persistent cache check. The in-process LRU on callLLM helps
  // within a single bench run, but LME fires this hook 40-60x per question
  // (vs ~6x per conversation for BEAM/LOCOMO) so every fresh run paid the
  // full cost cold. Per brain #2215, key on (subject, sorted-claims, model).
  let cache: ReturnType<typeof getSharedCache> | null = null;
  try {
    cache = getSharedCache();
    const hit = cache.getEpisodeTitle(subject, claims, model);
    if (hit) {
      return { title: hit.title, summary: hit.summary };
    }
  } catch (cacheErr) {
    // Cache unavailable (test env, disk failure, etc.), fall through to LLM call.
    // cache remains null from declaration; outer code checks via 'if (cache && ...)'.
    log.debug({ err: cacheErr }, 'Episode title cache unavailable, falling through');
  }

  try {
    const prompt = `Given these facts about "${subject}":\n${claims.map((c, i) => `${i + 1}. ${c}`).join('\n')}\n\nGenerate:\n1. A short title (max 8 words) capturing the core topic/event\n2. A brief summary (max 200 characters) connecting these facts\n\nRespond ONLY in this exact format:\nTITLE: <title>\nSUMMARY: <summary>`;

    // S65 M13: engine callLLM, gpt-4o-mini default for episode title gen.
    const text = (
      await callLLM(
        model,
        'You write episode titles and summaries in the exact format requested by the user prompt. Reply with both TITLE: and SUMMARY: lines.',
        prompt,
        120,
        0,
        { cacheKey: 'demiurge:episodes:title:v1' },
      )
    ).trim();

    const titleMatch = text.match(/TITLE:\s*(.+)/);
    const summaryMatch = text.match(/SUMMARY:\s*(.+)/);

    const title = titleMatch?.[1]?.trim().slice(0, 100) || deterministicTitle(subject, claims);
    const summary = summaryMatch?.[1]?.trim().slice(0, 200) || deterministicSummary(subject, claims);

    // S71 T4: write through to persistent cache on success. Fallback path
    // (deterministic) is NOT cached so a transient LLM failure doesn't
    // poison the cache with deterministic content.
    if (cache && titleMatch && summaryMatch) {
      try {
        cache.putEpisodeTitle(subject, claims, model, title, summary, 0);
      } catch (writeErr) {
        log.debug({ err: writeErr }, 'Episode title cache write failed');
      }
    }

    return { title, summary };
  } catch (err) {
    log.warn({ err }, 'Episode title/summary generation failed, using deterministic fallback');
    return deterministicTitleSummary(subject, claims);
  }
}

function deterministicTitle(subject: string, claims: string[]): string {
  const firstClaim = claims[0] || '';
  const words = firstClaim.split(/\s+/).slice(0, 6).join(' ');
  return `${subject}: ${words}`.slice(0, 100);
}

function deterministicSummary(subject: string, claims: string[]): string {
  return `${subject} - ${claims.length} related facts: ${claims.slice(0, 2).join('; ')}`.slice(0, 200);
}

export function deterministicTitleSummary(subject: string, claims: string[]): { title: string; summary: string } {
  return {
    title: deterministicTitle(subject, claims),
    summary: deterministicSummary(subject, claims),
  };
}

// --- Database operations ---

function insertEpisode(db: Database.Database, episode: Episode): void {
  db.prepare(
    `
    INSERT OR REPLACE INTO episodes (id, user_id, subject, title, summary, timeframe_start, timeframe_end, session_source, fact_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    episode.id,
    episode.user_id,
    episode.subject,
    episode.title,
    episode.summary,
    episode.timeframe_start,
    episode.timeframe_end,
    episode.session_source,
    episode.fact_count,
    episode.created_at,
    episode.updated_at,
  );
}

function insertEpisodeFact(db: Database.Database, ef: EpisodeFact): void {
  db.prepare(
    `
    INSERT OR IGNORE INTO episode_facts (episode_id, fact_id, ordinal) VALUES (?, ?, ?)
  `,
  ).run(ef.episode_id, ef.fact_id, ef.ordinal);
}

function insertEpisodeVec(db: Database.Database, id: string, embedding: number[]): void {
  db.prepare(
    `
    INSERT OR REPLACE INTO episode_vec (id, embedding) VALUES (?, ?)
  `,
  ).run(id, new Float32Array(embedding));
}

/**
 * The ids, of these, that the reader would still render: not deleted, trusted and
 * not rejected, and valid now (the predicate getEpisodeFactClaims applies).
 */
function eligibleMemberIds(db: Database.Database, ids: string[], userId: string): Set<string> {
  const nowIso = new Date().toISOString();
  const out = new Set<string>();
  const stmt = db.prepare(
    `SELECT 1 AS ok FROM memories m
     WHERE m.id = @id AND m.user_id = @userId AND m.deleted_at IS NULL
       AND ${trustedMemoryReadPredicate('m')}
       AND ${notOwnerArchivedPredicate('m')}
       AND (m.invalid_at IS NULL OR m.invalid_at > @nowIso)`,
  );
  for (const id of ids) if (stmt.get({ id, userId, nowIso })) out.add(id);
  return out;
}

// --- Main builder ---

/**
 * Build episodes from a set of fact IDs.
 * Called after benchmark seeding or after a batch of writes.
 */
export async function buildEpisodes(
  db: Database.Database,
  factIds: string[],
  apiKey: string | undefined,
  userId: string = 'system',
): Promise<Episode[]> {
  if (!onByDefault(process.env.EPISODES_ENABLED)) return [];
  if (factIds.length < MIN_CLUSTER_SIZE) return [];

  // Load facts and facets
  const facts: FactWithFacet[] = [];
  for (const fid of factIds) {
    // S310: tenant-qualified. The ids come from getBySubject for this same
    // userId, so the predicate never drops a fact the caller meant; without it
    // the B2 boundary (Packet J) refuses the statement and, before S310, the
    // ingest catch swallowed that refusal and every ingest built no episodes.
    const row = db
      .prepare('SELECT * FROM memories WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
      .get(fid, userId) as Record<string, unknown> | undefined;
    if (!row) continue;
    const facet = db.prepare('SELECT * FROM fact_facets WHERE fact_id = ?').get(fid) as
      Record<string, unknown> | undefined;
    if (!facet) continue;

    // Minimal record reconstruction for embedding lookup
    const embedding = db.prepare('SELECT embedding FROM memories_vec WHERE id = ?').get(fid) as
      { embedding: Float32Array } | undefined;

    facts.push({
      record: {
        id: row.id as string,
        claim: row.claim as string,
        subject: row.subject as string,
        createdAt: row.created_at as string,
        validFrom: (row.valid_from as string) || null,
        embedding: embedding ? Array.from(embedding.embedding) : null,
      } as MemoryRecord,
      facet: {
        fact_id: facet.fact_id as string,
        primary_subject: facet.primary_subject as string,
        mentioned_subjects: facet.mentioned_subjects as string,
        fact_kind: facet.fact_kind as string,
        topic_key: (facet.topic_key as string) || null,
        slot_group: (facet.slot_group as string) || null,
        slot_key: (facet.slot_key as string) || null,
        event_time: (facet.event_time as string) || null,
        turn_span_start: null,
        turn_span_end: null,
      },
    });
  }

  // Group by subject
  const bySubject = new Map<string, FactWithFacet[]>();
  for (const f of facts) {
    const subj = f.facet.primary_subject;
    if (!bySubject.has(subj)) bySubject.set(subj, []);
    bySubject.get(subj)!.push(f);
  }

  const episodes: Episode[] = [];
  const now = new Date().toISOString();

  for (const [subject, subjectFacts] of bySubject) {
    const clusters = clusterFacts(subjectFacts);

    for (let cluster of clusters) {
      // Coherence check
      const embeddings = cluster.map((f) => f.record.embedding);
      if (!checkCoherence(embeddings)) {
        log.debug(
          { ...loggableContent('subject', subject), clusterSize: cluster.length },
          'Cluster failed coherence check, skipping',
        );
        continue;
      }

      // T-909: members that stopped being eligible after the fact list was read
      // (archived, rejected, deleted) leave before the title model sees the claims,
      // so their text is never sent to a provider or written to the title cache.
      // The recheck after the call still covers a change during the call.
      const beforeCall = eligibleMemberIds(
        db,
        cluster.map((f) => f.record.id),
        userId,
      );
      if (beforeCall.size !== cluster.length) {
        cluster = cluster.filter((f) => beforeCall.has(f.record.id));
        if (cluster.length === 0) continue;
      }

      const claims = cluster.map((f) => f.record.claim);
      let { title, summary } = await generateTitleAndSummary(subject, claims, apiKey);

      // T-605: the model call above is a window in which a member can be rejected or
      // deleted, and an episode not yet written is invisible to the removal's rebuild.
      // Re-read the members under the reader's predicate here, with no await between
      // this check and the inserts below, and build from the ones still eligible.
      const eligibleIds = eligibleMemberIds(
        db,
        cluster.map((f) => f.record.id),
        userId,
      );
      if (eligibleIds.size !== cluster.length) {
        cluster = cluster.filter((f) => eligibleIds.has(f.record.id));
        if (cluster.length === 0) continue;
        ({ title, summary } = deterministicTitleSummary(
          subject,
          cluster.map((f) => f.record.claim),
        ));
      }

      // Compute timeframe
      const times = cluster
        .map((f) => f.facet.event_time || f.record.createdAt)
        .filter((t) => t && !isNaN(new Date(t).getTime()))
        .sort();

      const episodeId = uuid();
      const episode: Episode = {
        id: episodeId,
        user_id: userId,
        subject,
        title,
        summary,
        timeframe_start: times[0] || null,
        timeframe_end: times[times.length - 1] || null,
        session_source: null,
        fact_count: cluster.length,
        created_at: now,
        updated_at: now,
      };

      // Insert episode
      insertEpisode(db, episode);

      // Insert episode_facts
      for (let i = 0; i < cluster.length; i++) {
        insertEpisodeFact(db, {
          episode_id: episodeId,
          fact_id: cluster[i]!.record.id,
          ordinal: i,
        });
      }

      // Embed and insert into episode_vec
      if (isInitialized()) {
        try {
          const summaryEmbedding = await encode(summary);
          // A removal during the embed rebuilds this episode (it is written by now) and
          // changes its summary; this vector would then embed text that is gone.
          const current = db
            .prepare('SELECT summary FROM episodes WHERE id = ? AND user_id = ?')
            .get(episodeId, userId) as { summary: string } | undefined;
          if (current && current.summary === summary) insertEpisodeVec(db, episodeId, summaryEmbedding);
        } catch (err) {
          log.warn({ episodeId, err }, 'Failed to embed episode summary');
        }
      }

      episodes.push(episode);
      // B6: the title is written from the claims, and the subject names them.
      log.debug(
        {
          episodeId,
          ...loggableContent('subject', subject),
          ...loggableContent('title', title),
          factCount: cluster.length,
        },
        'Episode created',
      );
    }
  }

  log.info({ episodeCount: episodes.length, inputFacts: factIds.length }, 'Episode building complete');
  return episodes;
}
