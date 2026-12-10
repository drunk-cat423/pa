import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PaConfig } from './config.js';
import type { ChannelRoute, DeliveryResult, OutboundMessage } from './channel-types.js';
import { DiagnosticPersistenceError } from './diagnostics.js';
import {
  BriefingPersistenceError,
  BriefingStore,
  type BriefingEdition,
  type BriefingStatus,
} from './briefing-store.js';
import { beijingDate, routeKey, safeMentionText } from './channel-utils.js';
import { splitMarkdown } from './markdown-chunks.js';
import { toPlainText } from './plain-text.js';
import { tableColumns, tableExists, withReadOnlyDatabase } from './sqlite-utils.js';

const DAY = 86_400_000;
const OFFSET = 8 * 60 * 60_000;
const CATCHUP_MS = 2 * 60 * 60_000;
const MAX_RESEARCH_ITEMS = 6;
const MAX_COORDINATOR_ITEMS = 4;
const MAX_TRENDING_ITEMS = 5;
const MAX_CONTEXT_SUMMARY_CHARS = 2000;
const HINT_LINE = '可直接回复，例如「把第2个项目加入研究清单」或「把今天第1个提醒改到下午3点」。';

const dayAt = beijingDate;
const hhmmAt = (at: number): string => new Date(at + OFFSET).toISOString().slice(11, 16);
const safeText = safeMentionText;

function singleLine(text: string): string {
  return safeText(text).replace(/\s+/g, ' ').trim();
}

function clipChars(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('');
  return chars.slice(0, maxChars - 1).join('') + '…';
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function withReadOnlyDb<T>(filePath: string, fallback: T, reader: (db: DatabaseSync) => T): T {
  try {
    return withReadOnlyDatabase(filePath, reader) ?? fallback;
  } catch {
    return fallback;
  }
}

export interface BriefingContent {
  displayText: string;
  contextSummary: string;
}

export interface BriefingDeliveredCallback {
  (route: ChannelRoute, summaryText: string, externalMessageId?: string, referenceIndex?: string): void | Promise<void>;
}

export interface BriefingDependencies {
  now?: () => number;
  onDelivered?: BriefingDeliveredCallback;
}

interface ReminderSummaryItem {
  id: string;
  hhmm: string;
  roomLabel: '[私聊]' | '[群聊]';
  goal: string;
  ruleLabel?: string;
}

interface ProgressSummaryItem {
  source: '研究' | '后台';
  id: string;
  statusLabel: string;
  title: string;
  detail?: string;
}

interface TrendingSummaryItem {
  slug: string;
  url: string;
  summary: string;
}

interface ParsedTrendingEdition {
  date: string;
  manual?: boolean;
  preview?: boolean;
  state?: string;
  updatedAt?: number;
  createdAt?: number;
  generation?: { introductions?: Record<string, string> };
  digest?: {
    degraded?: unknown[];
    snapshot?: {
      sections?: Array<{
        period?: string;
        projects?: Array<{ slug?: string; url?: string; description?: string }>;
      }>;
    };
    sections?: Array<{ period?: string; text?: string }>;
  };
}

const RESEARCH_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '进行中',
  completed: '已完成',
  partial: '部分完成',
  blocked: '已阻塞',
  failed: '失败',
  interrupted: '已中断',
};

const TASK_PHASE_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_input: '待补充',
  waiting_dependency: '待前置',
  reconciling: '核对中',
  succeeded: '已完成',
  partial: '部分完成',
  failed: '失败',
  timed_out: '已超时',
  dependency_failed: '前置失败',
  outcome_unknown: '结果未确认',
};

function ownerHash(route: ChannelRoute, senderId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([route.channel, route.accountId, route.roomType, route.roomId, senderId]))
    .digest('hex');
}

function readOwnerIdentity(db: DatabaseSync, route: ChannelRoute): { personId?: string; senderIds: string[] } {
  const senderIds = new Set<string>([route.roomId]);
  if (!tableExists(db, 'rooms')) return { senderIds: [...senderIds] };
  const roomCols = tableColumns(db, 'rooms');
  if (!['id', 'channel', 'account', 'room_type', 'external_chat_id'].every(c => roomCols.has(c))) {
    return { senderIds: [...senderIds] };
  }
  const room = db.prepare(`SELECT id FROM rooms
    WHERE channel=? AND account=? AND room_type='private' AND external_chat_id=? LIMIT 1`)
    .get(route.channel, route.accountId, route.roomId);
  let personId: string | undefined;
  if (room && tableExists(db, 'actors')) {
    const actorCols = tableColumns(db, 'actors');
    if (actorCols.has('room_id') && actorCols.has('external_user_id')) {
      for (const actorRow of db.prepare('SELECT id, external_user_id FROM actors WHERE room_id=?').all(String(room.id))) {
        if (actorRow.external_user_id != null) senderIds.add(String(actorRow.external_user_id));
      }
    }
    if (tableExists(db, 'actor_person_bindings')) {
      const row = db.prepare(`SELECT ap.person_id FROM actors a
        JOIN actor_person_bindings ap ON ap.actor_id = a.id
        WHERE a.room_id = ?
        ORDER BY CASE WHEN a.external_user_id = ? THEN 0 ELSE 1 END, a.rowid DESC
        LIMIT 1`).get(String(room.id), route.roomId);
      if (row?.person_id != null) personId = String(row.person_id);
    }
  }
  if (!personId && tableExists(db, 'person_bindings')) {
    const pbCols = tableColumns(db, 'person_bindings');
    if (['channel', 'account', 'room_type', 'room_id', 'person_id'].every(c => pbCols.has(c))) {
      const row = db.prepare(`SELECT person_id FROM person_bindings
        WHERE channel=? AND account=? AND room_type='private' AND room_id=? LIMIT 1`)
        .get(route.channel, route.accountId, route.roomId);
      if (row?.person_id != null) personId = String(row.person_id);
    }
  }
  return { ...(personId ? { personId } : {}), senderIds: [...senderIds] };
}

function readTodayReminders(db: DatabaseSync, personId: string | undefined, date: string): ReminderSummaryItem[] {
  if (!personId || !tableExists(db, 'work_items')) return [];
  const cols = tableColumns(db, 'work_items');
  if (!['id', 'owner_person_id', 'kind', 'status', 'remind_at', 'goal'].every(c => cols.has(c))) return [];

  const dayStart = Date.parse(`${date}T00:00:00.000+08:00`);
  const dayEnd = dayStart + DAY;
  const hasRouteJson = cols.has('source_route_json');
  const hasRules = tableExists(db, 'work_reminder_rules');
  const ruleCols = hasRules ? tableColumns(db, 'work_reminder_rules') : new Set<string>();
  const canJoinRuleByWorkId = hasRules && ruleCols.has('work_id');
  const canJoinRuleByRuleId = hasRules && !canJoinRuleByWorkId && cols.has('rule_id') && ruleCols.has('id');

  let ruleSelect = '';
  let ruleJoin = '';
  if (canJoinRuleByWorkId || canJoinRuleByRuleId) {
    const joinCond = canJoinRuleByWorkId ? 'wr.work_id = w.id' : 'wr.id = w.rule_id';
    const labelCol = ['recurrence', 'cadence', 'schedule', 'label', 'cron', 'rrule'].find(c => ruleCols.has(c));
    if (labelCol) {
      ruleSelect = `, wr.${labelCol} AS rule_label`;
      ruleJoin = `LEFT JOIN work_reminder_rules wr ON ${joinCond}`;
    }
  }

  const selectCols = `w.id, w.goal, w.remind_at${hasRouteJson ? ', w.source_route_json' : ''}${ruleSelect}`;
  const rows = db.prepare(`SELECT ${selectCols} FROM work_items w ${ruleJoin}
    WHERE w.owner_person_id = ? AND w.kind = 'reminder' AND w.status = 'scheduled'
      AND w.remind_at >= ? AND w.remind_at < ?
    ORDER BY w.remind_at ASC, w.id ASC`).all(personId, dayStart, dayEnd);

  return rows.map(row => {
    let roomLabel: '[私聊]' | '[群聊]' = '[私聊]';
    if (hasRouteJson && typeof row.source_route_json === 'string') {
      try {
        const parsed = JSON.parse(row.source_route_json) as { roomType?: string };
        if (parsed.roomType === 'group') roomLabel = '[群聊]';
      } catch {}
    }
    const rawRuleLabel = row.rule_label == null ? undefined : singleLine(String(row.rule_label));
    const ruleLabel = rawRuleLabel === 'once' ? undefined : rawRuleLabel;
    return {
      id: String(row.id),
      hhmm: hhmmAt(Number(row.remind_at)),
      roomLabel,
      goal: singleLine(String(row.goal)),
      ...(ruleLabel ? { ruleLabel } : {}),
    };
  });
}

function readResearchProgress(db: DatabaseSync, personId: string | undefined, at: number): ProgressSummaryItem[] {
  if (!personId || !tableExists(db, 'research_tasks')) return [];
  const cols = tableColumns(db, 'research_tasks');
  if (!['id', 'person_id', 'title', 'status', 'updated_at'].every(c => cols.has(c))) return [];

  const hasReports = tableExists(db, 'research_reports');
  const reportCols = hasReports ? tableColumns(db, 'research_reports') : new Set<string>();
  const canJoinReport = hasReports && cols.has('latest_version')
    && ['task_id', 'version', 'abstract'].every(c => reportCols.has(c));
  const hasArchives = tableExists(db, 'research_task_archives')
    && tableColumns(db, 'research_task_archives').has('task_id');
  const hasActorsBinding = cols.has('actor_id') && tableExists(db, 'actor_person_bindings');

  const ownerExpr = hasActorsBinding ? 'coalesce(ab.person_id, t.person_id)' : 't.person_id';
  const ownerJoin = hasActorsBinding ? 'LEFT JOIN actor_person_bindings ab ON ab.actor_id = t.actor_id' : '';
  const archiveClause = hasArchives ? 'AND NOT EXISTS (SELECT 1 FROM research_task_archives ar WHERE ar.task_id = t.id)' : '';
  const reportSelect = canJoinReport ? ', rr.abstract AS report_abstract' : '';
  const reportJoin = canJoinReport ? 'LEFT JOIN research_reports rr ON rr.task_id = t.id AND rr.version = t.latest_version' : '';
  const goalSelect = cols.has('goal') ? ', t.goal' : '';
  const reasonSelect = cols.has('reason') ? ', t.reason' : '';

  const rows = db.prepare(`SELECT t.id, t.title, t.status, t.updated_at${goalSelect}${reasonSelect}${reportSelect}
    FROM research_tasks t ${ownerJoin} ${reportJoin}
    WHERE ${ownerExpr} = ? ${archiveClause}
    ORDER BY CASE WHEN t.status IN ('queued', 'running') THEN 0 ELSE 1 END, t.updated_at DESC, t.id DESC
    LIMIT 24`).all(personId);

  const cutoff = at - DAY;
  const items: ProgressSummaryItem[] = [];
  for (const row of rows) {
    const status = String(row.status);
    const updatedMs = parseTimestampMs(row.updated_at);
    const isActive = status === 'queued' || status === 'running';
    if (!isActive && (updatedMs === undefined || updatedMs < cutoff)) continue;
    const title = singleLine(String(row.title || row.goal || row.id));
    const detailSource = row.report_abstract ?? row.reason;
    const detail = detailSource == null ? undefined : singleLine(String(detailSource));
    items.push({
      source: '研究',
      id: String(row.id),
      statusLabel: RESEARCH_STATUS_LABELS[status] ?? status,
      title,
      ...(detail ? { detail } : {}),
    });
    if (items.length >= MAX_RESEARCH_ITEMS) break;
  }
  return items;
}

function readCoordinatorProgress(
  coordinatorDbPath: string,
  route: ChannelRoute,
  senderIds: readonly string[],
  personId: string | undefined,
  at: number,
): ProgressSummaryItem[] {
  return withReadOnlyDb<ProgressSummaryItem[]>(coordinatorDbPath, [], db => {
    if (!tableExists(db, 'tasks')) return [];
    const taskCols = tableColumns(db, 'tasks');
    const cutoff = at - DAY;
    const ownerCandidates = [...new Set([
      ...senderIds.map(id => ownerHash(route, id)),
      ...senderIds,
      ...(personId ? [personId] : []),
    ])];

    if (tableExists(db, 'task_revisions') && ['task_id', 'owner', 'head_revision'].every(c => taskCols.has(c))) {
      const revCols = tableColumns(db, 'task_revisions');
      if (!['task_id', 'revision', 'goal', 'phase'].every(c => revCols.has(c))) return [];
      const hasConclusions = tableExists(db, 'task_conclusions');
      const conclSelect = hasConclusions ? ', c.status AS conclusion_status, c.summary AS conclusion_summary, c.created_at AS conclusion_at' : '';
      const conclJoin = hasConclusions ? 'LEFT JOIN task_conclusions c ON c.task_id = r.task_id AND c.revision = r.revision' : '';
      const ownerMarks = ownerCandidates.map(() => '?').join(',');
      const rows = db.prepare(`SELECT t.task_id, r.goal, r.phase, r.created_at AS rev_at, t.created_at AS task_at${conclSelect}
        FROM tasks t
        JOIN task_revisions r ON r.task_id = t.task_id AND r.revision = t.head_revision
        ${conclJoin}
        WHERE t.owner IN (${ownerMarks})
        ORDER BY CASE WHEN r.phase IN ('queued', 'running', 'reconciling', 'waiting_input', 'waiting_dependency') THEN 0 ELSE 1 END,
          ${hasConclusions ? 'COALESCE(c.created_at, r.created_at, t.created_at)' : 'COALESCE(r.created_at, t.created_at)'} DESC, t.rowid DESC
        LIMIT 20`).all(...ownerCandidates);

      const items: ProgressSummaryItem[] = [];
      for (const row of rows) {
        const phase = String(row.phase);
        const conclusionStatus = row.conclusion_status == null ? undefined : String(row.conclusion_status);
        const updatedMs = parseTimestampMs(row.conclusion_at ?? row.rev_at ?? row.task_at);
        const isActive = ['queued', 'running', 'reconciling', 'waiting_input', 'waiting_dependency'].includes(phase);
        if (!isActive) {
          if (phase !== 'closed' || updatedMs === undefined || updatedMs < cutoff) continue;
          if (conclusionStatus && !['succeeded', 'partial', 'failed', 'timed_out', 'dependency_failed', 'outcome_unknown'].includes(conclusionStatus)) {
            continue;
          }
        }
        const statusKey = phase === 'closed' && conclusionStatus ? conclusionStatus : phase;
        const detail = row.conclusion_summary == null ? undefined : singleLine(String(row.conclusion_summary));
        items.push({
          source: '后台',
          id: String(row.task_id),
          statusLabel: TASK_PHASE_LABELS[statusKey] ?? statusKey,
          title: singleLine(String(row.goal)),
          ...(detail ? { detail } : {}),
        });
        if (items.length >= MAX_COORDINATOR_ITEMS) break;
      }
      return items;
    }

    // Fallback for minimal task tables with direct status/goal columns.
    const idCol = taskCols.has('task_id') ? 'task_id' : taskCols.has('id') ? 'id' : undefined;
    const statusCol = taskCols.has('status') ? 'status' : taskCols.has('phase') ? 'phase' : undefined;
    const titleCol = taskCols.has('goal') ? 'goal' : taskCols.has('title') ? 'title' : undefined;
    if (!idCol || !statusCol || !titleCol) return [];
    const updatedCol = taskCols.has('updated_at') ? 'updated_at' : taskCols.has('created_at') ? 'created_at' : undefined;
    const whereOwner = taskCols.has('owner')
      ? `WHERE owner IN (${ownerCandidates.map(() => '?').join(',')})` : '';
    const params = taskCols.has('owner') ? ownerCandidates : [];
    const rows = db.prepare(`SELECT ${idCol} AS id, ${statusCol} AS status, ${titleCol} AS title${updatedCol ? `, ${updatedCol} AS updated_at` : ''}
      FROM tasks ${whereOwner} ORDER BY rowid DESC LIMIT 20`).all(...params);
    const items: ProgressSummaryItem[] = [];
    for (const row of rows) {
      const status = String(row.status);
      const isActive = ['queued', 'running'].includes(status);
      const isRecentDone = ['completed', 'succeeded', 'failed', 'partial'].includes(status);
      if (!isActive && !isRecentDone) continue;
      if (!isActive && updatedCol) {
        const updatedMs = parseTimestampMs(row.updated_at);
        if (updatedMs !== undefined && updatedMs < cutoff) continue;
      }
      items.push({
        source: '后台',
        id: String(row.id),
        statusLabel: TASK_PHASE_LABELS[status] ?? status,
        title: singleLine(String(row.title)),
      });
      if (items.length >= MAX_COORDINATOR_ITEMS) break;
    }
    return items;
  });
}

function parseSectionProjects(sections: ReadonlyArray<{ text?: string }>): Array<{ slug: string; summary: string; url?: string }> {
  const parsed: Array<{ slug: string; summary: string; url?: string }> = [];
  for (const section of sections) {
    if (typeof section.text !== 'string') continue;
    for (const block of section.text.split(/\n\s*\n/)) {
      const lines = block.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (!lines.length) continue;
      const heading = /^(?:\d+\.\s+|###\s+)([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100})$/.exec(lines[0]!);
      if (!heading) continue;
      const slug = heading[1]!;
      let url: string | undefined;
      const summaryLines: string[] = [];
      for (const line of lines.slice(1)) {
        if (/^https?:\/\/\S+$/i.test(line)) {
          url ??= line;
        } else {
          summaryLines.push(line);
        }
      }
      parsed.push({
        slug,
        summary: singleLine(summaryLines.join(' ')),
        ...(url ? { url } : {}),
      });
    }
  }
  return parsed;
}

function readTrendingHighlights(trendingDbPath: string, at: number): TrendingSummaryItem[] {
  return withReadOnlyDb<TrendingSummaryItem[]>(trendingDbPath, [], db => {
    if (!tableExists(db, 'editions')) return [];
    const cols = tableColumns(db, 'editions');
    if (!cols.has('body') || !cols.has('date')) return [];
    const today = dayAt(at);
    const yesterday = dayAt(at - DAY);
    const hasManualCol = cols.has('manual');
    const rows = db.prepare(`SELECT date${hasManualCol ? ', manual' : ''}, body FROM editions
      WHERE date >= ? ORDER BY CASE WHEN date = ? THEN 0 ELSE 1 END${hasManualCol ? ', manual ASC' : ''}, date DESC, rowid DESC LIMIT 12`)
      .all(yesterday, today);

    const candidates: Array<{ score: number; edition: ParsedTrendingEdition }> = [];
    for (const row of rows) {
      let edition: ParsedTrendingEdition;
      try {
        edition = JSON.parse(String(row.body)) as ParsedTrendingEdition;
      } catch {
        continue;
      }
      if (!edition || edition.preview === true || !edition.digest?.sections?.length) continue;
      const edDate = typeof edition.date === 'string' ? edition.date : String(row.date);
      const updatedMs = typeof edition.updatedAt === 'number' ? edition.updatedAt : edition.createdAt;
      const isToday = edDate === today;
      const isWithin24h = updatedMs !== undefined ? updatedMs >= at - DAY : edDate === yesterday;
      if (!isToday && !isWithin24h) continue;
      const isManual = edition.manual ?? (hasManualCol ? Number(row.manual) === 1 : false);
      const state = edition.state ?? 'ready';
      if (isManual && !['delivered', 'ready'].includes(state)) continue;
      const score = (isToday ? 100 : 0)
        + (!isManual ? 40 : 0)
        + (state === 'delivered' ? 20 : state === 'ready' ? 10 : 0)
        + (!edition.digest.degraded?.length ? 5 : 0);
      candidates.push({ score, edition });
    }
    if (!candidates.length) return [];
    candidates.sort((a, b) => b.score - a.score);
    const chosen = candidates[0]!.edition;
    const sectionBlocks = parseSectionProjects(chosen.digest?.sections ?? []);
    const bySlug = new Map<string, { summary: string; url?: string }>();
    for (const item of sectionBlocks) {
      const key = item.slug.toLowerCase();
      if (!bySlug.has(key)) bySlug.set(key, item);
    }

    const items: TrendingSummaryItem[] = [];
    const seen = new Set<string>();
    const snapshotSections = chosen.digest?.snapshot?.sections ?? [];
    for (const section of snapshotSections) {
      for (const project of section.projects ?? []) {
        if (!project.slug) continue;
        const key = project.slug.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const fromSection = bySlug.get(key);
        const intro = chosen.generation?.introductions?.[project.slug]
          ?? fromSection?.summary
          ?? project.description
          ?? '';
        items.push({
          slug: project.slug,
          url: project.url || fromSection?.url || `https://github.com/${project.slug}`,
          summary: singleLine(intro),
        });
        if (items.length >= MAX_TRENDING_ITEMS) return items;
      }
    }
    for (const block of sectionBlocks) {
      const key = block.slug.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        slug: block.slug,
        url: block.url ?? `https://github.com/${block.slug}`,
        summary: block.summary,
      });
      if (items.length >= MAX_TRENDING_ITEMS) break;
    }
    return items;
  });
}

function formatBriefing(
  date: string,
  reminders: readonly ReminderSummaryItem[],
  progress: readonly ProgressSummaryItem[],
  trending: readonly TrendingSummaryItem[],
  includeTrending: boolean,
): BriefingContent {
  const displayLines: string[] = [`# 今日晨报（${date}）`, '', '## 今日待办提醒'];
  if (reminders.length) {
    reminders.forEach((item, index) => {
      const ruleSuffix = item.ruleLabel ? ` [${item.ruleLabel}]` : '';
      displayLines.push(`${index + 1}. ${item.hhmm} ${item.roomLabel} ${clipChars(item.goal, 80)}${ruleSuffix} (#${item.id.slice(0, 8)})`);
    });
  } else {
    displayLines.push('暂无今日待办提醒。');
  }

  displayLines.push('', '## 研究与后台任务进展');
  if (progress.length) {
    progress.forEach((item, index) => {
      const detail = item.detail ? ` — ${clipChars(item.detail, 80)}` : '';
      displayLines.push(`${index + 1}. [${item.source}·${item.statusLabel}] ${clipChars(item.title, 60)} (#${item.id.slice(0, 8)})${detail}`);
    });
  } else {
    displayLines.push('暂无近期研究或后台任务。');
  }

  if (includeTrending) {
    displayLines.push('', '## 今日精选 / Trending');
    if (trending.length) {
      trending.forEach((item, index) => {
        const desc = item.summary ? ` — ${clipChars(item.summary, 80)}` : '';
        displayLines.push(`${index + 1}. ${item.slug}${desc} (${item.url})`);
      });
    } else {
      displayLines.push('暂无近期 GitHub Trending 精选。');
    }
  }

  displayLines.push('', HINT_LINE);

  const summaryHeader = `[每日晨报摘要] ${date}`;
  const buildSummary = (textBudget: number): string => {
    const lines: string[] = [summaryHeader];
    lines.push('今日待办提醒:');
    if (reminders.length) {
      reminders.forEach((item, index) => {
        lines.push(`${index + 1}. ${item.hhmm} ${item.roomLabel} ${clipChars(item.goal, textBudget)} [id:${item.id}]`);
      });
    } else {
      lines.push('无');
    }
    lines.push('研究与后台任务进展:');
    if (progress.length) {
      progress.forEach((item, index) => {
        const detail = item.detail ? `: ${clipChars(item.detail, textBudget)}` : '';
        lines.push(`${index + 1}. [${item.source}·${item.statusLabel}] ${clipChars(item.title, textBudget)} [id:${item.id}]${detail}`);
      });
    } else {
      lines.push('无');
    }
    if (includeTrending) {
      lines.push('今日精选:');
      if (trending.length) {
        trending.forEach((item, index) => {
          const desc = item.summary ? ` — ${clipChars(item.summary, textBudget)}` : '';
          lines.push(`${index + 1}. ${item.slug}${desc} (${item.url})`);
        });
      } else {
        lines.push('无');
      }
    }
    return lines.join('\n');
  };

  let contextSummary = buildSummary(60);
  if ([...contextSummary].length > MAX_CONTEXT_SUMMARY_CHARS) {
    contextSummary = buildSummary(30);
  }
  if ([...contextSummary].length > MAX_CONTEXT_SUMMARY_CHARS) {
    contextSummary = buildSummary(16);
  }
  if ([...contextSummary].length > MAX_CONTEXT_SUMMARY_CHARS) {
    contextSummary = clipChars(contextSummary, MAX_CONTEXT_SUMMARY_CHARS);
  }

  return {
    displayText: displayLines.join('\n'),
    contextSummary,
  };
}

/** Read-only aggregator and scheduled push service for the unified morning briefing. */
export class BriefingService {
  private store: BriefingStore | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private closed = false;
  private fatal = false;
  private pending: Promise<void> | undefined;
  private readonly now: () => number;
  private readonly time: string;
  private readonly userIds: readonly string[];
  private readonly includeTrending: boolean;

  constructor(
    private readonly config: PaConfig,
    private readonly routes: readonly ChannelRoute[],
    private readonly allowedRoutes: () => readonly ChannelRoute[],
    private readonly enqueueOutput: (route: ChannelRoute, operation: () => Promise<void>) => Promise<void>,
    private readonly send: (message: OutboundMessage) => Promise<DeliveryResult>,
    private readonly onError: (error: unknown) => void,
    private readonly deps: BriefingDependencies = {},
    private readonly mayRun: () => boolean = () => true,
  ) {
    this.now = deps.now ?? Date.now;
    this.time = config.briefing?.time ?? '09:00';
    this.userIds = config.briefing?.userIds ?? [];
    this.includeTrending = config.briefing?.includeTrending ?? true;
  }

  prepare(): void {
    if (this.enabled()) this.storage();
  }

  private enabled(): boolean {
    return !this.closed && !this.fatal && this.config.briefing?.enabled === true;
  }

  private dueAt(date: string): number {
    return Date.parse(`${date}T${this.time}:00+08:00`);
  }

  private targetRoutes(pool: readonly ChannelRoute[] = this.routes): ChannelRoute[] {
    return pool
      .filter(route => route.roomType === 'private' && (!this.userIds.length || this.userIds.includes(route.roomId)))
      .map(route => ({ ...route }));
  }

  private expireStale(at: number): void {
    const today = dayAt(at);
    const cutoff = at >= this.dueAt(today) + CATCHUP_MS ? dayAt(at + DAY) : today;
    this.store?.expireBefore(cutoff, at);
  }

  private storage(): BriefingStore {
    if (!this.store) {
      this.store = new BriefingStore(join(this.config.dataDir, 'briefing.sqlite'));
      this.store.recover(this.now());
      this.expireStale(this.now());
    }
    return this.store;
  }

  private persistenceFailure(error: unknown): boolean {
    return error instanceof BriefingPersistenceError || error instanceof DiagnosticPersistenceError;
  }

  private fail(error: unknown): void {
    if (this.persistenceFailure(error)) {
      if (this.fatal) return;
      this.fatal = true;
      this.started = false;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.onError(error);
    }
  }

  start(): void {
    if (!this.enabled() || this.started) return;
    try {
      this.storage();
    } catch (error) {
      this.fail(error);
      return;
    }
    this.started = true;
    this.poll();
  }

  private nextWakeDelayMs(): number {
    const at = this.now();
    const date = dayAt(at);
    const due = this.dueAt(date);
    let earliest: number | undefined;
    const consider = (candidate: number) => {
      if (Number.isFinite(candidate)) earliest = earliest === undefined ? candidate : Math.min(earliest, candidate);
    };
    if (at < due) {
      consider(due);
    } else if (at < due + CATCHUP_MS) {
      const targets = this.targetRoutes(this.allowedRoutes());
      const hasPending = targets.some(route => {
        const edition = this.store?.getScheduled(date, routeKey(route));
        return !edition || edition.status === 'pending';
      });
      if (hasPending) consider(at + 1_000);
      else consider(this.dueAt(dayAt(at + DAY)));
    } else {
      consider(this.dueAt(dayAt(at + DAY)));
    }
    return earliest === undefined ? 30_000 : Math.max(250, Math.min(30_000, earliest - at));
  }

  private scheduleNext(overrideDelayMs?: number): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.started || !this.enabled()) return;
    let delay = overrideDelayMs;
    if (delay === undefined) {
      if (!this.mayRun()) delay = 30_000;
      else {
        try {
          delay = this.nextWakeDelayMs();
        } catch (error) {
          this.fail(error);
          return;
        }
      }
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.poll();
    }, delay);
    this.timer.unref();
  }

  private launch(operation: () => Promise<void>): void {
    this.pending = Promise.resolve()
      .then(operation)
      .catch(error => this.fail(error))
      .finally(() => {
        this.pending = undefined;
        if (this.started && this.enabled()) this.scheduleNext();
      });
  }

  poll(): void {
    if (!this.mayRun()) {
      if (this.started && this.enabled()) this.scheduleNext();
      return;
    }
    if (!this.enabled() || this.pending) return;
    const at = this.now();
    const date = dayAt(at);
    const due = this.dueAt(date);
    this.launch(async () => {
      const store = this.storage();
      this.expireStale(at);
      if (at < due || at >= due + CATCHUP_MS) return;

      for (const route of this.targetRoutes()) {
        if (!this.enabled()) return;
        const key = routeKey(route);
        if (!this.allowedRoutes().some(allowed => routeKey(allowed) === key)) continue;

        let edition = store.getScheduled(date, key);
        if (!edition) {
          const content = await this.generateNow(route, at);
          edition = store.createScheduled({
            date,
            routeKey: key,
            text: content.displayText,
            summaryText: content.contextSummary,
            now: this.now(),
          });
        }
        if (edition.status !== 'pending') continue;

        await this.enqueueOutput(route, async () => {
          if (!this.enabled()) return;
          const sendAt = this.now();
          if (sendAt >= due + CATCHUP_MS) {
            this.expireStale(sendAt);
            return;
          }
          if (!this.allowedRoutes().some(allowed => routeKey(allowed) === key)) return;
          if (!store.beginSend(edition.id, sendAt)) return;
          const parts = splitMarkdown(edition.text);
          let finalStatus: 'sent' | 'uncertain' | 'rejected' = parts.length ? 'sent' : 'rejected';
          let externalId: string | undefined;
          let referenceIndex: string | undefined;
          for (const [partIndex, partText] of parts.entries()) {
            if (!this.enabled()) {
              finalStatus = 'uncertain';
              break;
            }
            let result: DeliveryResult;
            try {
              result = await this.send({
                route,
                deliveryMode: 'active',
                text: partText,
                markdown: true,
                partIndex,
              });
            } catch (error) {
              if (this.persistenceFailure(error)) throw error;
              result = { status: 'uncertain' };
            }
            if (result.status === 'rejected' && this.enabled()) {
              const plain = toPlainText(partText);
              const fallbackText = plain.trim() ? plain : partText;
              try {
                result = await this.send({
                  route,
                  deliveryMode: 'active',
                  text: fallbackText,
                  plainText: true,
                  partIndex,
                });
              } catch (error) {
                if (this.persistenceFailure(error)) throw error;
                result = { status: 'uncertain' };
              }
            }
            const partStatus = result.status === 'sent' && (!result.externalMessageId || !result.externalMessageId.trim())
              ? 'uncertain'
              : result.status;
            if (partStatus !== 'sent') {
              finalStatus = partStatus;
              externalId = undefined;
              referenceIndex = undefined;
              break;
            }
            if (result.status === 'sent') {
              externalId = result.externalMessageId;
              referenceIndex = result.referenceIndex;
            }
          }
          store.ackSend(edition.id, finalStatus, this.now(), externalId);
          if (finalStatus === 'sent') {
            try {
              await this.deps.onDelivered?.(route, edition.summaryText, externalId, referenceIndex);
            } catch {}
          }
        });
      }
    });
  }

  /** Pure local read-only aggregation (0 LLM calls). Works even when scheduled push is disabled. */
  async generateNow(route: ChannelRoute, at = this.now()): Promise<BriefingContent> {
    const date = dayAt(at);
    const paPath = join(this.config.dataDir, 'pa.sqlite');
    const paData = withReadOnlyDb<{
      personId?: string;
      senderIds: string[];
      reminders: ReminderSummaryItem[];
      research: ProgressSummaryItem[];
    }>(paPath, { senderIds: [route.roomId], reminders: [], research: [] }, db => {
      const identity = readOwnerIdentity(db, route);
      return {
        ...identity,
        reminders: readTodayReminders(db, identity.personId, date),
        research: readResearchProgress(db, identity.personId, at),
      };
    });

    const coordinatorItems = readCoordinatorProgress(
      join(this.config.dataDir, 'task-coordinator.sqlite'),
      route,
      paData.senderIds,
      paData.personId,
      at,
    );
    const trendingItems = this.includeTrending
      ? readTrendingHighlights(join(this.config.dataDir, 'trending.sqlite'), at)
      : [];

    return formatBriefing(
      date,
      paData.reminders,
      [...paData.research, ...coordinatorItems],
      trendingItems,
      this.includeTrending,
    );
  }

  recordManual(route: ChannelRoute, content: BriefingContent, status: BriefingStatus, externalMessageId?: string): BriefingEdition {
    const at = this.now();
    return this.storage().recordManual({
      date: dayAt(at),
      routeKey: routeKey(route),
      status,
      text: content.displayText,
      summaryText: content.contextSummary,
      ...(externalMessageId ? { externalMessageId } : {}),
      now: at,
    });
  }

  info() {
    const at = this.now();
    const today = dayAt(at);
    const due = this.dueAt(today);
    const tomorrow = this.dueAt(dayAt(at + DAY));
    let latest: BriefingEdition | undefined;
    try {
      latest = this.store?.latestScheduled();
    } catch (error) {
      this.fail(error);
    }
    const doneToday = latest?.date === today && ['sent', 'uncertain', 'rejected', 'expired'].includes(latest.status);
    const nextDueAt = !this.enabled()
      ? null
      : new Date(at < due ? due : (!doneToday && at < due + CATCHUP_MS ? at : tomorrow)).toISOString();
    return {
      enabled: this.config.briefing?.enabled === true,
      started: this.started,
      running: Boolean(this.pending),
      failed: this.fatal,
      time: this.time,
      ...(latest ? { latestDate: latest.date, latestStatus: latest.status } : {}),
      nextDueAt,
    };
  }

  async wait(): Promise<void> {
    while (this.pending) await this.pending;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.started = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.wait();
    this.store?.close();
    this.store = undefined;
  }
}
