import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ConversationStore } from '../dist/store.js';

test('schema v34 增量迁移保留原文与 v35 记忆存储，重开幂等并拒绝坏 FK 和未来版本', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-memory-v35-'));
  const path = join(directory, 'pa.sqlite');
  let store = new ConversationStore(path);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const room = store.ensureConversation('memory-v35', join(directory, 'session.jsonl'), {
    channel: 'qq', accountId: 'fixture', roomType: 'private', roomId: 'memory-v35',
  });
  store.recordInbound(room.id, '保留的迁移原文', {
    eventId: 'v35-source', senderId: 'alice', modelInputText: '保留的迁移原文',
  });
  const messageId = store.externalMessage(room.id, 'v35-source').id;
  const before = store.autoMemory.reserveCompressionBatch(room.id);
  const db = store.db;

  db.exec(`DROP TABLE memory_topic_outbox;
    DROP TABLE context_summary_versions;
    DROP TABLE memory_v2_jobs;
    DROP TABLE profile_observations;
    DROP TABLE message_quotes;
    DROP TABLE message_quote_map;
    PRAGMA user_version=34;`);
  store.close();
  store = new ConversationStore(path);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(store.db.prepare('SELECT text FROM messages WHERE id=?').get(messageId).text, '保留的迁移原文');

  const claim = () => store.autoMemory.claimNext(room.id, { pipeline: 'compression', owner: 'migration', leaseMs: 60000 });
  const oldJob = claim();
  assert.equal(oldJob.id, before.id);
  const oldInput = store.autoMemory.taskInput(oldJob);
  assert.equal(oldInput.memoryVersion, undefined, '升级前预约、尚未冻结的批次保持旧协议');
  assert.deepEqual(oldInput.messages.map(row => row.id), [messageId]);
  const now = Date.now();
  store.autoMemory.reserveMaterialsIfDue(room.id, now, { minMessages: 1 });
  const next = store.autoMemory.reserveMaterialsIfDue(room.id, now + 600001, { minMessages: 1 });
  store.close();

  store = new ConversationStore(path);
  const newJob = store.autoMemory.claimNext(room.id, { pipeline: 'materials', owner: 'migration', leaseMs: 60000 });
  assert.equal(newJob.id, next.id);
  assert.equal(store.autoMemory.taskInput(newJob).memoryVersion, 2);
  assert.deepEqual(store.autoMemory.taskInput(oldJob), oldInput);
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
  store.close();

  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys=OFF; PRAGMA user_version=34;');
  raw.prepare('INSERT INTO message_quote_map VALUES (?,?,?,?)').run(room.id, 'bad-ref', 'missing-message', messageId);
  raw.close();
  assert.throws(() => new ConversationStore(path), /外键损坏/);

  const future = new DatabaseSync(path);
  future.prepare('DELETE FROM message_quote_map WHERE reference_index=?').run('bad-ref');
  future.exec('PRAGMA user_version=36;');
  future.close();
  assert.throws(() => new ConversationStore(path), /高于当前支持版本/);
});
