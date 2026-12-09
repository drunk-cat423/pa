import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TOPIC_LIMIT = 100;
const MAX_RESEARCH_LIMIT = 100;
const MAX_REPORT_BYTES = 64 * 1024;
const MAX_TOKEN_DAYS = 90;

export const RESEARCH_ID_RE = /^R[0-9a-f]{32}$/;
const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface DatabaseFileStatus {
  name: string;
  exists: boolean;
  bytes: number;
}

export interface OverviewResult {
  databases: DatabaseFileStatus[];
  schemaVersion: number | null;
  counts: {
    rooms: number;
    conversations: number;
    messages: number;
    persons: number;
    activePersonProfiles: number;
    topics: number;
    researchTasks: number;
    scheduledReminders: number;
    reminderHistory: number;
    coordinatorTasks: number;
    documents: number;
    briefings: number;
  };
  latestTrending: {
    id: string;
    date: string;
    state: string;
    manual: boolean;
    updatedAt: number | null;
  } | null;
  latestBriefing: {
    id: string;
    date: string;
    status: string;
    manual: boolean;
    updatedAt: number | null;
  } | null;
}

export interface SelfProfilePendingView {
  id: string;
  content: string;
  sourceMessageId: string;
  createdAt: string;
}

export interface ProfileFactView {
  content: string;
  sourceType: string;
  messageIds: string[];
  field?: string;
  occurredAt?: string | null;
  expiresAt?: string | null;
}

export interface PersonProfileView {
  personId: string;
  revision: number;
  updatedAt: string | null;
  displayNames: string[];
  bindingsCount: number;
  sourceCount: number;
  pendingCount: number;
  facts: ProfileFactView[];
}

export interface ProfilesResult {
  selfProfile: {
    content: string;
    version: number;
    updatedAt: string | null;
    pending: SelfProfilePendingView[];
  };
  personProfiles: PersonProfileView[];
}

export interface TopicItemView {
  id: string;
  conversationId: string;
  summary: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  room: {
    channel: string;
    roomType: string;
    roomId: string;
  } | null;
}

export interface TopicsResult {
  total: number;
  limit: number;
  offset: number;
  items: TopicItemView[];
}

export interface ResearchListItemView {
  id: string;
  title: string;
  goal: string;
  status: string;
  attempt: number;
  latestVersion: number | null;
  reason: string | null;
  abstract: string | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchListResult {
  total: number;
  items: ResearchListItemView[];
}

export interface ResearchDetailResult extends ResearchListItemView {
  urls: string[];
  requiresOriginal: boolean;
  keywords: string[];
  reportStatus: string | null;
  reportCreatedAt: string | null;
  reportMarkdown: string | null;
  reportBytes: number;
  truncated: boolean;
}

export interface CoordinatorTaskView {
  taskId: string;
  owner: string;
  title: string;
  goalSnippet: string;
  capability: string;
  status: string;
  conclusionStatus: string | null;
  revision: number;
  deliveryStatus: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ReminderView {
  id: string;
  ownerPersonId: string;
  goal: string;
  status: string;
  version: number;
  remindAt: string;
  remindAtMs: number;
  timezone: string;
  recurrence: string;
  roomType: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ReminderHistoryView {
  notificationId: string;
  workId: string;
  ownerPersonId: string;
  goal: string;
  remindAt: string;
  sentAt: string;
  sentAtMs: number;
  recurrence: string;
  roomType: string | null;
}

export interface DocumentMetaView {
  docId: string;
  fileName: string;
  ext: string;
  bytes: number;
  totalChars: number;
  createdAt: string;
}

export interface TasksAndRemindersResult {
  coordinatorTasks: CoordinatorTaskView[];
  reminders: ReminderView[];
  reminderHistory: ReminderHistoryView[];
  documents: DocumentMetaView[];
}

export interface DailyTokenMetric {
  date: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
}

export interface TokenMetricsResult {
  days: DailyTokenMetric[];
  totals: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheHitRate: number;
  };
}

function isRegularNonSymlinkFile(filePath: string): { ok: true; size: number } | { ok: false } {
  if (!existsSync(filePath)) return { ok: false };
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false };
    return { ok: true, size: stat.size };
  } catch {
    return { ok: false };
  }
}

function isNonSymlinkDirectory(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  try {
    const stat = lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Open an existing SQLite database strictly read-only and always close it in `finally`.
 * Returns `undefined` when the file does not exist or is a symlink/non-file.
 */
export function withReadOnlyDb<T>(filePath: string, fn: (db: DatabaseSync) => T): T | undefined {
  const check = isRegularNonSymlinkFile(filePath);
  if (!check.ok) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only handles.
    }
  }
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  if (!SAFE_SQL_IDENT_RE.test(tableName)) return false;
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(tableName);
  return Boolean(row);
}

function tableColumns(db: DatabaseSync, tableName: string): Set<string> {
  if (!tableExists(db, tableName)) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>;
  return new Set(rows.map(row => String(row.name ?? '')));
}

function safeCount(db: DatabaseSync, tableName: string): number {
  if (!tableExists(db, tableName)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${tableName}`).get() as
    | { count?: unknown }
    | undefined;
  return Number(row?.count ?? 0);
}

function dbFileStatus(name: string, filePath: string): DatabaseFileStatus {
  const check = isRegularNonSymlinkFile(filePath);
  return check.ok
    ? { name, exists: true, bytes: check.size }
    : { name, exists: false, bytes: 0 };
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseRoomTypeFromRouteJson(raw: unknown): string | null {
  const parsed = safeJsonParse<{ roomType?: unknown } | null>(raw, null);
  return parsed && typeof parsed.roomType === 'string' ? parsed.roomType : null;
}

function toBeijingDay(isoOrTimestamp: unknown): string | null {
  let ms = NaN;
  if (typeof isoOrTimestamp === 'number' && Number.isFinite(isoOrTimestamp)) {
    ms = isoOrTimestamp;
  } else if (typeof isoOrTimestamp === 'string' && isoOrTimestamp.trim()) {
    ms = Date.parse(isoOrTimestamp.trim());
  }
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function toIsoString(msOrIso: unknown): string {
  if (typeof msOrIso === 'number' && Number.isFinite(msOrIso)) {
    return new Date(msOrIso).toISOString();
  }
  if (typeof msOrIso === 'string') return msOrIso;
  return '';
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function extractUsageCounters(usage: unknown): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
} {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  }
  const u = usage as Record<string, unknown>;
  if (typeof u.input === 'number') {
    const cacheReadTokens = nonNegativeInt(u.cacheRead);
    const cacheWriteTokens = nonNegativeInt(u.cacheWrite);
    const inputTokens = nonNegativeInt(u.input) + cacheReadTokens + cacheWriteTokens;
    const outputTokens = nonNegativeInt(u.output);
    return { inputTokens, outputTokens, cacheReadTokens };
  }
  if (typeof u.inputTokens === 'number') {
    const cacheReadTokens = nonNegativeInt(u.cacheReadTokens ?? u.cacheRead);
    const cacheWriteTokens = nonNegativeInt(u.cacheWriteTokens ?? u.cacheWrite);
    const outputTokens = nonNegativeInt(u.outputTokens ?? u.output);
    const total = typeof u.totalTokens === 'number' ? u.totalTokens : undefined;
    const rawInput = nonNegativeInt(u.inputTokens);
    const inputTokens =
      total !== undefined && rawInput + outputTokens === total
        ? rawInput
        : rawInput + cacheReadTokens + cacheWriteTokens;
    return { inputTokens, outputTokens, cacheReadTokens };
  }
  if (typeof u.input_tokens === 'number') {
    const cacheReadTokens = nonNegativeInt(u.cache_read_input_tokens);
    const cacheWriteTokens = nonNegativeInt(u.cache_creation_input_tokens);
    const inputTokens = nonNegativeInt(u.input_tokens) + cacheReadTokens + cacheWriteTokens;
    const outputTokens = nonNegativeInt(u.output_tokens);
    return { inputTokens, outputTokens, cacheReadTokens };
  }
  if (typeof u.prompt_tokens === 'number') {
    const cacheReadTokens = nonNegativeInt(u.cache_read_input_tokens ?? u.cacheReadTokens);
    const inputTokens = nonNegativeInt(u.prompt_tokens);
    const outputTokens = nonNegativeInt(u.completion_tokens);
    return { inputTokens, outputTokens, cacheReadTokens };
  }
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
}

function decodeUtf8PrefixClean(buf: Buffer): string {
  let len = buf.length;
  // Trim at most 3 trailing bytes if a multi-byte UTF-8 sequence was cut at the 64 KiB boundary.
  let continuationCount = 0;
  while (len > 0 && continuationCount < 3 && (buf[len - 1]! & 0xc0) === 0x80) {
    len--;
    continuationCount++;
  }
  if (len > 0) {
    const lead = buf[len - 1]!;
    let expectedTotal = 1;
    if ((lead & 0xe0) === 0xc0) expectedTotal = 2;
    else if ((lead & 0xf0) === 0xe0) expectedTotal = 3;
    else if ((lead & 0xf8) === 0xf0) expectedTotal = 4;
    if (expectedTotal > 1 && continuationCount + 1 < expectedTotal) {
      len--;
    } else {
      len += continuationCount;
    }
  }
  return buf.subarray(0, len).toString('utf8');
}

function readBoundedMarkdownFile(filePath: string): {
  content: string;
  bytes: number;
  truncated: boolean;
} | undefined {
  const check = isRegularNonSymlinkFile(filePath);
  if (!check.ok) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const totalBytes = stat.size;
    const toRead = Math.min(totalBytes, MAX_REPORT_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const slice = buf.subarray(0, offset);
    const truncated = totalBytes > MAX_REPORT_BYTES;
    const content = truncated ? decodeUtf8PrefixClean(slice) : slice.toString('utf8');
    return { content, bytes: totalBytes, truncated };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function isValidResearchId(id: string): boolean {
  return RESEARCH_ID_RE.test(id);
}

export function getOverview(dataDir: string): OverviewResult {
  const root = resolve(dataDir);
  const paPath = join(root, 'pa.sqlite');
  const tcPath = join(root, 'task-coordinator.sqlite');
  const diagPath = join(root, 'diagnostics', 'index.sqlite');
  const trendingPath = join(root, 'trending.sqlite');
  const docsPath = join(root, 'documents', 'documents.sqlite');
  const briefingPath = join(root, 'briefing.sqlite');

  const databases: DatabaseFileStatus[] = [
    dbFileStatus('pa.sqlite', paPath),
    dbFileStatus('task-coordinator.sqlite', tcPath),
    dbFileStatus('diagnostics/index.sqlite', diagPath),
    dbFileStatus('trending.sqlite', trendingPath),
    dbFileStatus('documents/documents.sqlite', docsPath),
    dbFileStatus('briefing.sqlite', briefingPath),
  ];

  let schemaVersion: number | null = null;
  let rooms = 0;
  let conversations = 0;
  let messages = 0;
  let persons = 0;
  let activePersonProfiles = 0;
  let topics = 0;
  let researchTasks = 0;
  let scheduledReminders = 0;
  let reminderHistory = 0;

  withReadOnlyDb(paPath, db => {
    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined;
    schemaVersion = versionRow?.user_version != null ? Number(versionRow.user_version) : null;
    rooms = safeCount(db, 'rooms');
    conversations = safeCount(db, 'conversations');
    messages = safeCount(db, 'messages');
    persons = safeCount(db, 'persons');
    if (tableExists(db, 'persons')) {
      const personCols = tableColumns(db, 'persons');
      if (personCols.has('revision')) {
        const row = db.prepare('SELECT COUNT(*) AS count FROM persons WHERE revision > 0').get() as
          | { count?: unknown }
          | undefined;
        activePersonProfiles = Number(row?.count ?? 0);
      }
    }
    topics = safeCount(db, 'memory_topics');
    researchTasks = safeCount(db, 'research_tasks');
    if (tableExists(db, 'work_items')) {
      const workCols = tableColumns(db, 'work_items');
      if (workCols.has('kind') && workCols.has('status')) {
        const row = db
          .prepare("SELECT COUNT(*) AS count FROM work_items WHERE kind='reminder' AND status='scheduled'")
          .get() as { count?: unknown } | undefined;
        scheduledReminders = Number(row?.count ?? 0);
      }
    }
    reminderHistory = safeCount(db, 'work_reminder_history');
  });

  const coordinatorTasks =
    withReadOnlyDb(tcPath, db => safeCount(db, 'tasks')) ?? 0;

  const documents =
    withReadOnlyDb(docsPath, db => safeCount(db, 'documents')) ?? 0;

  let briefings = 0;
  let latestBriefing: OverviewResult['latestBriefing'] = null;
  withReadOnlyDb(briefingPath, db => {
    briefings = safeCount(db, 'briefing_editions');
    if (!tableExists(db, 'briefing_editions')) return;
    const cols = tableColumns(db, 'briefing_editions');
    if (!['id', 'date', 'status'].every(c => cols.has(c))) return;
    const orderCol = cols.has('updated_at') ? 'updated_at DESC' : 'rowid DESC';
    const row = db
      .prepare(
        `SELECT id, date, status${cols.has('manual') ? ', manual' : ''}${cols.has('updated_at') ? ', updated_at' : ''}
         FROM briefing_editions ORDER BY ${cols.has('manual') ? 'manual ASC,' : ''} date DESC, ${orderCol} LIMIT 1`,
      )
      .get() as Record<string, unknown> | undefined;
    if (row) {
      latestBriefing = {
        id: String(row.id),
        date: String(row.date),
        status: String(row.status),
        manual: Number(row.manual ?? 0) === 1,
        updatedAt: row.updated_at != null ? Number(row.updated_at) : null,
      };
    }
  });

  let latestTrending: OverviewResult['latestTrending'] = null;
  withReadOnlyDb(trendingPath, db => {
    if (!tableExists(db, 'editions')) return;
    const cols = tableColumns(db, 'editions');
    if (!['id', 'date', 'body'].every(c => cols.has(c))) return;
    const orderManual = cols.has('manual') ? 'manual ASC, ' : '';
    const row = db
      .prepare(`SELECT id, date, ${cols.has('manual') ? 'manual,' : ''} body FROM editions ORDER BY ${orderManual}date DESC, rowid DESC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    if (row) {
      const body = safeJsonParse<{ state?: unknown; updatedAt?: unknown }>(row.body, {});
      latestTrending = {
        id: String(row.id),
        date: String(row.date),
        state: typeof body.state === 'string' ? body.state : 'unknown',
        manual: Number(row.manual ?? 0) === 1,
        updatedAt: typeof body.updatedAt === 'number' && Number.isFinite(body.updatedAt) ? body.updatedAt : null,
      };
    }
  });

  return {
    databases,
    schemaVersion,
    counts: {
      rooms,
      conversations,
      messages,
      persons,
      activePersonProfiles,
      topics,
      researchTasks,
      scheduledReminders,
      reminderHistory,
      coordinatorTasks,
      documents,
      briefings,
    },
    latestTrending,
    latestBriefing,
  };
}

export function getProfiles(dataDir: string): ProfilesResult {
  const paPath = join(resolve(dataDir), 'pa.sqlite');
  const empty: ProfilesResult = {
    selfProfile: {
      content: '',
      version: 0,
      updatedAt: null,
      pending: [],
    },
    personProfiles: [],
  };

  return (
    withReadOnlyDb(paPath, db => {
      const selfProfile: ProfilesResult['selfProfile'] = {
        content: '',
        version: 0,
        updatedAt: null,
        pending: [],
      };

      if (tableExists(db, 'self_profile_revisions')) {
        const cols = tableColumns(db, 'self_profile_revisions');
        if (cols.has('revision') && cols.has('content')) {
          const row = db
            .prepare(
              `SELECT revision, content${cols.has('created_at') ? ', created_at' : ''}
               FROM self_profile_revisions ORDER BY revision DESC LIMIT 1`,
            )
            .get() as Record<string, unknown> | undefined;
          if (row) {
            selfProfile.version = Number(row.revision);
            selfProfile.content = String(row.content ?? '');
            selfProfile.updatedAt = row.created_at != null ? String(row.created_at) : null;
          }
        }
      }

      if (tableExists(db, 'self_profile_pending')) {
        const cols = tableColumns(db, 'self_profile_pending');
        if (['id', 'content', 'source_message_id', 'archived_revision'].every(c => cols.has(c))) {
          const hasReclass = tableExists(db, 'self_profile_reclassifications');
          const reclassFilter = hasReclass
            ? 'AND NOT EXISTS (SELECT 1 FROM self_profile_reclassifications r WHERE r.pending_id = p.id)'
            : '';
          const rows = db
            .prepare(
              `SELECT p.id, p.content, p.source_message_id${cols.has('created_at') ? ', p.created_at' : ''}
               FROM self_profile_pending p
               WHERE p.archived_revision IS NULL ${reclassFilter}
               ORDER BY p.rowid ASC`,
            )
            .all() as Array<Record<string, unknown>>;
          selfProfile.pending = rows.map(row => ({
            id: String(row.id),
            content: String(row.content),
            sourceMessageId: String(row.source_message_id),
            createdAt: row.created_at != null ? String(row.created_at) : '',
          }));
        }
      }

      const personProfiles: PersonProfileView[] = [];
      if (tableExists(db, 'persons')) {
        const personCols = tableColumns(db, 'persons');
        const hasRevisions = tableExists(db, 'person_profile_revisions');
        const hasRevSources = tableExists(db, 'person_profile_revision_sources');
        const hasPending = tableExists(db, 'person_profile_pending');
        const pendingCols = hasPending ? tableColumns(db, 'person_profile_pending') : new Set<string>();
        const hasBindings = tableExists(db, 'person_bindings');
        const hasActorBindings = tableExists(db, 'actor_person_bindings');
        const hasMessages = tableExists(db, 'messages');
        const msgCols = hasMessages ? tableColumns(db, 'messages') : new Set<string>();

        const personRows = db
          .prepare(
            `SELECT id${personCols.has('revision') ? ', revision' : ''}${personCols.has('created_at') ? ', created_at' : ''}
             FROM persons ORDER BY ${personCols.has('revision') ? 'revision DESC,' : ''} id ASC`,
          )
          .all() as Array<Record<string, unknown>>;

        for (const p of personRows) {
          const personId = String(p.id);
          const revision = p.revision != null ? Number(p.revision) : 0;
          let updatedAt: string | null = p.created_at != null ? String(p.created_at) : null;
          let facts: ProfileFactView[] = [];

          if (hasRevisions) {
            const revCols = tableColumns(db, 'person_profile_revisions');
            if (revCols.has('person_id') && revCols.has('revision') && revCols.has('facts_json')) {
              const revRow = (revision > 0
                ? db
                    .prepare(
                      `SELECT revision, facts_json${revCols.has('created_at') ? ', created_at' : ''}
                       FROM person_profile_revisions WHERE person_id=? AND revision=?`,
                    )
                    .get(personId, revision)
                : db
                    .prepare(
                      `SELECT revision, facts_json${revCols.has('created_at') ? ', created_at' : ''}
                       FROM person_profile_revisions WHERE person_id=? ORDER BY revision DESC LIMIT 1`,
                    )
                    .get(personId)) as Record<string, unknown> | undefined;
              if (revRow) {
                if (revRow.created_at != null) updatedAt = String(revRow.created_at);
                const parsed = safeJsonParse<unknown[]>(revRow.facts_json, []);
                if (Array.isArray(parsed)) {
                  facts = parsed
                    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
                    .map(item => ({
                      content: String(item.content ?? ''),
                      sourceType: String(item.sourceType ?? 'self'),
                      messageIds: Array.isArray(item.messageIds)
                        ? item.messageIds.map(id => String(id))
                        : [],
                      ...(typeof item.field === 'string' ? { field: item.field } : {}),
                      ...(item.occurredAt !== undefined
                        ? { occurredAt: item.occurredAt == null ? null : String(item.occurredAt) }
                        : {}),
                      ...(item.expiresAt !== undefined
                        ? { expiresAt: item.expiresAt == null ? null : String(item.expiresAt) }
                        : {}),
                    }));
                }
              }
            }
          }

          const factSources = new Set<string>(facts.flatMap(f => f.messageIds));
          let sourceCount = factSources.size;
          if (hasRevSources) {
            const rsCols = tableColumns(db, 'person_profile_revision_sources');
            if (rsCols.has('person_id') && rsCols.has('revision') && rsCols.has('message_id')) {
              const rsRow = db
                .prepare(
                  'SELECT COUNT(DISTINCT message_id) AS count FROM person_profile_revision_sources WHERE person_id=? AND revision=?',
                )
                .get(personId, revision) as { count?: unknown } | undefined;
              sourceCount = Math.max(sourceCount, Number(rsRow?.count ?? 0));
            }
          }

          let pendingCount = 0;
          if (hasPending && pendingCols.has('person_id') && pendingCols.has('archived_revision')) {
            const purposeFilter = pendingCols.has('purpose') ? "AND purpose='profile'" : '';
            const pendRow = db
              .prepare(
                `SELECT COUNT(*) AS count FROM person_profile_pending WHERE person_id=? AND archived_revision IS NULL ${purposeFilter}`,
              )
              .get(personId) as { count?: unknown } | undefined;
            pendingCount = Number(pendRow?.count ?? 0);
          }

          let bindingsCount = 0;
          if (hasBindings) {
            const pbCols = tableColumns(db, 'person_bindings');
            if (pbCols.has('person_id')) {
              const bRow = db
                .prepare('SELECT COUNT(*) AS count FROM person_bindings WHERE person_id=?')
                .get(personId) as { count?: unknown } | undefined;
              bindingsCount = Number(bRow?.count ?? 0);
            }
          }

          const displayNames: string[] = [];
          if (hasActorBindings && hasMessages && msgCols.has('actor_id') && msgCols.has('sender_name')) {
            const nameRows = db
              .prepare(
                `SELECT DISTINCT m.sender_name
                 FROM actor_person_bindings ap
                 JOIN messages m ON m.actor_id = ap.actor_id
                 WHERE ap.person_id = ? AND m.sender_name IS NOT NULL AND trim(m.sender_name) <> ''
                 ORDER BY m.rowid DESC LIMIT 5`,
              )
              .all(personId) as Array<{ sender_name?: unknown }>;
            for (const nr of nameRows) {
              if (nr.sender_name != null) displayNames.push(String(nr.sender_name));
            }
          }

          personProfiles.push({
            personId,
            revision,
            updatedAt,
            displayNames,
            bindingsCount,
            sourceCount,
            pendingCount,
            facts,
          });
        }
      }

      return { selfProfile, personProfiles };
    }) ?? empty
  );
}

export function getTopics(
  dataDir: string,
  options: { query?: string; limit?: number; offset?: number } = {},
): TopicsResult {
  const rawLimit = options.limit ?? 50;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(MAX_TOPIC_LIMIT, Math.max(1, Math.trunc(rawLimit)))
    : 50;
  const rawOffset = options.offset ?? 0;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;
  const query = typeof options.query === 'string' ? options.query.trim() : '';

  const empty: TopicsResult = { total: 0, limit, offset, items: [] };
  const paPath = join(resolve(dataDir), 'pa.sqlite');

  return (
    withReadOnlyDb(paPath, db => {
      if (!tableExists(db, 'memory_topics')) return empty;
      const topicCols = tableColumns(db, 'memory_topics');
      if (!['id', 'conversation_id', 'summary'].every(c => topicCols.has(c))) return empty;

      const hasConversations = tableExists(db, 'conversations');
      const convCols = hasConversations ? tableColumns(db, 'conversations') : new Set<string>();
      const hasRooms = tableExists(db, 'rooms');
      const roomCols = hasRooms ? tableColumns(db, 'rooms') : new Set<string>();
      const canJoinRoom =
        hasConversations &&
        hasRooms &&
        convCols.has('id') &&
        convCols.has('room_id') &&
        roomCols.has('id') &&
        roomCols.has('channel') &&
        roomCols.has('external_chat_id');

      const joinSql = canJoinRoom
        ? 'LEFT JOIN conversations c ON c.id = t.conversation_id LEFT JOIN rooms r ON r.id = c.room_id'
        : '';
      const roomSelect = canJoinRoom
        ? `, r.channel AS room_channel, ${roomCols.has('room_type') ? 'r.room_type' : "'private'"} AS room_type, r.external_chat_id AS room_external_id`
        : '';

      const orderExpr = topicCols.has('updated_at')
        ? 'COALESCE(t.updated_at, t.created_at)'
        : topicCols.has('created_at')
          ? 't.created_at'
          : 't.rowid';

      let whereSql = '';
      const bindings: Array<string | number> = [];
      if (query) {
        const escaped = query.replace(/[\\%_]/g, ch => `\\${ch}`);
        const likePattern = `%${escaped}%`;
        if (canJoinRoom) {
          whereSql = `WHERE (t.summary LIKE ? ESCAPE '\\' OR COALESCE(r.external_chat_id, '') LIKE ? ESCAPE '\\' OR COALESCE(r.channel, '') LIKE ? ESCAPE '\\')`;
          bindings.push(likePattern, likePattern, likePattern);
        } else {
          whereSql = `WHERE t.summary LIKE ? ESCAPE '\\'`;
          bindings.push(likePattern);
        }
      }

      const totalRow = db
        .prepare(`SELECT COUNT(*) AS count FROM memory_topics t ${joinSql} ${whereSql}`)
        .get(...bindings) as { count?: unknown } | undefined;
      const total = Number(totalRow?.count ?? 0);

      const rows = db
        .prepare(
          `SELECT t.id, t.conversation_id, t.summary
            ${topicCols.has('version') ? ', t.version' : ''}
            ${topicCols.has('created_at') ? ', t.created_at' : ''}
            ${topicCols.has('updated_at') ? ', t.updated_at' : ''}
            ${roomSelect}
           FROM memory_topics t ${joinSql} ${whereSql}
           ORDER BY ${orderExpr} DESC, t.rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...bindings, limit, offset) as Array<Record<string, unknown>>;

      const items: TopicItemView[] = rows.map(row => {
        const createdAt = row.created_at != null ? String(row.created_at) : '';
        const updatedAt = row.updated_at != null ? String(row.updated_at) : createdAt;
        return {
          id: String(row.id),
          conversationId: String(row.conversation_id),
          summary: String(row.summary),
          version: row.version != null ? Number(row.version) : 1,
          createdAt,
          updatedAt,
          room:
            canJoinRoom && row.room_channel != null && row.room_external_id != null
              ? {
                  channel: String(row.room_channel),
                  roomType: String(row.room_type ?? 'private'),
                  roomId: String(row.room_external_id),
                }
              : null,
        };
      });

      return { total, limit, offset, items };
    }) ?? empty
  );
}

export function getResearchList(
  dataDir: string,
  options: { limit?: number } = {},
): ResearchListResult {
  const rawLimit = options.limit ?? 50;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(MAX_RESEARCH_LIMIT, Math.max(1, Math.trunc(rawLimit)))
    : 50;
  const empty: ResearchListResult = { total: 0, items: [] };
  const paPath = join(resolve(dataDir), 'pa.sqlite');

  return (
    withReadOnlyDb(paPath, db => {
      if (!tableExists(db, 'research_tasks')) return empty;
      const cols = tableColumns(db, 'research_tasks');
      if (!['id', 'title', 'goal', 'status'].every(c => cols.has(c))) return empty;

      const hasReports = tableExists(db, 'research_reports');
      const reportCols = hasReports ? tableColumns(db, 'research_reports') : new Set<string>();
      const hasArchives = tableExists(db, 'research_task_archives');

      const total = safeCount(db, 'research_tasks');
      const abstractSelect =
        hasReports && cols.has('latest_version') && reportCols.has('abstract')
          ? `, (SELECT r.abstract FROM research_reports r WHERE r.task_id = t.id AND r.version = t.latest_version LIMIT 1) AS abstract`
          : '';
      const archivedSelect = hasArchives
        ? `, EXISTS(SELECT 1 FROM research_task_archives ar WHERE ar.task_id = t.id) AS archived`
        : '';
      const orderExpr = cols.has('updated_at')
        ? 't.updated_at DESC, t.id DESC'
        : cols.has('created_at')
          ? 't.created_at DESC, t.id DESC'
          : 't.rowid DESC';

      const rows = db
        .prepare(
          `SELECT t.id, t.title, t.goal, t.status
            ${cols.has('attempt') ? ', t.attempt' : ''}
            ${cols.has('latest_version') ? ', t.latest_version' : ''}
            ${cols.has('reason') ? ', t.reason' : ''}
            ${cols.has('created_at') ? ', t.created_at' : ''}
            ${cols.has('updated_at') ? ', t.updated_at' : ''}
            ${abstractSelect}
            ${archivedSelect}
           FROM research_tasks t
           ORDER BY ${orderExpr}
           LIMIT ?`,
        )
        .all(limit) as Array<Record<string, unknown>>;

      const items: ResearchListItemView[] = rows.map(row => ({
        id: String(row.id),
        title: String(row.title),
        goal: String(row.goal),
        status: String(row.status),
        attempt: row.attempt != null ? Number(row.attempt) : 1,
        latestVersion: row.latest_version != null ? Number(row.latest_version) : null,
        reason: row.reason != null ? String(row.reason) : null,
        abstract: row.abstract != null ? String(row.abstract) : null,
        archived: Number(row.archived ?? 0) === 1,
        createdAt: row.created_at != null ? String(row.created_at) : '',
        updatedAt: row.updated_at != null ? String(row.updated_at) : String(row.created_at ?? ''),
      }));

      return { total, items };
    }) ?? empty
  );
}

export function getResearchDetail(dataDir: string, id: string): ResearchDetailResult | undefined {
  if (typeof id !== 'string' || !isValidResearchId(id)) return undefined;
  const root = resolve(dataDir);
  const paPath = join(root, 'pa.sqlite');

  return withReadOnlyDb(paPath, db => {
    if (!tableExists(db, 'research_tasks')) return undefined;
    const cols = tableColumns(db, 'research_tasks');
    if (!['id', 'title', 'goal', 'status'].every(c => cols.has(c))) return undefined;

    const hasArchives = tableExists(db, 'research_task_archives');
    const archivedSelect = hasArchives
      ? `, EXISTS(SELECT 1 FROM research_task_archives ar WHERE ar.task_id = t.id) AS archived`
      : '';

    const row = db
      .prepare(
        `SELECT t.id, t.title, t.goal, t.status
          ${cols.has('attempt') ? ', t.attempt' : ''}
          ${cols.has('latest_version') ? ', t.latest_version' : ''}
          ${cols.has('reason') ? ', t.reason' : ''}
          ${cols.has('urls_json') ? ', t.urls_json' : ''}
          ${cols.has('requires_original') ? ', t.requires_original' : ''}
          ${cols.has('created_at') ? ', t.created_at' : ''}
          ${cols.has('updated_at') ? ', t.updated_at' : ''}
          ${archivedSelect}
         FROM research_tasks t WHERE t.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;

    if (!row) return undefined;

    const latestVersion = row.latest_version != null ? Number(row.latest_version) : null;
    let abstract: string | null = null;
    let keywords: string[] = [];
    let reportStatus: string | null = null;
    let reportCreatedAt: string | null = null;

    if (latestVersion !== null && tableExists(db, 'research_reports')) {
      const reportCols = tableColumns(db, 'research_reports');
      if (reportCols.has('task_id') && reportCols.has('version')) {
        const rep = db
          .prepare(
            `SELECT ${reportCols.has('abstract') ? 'abstract' : 'NULL AS abstract'},
                    ${reportCols.has('keywords_json') ? 'keywords_json' : "'[]' AS keywords_json"},
                    ${reportCols.has('status') ? 'status' : 'NULL AS status'},
                    ${reportCols.has('created_at') ? 'created_at' : 'NULL AS created_at'}
             FROM research_reports WHERE task_id = ? AND version = ?`,
          )
          .get(id, latestVersion) as Record<string, unknown> | undefined;
        if (rep) {
          abstract = rep.abstract != null ? String(rep.abstract) : null;
          const parsedKw = safeJsonParse<unknown[]>(rep.keywords_json, []);
          keywords = Array.isArray(parsedKw) ? parsedKw.map(k => String(k)) : [];
          reportStatus = rep.status != null ? String(rep.status) : null;
          reportCreatedAt = rep.created_at != null ? String(rep.created_at) : null;
        }
      }
    }

    let reportMarkdown: string | null = null;
    let reportBytes = 0;
    let truncated = false;

    if (latestVersion !== null && Number.isSafeInteger(latestVersion) && latestVersion > 0) {
      const researchDir = join(root, 'research');
      const taskDir = join(researchDir, id);
      if (isNonSymlinkDirectory(researchDir) && isNonSymlinkDirectory(taskDir)) {
        const mdPath = join(taskDir, `${latestVersion}.md`);
        const file = readBoundedMarkdownFile(mdPath);
        if (file) {
          reportMarkdown = file.content;
          reportBytes = file.bytes;
          truncated = file.truncated;
        }
      }
    }

    const parsedUrls = safeJsonParse<unknown[]>(row.urls_json, []);
    const urls = Array.isArray(parsedUrls) ? parsedUrls.map(u => String(u)) : [];

    return {
      id: String(row.id),
      title: String(row.title),
      goal: String(row.goal),
      status: String(row.status),
      attempt: row.attempt != null ? Number(row.attempt) : 1,
      latestVersion,
      reason: row.reason != null ? String(row.reason) : null,
      abstract,
      archived: Number(row.archived ?? 0) === 1,
      createdAt: row.created_at != null ? String(row.created_at) : '',
      updatedAt: row.updated_at != null ? String(row.updated_at) : String(row.created_at ?? ''),
      urls,
      requiresOriginal: Boolean(row.requires_original),
      keywords,
      reportStatus,
      reportCreatedAt,
      reportMarkdown,
      reportBytes,
      truncated,
    };
  });
}

function clipGoal(goal: string, maxChars = 120): string {
  const line = goal.replace(/\s+/g, ' ').trim();
  const chars = [...line];
  if (chars.length <= maxChars) return line;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export function getTasksAndReminders(dataDir: string): TasksAndRemindersResult {
  const root = resolve(dataDir);
  const tcPath = join(root, 'task-coordinator.sqlite');
  const paPath = join(root, 'pa.sqlite');
  const docsPath = join(root, 'documents', 'documents.sqlite');

  const coordinatorTasks: CoordinatorTaskView[] =
    withReadOnlyDb(tcPath, db => {
      if (!tableExists(db, 'tasks') || !tableExists(db, 'task_revisions')) return [];
      const taskCols = tableColumns(db, 'tasks');
      const revCols = tableColumns(db, 'task_revisions');
      if (
        !['task_id', 'head_revision'].every(c => taskCols.has(c)) ||
        !['task_id', 'revision', 'goal', 'phase'].every(c => revCols.has(c))
      ) {
        return [];
      }
      const hasConclusions = tableExists(db, 'task_conclusions');
      const hasNotifications = tableExists(db, 'task_notifications');
      const conclusionJoin = hasConclusions
        ? 'LEFT JOIN task_conclusions c ON c.task_id = r.task_id AND c.revision = r.revision'
        : '';
      const conclusionSelect = hasConclusions ? ', c.status AS conclusion_status, c.created_at AS conclusion_at' : '';
      const deliverySelect = hasNotifications
        ? `, (SELECT n.status FROM task_notifications n WHERE n.task_id = r.task_id AND n.revision = r.revision ORDER BY n.notification_id DESC LIMIT 1) AS delivery_status`
        : '';
      const rows = db
        .prepare(
          `SELECT t.task_id,
                  ${taskCols.has('owner') ? 't.owner' : "'' AS owner"},
                  t.head_revision,
                  ${taskCols.has('created_at') ? 't.created_at' : 'r.created_at AS created_at'},
                  r.goal,
                  ${revCols.has('capability') ? 'r.capability' : "'' AS capability"},
                  r.phase,
                  r.created_at AS rev_created_at
                  ${revCols.has('cancel_requested_at') ? ', r.cancel_requested_at' : ''}
                  ${conclusionSelect}
                  ${deliverySelect}
           FROM tasks t
           JOIN task_revisions r ON r.task_id = t.task_id AND r.revision = t.head_revision
           ${conclusionJoin}
           ORDER BY t.created_at DESC
           LIMIT 100`,
        )
        .all() as Array<Record<string, unknown>>;

      return rows.map(row => {
        const goal = String(row.goal ?? '');
        const snippet = clipGoal(goal, 120);
        const createdAt = Number(row.created_at ?? row.rev_created_at ?? 0);
        const updatedAt = Number(
          row.conclusion_at ?? row.cancel_requested_at ?? row.rev_created_at ?? createdAt,
        );
        return {
          taskId: String(row.task_id),
          owner: String(row.owner ?? ''),
          title: clipGoal(goal, 60),
          goalSnippet: snippet,
          capability: String(row.capability ?? ''),
          status: String(row.phase),
          conclusionStatus: row.conclusion_status != null ? String(row.conclusion_status) : null,
          revision: Number(row.head_revision),
          deliveryStatus: row.delivery_status != null ? String(row.delivery_status) : null,
          createdAt,
          updatedAt,
        };
      });
    }) ?? [];

  let reminders: ReminderView[] = [];
  let reminderHistory: ReminderHistoryView[] = [];

  withReadOnlyDb(paPath, db => {
    if (tableExists(db, 'work_items')) {
      const workCols = tableColumns(db, 'work_items');
      if (['id', 'goal', 'status', 'remind_at'].every(c => workCols.has(c))) {
        const hasRules = tableExists(db, 'work_reminder_rules');
        const ruleCols = hasRules ? tableColumns(db, 'work_reminder_rules') : new Set<string>();
        const canJoinRule = hasRules && ruleCols.has('work_id') && ruleCols.has('recurrence');
        const kindFilter = workCols.has('kind') ? "WHERE w.kind = 'reminder'" : '';
        const rows = db
          .prepare(
            `SELECT w.id, w.goal, w.status, w.remind_at
              ${workCols.has('owner_person_id') ? ', w.owner_person_id' : ''}
              ${workCols.has('version') ? ', w.version' : ''}
              ${workCols.has('timezone') ? ', w.timezone' : ''}
              ${workCols.has('source_route_json') ? ', w.source_route_json' : ''}
              ${workCols.has('created_at') ? ', w.created_at' : ''}
              ${workCols.has('updated_at') ? ', w.updated_at' : ''}
              ${canJoinRule ? ', wr.recurrence AS recurrence' : ''}
             FROM work_items w
             ${canJoinRule ? 'LEFT JOIN work_reminder_rules wr ON wr.work_id = w.id' : ''}
             ${kindFilter}
             ORDER BY CASE WHEN w.status = 'scheduled' THEN 0 ELSE 1 END ASC, w.remind_at ASC, w.id ASC
             LIMIT 100`,
          )
          .all() as Array<Record<string, unknown>>;

        reminders = rows.map(row => {
          const remindAtMs = Number(row.remind_at ?? 0);
          return {
            id: String(row.id),
            ownerPersonId: row.owner_person_id != null ? String(row.owner_person_id) : '',
            goal: String(row.goal),
            status: String(row.status),
            version: row.version != null ? Number(row.version) : 1,
            remindAt: toIsoString(remindAtMs),
            remindAtMs,
            timezone: row.timezone != null ? String(row.timezone) : 'Asia/Shanghai',
            recurrence: row.recurrence != null ? String(row.recurrence) : 'once',
            roomType: parseRoomTypeFromRouteJson(row.source_route_json),
            createdAt: Number(row.created_at ?? 0),
            updatedAt: Number(row.updated_at ?? 0),
          };
        });
      }
    }

    if (tableExists(db, 'work_reminder_history')) {
      const histCols = tableColumns(db, 'work_reminder_history');
      if (['notification_id', 'work_id', 'goal', 'remind_at', 'sent_at'].every(c => histCols.has(c))) {
        const sevenDaysAgo = Date.now() - 7 * DAY_MS;
        const rows = db
          .prepare(
            `SELECT notification_id, work_id, goal, remind_at, sent_at
              ${histCols.has('owner_person_id') ? ', owner_person_id' : ''}
              ${histCols.has('source_route_json') ? ', source_route_json' : ''}
              ${histCols.has('recurrence') ? ', recurrence' : ''}
             FROM work_reminder_history
             WHERE sent_at >= ?
             ORDER BY sent_at DESC, notification_id DESC
             LIMIT 100`,
          )
          .all(sevenDaysAgo) as Array<Record<string, unknown>>;

        reminderHistory = rows.map(row => {
          const remindAtMs = Number(row.remind_at ?? 0);
          const sentAtMs = Number(row.sent_at ?? 0);
          return {
            notificationId: String(row.notification_id),
            workId: String(row.work_id),
            ownerPersonId: row.owner_person_id != null ? String(row.owner_person_id) : '',
            goal: String(row.goal),
            remindAt: toIsoString(remindAtMs),
            sentAt: toIsoString(sentAtMs),
            sentAtMs,
            recurrence: row.recurrence != null ? String(row.recurrence) : 'once',
            roomType: parseRoomTypeFromRouteJson(row.source_route_json),
          };
        });
      }
    }
  });

  const documents: DocumentMetaView[] =
    withReadOnlyDb(docsPath, db => {
      if (!tableExists(db, 'documents')) return [];
      const cols = tableColumns(db, 'documents');
      if (!['doc_id', 'file_name', 'ext', 'bytes', 'total_chars'].every(c => cols.has(c))) return [];
      const orderSql = cols.has('created_at') ? 'created_at DESC, rowid DESC' : 'rowid DESC';
      const rows = db
        .prepare(
          `SELECT doc_id, file_name, ext, bytes, total_chars${cols.has('created_at') ? ', created_at' : ''}
           FROM documents
           ORDER BY ${orderSql}
           LIMIT 100`,
        )
        .all() as Array<Record<string, unknown>>;
      return rows.map(row => ({
        docId: String(row.doc_id),
        fileName: String(row.file_name),
        ext: String(row.ext),
        bytes: Number(row.bytes),
        totalChars: Number(row.total_chars),
        createdAt: row.created_at != null ? String(row.created_at) : '',
      }));
    }) ?? [];

  return {
    coordinatorTasks,
    reminders,
    reminderHistory,
    documents,
  };
}

export function getTokenMetrics(dataDir: string, days = 14): TokenMetricsResult {
  const boundedDays = Number.isFinite(days)
    ? Math.min(MAX_TOKEN_DAYS, Math.max(1, Math.trunc(days)))
    : 14;
  const empty: TokenMetricsResult = {
    days: [],
    totals: {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheHitRate: 0,
    },
  };
  const diagPath = join(resolve(dataDir), 'diagnostics', 'index.sqlite');

  return (
    withReadOnlyDb(diagPath, db => {
      if (!tableExists(db, 'calls')) return empty;
      const cols = tableColumns(db, 'calls');
      if (!cols.has('record_json')) return empty;

      const byDay = new Map<
        string,
        { calls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number }
      >();

      for (const row of db.prepare('SELECT record_json FROM calls').iterate() as Iterable<{
        record_json?: unknown;
      }>) {
        const record = safeJsonParse<Record<string, unknown> | null>(row.record_json, null);
        if (!record || typeof record !== 'object') continue;
        const day = toBeijingDay(record.createdAt ?? record.updatedAt);
        if (!day) continue;
        const { inputTokens, outputTokens, cacheReadTokens } = extractUsageCounters(record.usage);
        const bucket = byDay.get(day) ?? {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
        };
        bucket.calls += 1;
        bucket.inputTokens += inputTokens;
        bucket.outputTokens += outputTokens;
        bucket.cacheReadTokens += cacheReadTokens;
        byDay.set(day, bucket);
      }

      const sortedDates = [...byDay.keys()].sort();
      const recentDates = sortedDates.slice(-boundedDays);

      let totalCalls = 0;
      let totalInput = 0;
      let totalOutput = 0;
      let totalCacheRead = 0;

      const resultDays: DailyTokenMetric[] = recentDates.map(date => {
        const bucket = byDay.get(date)!;
        totalCalls += bucket.calls;
        totalInput += bucket.inputTokens;
        totalOutput += bucket.outputTokens;
        totalCacheRead += bucket.cacheReadTokens;
        const cacheHitRate =
          bucket.inputTokens > 0
            ? Math.min(1, Number((bucket.cacheReadTokens / bucket.inputTokens).toFixed(4)))
            : 0;
        return {
          date,
          calls: bucket.calls,
          inputTokens: bucket.inputTokens,
          outputTokens: bucket.outputTokens,
          cacheReadTokens: bucket.cacheReadTokens,
          cacheHitRate,
        };
      });

      const totalRate =
        totalInput > 0 ? Math.min(1, Number((totalCacheRead / totalInput).toFixed(4))) : 0;

      return {
        days: resultDays,
        totals: {
          calls: totalCalls,
          inputTokens: totalInput,
          outputTokens: totalOutput,
          cacheReadTokens: totalCacheRead,
          cacheHitRate: totalRate,
        },
      };
    }) ?? empty
  );
}
