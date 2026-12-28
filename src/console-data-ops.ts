import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isRegularNonSymlinkFile, safeCount, safeJsonParse, tableColumns, tableExists, withReadOnlyDatabase as withReadOnlyDb } from './sqlite-utils.js';

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TOKEN_DAYS = 90;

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

function dbFileStatus(name: string, filePath: string): DatabaseFileStatus {
  if (!isRegularNonSymlinkFile(filePath)) {
    return { name, exists: false, bytes: 0 };
  }
  try {
    return { name, exists: true, bytes: lstatSync(filePath).size };
  } catch {
    return { name, exists: false, bytes: 0 };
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
} | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return undefined;
  }
  const u = usage as Record<string, unknown>;
  if (typeof u.input === 'number') {
    const cacheReadTokens = nonNegativeInt(u.cacheRead);
    const cacheWriteTokens = nonNegativeInt(u.cacheWrite);
    // Pi reports uncached input separately from cache reads and writes.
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
    // Anthropic-compatible usage also reports cached input in separate fields.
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
  return undefined;
}

function clipGoal(goal: string, maxChars = 120): string {
  const line = goal.replace(/\s+/g, ' ').trim();
  const chars = [...line];
  if (chars.length <= maxChars) return line;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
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

function boundedTokenDays(days: number): number {
  return Number.isFinite(days) ? Math.min(MAX_TOKEN_DAYS, Math.max(1, Math.trunc(days))) : 14;
}

function emptyTokenMetrics(): TokenMetricsResult {
  return {
    days: [],
    totals: {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheHitRate: 0,
    },
  };
}

function calendarDates(days: number, now = Date.now()): string[] {
  const today = new Date(now + BEIJING_OFFSET_MS);
  const firstDay = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - days + 1);
  return Array.from({ length: days }, (_, index) => new Date(firstDay + index * 86_400_000).toISOString().slice(0, 10));
}

function readTokenMetrics(dataDir: string, days: number, calendar: boolean): TokenMetricsResult {
  const boundedDays = boundedTokenDays(days);
  const empty = emptyTokenMetrics();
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

      for (const row of db
        .prepare(
          `SELECT COALESCE(json_extract(record_json, '$.createdAt'), json_extract(record_json, '$.updatedAt')) AS ts,
                  json_extract(record_json, '$.model') AS model,
                  json_extract(record_json, '$.phase') AS phase,
                  json_extract(record_json, '$.usage') AS usage_json,
                  json_extract(record_json, '$.billedUsage') AS billed_usage
           FROM calls
           WHERE json_valid(record_json) AND json_type(record_json) = 'object'`,
        )
        .iterate() as Iterable<{
        ts?: unknown;
        usage_json?: unknown;
      }>) {
        const day = toBeijingDay(row.ts);
        if (!day) continue;
        const usage = safeJsonParse<unknown>(row.usage_json, null);
        const counters = extractUsageCounters(usage);
        if (!counters) continue;
        const { inputTokens, outputTokens, cacheReadTokens } = counters;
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

      const selectedDates = calendar
        ? calendarDates(boundedDays)
        : [...byDay.keys()].sort().slice(-boundedDays);

      let totalCalls = 0;
      let totalInput = 0;
      let totalOutput = 0;
      let totalCacheRead = 0;

      const resultDays: DailyTokenMetric[] = selectedDates.map(date => {
        const bucket = byDay.get(date) ?? {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
        };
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

export function getTokenMetrics(dataDir: string, days = 14): TokenMetricsResult {
  return readTokenMetrics(dataDir, days, false);
}

export function getCalendarTokenMetrics(dataDir: string, days: number): TokenMetricsResult {
  return readTokenMetrics(dataDir, days, true);
}
