import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ConversationStore } from '../dist/store.js';
import { countProfileStates, readProfileRevision } from '../dist/profile-history.js';

test('v34 升级保留全部画像版本与来源，复用相同条目，重开幂等并拒绝坏外键和未来版本', t => {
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

  const person = store.autoMemory.personForActor(store.findActor(room.id,'alice'));
  const legacy = [{content:'希望先讲结论',sourceType:'self',messageIds:[messageId]}];
  for (let revision=1; revision<=3; revision++) {
    db.prepare('INSERT INTO person_profile_revisions VALUES (?,?,?,NULL,?)')
      .run(person,revision,JSON.stringify(legacy),new Date().toISOString());
    db.prepare('INSERT INTO person_profile_revision_sources VALUES (?,?,?,?)').run(person,revision,0,messageId);
  }
  db.prepare('UPDATE persons SET revision=3 WHERE id=?').run(person);
  db.exec(`DROP TABLE profile_history_sources;
    DROP TABLE profile_history_objects;
    DROP TABLE memory_topic_archives;
    DROP TABLE memory_topic_outbox;
    DROP TABLE context_summary_versions;
    DROP TABLE memory_v2_jobs;
    DROP TABLE profile_observations;
    DROP TABLE message_quotes;
    DROP TABLE message_quote_map;
    PRAGMA user_version=34;`);
  store.close();
  store = new ConversationStore(path);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 37);
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(store.db.prepare('SELECT text FROM messages WHERE id=?').get(messageId).text, '保留的迁移原文');
  assert.equal(store.db.prepare('SELECT count(*) n FROM profile_history_objects').get().n,1);
  assert.deepEqual(store.autoMemory.profile(person).facts,legacy);
  assert.equal(countProfileStates(store.db,person,true),1);
  for (const revision of [1,2,3]) {
    assert.deepEqual(readProfileRevision(store.db,person,revision),{facts:legacy,sources:[[messageId]]});
  }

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
  assert.deepEqual(readProfileRevision(store.db,person,1),{facts:legacy,sources:[[messageId]]});
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
  store.close();

  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys=OFF; PRAGMA user_version=34;');
  raw.prepare('INSERT INTO message_quote_map VALUES (?,?,?,?)').run(room.id, 'bad-ref', 'missing-message', messageId);
  raw.close();
  assert.throws(() => new ConversationStore(path), /外键损坏/);

  const future = new DatabaseSync(path);
  future.prepare('DELETE FROM message_quote_map WHERE reference_index=?').run('bad-ref');
  future.exec('PRAGMA user_version=38;');
  future.close();
  assert.throws(() => new ConversationStore(path), /高于当前支持版本/);
});
