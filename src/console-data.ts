export { safeCount, safeJsonParse, tableColumns, tableExists, withReadOnlyDatabase as withReadOnlyDb } from './sqlite-utils.js';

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
