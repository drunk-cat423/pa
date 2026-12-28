import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { InboundMessage } from '../channel-types.js';
import { migrateMemoryV35 } from './memory-v35.js';
import { migrateProfileHistory } from '../profile-history.js';
import {
  migrateAutoMemory,
  migrateMaterialBackfill,
  migrateMemoryPipelines,
  migrateMemoryRetrieval,
  migrateProfileAttribution,
  migrateRollingContext,
} from '../auto-memory-migrations.js';
import { migrateResearch, migrateResearchArchives } from '../research-store.js';
import { migrateResearchCollection, migrateResearchWorkflow } from '../research-workflow-store.js';
import { migrateSelfProfile, migrateSelfProfileUpdates } from '../self-profile-store.js';
import { dropSessionIntegrityTriggers, migrateSessionIntegrity } from '../session-integrity-store.js';
import { inImmediateTransaction } from '../sqlite-utils.js';
import { migrateReminderDelivery, migrateWorkLedger } from '../work-ledger-store.js';

export const SCHEMA_VERSION = 37;
const OWNER_ID = 'local-owner';

export function ensureHotPathIndexes(db: DatabaseSync): void {
  db.exec(`CREATE INDEX IF NOT EXISTS auto_memory_pending_order
      ON auto_memory_jobs(conversation_id,pipeline) WHERE status<>'done';
      CREATE INDEX IF NOT EXISTS messages_conversation_ingest
        ON messages(conversation_id,ingest_seq);
      CREATE INDEX IF NOT EXISTS messages_actor_sender_name
        ON messages(actor_id,ingest_seq DESC) WHERE sender_name IS NOT NULL;
      CREATE INDEX IF NOT EXISTS person_profile_pending_source
        ON person_profile_pending(source_message_id);
      CREATE INDEX IF NOT EXISTS auto_memory_context_message_membership
        ON auto_memory_context_job_messages(message_id);
      CREATE INDEX IF NOT EXISTS auto_memory_recoveries_root
        ON auto_memory_recoveries(root_job_id);
      CREATE INDEX IF NOT EXISTS memory_topics_conversation
        ON memory_topics(conversation_id);
      CREATE INDEX IF NOT EXISTS work_notifications_by_work
        ON work_notifications(work_id,event_seq DESC);`);
}

function migrateChannels(db: DatabaseSync): void {
  db.exec(`
      CREATE TABLE rooms_v3 (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        account TEXT NOT NULL,
        external_chat_id TEXT NOT NULL,
        room_type TEXT NOT NULL CHECK (room_type IN ('group', 'private')),
        UNIQUE (channel, account, room_type, external_chat_id)
      );
      INSERT INTO rooms_v3 SELECT id, channel, account, external_chat_id, 'private' FROM rooms;
      DROP TABLE rooms;
      ALTER TABLE rooms_v3 RENAME TO rooms;
      CREATE TABLE actors_v3 (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('local-owner', 'external-user')),
        room_id TEXT REFERENCES rooms(id),
        external_user_id TEXT,
        UNIQUE (room_id, external_user_id),
        CHECK ((kind = 'local-owner' AND room_id IS NULL AND external_user_id IS NULL)
          OR (kind = 'external-user' AND room_id IS NOT NULL AND external_user_id IS NOT NULL))
      );
      INSERT INTO actors_v3 (id, kind) SELECT id, kind FROM actors;
      DROP TABLE actors;
      ALTER TABLE actors_v3 RENAME TO actors;
      ALTER TABLE messages ADD COLUMN model_input_text TEXT;
      ALTER TABLE messages ADD COLUMN external_event_id TEXT;
      ALTER TABLE messages ADD COLUMN sender_name TEXT;
      CREATE UNIQUE INDEX external_message_per_conversation ON messages(conversation_id, external_event_id)
        WHERE external_event_id IS NOT NULL;
      CREATE TABLE deliveries_v3 (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        run_id TEXT NOT NULL UNIQUE REFERENCES agent_runs(id),
        message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
        channel TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'uncertain')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        room_id TEXT NOT NULL REFERENCES rooms(id),
        external_message_id TEXT
      );
      INSERT INTO deliveries_v3
        SELECT d.id, d.conversation_id, d.run_id, d.message_id, d.channel, d.status, d.created_at, d.updated_at, c.room_id, NULL
        FROM deliveries d JOIN conversations c ON c.id = d.conversation_id;
      DROP TABLE deliveries;
      ALTER TABLE deliveries_v3 RENAME TO deliveries;
    `);
}

function migrateGroupMemories(db: DatabaseSync): void {
  db.exec(`
      ALTER TABLE memories ADD COLUMN subject_actor_id TEXT REFERENCES actors(id);
      ALTER TABLE memories ADD COLUMN writer_actor_id TEXT REFERENCES actors(id);
      ALTER TABLE memories ADD COLUMN profile_field TEXT
        CHECK (profile_field IS NULL OR (subject_actor_id IS NOT NULL
          AND profile_field IN ('diet', 'preferred_name', 'interests', 'reply_style')));
      CREATE UNIQUE INDEX active_profile_per_writer ON memories(conversation_id, subject_actor_id, writer_actor_id, profile_field)
        WHERE status = 'active' AND profile_field IS NOT NULL;
      ALTER TABLE messages ADD COLUMN message_kind TEXT NOT NULL DEFAULT 'chat' CHECK (message_kind IN ('chat', 'memory'));
      ALTER TABLE memory_events ADD COLUMN actor_id TEXT REFERENCES actors(id);
      ALTER TABLE memory_events ADD COLUMN source_message_id TEXT REFERENCES messages(id);
      ALTER TABLE memories ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'legacy' CHECK (scope_type IN ('legacy', 'room', 'actor'));
      ALTER TABLE memory_context_state ADD COLUMN history_after_rowid INTEGER NOT NULL DEFAULT 0 CHECK (history_after_rowid >= 0);
    `);
}

function migratePersonalMemories(db: DatabaseSync): void {
  db.exec(`
      ALTER TABLE memories ADD COLUMN person_id TEXT;
      ALTER TABLE memories ADD COLUMN occurred_at TEXT;
      ALTER TABLE memories ADD COLUMN expires_at TEXT;
      ALTER TABLE memories ADD COLUMN is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1));
      ALTER TABLE memories ADD COLUMN profile_source_self INTEGER NOT NULL DEFAULT 0 CHECK (profile_source_self IN (0, 1));
      UPDATE memories SET profile_source_self = 1 WHERE profile_field IS NOT NULL AND writer_actor_id = subject_actor_id
        AND EXISTS (SELECT 1 FROM messages source WHERE source.id = memories.source_message_id
          AND source.role = 'user' AND source.actor_id = memories.subject_actor_id AND source.conversation_id = memories.conversation_id);
      ALTER TABLE memory_revisions ADD COLUMN occurred_at TEXT;
      ALTER TABLE memory_revisions ADD COLUMN expires_at TEXT;
      CREATE TABLE primary_person_bindings (
        channel TEXT NOT NULL, account TEXT NOT NULL, room_type TEXT NOT NULL CHECK (room_type IN ('group', 'private')),
        room_id TEXT NOT NULL, sender_id TEXT NOT NULL, person_id TEXT NOT NULL,
        PRIMARY KEY (channel, account, room_type, room_id, sender_id)
      );
      DROP INDEX active_profile_per_writer;
      CREATE UNIQUE INDEX active_profile_per_writer ON memories(conversation_id, subject_actor_id, writer_actor_id, profile_field)
        WHERE status = 'active' AND is_current = 1 AND profile_field IS NOT NULL;
      CREATE UNIQUE INDEX active_person_profile ON memories(person_id, profile_field)
        WHERE status = 'active' AND is_current = 1 AND person_id IS NOT NULL AND profile_field IS NOT NULL AND writer_actor_id = subject_actor_id;
      CREATE INDEX memories_by_person ON memories(person_id, status, is_current, updated_at);
    `);
}

export function runStoreMigrations(db: DatabaseSync, databasePath: string, nowIso: () => string): void {
  const oldVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  if (!Number.isSafeInteger(oldVersion) || oldVersion < 0) throw new Error(`数据库版本 ${oldVersion} 无效，拒绝打开。`);
  if (oldVersion > SCHEMA_VERSION) throw new Error(`数据库版本 ${oldVersion} 高于当前支持版本 ${SCHEMA_VERSION}。`);
  if (oldVersion === SCHEMA_VERSION) {
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('数据库已有外键损坏，拒绝打开。');
    ensureHotPathIndexes(db);
    return;
  }
  if (oldVersion > 0 && oldVersion < SCHEMA_VERSION) {
    const backupPath = `${databasePath}.v${oldVersion}.${randomUUID()}.bak`;
    db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
  }
  // Old channel CHECK constraints require table replacement. Disable FK enforcement
  // before the transaction, then validate the complete migrated graph before commit.
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    inImmediateTransaction(db, () => {
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (version > SCHEMA_VERSION) throw new Error(`数据库版本 ${version} 高于当前支持版本 ${SCHEMA_VERSION}。`);
    if (version > 0 && db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('数据库已有外键损坏，拒绝迁移。');
    if (version === 0) {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
      if (tables.length > 0) throw new Error('拒绝初始化版本为 0 的非空未知数据库。');
      db.exec(`
        CREATE TABLE actors (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind = 'local-owner')
        );
        INSERT INTO actors (id, kind) VALUES ('${OWNER_ID}', 'local-owner');

        CREATE TABLE rooms (
          id TEXT PRIMARY KEY,
          channel TEXT NOT NULL CHECK (channel = 'cli'),
          account TEXT NOT NULL CHECK (account = 'local'),
          external_chat_id TEXT NOT NULL,
          UNIQUE (channel, account, external_chat_id)
        );
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL UNIQUE REFERENCES rooms(id),
          pi_session_file TEXT NOT NULL
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id),
          actor_id TEXT REFERENCES actors(id),
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          text TEXT NOT NULL,
          pi_entry_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE agent_runs (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id),
          input_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
          status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'interrupted')),
          response_message_id TEXT UNIQUE REFERENCES messages(id),
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          error_kind TEXT,
          error_message TEXT,
          recovered INTEGER NOT NULL DEFAULT 0 CHECK (recovered IN (0, 1)),
          started_at TEXT NOT NULL,
          finished_at TEXT,
          CHECK ((status = 'completed' AND response_message_id IS NOT NULL AND finished_at IS NOT NULL)
            OR (status <> 'completed' AND response_message_id IS NULL))
        );
        CREATE UNIQUE INDEX one_running_run_per_conversation ON agent_runs(conversation_id) WHERE status = 'running';
        CREATE TABLE deliveries (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id),
          run_id TEXT NOT NULL UNIQUE REFERENCES agent_runs(id),
          message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
          channel TEXT NOT NULL CHECK (channel = 'cli'),
          status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'uncertain')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        `);
    }
    if (version < 2) db.exec(`
        CREATE TABLE memories (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id),
          kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'episode')),
          content TEXT,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          status TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
          origin TEXT NOT NULL CHECK (origin = 'explicit_user'),
          source_event_id TEXT NOT NULL REFERENCES memory_events(id),
          source_message_id TEXT REFERENCES messages(id),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK ((status = 'active' AND content IS NOT NULL) OR (status = 'deleted' AND content IS NULL))
        );
        CREATE INDEX memories_by_conversation ON memories(conversation_id, status, updated_at);
        CREATE TABLE memory_events (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL REFERENCES conversations(id),
          memory_id TEXT NOT NULL REFERENCES memories(id) DEFERRABLE INITIALLY DEFERRED,
          action TEXT NOT NULL CHECK (action IN ('remember', 'correct', 'delete')),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          created_at TEXT NOT NULL
        );
        CREATE TABLE memory_revisions (
          memory_id TEXT NOT NULL REFERENCES memories(id),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          content TEXT,
          status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'deleted')),
          source_event_id TEXT NOT NULL REFERENCES memory_events(id),
          source_message_id TEXT REFERENCES messages(id),
          created_at TEXT NOT NULL,
          PRIMARY KEY (memory_id, revision),
          CHECK ((status IN ('active', 'superseded') AND content IS NOT NULL) OR (status = 'deleted' AND content IS NULL))
        );
        CREATE TABLE memory_uses (
          run_id TEXT NOT NULL REFERENCES agent_runs(id),
          memory_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          PRIMARY KEY (run_id, memory_id, revision),
          FOREIGN KEY (memory_id, revision) REFERENCES memory_revisions(memory_id, revision)
        );
        CREATE TABLE memory_context_state (
          conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
          reset_required INTEGER NOT NULL CHECK (reset_required IN (0, 1)),
          generation INTEGER NOT NULL CHECK (generation >= 0)
        );
      `);
    if (version < 3) migrateChannels(db);
    if (version < 4) migrateGroupMemories(db);
    if (version < 5) migratePersonalMemories(db);
    if (version < 6) migrateAutoMemory(db);
    if (version < 7) migrateSelfProfile(db);
    if (version < 8) db.exec(`
        CREATE UNIQUE INDEX delivery_conversation_identity ON deliveries(id, conversation_id);
        CREATE TABLE delivery_parts (
          delivery_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          part_index INTEGER NOT NULL CHECK (part_index >= 0),
          text TEXT NOT NULL CHECK (length(text) > 0),
          status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'uncertain', 'rejected')),
          external_message_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (delivery_id, part_index),
          FOREIGN KEY (delivery_id, conversation_id) REFERENCES deliveries(id, conversation_id),
          CHECK (status <> 'sent' OR (external_message_id IS NOT NULL AND length(external_message_id) > 0))
        );
        CREATE INDEX delivery_parts_external_id ON delivery_parts(conversation_id, external_message_id)
          WHERE status = 'sent';
      `);
    if (version < 9) db.exec(`
        CREATE TABLE self_profile_pending_v9 (
          id TEXT PRIMARY KEY, content TEXT NOT NULL, source_message_id TEXT NOT NULL REFERENCES messages(id),
          created_at TEXT NOT NULL, archived_revision INTEGER REFERENCES self_profile_revisions(revision), archived_at TEXT,
          UNIQUE(source_message_id,content));
        INSERT INTO self_profile_pending_v9 SELECT * FROM self_profile_pending ORDER BY rowid;
        DROP TABLE self_profile_pending;
        ALTER TABLE self_profile_pending_v9 RENAME TO self_profile_pending;
        CREATE INDEX active_self_profile_pending ON self_profile_pending(archived_revision);
        CREATE TABLE person_profile_pending (
          id TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES persons(id), content TEXT NOT NULL,
          source_message_id TEXT NOT NULL REFERENCES messages(id), source_type TEXT NOT NULL CHECK(source_type IN ('self','third_party','inference')),
          created_at TEXT NOT NULL, archived_revision INTEGER, archived_at TEXT,
          FOREIGN KEY(person_id, archived_revision) REFERENCES person_profile_revisions(person_id, revision));
        CREATE INDEX active_person_pending ON person_profile_pending(person_id, archived_revision);
        CREATE TABLE profile_tool_receipts (
          call_id TEXT NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id),
          source_message_id TEXT NOT NULL REFERENCES messages(id), operation TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY(source_message_id,call_id));
        CREATE TABLE run_progress (
          id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_runs(id), text TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending','sending','sent','uncertain','rejected')),
          external_message_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE VIRTUAL TABLE message_history_fts USING fts5(message_id UNINDEXED, tokens, tokenize='unicode61');
        INSERT INTO message_history_fts(message_id,tokens) SELECT id,history_tokens(text) FROM messages;
        CREATE TRIGGER history_message_insert AFTER INSERT ON messages BEGIN
          INSERT INTO message_history_fts(message_id,tokens) VALUES (NEW.id,history_tokens(NEW.text));
        END;
        CREATE TRIGGER history_message_update AFTER UPDATE OF text ON messages BEGIN
          DELETE FROM message_history_fts WHERE message_id=OLD.id;
          INSERT INTO message_history_fts(message_id,tokens) VALUES (NEW.id,history_tokens(NEW.text));
        END;
        CREATE TRIGGER history_message_delete AFTER DELETE ON messages BEGIN
          DELETE FROM message_history_fts WHERE message_id=OLD.id;
        END;
      `);
    if (version < 10) db.exec(`
        ALTER TABLE agent_runs ADD COLUMN pi_session_file TEXT CHECK (pi_session_file IS NULL OR length(trim(pi_session_file)) > 0);
        DROP INDEX one_running_run_per_conversation;
        CREATE UNIQUE INDEX one_running_run_per_conversation ON agent_runs(conversation_id)
          WHERE status = 'running' AND pi_session_file IS NULL;
        CREATE UNIQUE INDEX one_running_run_per_session ON agent_runs(pi_session_file)
          WHERE status = 'running' AND pi_session_file IS NOT NULL;
        CREATE UNIQUE INDEX message_conversation_identity ON messages(id, conversation_id);
        CREATE TABLE channel_tasks (
          id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
          message_id TEXT NOT NULL UNIQUE, input_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','interrupted')),
          result_delivery_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          FOREIGN KEY (message_id, conversation_id) REFERENCES messages(id, conversation_id),
          FOREIGN KEY (result_delivery_id, conversation_id) REFERENCES deliveries(id, conversation_id),
          CHECK (status <> 'completed' OR result_delivery_id IS NOT NULL)
        );
        CREATE INDEX channel_tasks_by_conversation ON channel_tasks(conversation_id, status, created_at);
        ALTER TABLE run_progress ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'passive' CHECK (delivery_mode IN ('passive','active'));
        ALTER TABLE run_progress ADD COLUMN reply_slot INTEGER CHECK (reply_slot IS NULL OR reply_slot >= 1);
        ALTER TABLE delivery_parts ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'passive' CHECK (delivery_mode IN ('passive','active'));
        ALTER TABLE delivery_parts ADD COLUMN reply_slot INTEGER CHECK (reply_slot IS NULL OR reply_slot >= 1);
      `);
    if (version < 11) {
      db.exec(`CREATE TABLE turn_preparations (
          source_message_id TEXT PRIMARY KEY REFERENCES messages(id), plan_json TEXT NOT NULL,
          receipt_json TEXT NOT NULL, created_at TEXT NOT NULL);
          CREATE TABLE room_rule_revisions (
            conversation_id TEXT NOT NULL REFERENCES conversations(id), rule_key TEXT NOT NULL,
            revision INTEGER NOT NULL, content TEXT NOT NULL, source_message_id TEXT NOT NULL REFERENCES messages(id),
            created_at TEXT NOT NULL, PRIMARY KEY(conversation_id,rule_key,revision));
          ALTER TABLE person_profile_pending ADD COLUMN purpose TEXT NOT NULL DEFAULT 'profile' CHECK(purpose IN ('profile','memory'));`);
      migrateMemoryRetrieval(db);
    }
    if (version < 12) db.exec(`CREATE TABLE self_profile_reclassifications (
        pending_id TEXT PRIMARY KEY REFERENCES self_profile_pending(id),
        source_message_id TEXT NOT NULL REFERENCES messages(id),
        conversation_id TEXT NOT NULL, rule_key TEXT NOT NULL, rule_revision INTEGER NOT NULL,
        from_revision INTEGER NOT NULL REFERENCES self_profile_revisions(revision),
        to_revision INTEGER NOT NULL REFERENCES self_profile_revisions(revision), created_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id,rule_key,rule_revision) REFERENCES room_rule_revisions(conversation_id,rule_key,revision),
        CHECK (to_revision > from_revision));`);
    if (version < 13) db.exec(`CREATE TABLE auto_memory_job_deferrals (
        job_id TEXT PRIMARY KEY REFERENCES auto_memory_jobs(id), reason TEXT NOT NULL, created_at TEXT NOT NULL,
        input_hash TEXT, progress_hash TEXT);`);
    if (version < 14) db.exec(`
        CREATE TABLE person_profile_pending_results (
          job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id), pending_id TEXT NOT NULL,
          person_id TEXT NOT NULL REFERENCES persons(id), source_message_id TEXT NOT NULL REFERENCES messages(id),
          source_type TEXT NOT NULL CHECK(source_type IN ('self','third_party','inference')),
          content_hash TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('merged','superseded','not_profile','deferred')),
          profile_revision INTEGER NOT NULL, fact_index INTEGER, replacement_message_id TEXT REFERENCES messages(id), reason TEXT,
          created_at TEXT NOT NULL, PRIMARY KEY(job_id,pending_id),
          FOREIGN KEY(person_id,profile_revision) REFERENCES person_profile_revisions(person_id,revision));
        CREATE INDEX profile_pending_results_person ON person_profile_pending_results(person_id,pending_id);
        CREATE TABLE person_profile_revision_sources (
          person_id TEXT NOT NULL, revision INTEGER NOT NULL, fact_index INTEGER NOT NULL,
          message_id TEXT NOT NULL REFERENCES messages(id), PRIMARY KEY(person_id,revision,fact_index,message_id),
          FOREIGN KEY(person_id,revision) REFERENCES person_profile_revisions(person_id,revision));`);
    if (version < 15) migrateRollingContext(db);
    if (version < 16) db.exec(`CREATE TABLE auto_memory_job_retirements (
        job_id TEXT PRIMARY KEY REFERENCES auto_memory_jobs(id), reason TEXT NOT NULL, created_at TEXT NOT NULL,
        input_hash TEXT, progress_hash TEXT);`);
    if (version < 17) db.exec(`
        ALTER TABLE delivery_parts ADD COLUMN reference_index TEXT;
        CREATE TABLE answer_documents (
          id TEXT PRIMARY KEY REFERENCES deliveries(id), conversation_id TEXT NOT NULL REFERENCES conversations(id),
          summary TEXT NOT NULL, pages_json TEXT NOT NULL, rendered_body TEXT NOT NULL, created_at TEXT NOT NULL,
          FOREIGN KEY(id,conversation_id) REFERENCES deliveries(id,conversation_id));
        CREATE TABLE answer_page_views (
          id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
          answer_id TEXT NOT NULL REFERENCES answer_documents(id), page_number INTEGER NOT NULL CHECK(page_number>=0),
          text TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('sending','sent','uncertain','rejected')),
          external_message_id TEXT, reference_index TEXT, delivery_mode TEXT NOT NULL, reply_slot INTEGER,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          FOREIGN KEY(answer_id,conversation_id) REFERENCES deliveries(id,conversation_id));
        CREATE INDEX answer_views_message ON answer_page_views(conversation_id,external_message_id);
        CREATE INDEX answer_views_reference ON answer_page_views(conversation_id,reference_index);`);
    if (version < 18) db.exec(`ALTER TABLE messages ADD COLUMN image_failure TEXT;
        CREATE TABLE message_images (
        message_id TEXT NOT NULL REFERENCES messages(id), image_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL, metadata_json TEXT NOT NULL, PRIMARY KEY(message_id,ordinal));
        CREATE INDEX message_images_asset ON message_images(image_id);`);
    if (version < 19) db.exec(`CREATE TABLE memory_fact_attributions (
        memory_id TEXT NOT NULL, revision INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('statement','correction')),
        subject_actor_ids_json TEXT NOT NULL, excluded_actor_ids_json TEXT NOT NULL,
        corrected_message_ids_json TEXT NOT NULL,
        PRIMARY KEY(memory_id,revision),
        FOREIGN KEY(memory_id,revision) REFERENCES memory_revisions(memory_id,revision));`);
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('数据库迁移后的外键校验失败。');
    if (version < 20) db.exec(`CREATE TABLE memory_topic_scopes (
        topic_id TEXT PRIMARY KEY REFERENCES memory_topics(id),
        start_ordinal INTEGER NOT NULL CHECK(start_ordinal >= 0),
        end_ordinal INTEGER NOT NULL CHECK(end_ordinal >= start_ordinal)
      );`);
    if (version < 21) migrateMemoryPipelines(db);
    if (version < 22) migrateMaterialBackfill(db);
    if (version < 23) { migrateProfileAttribution(db); migrateSelfProfileUpdates(db); }
    if (version < 24) migrateResearch(db);
    if (version < 25) migrateResearchWorkflow(db);
    if (version < 26) migrateResearchArchives(db);
    if (version < 27) migrateResearchCollection(db);
    if (version < 28) db.exec(`
        ALTER TABLE conversation_context_state ADD COLUMN summary_correction_hash TEXT;
        CREATE TABLE channel_task_failures (
          task_id TEXT PRIMARY KEY REFERENCES channel_tasks(id),
          conversation_id TEXT NOT NULL REFERENCES conversations(id),
          text TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('sending','sent','rejected','uncertain')),
          delivery_mode TEXT NOT NULL CHECK(delivery_mode IN ('passive','active')), reply_slot INTEGER,
          message_id TEXT UNIQUE REFERENCES messages(id), external_message_id TEXT, reference_index TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );`);
    if (version < 29) db.exec(`
        CREATE TABLE auto_memory_recoveries (
          failed_job_id TEXT PRIMARY KEY REFERENCES auto_memory_jobs(id),
          root_job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id), attempt INTEGER NOT NULL,
          due_at INTEGER NOT NULL, replacement_job_id TEXT UNIQUE REFERENCES auto_memory_jobs(id),
          created_at TEXT NOT NULL, manual_reason TEXT, manual_at TEXT);
        CREATE TABLE auto_memory_material_job_messages_v29 (
          job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id), message_id TEXT NOT NULL REFERENCES messages(id),
          ordinal INTEGER NOT NULL, PRIMARY KEY(job_id,message_id));
        INSERT INTO auto_memory_material_job_messages_v29 SELECT * FROM auto_memory_material_job_messages;
        DROP TABLE auto_memory_material_job_messages;
        ALTER TABLE auto_memory_material_job_messages_v29 RENAME TO auto_memory_material_job_messages;
        CREATE INDEX material_message_membership ON auto_memory_material_job_messages(message_id);
      `);
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('数据库迁移后的外键校验失败。');
    if (version < 30) {
      db.exec(`CREATE TABLE auto_memory_component_results (
          job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id), component TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('done','failed')), error TEXT, created_at TEXT NOT NULL, message_ids_json TEXT NOT NULL,
          PRIMARY KEY(job_id,component));
          CREATE TABLE IF NOT EXISTS message_profile_context_repairs (
            version INTEGER PRIMARY KEY, restored INTEGER NOT NULL, unverifiable INTEGER NOT NULL, created_at TEXT NOT NULL);`);
      let restored = 0, unverifiable = 0;
      for (const row of db.prepare(`SELECT m.id,m.text,m.external_event_id,a.external_user_id,
          r.channel,r.account,r.room_type,r.external_chat_id,t.input_json FROM messages m
          JOIN conversations c ON c.id=m.conversation_id JOIN rooms r ON r.id=c.room_id
          JOIN actors a ON a.id=m.actor_id AND a.room_id=c.room_id
          LEFT JOIN channel_tasks t ON t.message_id=m.id AND t.conversation_id=m.conversation_id
          LEFT JOIN message_profile_context x ON x.message_id=m.id
          WHERE m.role='user' AND m.external_event_id IS NOT NULL AND x.message_id IS NULL`).all()) {
        let input: Partial<InboundMessage> | undefined;
        try { input = JSON.parse(String(row.input_json)) as Partial<InboundMessage>; } catch { unverifiable++; continue; }
        if (!input || typeof input !== 'object' || !input.route || input.eventId !== row.external_event_id
          || input.senderId !== row.external_user_id || input.text !== row.text
          || input.route.channel !== row.channel || input.route.accountId !== row.account
          || input.route.roomType !== row.room_type || input.route.roomId !== row.external_chat_id
          || !Array.isArray(input.mentionedSenderIds) || !input.mentionedSenderIds.length
          || input.mentionedSenderIds.some(id => typeof id !== 'string' || !id.trim())) { unverifiable++; continue; }
        db.prepare('INSERT INTO message_profile_context VALUES (?,?)')
          .run(String(row.id), JSON.stringify([...new Set(input.mentionedSenderIds)])); restored++;
      }
      db.prepare('INSERT OR IGNORE INTO message_profile_context_repairs VALUES (30,?,?,?)').run(restored, unverifiable, nowIso());
    }
    if (version < 31) {
      db.exec(`CREATE TABLE maintenance_contracts(domain TEXT PRIMARY KEY, version INTEGER NOT NULL);
          INSERT INTO maintenance_contracts VALUES ('research-retention',1);
          CREATE INDEX channel_tasks_ready ON channel_tasks(conversation_id,status,created_at);
          CREATE INDEX channel_unfinished_runs ON agent_runs(conversation_id,started_at) WHERE status='running';
          UPDATE channel_tasks SET status='running' WHERE status='queued'
            AND EXISTS(SELECT 1 FROM agent_runs WHERE input_message_id=channel_tasks.message_id);`);
      migrateSessionIntegrity(db);
    }
    if (version < 32) migrateWorkLedger(db);
    if (version < 33) migrateReminderDelivery(db);
    if (version < 34) dropSessionIntegrityTriggers(db);
    if (version < 35) migrateMemoryV35(db);
    if (version < 36) migrateProfileHistory(db);
    if (version < 37) db.exec(`CREATE TABLE IF NOT EXISTS memory_topic_archives (
      topic_id TEXT PRIMARY KEY REFERENCES memory_topics(id),
      reason TEXT NOT NULL,
      archived_at TEXT NOT NULL
    ) WITHOUT ROWID;`);
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('数据库迁移后的外键校验失败。');
    ensureHotPathIndexes(db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}
