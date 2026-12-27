import type { DatabaseSync } from 'node:sqlite';

export function migrateMemoryV35(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_quote_map (
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      reference_index TEXT NOT NULL,
      message_id TEXT NOT NULL REFERENCES messages(id),
      citing_message_id TEXT NOT NULL REFERENCES messages(id),
      PRIMARY KEY (conversation_id, reference_index, message_id, citing_message_id)
    );
    CREATE TABLE IF NOT EXISTS message_quotes (
      message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id),
      quote_json TEXT NOT NULL CHECK (json_valid(quote_json))
    );
    CREATE TABLE IF NOT EXISTS profile_observations (
      id TEXT PRIMARY KEY NOT NULL,
      person_id TEXT NOT NULL REFERENCES persons(id),
      content TEXT NOT NULL,
      source_ids_json TEXT NOT NULL CHECK (json_valid(source_ids_json) AND json_type(source_ids_json) = 'array'),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'promoted', 'dismissed', 'expired')),
      revision INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS profile_observations_person_status_expiry
      ON profile_observations(person_id, status, expires_at);
    CREATE TABLE IF NOT EXISTS memory_v2_jobs (
      job_id TEXT PRIMARY KEY NOT NULL REFERENCES auto_memory_jobs(id)
    );
    CREATE TABLE IF NOT EXISTS context_summary_versions (
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      revision INTEGER NOT NULL,
      structure_json TEXT NOT NULL CHECK (json_valid(structure_json)),
      PRIMARY KEY (conversation_id, revision)
    );
    CREATE TABLE IF NOT EXISTS memory_topic_outbox (
      archive_key TEXT PRIMARY KEY NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      job_id TEXT NOT NULL REFERENCES auto_memory_jobs(id),
      summary TEXT NOT NULL,
      source_ids_json TEXT NOT NULL CHECK (json_valid(source_ids_json) AND json_type(source_ids_json) = 'array'),
      created_at TEXT NOT NULL,
      topic_id TEXT UNIQUE REFERENCES memory_topics(id)
    );
    CREATE INDEX IF NOT EXISTS memory_topic_outbox_pending
      ON memory_topic_outbox(conversation_id, created_at) WHERE topic_id IS NULL;
  `);
}
