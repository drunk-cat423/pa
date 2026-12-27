import type { DatabaseSync } from 'node:sqlite';

const SESSION_INTEGRITY_TRIGGERS = [
  'session_integrity_runs_insert',
  'session_integrity_runs_update',
  'session_integrity_runs_delete',
  'session_integrity_messages_insert',
  'session_integrity_messages_update',
  'session_integrity_messages_delete',
] as const;

export function dropSessionIntegrityTriggers(db: DatabaseSync): void {
  db.exec(SESSION_INTEGRITY_TRIGGERS.map(name => `DROP TRIGGER IF EXISTS ${name};`).join('\n'));
}

export function migrateSessionIntegrity(db: DatabaseSync): void {
  db.exec(`CREATE TABLE session_integrity (
    id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL, file TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL, input_message_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('dirty','verified','corrupt')), revision INTEGER NOT NULL,
    verified_revision INTEGER, hash TEXT, sql_hash TEXT, changed_at TEXT NOT NULL, verified_at TEXT, audited_at TEXT, error TEXT
  );
  CREATE INDEX session_integrity_pending ON session_integrity(conversation_id,status,id);
  CREATE INDEX session_integrity_pages ON session_integrity(conversation_id,id);
  CREATE INDEX session_integrity_runs ON session_integrity(run_id);
  CREATE INDEX session_integrity_messages ON session_integrity(input_message_id);
  CREATE INDEX session_integrity_run_messages ON agent_runs(conversation_id,pi_session_file,input_message_id,response_message_id);
  CREATE INDEX session_integrity_linked_messages ON messages(conversation_id,pi_entry_id);
  CREATE TABLE session_integrity_sweeps(conversation_id TEXT PRIMARY KEY,last_id INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
  CREATE TABLE session_integrity_canonical_messages(message_id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,message_rowid INTEGER NOT NULL);
  CREATE INDEX session_integrity_canonical_page ON session_integrity_canonical_messages(conversation_id,message_rowid);
  INSERT INTO session_integrity_canonical_messages SELECT m.id,m.conversation_id,m.rowid FROM messages m
    WHERE m.pi_entry_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r.pi_session_file IS NOT NULL
      AND (r.input_message_id=m.id OR r.response_message_id=m.id));
  INSERT INTO session_integrity(conversation_id,file,run_id,input_message_id,status,revision,changed_at)
    SELECT conversation_id,pi_session_file,id,input_message_id,'dirty',1,strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM agent_runs WHERE pi_session_file IS NOT NULL;`);
}
