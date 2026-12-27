import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AutoMemoryTaskInput, ValidatedExtract } from './auto-memory-types.js';
import { inImmediateTransaction } from './sqlite-utils.js';
import { topicSourceKey } from './context-compaction.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function archiveKey(conversationId: string, messageIds: string[], slot = 0) {
  return slot + '.' + digest(JSON.stringify([conversationId,topicSourceKey({messageIds,slot})]));
}

export function stageRetiredTopics(
  db: DatabaseSync, input: AutoMemoryTaskInput, topics: NonNullable<ValidatedExtract['retiredTopics']>, endCursor: number,
): void {
  if (!db.isTransaction || input.pipeline !== 'compression' || input.memoryVersion !== 2) {
    throw new Error('退场话题只能与新版压缩摘要一起提交。');
  }
  const { job } = input;
  const known = new Set([...job.messageIds, ...(input.previousContextSummary?.items.flatMap(item => item.messageIds) ?? [])]);
  const source = db.prepare(`SELECT EXISTS(
      SELECT 1 FROM auto_memory_material_legacy_messages WHERE message_id=c.message_id
      UNION ALL SELECT 1 FROM auto_memory_material_job_messages jm
        WHERE jm.message_id=c.message_id AND NOT EXISTS (SELECT 1 FROM memory_v2_jobs v WHERE v.job_id=jm.job_id)
    ) AS legacy FROM conversation_context_messages c JOIN messages m ON m.id=c.message_id AND m.conversation_id=c.conversation_id
    WHERE c.message_id=? AND c.conversation_id=? AND m.message_kind='chat' AND c.seq<=?`);
  const insert = db.prepare(`INSERT INTO memory_topic_outbox(archive_key,conversation_id,job_id,summary,source_ids_json,created_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(archive_key) DO NOTHING`);
  for (const topic of topics) {
    const ids = [...new Set(topic.messageIds)].sort().filter(id => {
      const row = known.has(id) && source.get(id, job.conversationId, endCursor);
      if (!row) throw new Error('退场话题只能引用当前压缩范围或上一版摘要中可核验的原话。');
      return !row.legacy;
    });
    if (!ids.length) continue;
    const summary = topic.summary.trim();
    const key = archiveKey(job.conversationId, ids, topic.slot);
    insert.run(key, job.conversationId, job.id, summary, JSON.stringify(ids), new Date().toISOString());
  }
}

function projectOne(db: DatabaseSync, key: string, conversationId: string): void {
  const item = db.prepare(`SELECT job_id,summary,source_ids_json,created_at FROM memory_topic_outbox
    WHERE archive_key=? AND conversation_id=? AND topic_id IS NULL`).get(key, conversationId);
  if (!item) return;
  const ids: unknown = JSON.parse(String(item.source_ids_json));
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id)
    || archiveKey(conversationId, ids, Number(key.split('.')[0])) !== key) throw new Error('待归档来源与首次提交不一致。');
  const topicId = randomUUID();
  db.prepare(`INSERT INTO memory_topics(id,conversation_id,job_id,summary,content_hash,created_at)
    VALUES (?,?,?,?,?,?)`).run(topicId, conversationId, item.job_id!, item.summary!, digest(String(item.summary)), item.created_at!);
  const addSource = db.prepare('INSERT INTO memory_topic_messages(topic_id,message_id) VALUES (?,?)');
  for (const id of ids) addSource.run(topicId, id);
  db.prepare('UPDATE memory_topic_outbox SET topic_id=? WHERE archive_key=?').run(topicId, key);
}

export function flushRetiredTopics(db: DatabaseSync, conversationId: string): boolean {
  const pending = db.prepare(`SELECT archive_key FROM memory_topic_outbox WHERE conversation_id=? AND topic_id IS NULL
    ORDER BY created_at,archive_key LIMIT 32`).all(conversationId);
  let failed = false;
  for (const row of pending) {
    try {
      inImmediateTransaction(db, () => projectOne(db, String(row.archive_key), conversationId));
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error('部分历史话题写入失败，已保留待归档记录。');
  return pending.length === 32;
}
