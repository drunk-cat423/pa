import type { DatabaseSync } from 'node:sqlite';
import { tableColumns, tableExists, withReadOnlyDatabase } from './sqlite-utils.js';

/**
 * Open an existing SQLite database strictly read-only and always close it in `finally`.
 * Returns `undefined` when the file does not exist or is a symlink/non-file.
 */
export function withReadOnlyDb<T>(filePath: string, fn: (db: DatabaseSync) => T): T | undefined {
  return withReadOnlyDatabase(filePath, fn);
}

export { tableExists, tableColumns };

export function safeCount(db: DatabaseSync, tableName: string): number {
  if (!tableExists(db, tableName)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${tableName}`).get() as
    | { count?: unknown }
    | undefined;
  return Number(row?.count ?? 0);
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export {
  RESEARCH_ID_RE,
  isValidResearchId,
  getProfiles,
  getTopics,
  getResearchList,
  getResearchDetail,
  type SelfProfilePendingView,
  type ProfileFactView,
  type PersonProfileView,
  type ProfilesResult,
  type TopicItemView,
  type TopicsResult,
  type ResearchListItemView,
  type ResearchListResult,
  type ResearchDetailResult,
} from './console-data-memory.js';

export {
  getOverview,
  getTasksAndReminders,
  getTokenMetrics,
  type DatabaseFileStatus,
  type OverviewResult,
  type CoordinatorTaskView,
  type ReminderView,
  type ReminderHistoryView,
  type DocumentMetaView,
  type TasksAndRemindersResult,
  type DailyTokenMetric,
  type TokenMetricsResult,
} from './console-data-ops.js';
