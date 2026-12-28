import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inReadSnapshot, tableColumns, tableExists, withReadOnlyDatabase } from './sqlite-utils.js';

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_STATUS_BYTES = 64 * 1024;
const ROOM_KINDS = ['group', 'private'] as const;

export interface ConsolePulse {
  generatedAt: string;
  gateway: {
    state: string;
    updatedAt: string;
    model: string;
    computing: number;
    queued: number;
    pidAlive: boolean | null;
  } | null;
  days: Array<{ date: string; messages: number }>;
  rooms: Array<{
    kind: string;
    messages: number;
    lastAt: string | null;
    activeTopics: number;
    archivedTopics: number;
    revision: number;
    completedSeq: number;
  }>;
  recent: Array<{ kind: string; status: string; updatedAt: string }>;
  memory: { activeTopics: number; archivedTopics: number; observations: number; unindexed: number };
}

type RoomKind = (typeof ROOM_KINDS)[number];

function nonNegativeInt(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function validIso(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function safeModel(value: unknown): string {
  return typeof value === 'string' && !/^(sk-|ghp_|github_pat_|eyJ)/i.test(value) && /^[A-Za-z0-9._-]{1,96}$/.test(value) ? value : '';
}

function pidIsAlive(value: unknown): boolean | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') return false;
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EPERM') return true;
    return null;
  }
}

function readGateway(dataDir: string): ConsolePulse['gateway'] {
  const directory = resolve(dataDir);
  const serviceDir = join(directory, 'qq-service');
  const statusPath = join(serviceDir, 'status.json');
  try {
    const rootStat = lstatSync(directory);
    const serviceStat = lstatSync(serviceDir);
    const statusStat = lstatSync(statusPath);
    if (rootStat.isSymbolicLink() || serviceStat.isSymbolicLink() || statusStat.isSymbolicLink()
      || !rootStat.isDirectory() || !serviceStat.isDirectory() || !statusStat.isFile()
      || statusStat.size > MAX_STATUS_BYTES) return null;

    const raw: unknown = JSON.parse(readFileSync(statusPath, 'utf8'));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const fields = new Map(Object.entries(raw));
    const state = fields.get('state');
    const updatedAt = validIso(fields.get('updatedAt'));
    if (typeof state !== 'string' || state.length > 80 || !updatedAt) return null;
    return {
      state: ['ready_waiting_for_mention','QQ Gateway 已恢复','accepted','sent'].includes(state) ? 'ready' : 'unknown',
      updatedAt,
      model: safeModel(fields.get('model')),
      computing: nonNegativeInt(fields.get('computing')),
      queued: nonNegativeInt(fields.get('queued')),
      pidAlive: pidIsAlive(fields.get('pid')),
    };
  } catch {
    return null;
  }
}

function beijingDate(timestamp: number): string {
  return new Date(timestamp + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function readPulseDatabase(dataDir: string, now: Date): Pick<ConsolePulse, 'days' | 'rooms' | 'recent' | 'memory'> {
  const paPath = join(resolve(dataDir), 'pa.sqlite');
  const days = Array.from({ length: 7 }, (_, index) => ({
    date: beijingDate(now.getTime() - (6 - index) * DAY_MS),
    messages: 0,
  }));
  const firstDay = days.at(0)?.date ?? beijingDate(now.getTime());
  const empty: Pick<ConsolePulse, 'days' | 'rooms' | 'recent' | 'memory'> = {
    days,
    rooms: ROOM_KINDS.map(kind => ({ kind, messages: 0, lastAt: null, activeTopics: 0, archivedTopics: 0, revision: 0, completedSeq: 0 })),
    recent: [],
    memory: { activeTopics: 0, archivedTopics: 0, observations: 0, unindexed: 0 },
  };

  return withReadOnlyDatabase(paPath, db => inReadSnapshot(db, () => {
    const memory = { ...empty.memory };
    const roomValues = new Map<RoomKind, ConsolePulse['rooms'][number]>();
    for (const room of empty.rooms) {
      if (room.kind === 'group' || room.kind === 'private') roomValues.set(room.kind, { ...room });
    }

    if (tableExists(db, 'messages')) {
      const messageCols = tableColumns(db, 'messages');
      if (messageCols.has('created_at')) {
        const start = Date.parse(`${firstDay}T00:00:00+08:00`);
        const end = start + 7 * DAY_MS;
        const rows = db.prepare(`SELECT strftime('%Y-%m-%d', created_at, '+8 hours') AS date, COUNT(*) AS messages
          FROM messages WHERE created_at >= ? AND created_at < ? GROUP BY date`).all(
          new Date(start).toISOString(), new Date(end).toISOString(),
        );
        const counts = new Map(rows.map(row => [String(row.date), nonNegativeInt(row.messages)]));
        for (const day of days) day.messages = counts.get(day.date) ?? 0;
      }
    }

    const roomCols = tableExists(db, 'rooms') ? tableColumns(db, 'rooms') : new Set<string>();
    const conversationCols = tableExists(db, 'conversations') ? tableColumns(db, 'conversations') : new Set<string>();
    const canJoinRooms = roomCols.has('id') && roomCols.has('room_type')
      && conversationCols.has('id') && conversationCols.has('room_id');

    if (canJoinRooms && tableExists(db, 'messages')) {
      const messageCols = tableColumns(db, 'messages');
      if (messageCols.has('conversation_id') && messageCols.has('created_at')) {
        const rows = db.prepare(`SELECT r.room_type AS kind, COUNT(m.rowid) AS messages, MAX(m.created_at) AS last_at
          FROM rooms r JOIN conversations c ON c.room_id=r.id
          LEFT JOIN messages m ON m.conversation_id=c.id
          WHERE r.room_type IN ('group','private') GROUP BY r.room_type`).all();
        for (const row of rows) {
          const kind = row.kind;
          if (kind !== 'group' && kind !== 'private') continue;
          roomValues.set(kind, { ...roomValues.get(kind)!, messages: nonNegativeInt(row.messages),
            lastAt: validIso(row.last_at) });
        }
      }
    }

    if (canJoinRooms && tableExists(db, 'memory_topics')) {
      const topicCols = tableColumns(db, 'memory_topics');
      if (topicCols.has('conversation_id') && tableExists(db, 'memory_topic_archives')) {
        const rows = db.prepare(`SELECT r.room_type AS kind,
            SUM(CASE WHEN a.topic_id IS NULL THEN 1 ELSE 0 END) AS active_topics,
            SUM(CASE WHEN a.topic_id IS NOT NULL THEN 1 ELSE 0 END) AS archived_topics
          FROM memory_topics t JOIN conversations c ON c.id=t.conversation_id
          JOIN rooms r ON r.id=c.room_id LEFT JOIN memory_topic_archives a ON a.topic_id=t.id
          WHERE r.room_type IN ('group','private') GROUP BY r.room_type`).all();
        for (const row of rows) {
          const kind = row.kind;
          if (kind !== 'group' && kind !== 'private') continue;
          roomValues.set(kind, { ...roomValues.get(kind)!, activeTopics: nonNegativeInt(row.active_topics),
            archivedTopics: nonNegativeInt(row.archived_topics) });
        }
      } else if (topicCols.has('conversation_id')) {
        const rows = db.prepare(`SELECT r.room_type AS kind, COUNT(*) AS active_topics
          FROM memory_topics t JOIN conversations c ON c.id=t.conversation_id JOIN rooms r ON r.id=c.room_id
          WHERE r.room_type IN ('group','private') GROUP BY r.room_type`).all();
        for (const row of rows) {
          const kind = row.kind;
          if (kind === 'group' || kind === 'private') {
            roomValues.set(kind, { ...roomValues.get(kind)!, activeTopics: nonNegativeInt(row.active_topics) });
          }
        }
      }
    }

    if (canJoinRooms && tableExists(db, 'conversation_context_state')) {
      const stateCols = tableColumns(db, 'conversation_context_state');
      if (stateCols.has('conversation_id')) {
        const revisionExpr = stateCols.has('revision') ? 'MAX(s.revision)' : '0';
        const completedExpr = stateCols.has('completed_seq') ? 'MAX(s.completed_seq)' : '0';
        const rows = db.prepare(`SELECT r.room_type AS kind, ${revisionExpr} AS revision, ${completedExpr} AS completed_seq
          FROM conversation_context_state s JOIN conversations c ON c.id=s.conversation_id JOIN rooms r ON r.id=c.room_id
          WHERE r.room_type IN ('group','private') GROUP BY r.room_type`).all();
        for (const row of rows) {
          const kind = row.kind;
          if (kind === 'group' || kind === 'private') {
            roomValues.set(kind, { ...roomValues.get(kind)!, revision: nonNegativeInt(row.revision),
              completedSeq: nonNegativeInt(row.completed_seq) });
          }
        }
      }
    }

    if (tableExists(db, 'profile_observations')) {
      const columns = tableColumns(db, 'profile_observations');
      if (columns.has('status') && columns.has('expires_at')) {
        memory.observations = nonNegativeInt(db.prepare("SELECT COUNT(*) AS count FROM profile_observations WHERE status='open' AND expires_at > ?")
          .get(now.toISOString())?.count);
      }
    }
    if (tableExists(db, 'memory_topic_outbox') && tableColumns(db, 'memory_topic_outbox').has('topic_id')) {
      memory.unindexed = nonNegativeInt(db.prepare('SELECT COUNT(*) AS count FROM memory_topic_outbox WHERE topic_id IS NULL').get()?.count);
    }

    memory.activeTopics = [...roomValues.values()].reduce((total, room) => total + room.activeTopics, 0);
    memory.archivedTopics = [...roomValues.values()].reduce((total, room) => total + room.archivedTopics, 0);

    const recent: ConsolePulse['recent'] = [];
    if (canJoinRooms && tableExists(db, 'channel_tasks')) {
      const taskCols = tableColumns(db, 'channel_tasks');
      if (['conversation_id', 'status', 'updated_at'].every(column => taskCols.has(column))) {
        const rows = db.prepare(`SELECT r.room_type AS kind, t.status, t.updated_at
          FROM channel_tasks t JOIN conversations c ON c.id=t.conversation_id JOIN rooms r ON r.id=c.room_id
          WHERE r.room_type IN ('group','private') ORDER BY t.updated_at DESC, t.rowid DESC LIMIT 6`).all();
        for (const row of rows) {
          const updatedAt = validIso(row.updated_at);
          if ((row.kind === 'group' || row.kind === 'private') && typeof row.status === 'string' && updatedAt) {
            recent.push({ kind: row.kind, status: row.status, updatedAt });
          }
        }
      }
    }

    return { days, rooms: [...roomValues.values()], recent, memory };
  })) ?? empty;
}

export function getConsolePulse(dataDir: string): ConsolePulse {
  const now = new Date();
  return { generatedAt: now.toISOString(), gateway: readGateway(dataDir), ...readPulseDatabase(dataDir, now) };
}
