import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AutoMemoryTaskInput } from './auto-memory-types.js';
import { AutoMemoryStore } from './auto-memory-store.js';

const timestamp = () => new Date().toISOString();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;

export function migrateProfileAttribution(db: DatabaseSync): void {
  db.exec(`ALTER TABLE person_profile_pending ADD COLUMN subject_json TEXT;
    CREATE TABLE message_profile_context(message_id TEXT PRIMARY KEY REFERENCES messages(id), mentioned_sender_ids_json TEXT NOT NULL);
    CREATE TABLE person_profile_subject_updates(
      person_id TEXT NOT NULL, revision INTEGER NOT NULL, fact_index INTEGER NOT NULL,
      message_id TEXT NOT NULL REFERENCES messages(id), speaker_person_id TEXT NOT NULL,
      evidence_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(person_id,revision,fact_index,message_id,evidence_json),
      FOREIGN KEY(person_id,revision) REFERENCES person_profile_revisions(person_id,revision));`);
}

/** Topic-only lexical index. The same SQL tokenizer is registered for every store connection. */
export function migrateMemoryRetrieval(db: DatabaseSync): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_topic_fts USING fts5(topic_id UNINDEXED, tokens, tokenize='unicode61');
    INSERT INTO memory_topic_fts(topic_id,tokens)
      SELECT id,history_tokens(summary) FROM memory_topics t
      WHERE NOT EXISTS(SELECT 1 FROM memory_topic_fts f WHERE f.topic_id=t.id);
    CREATE TRIGGER IF NOT EXISTS index_topic_insert AFTER INSERT ON memory_topics BEGIN
      INSERT INTO memory_topic_fts(topic_id,tokens) VALUES (NEW.id,history_tokens(NEW.summary));
    END;
    CREATE TRIGGER IF NOT EXISTS index_topic_update AFTER UPDATE OF summary ON memory_topics BEGIN
      DELETE FROM memory_topic_fts WHERE topic_id=OLD.id;
      INSERT INTO memory_topic_fts(topic_id,tokens) VALUES (NEW.id,history_tokens(NEW.summary));
    END;
    CREATE TRIGGER IF NOT EXISTS index_topic_delete AFTER DELETE ON memory_topics BEGIN
      DELETE FROM memory_topic_fts WHERE topic_id=OLD.id;
    END;
    CREATE INDEX IF NOT EXISTS person_fragment_identity_content ON person_fragments(person_id,source_type,content);
    CREATE TABLE IF NOT EXISTS topic_embedding_attempts (
      topic_id TEXT PRIMARY KEY REFERENCES memory_topics(id), model TEXT NOT NULL, dimensions INTEGER NOT NULL,
      input_version INTEGER NOT NULL, topic_version INTEGER NOT NULL, content_hash TEXT NOT NULL,
      error TEXT, created_at TEXT NOT NULL);
  `);
}

/** Called inside the conversation store's migration transaction. */
export function migrateAutoMemory(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE messages ADD COLUMN ingest_seq INTEGER;
    ALTER TABLE messages ADD COLUMN sent_at TEXT;
    CREATE TABLE message_ingest_order (seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE REFERENCES messages(id));
    INSERT INTO message_ingest_order (seq,message_id) SELECT rowid,id FROM messages ORDER BY rowid;
    UPDATE messages SET ingest_seq = (SELECT seq FROM message_ingest_order WHERE message_id = messages.id);
    CREATE UNIQUE INDEX message_ingest_sequence ON messages(ingest_seq);
    CREATE TRIGGER assign_message_sequence AFTER INSERT ON messages BEGIN
      INSERT INTO message_ingest_order(message_id) VALUES (NEW.id);
      UPDATE messages SET ingest_seq = last_insert_rowid() WHERE id = NEW.id;
    END;
    CREATE TABLE persons (id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE person_bindings (
      channel TEXT NOT NULL, account TEXT NOT NULL, room_type TEXT NOT NULL, room_id TEXT NOT NULL, sender_id TEXT NOT NULL,
      person_id TEXT NOT NULL REFERENCES persons(id), PRIMARY KEY(channel,account,room_type,room_id,sender_id));
    CREATE TABLE actor_person_bindings (actor_id TEXT PRIMARY KEY REFERENCES actors(id), person_id TEXT NOT NULL REFERENCES persons(id));
    CREATE TABLE person_profile_revisions (
      person_id TEXT NOT NULL REFERENCES persons(id), revision INTEGER NOT NULL, facts_json TEXT NOT NULL,
      job_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY(person_id,revision));
    CREATE TABLE auto_memory_checkpoints (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id), initial_seq INTEGER NOT NULL, completed_seq INTEGER NOT NULL,
      summary TEXT, summary_job_id TEXT);
    INSERT INTO auto_memory_checkpoints SELECT c.id, COALESCE(MAX(m.ingest_seq),0), COALESCE(MAX(m.ingest_seq),0),NULL,NULL
      FROM conversations c LEFT JOIN messages m ON m.conversation_id=c.id GROUP BY c.id;
    CREATE TABLE auto_memory_jobs (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id), reason TEXT NOT NULL CHECK(reason IN ('count','capacity')),
      status TEXT NOT NULL CHECK(status IN ('queued','running','failed','done')), start_seq INTEGER NOT NULL,end_seq INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, lease_token TEXT, lease_owner TEXT, lease_until INTEGER, error TEXT,input_json TEXT,progress_json TEXT,
      created_at TEXT NOT NULL, completed_at TEXT);
    CREATE INDEX auto_memory_jobs_order ON auto_memory_jobs(conversation_id,start_seq);
    CREATE TABLE auto_memory_job_messages (
      job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id),message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      ordinal INTEGER NOT NULL,PRIMARY KEY(job_id,message_id));
    CREATE TABLE memory_topics (
      id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id),job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id),
      summary TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1,content_hash TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE memory_topic_messages (topic_id TEXT NOT NULL REFERENCES memory_topics(id),message_id TEXT NOT NULL REFERENCES messages(id),PRIMARY KEY(topic_id,message_id));
    CREATE TABLE person_fragments (
      id TEXT PRIMARY KEY,person_id TEXT NOT NULL REFERENCES persons(id),job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id),
      topic_id TEXT REFERENCES memory_topics(id),content TEXT NOT NULL,source_type TEXT NOT NULL CHECK(source_type IN ('self','third_party','inference')),created_at TEXT NOT NULL);
    CREATE TABLE person_fragment_messages (fragment_id TEXT NOT NULL REFERENCES person_fragments(id),message_id TEXT NOT NULL REFERENCES messages(id),PRIMARY KEY(fragment_id,message_id));
    CREATE TABLE topic_embeddings (
      topic_id TEXT PRIMARY KEY REFERENCES memory_topics(id),model TEXT NOT NULL,dimensions INTEGER NOT NULL,input_version INTEGER NOT NULL,
      topic_version INTEGER NOT NULL,content_hash TEXT NOT NULL,vector_json TEXT NOT NULL,updated_at TEXT NOT NULL);
  `);
  const store = new AutoMemoryStore(db);
  const primary = db.prepare('SELECT DISTINCT person_id FROM primary_person_bindings').all();
  for (const row of primary) store.ensurePerson(String(row.person_id));
  db.exec('INSERT INTO person_bindings SELECT * FROM primary_person_bindings');
  for (const row of db.prepare('SELECT id FROM actors').all()) store.ensureActorPerson(String(row.id));
  db.exec(`UPDATE memories SET person_id=(SELECT person_id FROM actor_person_bindings WHERE actor_id=memories.subject_actor_id)
    WHERE person_id IS NULL AND scope_type='actor';`);
  for (const row of db.prepare(`SELECT DISTINCT person_id FROM memories WHERE person_id IS NOT NULL`).all()) store.ensurePerson(String(row.person_id));
  store.syncExplicitProfiles();
}

/** Visibility order is independent of ingest order: a late delivery always appends. */
export function migrateRollingContext(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE conversation_context_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      conversation_id TEXT NOT NULL REFERENCES conversations(id));
    CREATE INDEX context_messages_room ON conversation_context_messages(conversation_id,seq);
    INSERT INTO conversation_context_messages(message_id,conversation_id)
      SELECT m.id,m.conversation_id FROM messages m
      LEFT JOIN agent_runs r ON r.response_message_id=m.id LEFT JOIN deliveries d ON d.message_id=m.id
      WHERE m.message_kind='chat' AND (m.role='user' OR (r.status='completed' AND d.status='sent'))
      ORDER BY CASE WHEN m.role='assistant' THEN d.updated_at ELSE m.created_at END,m.ingest_seq;
    CREATE TABLE conversation_context_state (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id), cursor INTEGER NOT NULL DEFAULT 0,
      completed_seq INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, summary TEXT);
    -- A legacy summary may omit historical initial/deferred ranges. Keep every original
    -- visible until the first complete rolling snapshot succeeds.
    INSERT INTO conversation_context_state(conversation_id,summary)
      SELECT conversation_id,summary FROM auto_memory_checkpoints;
    CREATE TABLE auto_memory_context_jobs (
      job_id TEXT PRIMARY KEY REFERENCES auto_memory_jobs(id), base_revision INTEGER NOT NULL,
      start_cursor INTEGER NOT NULL, end_cursor INTEGER NOT NULL, previous_summary TEXT);
    CREATE TABLE auto_memory_context_job_messages (
      job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id), message_id TEXT NOT NULL REFERENCES messages(id),
      ordinal INTEGER NOT NULL, PRIMARY KEY(job_id,message_id));
    CREATE TRIGGER context_inbound_insert AFTER INSERT ON messages WHEN NEW.role='user' AND NEW.message_kind='chat' BEGIN
      INSERT INTO conversation_context_messages(message_id,conversation_id) VALUES(NEW.id,NEW.conversation_id);
    END;
    CREATE TRIGGER context_delivery_sent AFTER UPDATE OF status ON deliveries WHEN NEW.status='sent' BEGIN
      INSERT OR IGNORE INTO conversation_context_messages(message_id,conversation_id)
        SELECT m.id,m.conversation_id FROM messages m JOIN agent_runs r ON r.response_message_id=m.id
        WHERE m.id=NEW.message_id AND m.message_kind='chat' AND r.status='completed';
    END;
  `);
}

/** Preserve frozen work while separating context compression from material extraction. */
export function migrateMemoryPipelines(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE auto_memory_jobs_v21 (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
      reason TEXT NOT NULL CHECK(reason IN ('count','capacity','idle','interval')),
      status TEXT NOT NULL CHECK(status IN ('queued','running','failed','done')),
      start_seq INTEGER NOT NULL,end_seq INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,lease_owner TEXT,lease_until INTEGER,error TEXT,input_json TEXT,progress_json TEXT,
      created_at TEXT NOT NULL,completed_at TEXT,
      pipeline TEXT NOT NULL DEFAULT 'legacy' CHECK(pipeline IN ('legacy','compression','materials')));
    INSERT INTO auto_memory_jobs_v21(rowid,id,conversation_id,reason,status,start_seq,end_seq,attempts,
      lease_token,lease_owner,lease_until,error,input_json,progress_json,created_at,completed_at)
      SELECT rowid,id,conversation_id,reason,status,start_seq,end_seq,attempts,
      lease_token,lease_owner,lease_until,error,input_json,progress_json,created_at,completed_at FROM auto_memory_jobs;
    DROP TABLE auto_memory_jobs;
    ALTER TABLE auto_memory_jobs_v21 RENAME TO auto_memory_jobs;
    CREATE INDEX auto_memory_jobs_order ON auto_memory_jobs(conversation_id,pipeline,start_seq);
    CREATE TABLE auto_memory_legacy_isolations (
      job_id TEXT PRIMARY KEY REFERENCES auto_memory_jobs(id),reason TEXT NOT NULL,created_at TEXT NOT NULL,
      input_hash TEXT,progress_hash TEXT);
    CREATE TABLE auto_memory_material_state (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),observed_seq INTEGER NOT NULL DEFAULT 0,
      first_content_at INTEGER,last_content_at INTEGER,reserved_seq INTEGER NOT NULL DEFAULT 0,completed_seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE auto_memory_material_jobs (job_id TEXT PRIMARY KEY REFERENCES auto_memory_jobs(id));
    CREATE TABLE auto_memory_material_job_messages (
      job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id),message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      ordinal INTEGER NOT NULL,PRIMARY KEY(job_id,message_id));
    CREATE TABLE auto_memory_material_legacy_messages (
      message_id TEXT PRIMARY KEY REFERENCES messages(id),job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id),
      disposition TEXT NOT NULL CHECK(disposition IN ('done','isolated')));
    INSERT OR IGNORE INTO auto_memory_material_legacy_messages
      SELECT message_id,id,CASE WHEN status='done' THEN 'done' ELSE 'isolated' END FROM (
        SELECT jm.message_id,j.id,j.status,j.rowid AS job_rowid FROM auto_memory_job_messages jm JOIN auto_memory_jobs j ON j.id=jm.job_id
        UNION ALL SELECT jm.message_id,j.id,j.status,j.rowid AS job_rowid FROM auto_memory_context_job_messages jm JOIN auto_memory_jobs j ON j.id=jm.job_id)
      ORDER BY status='done' DESC,job_rowid;
    CREATE TABLE auto_memory_material_observed_pending (
      kind TEXT NOT NULL CHECK(kind IN ('person','self')),pending_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),observed_at INTEGER NOT NULL,
      assigned_job_id TEXT REFERENCES auto_memory_jobs(id),blocked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(kind,pending_id));
    CREATE TABLE auto_memory_material_job_pending (
      job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id),kind TEXT NOT NULL CHECK(kind IN ('person','self')),
      pending_id TEXT NOT NULL,payload_json TEXT NOT NULL,PRIMARY KEY(job_id,kind,pending_id));
    INSERT INTO auto_memory_material_observed_pending(kind,pending_id,conversation_id,observed_at,blocked)
      SELECT 'person',p.id,m.conversation_id,0,1 FROM person_profile_pending p JOIN messages m ON m.id=p.source_message_id
      WHERE EXISTS(SELECT 1 FROM auto_memory_material_legacy_messages l WHERE l.message_id=m.id AND l.disposition='isolated');
    INSERT INTO auto_memory_material_observed_pending(kind,pending_id,conversation_id,observed_at,blocked)
      SELECT 'self',p.id,m.conversation_id,0,1 FROM self_profile_pending p JOIN messages m ON m.id=p.source_message_id
      WHERE EXISTS(SELECT 1 FROM auto_memory_material_legacy_messages l WHERE l.message_id=m.id AND l.disposition='isolated');
  `);
  const observeCaptured=(kind:'person'|'self',id:string,jobId:string,blocked:boolean)=>{
    db.prepare(`INSERT OR IGNORE INTO auto_memory_material_observed_pending
      (kind,pending_id,conversation_id,observed_at,assigned_job_id,blocked) SELECT ?,p.id,m.conversation_id,0,?,?
      FROM ${kind==='person'?'person_profile_pending':'self_profile_pending'} p JOIN messages m ON m.id=p.source_message_id WHERE p.id=?`)
      .run(kind,jobId,blocked?1:0,id);
    if(blocked) db.prepare('UPDATE auto_memory_material_observed_pending SET blocked=1,assigned_job_id=? WHERE kind=? AND pending_id=?')
      .run(jobId,kind,id);
  };
  for(const row of db.prepare('SELECT id,status,input_json FROM auto_memory_jobs WHERE input_json IS NOT NULL').all()) {
    // Migration never rewrites or interprets a frozen protocol as current work.
    // Read only captured queue IDs; malformed/unknown payloads remain preserved.
    try {
      const input=parse<AutoMemoryTaskInput>(row.input_json);
      for(const profile of input.profiles??[]) for(const pending of profile.pending??[]) observeCaptured('person',pending.id,String(row.id),row.status!=='done');
      for(const pending of input.selfProfile?.pending??[]) observeCaptured('self',pending.id,String(row.id),row.status!=='done');
    } catch { /* Opaque historical input remains isolated with its original hash. */ }
  }
  for(const row of db.prepare(`SELECT DISTINCT r.pending_id,r.job_id,j.status FROM person_profile_pending_results r
    JOIN auto_memory_jobs j ON j.id=r.job_id`).all()) observeCaptured('person',String(row.pending_id),String(row.job_id),row.status!=='done');
  for (const row of db.prepare("SELECT * FROM auto_memory_jobs WHERE status<>'done'").all()) {
    db.prepare('INSERT INTO auto_memory_legacy_isolations VALUES (?,?,?,?,?)').run(String(row.id),
      '旧混合整理任务已隔离；固定输入、进度和租约保留，需操作者处理。',timestamp(),
      row.input_json==null?null:hash(String(row.input_json)),row.progress_json==null?null:hash(String(row.progress_json)));
  }
}

/** Manual backfills create new material work; legacy records remain immutable evidence. */
export function migrateMaterialBackfill(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE auto_memory_jobs_v22 (
      id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id),
      reason TEXT NOT NULL CHECK(reason IN ('count','capacity','idle','interval','backfill')),
      status TEXT NOT NULL CHECK(status IN ('queued','running','failed','done')),
      start_seq INTEGER NOT NULL,end_seq INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,lease_owner TEXT,lease_until INTEGER,error TEXT,input_json TEXT,progress_json TEXT,
      created_at TEXT NOT NULL,completed_at TEXT,
      pipeline TEXT NOT NULL DEFAULT 'legacy' CHECK(pipeline IN ('legacy','compression','materials')));
    INSERT INTO auto_memory_jobs_v22(rowid,id,conversation_id,reason,status,start_seq,end_seq,attempts,
      lease_token,lease_owner,lease_until,error,input_json,progress_json,created_at,completed_at,pipeline)
      SELECT rowid,id,conversation_id,reason,status,start_seq,end_seq,attempts,
      lease_token,lease_owner,lease_until,error,input_json,progress_json,created_at,completed_at,pipeline FROM auto_memory_jobs;
    DROP TABLE auto_memory_jobs;
    ALTER TABLE auto_memory_jobs_v22 RENAME TO auto_memory_jobs;
    CREATE INDEX auto_memory_jobs_order ON auto_memory_jobs(conversation_id,pipeline,start_seq);
    CREATE TABLE material_backfill_runs (
      id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id),reason TEXT NOT NULL,
      cutoff_context_seq INTEGER NOT NULL,plan_hash TEXT NOT NULL,plan_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE INDEX material_backfill_runs_room ON material_backfill_runs(conversation_id,created_at);
    CREATE TABLE material_backfill_jobs (
      run_id TEXT NOT NULL REFERENCES material_backfill_runs(id),job_id TEXT NOT NULL UNIQUE REFERENCES auto_memory_jobs(id),
      ordinal INTEGER NOT NULL,batch_json TEXT NOT NULL,PRIMARY KEY(run_id,ordinal));
    CREATE TABLE material_backfill_pending_audit (
      run_id TEXT NOT NULL REFERENCES material_backfill_runs(id),job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id),
      kind TEXT NOT NULL CHECK(kind IN ('person','self')),pending_id TEXT NOT NULL,
      previous_observed_at INTEGER,previous_assigned_job_id TEXT REFERENCES auto_memory_jobs(id),previous_blocked INTEGER,
      created_at TEXT NOT NULL,PRIMARY KEY(job_id,kind,pending_id));
  `);
}
