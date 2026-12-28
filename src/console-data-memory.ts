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
import { countProfileStates } from './profile-history.js';
import { inReadSnapshot, isRegularNonSymlinkFile, safeCount, safeJsonParse, tableColumns, tableExists, withReadOnlyDatabase as withReadOnlyDb } from './sqlite-utils.js';

const MAX_TOPIC_LIMIT = 100;
const MAX_RESEARCH_LIMIT = 100;
const MAX_REPORT_BYTES = 64 * 1024;

export const RESEARCH_ID_RE = /^R[0-9a-f]{32}$/;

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
  stateCount: number;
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
    stateCount: number;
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
  archived: boolean;
  room: {
    channel: string;
    roomType: string;
    roomId: string;
  } | null;
}

export interface TopicsResult {
  scope: 'active' | 'archived' | 'all';
  total: number;
  activeCount: number;
  archivedCount: number;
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

function isNonSymlinkDirectory(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  try {
    const stat = lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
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
  if (!isRegularNonSymlinkFile(filePath)) return undefined;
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

export function getProfiles(dataDir: string): ProfilesResult {
  const paPath = join(resolve(dataDir), 'pa.sqlite');
  const empty: ProfilesResult = {
    selfProfile: {
      content: '',
      version: 0,
      stateCount: 0,
      updatedAt: null,
      pending: [],
    },
    personProfiles: [],
  };

  return (
    withReadOnlyDb(paPath, db => inReadSnapshot(db, () => {
      const selfProfile: ProfilesResult['selfProfile'] = {
        content: '',
        version: 0,
        stateCount: 0,
        updatedAt: null,
        pending: [],
      };

      if (tableExists(db, 'self_profile_revisions')) {
        const cols = tableColumns(db, 'self_profile_revisions');
        if (cols.has('revision') && cols.has('content')) {
          const revisions = db.prepare(
            `SELECT revision, content${cols.has('created_at') ? ', created_at' : ''}
                    ${cols.has('source_message_ids_json') ? ', source_message_ids_json' : ''}
             FROM self_profile_revisions ORDER BY revision`,
          );
          const sources = tableExists(db, 'self_profile_updates') && tableExists(db, 'self_profile_update_sources')
            ? db.prepare(`SELECT s.message_id FROM self_profile_update_sources s
                JOIN self_profile_updates u ON u.id=s.update_id
                WHERE u.revision=? GROUP BY s.message_id ORDER BY MIN(s.id)`)
            : undefined;
          let previous: string | undefined;
          for (const row of revisions.iterate()) {
            selfProfile.version = Number(row.revision);
            selfProfile.content = String(row.content ?? '');
            selfProfile.updatedAt = row.created_at != null ? String(row.created_at) : null;
            const links = sources?.all(selfProfile.version).map(source => source.message_id);
            const evidence: unknown = links?.length ? links : JSON.parse(String(row.source_message_ids_json ?? '[]'));
            const state = JSON.stringify([selfProfile.content, evidence]);
            if (state !== previous) selfProfile.stateCount++;
            previous = state;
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
        const revCols = hasRevisions ? tableColumns(db, 'person_profile_revisions') : new Set<string>();
        const hasRevSources = tableExists(db, 'person_profile_revision_sources');
        const rsCols = hasRevSources ? tableColumns(db, 'person_profile_revision_sources') : new Set<string>();
        const hasPending = tableExists(db, 'person_profile_pending');
        const pendingCols = hasPending ? tableColumns(db, 'person_profile_pending') : new Set<string>();
        const hasBindings = tableExists(db, 'person_bindings');
        const pbCols = hasBindings ? tableColumns(db, 'person_bindings') : new Set<string>();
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
          let stateCount = 0;

          if (hasRevisions && revCols.has('person_id') && revCols.has('revision') && revCols.has('facts_json')) {
              stateCount = countProfileStates(db, personId, hasRevSources);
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

          const factSources = new Set<string>(facts.flatMap(f => f.messageIds));
          let sourceCount = factSources.size;
          if (hasRevSources && rsCols.has('person_id') && rsCols.has('revision') && rsCols.has('message_id')) {
              const rsRow = db
                .prepare(
                  'SELECT COUNT(DISTINCT message_id) AS count FROM person_profile_revision_sources WHERE person_id=? AND revision=?',
                )
                .get(personId, revision) as { count?: unknown } | undefined;
              sourceCount = Math.max(sourceCount, Number(rsRow?.count ?? 0));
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
          if (hasBindings && pbCols.has('person_id')) {
              const bRow = db
                .prepare('SELECT COUNT(*) AS count FROM person_bindings WHERE person_id=?')
                .get(personId) as { count?: unknown } | undefined;
              bindingsCount = Number(bRow?.count ?? 0);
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
            stateCount,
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
    })) ?? empty
  );
}

export function getTopics(
  dataDir: string,
  options: { scope?: TopicsResult['scope']; query?: string; limit?: number; offset?: number } = {},
): TopicsResult {
  const rawLimit = options.limit ?? 50;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(MAX_TOPIC_LIMIT, Math.max(1, Math.trunc(rawLimit)))
    : 50;
  const rawOffset = options.offset ?? 0;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;
  const query = typeof options.query === 'string' ? options.query.trim() : '';

  const scope = options.scope ?? 'active';
  if (scope !== 'active' && scope !== 'archived' && scope !== 'all') throw new Error('Topic scope 无效。');
  const empty: TopicsResult = { scope, total: 0, activeCount: 0, archivedCount: 0, limit, offset, items: [] };
  const paPath = join(resolve(dataDir), 'pa.sqlite');

  return (
    withReadOnlyDb(paPath, db => {
      if (!tableExists(db, 'memory_topics')) return empty;
      const topicCols = tableColumns(db, 'memory_topics');
      if (!['id', 'conversation_id', 'summary'].every(c => topicCols.has(c))) return empty;
      const hasArchives = tableExists(db, 'memory_topic_archives');
      const archivedExpr = hasArchives
        ? 'EXISTS(SELECT 1 FROM memory_topic_archives ar WHERE ar.topic_id=t.id)'
        : '0';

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

      const countRow = db
        .prepare(`SELECT COUNT(*) AS total,
                         SUM(${archivedExpr}) AS archived_count
                  FROM memory_topics t ${joinSql} ${whereSql}`)
        .get(...bindings);
      const archivedCount = Number(countRow?.archived_count ?? 0);
      const activeCount = Number(countRow?.total ?? 0) - archivedCount;
      const total = scope === 'active' ? activeCount : scope === 'archived' ? archivedCount : activeCount + archivedCount;
      const scopeWhere = scope === 'all'
        ? ''
        : `${whereSql ? ' AND' : ' WHERE'} ${scope === 'archived' ? '' : 'NOT '}${archivedExpr}`;

      const rows = db
        .prepare(
          `SELECT t.id, t.conversation_id, t.summary
            ${topicCols.has('version') ? ', t.version' : ''}
            ${topicCols.has('created_at') ? ', t.created_at' : ''}
            ${topicCols.has('updated_at') ? ', t.updated_at' : ''}
            ${roomSelect}, ${archivedExpr} AS archived
           FROM memory_topics t ${joinSql} ${whereSql}${scopeWhere}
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
          archived: Number(row.archived) === 1,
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

      return { scope, total, activeCount, archivedCount, limit, offset, items };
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
