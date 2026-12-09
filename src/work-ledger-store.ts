import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { MemoryError } from './memory-types.js';
import type { ChannelRoute } from './channel-types.js';
import type {
  NotificationOutcome, ReminderHistoryItem, ReminderInput, ReminderLease,
  ReminderListOptions, ReminderRecurrence, ReminderUpdatePatch, WorkItem, WorkNotification,
} from './work-ledger-types.js';

type Tx = <T>(operation: () => T) => T;
const MAX_GOAL = 2000;
const LEASE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
export const REMINDER_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const VALID_RECURRENCES = new Set<ReminderRecurrence>(['once', 'daily', 'weekdays', 'weekly', 'monthly']);
const MAINTENANCE_BATCH = 100;
const iso = (ms: number) => new Date(ms).toISOString();
const routeKey = (route: ChannelRoute) => JSON.stringify([route.channel,route.accountId,route.roomType,route.roomId]);

export function nextRecurrenceMs(scheduledMs: number, nowMs: number, recurrence: ReminderRecurrence): number {
  if (!Number.isSafeInteger(scheduledMs) || !Number.isSafeInteger(nowMs) || scheduledMs < 0) {
    throw new MemoryError('周期提醒时间参数无效。');
  }
  const threshold = Math.max(scheduledMs, nowMs);
  if (recurrence === 'daily') {
    const k = Math.max(1, Math.floor((threshold - scheduledMs) / DAY_MS) + 1);
    return scheduledMs + k * DAY_MS;
  }
  if (recurrence === 'weekly') {
    const step = 7 * DAY_MS;
    const k = Math.max(1, Math.floor((threshold - scheduledMs) / step) + 1);
    return scheduledMs + k * step;
  }
  if (recurrence === 'weekdays') {
    const k = Math.max(1, Math.floor((threshold - scheduledMs) / DAY_MS) + 1);
    let candidate = scheduledMs + k * DAY_MS;
    while (true) {
      const dow = new Date(candidate + SHANGHAI_OFFSET_MS).getUTCDay();
      if (dow >= 1 && dow <= 5) return candidate;
      candidate += DAY_MS;
    }
  }
  if (recurrence === 'monthly') {
    const base = new Date(scheduledMs + SHANGHAI_OFFSET_MS);
    const baseYear = base.getUTCFullYear();
    const baseMonth = base.getUTCMonth();
    const baseDay = base.getUTCDate();
    const hour = base.getUTCHours();
    const minute = base.getUTCMinutes();
    const second = base.getUTCSeconds();
    const msPart = base.getUTCMilliseconds();
    const thresholdDate = new Date(threshold + SHANGHAI_OFFSET_MS);
    let monthsOffset = Math.max(1, (thresholdDate.getUTCFullYear() - baseYear) * 12 + (thresholdDate.getUTCMonth() - baseMonth) - 1);
    while (true) {
      const totalMonths = baseMonth + monthsOffset;
      const targetYear = baseYear + Math.floor(totalMonths / 12);
      const targetMonth = totalMonths % 12;
      const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
      const candidate = Date.UTC(targetYear, targetMonth, Math.min(baseDay, lastDay), hour, minute, second, msPart) - SHANGHAI_OFFSET_MS;
      if (candidate > threshold) return candidate;
      monthsOffset++;
    }
  }
  throw new MemoryError('单次提醒没有下一个周期。');
}

export function migrateWorkLedger(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE work_items (
      id TEXT PRIMARY KEY, owner_person_id TEXT NOT NULL REFERENCES persons(id), kind TEXT NOT NULL CHECK(kind='reminder'),
      idempotency_key TEXT NOT NULL, goal TEXT NOT NULL, origin_message_id TEXT NOT NULL REFERENCES messages(id),
      source_conversation_id TEXT NOT NULL REFERENCES conversations(id), source_route_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('scheduled','running','waiting_user','cancel_requested','cancelled','completed')),
      version INTEGER NOT NULL CHECK(version >= 1), remind_at INTEGER NOT NULL, timezone TEXT NOT NULL CHECK(timezone='Asia/Shanghai'),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(origin_message_id,idempotency_key)
    );
    CREATE INDEX work_reminders_due ON work_items(remind_at,id) WHERE kind='reminder' AND status='scheduled';
    CREATE INDEX work_by_owner ON work_items(owner_person_id,updated_at DESC,id);
    CREATE TABLE work_authorizations (
      work_id TEXT PRIMARY KEY REFERENCES work_items(id), owner_person_id TEXT NOT NULL REFERENCES persons(id),
      source_route_json TEXT NOT NULL, source_actor_id TEXT NOT NULL REFERENCES actors(id), created_at INTEGER NOT NULL, revoked_at INTEGER
    );
    CREATE TABLE work_attempts (
      work_id TEXT NOT NULL REFERENCES work_items(id), attempt INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('running','completed','cancelled','interrupted')),
      lease_token TEXT NOT NULL, lease_until INTEGER NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
      PRIMARY KEY(work_id,attempt), UNIQUE(work_id,lease_token)
    );
    CREATE UNIQUE INDEX work_one_active_attempt ON work_attempts(work_id) WHERE status='running';
    CREATE TABLE work_events (
      work_id TEXT NOT NULL REFERENCES work_items(id), seq INTEGER NOT NULL, event_type TEXT NOT NULL, occurred_at INTEGER NOT NULL,
      reason TEXT, source_message_id TEXT REFERENCES messages(id), PRIMARY KEY(work_id,seq)
    );
    CREATE TABLE work_notifications (
      id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES work_items(id), event_seq INTEGER NOT NULL,
      route_json TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','sending','sent','rejected','uncertain')),
      lease_until INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(work_id,event_seq,route_json),
      FOREIGN KEY(work_id,event_seq) REFERENCES work_events(work_id,seq)
    );
    CREATE INDEX work_notifications_queued ON work_notifications(status,created_at,id) WHERE status='queued';
  `);
  db.prepare(`INSERT INTO maintenance_contracts(domain,version) VALUES('work-ledger',1)`).run();
}

export function migrateReminderDelivery(db: DatabaseSync): void {
  const contract = db.prepare(`SELECT version FROM maintenance_contracts WHERE domain='work-ledger'`).get();
  if (contract?.version !== 1) throw new MemoryError('提醒投递迁移需要 work-ledger 契约版本 1。');
  db.exec(`
    CREATE TABLE work_delivery_receipts (
      work_id TEXT PRIMARY KEY, origin_message_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      owner_person_id TEXT NOT NULL, input_hash TEXT NOT NULL, notification_id TEXT NOT NULL UNIQUE,
      result TEXT NOT NULL CHECK(result='sent'), external_message_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      UNIQUE(origin_message_id,idempotency_key)
    );
    CREATE INDEX work_delivery_receipts_expiry ON work_delivery_receipts(expires_at,work_id);
    CREATE INDEX work_notifications_sending_expiry ON work_notifications(lease_until,id) WHERE status='sending';
    CREATE INDEX work_attempts_running_expiry ON work_attempts(lease_until,work_id,attempt) WHERE status='running';
    UPDATE maintenance_contracts SET version=2 WHERE domain='work-ledger' AND version=1;
  `);
}

export class WorkLedgerStore {
  constructor(private readonly db: DatabaseSync, private readonly transaction: Tx) {
    this.ensureExtensionTables();
  }

  private ensureExtensionTables(): void {
    const baseReady = this.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('work_items','work_notifications')").get();
    if (Number(baseReady?.n ?? 0) < 2) return;
    const existingTables = this.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('work_reminder_rules','work_reminder_history','work_notification_retries')").get();
    const existingIndexes = this.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name IN ('work_reminder_history_owner','work_reminder_history_expiry')").get();
    if (Number(existingTables?.n ?? 0) === 3 && Number(existingIndexes?.n ?? 0) === 2) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS work_reminder_rules (
        work_id TEXT PRIMARY KEY REFERENCES work_items(id) ON DELETE CASCADE,
        recurrence TEXT NOT NULL CHECK(recurrence IN ('once','daily','weekdays','weekly','monthly'))
      );
      CREATE TABLE IF NOT EXISTS work_reminder_history (
        notification_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        owner_person_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        remind_at INTEGER NOT NULL,
        source_route_json TEXT NOT NULL,
        recurrence TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS work_reminder_history_owner ON work_reminder_history(owner_person_id, sent_at DESC);
      CREATE INDEX IF NOT EXISTS work_reminder_history_expiry ON work_reminder_history(expires_at);
      CREATE TABLE IF NOT EXISTS work_notification_retries (
        notification_id TEXT PRIMARY KEY REFERENCES work_notifications(id) ON DELETE CASCADE,
        retry_count INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL
      );
    `);
  }

  createReminder(conversationId: string, sourceMessageId: string, input: ReminderInput): WorkItem {
    return this.transaction(() => {
      this.validateInput(input);
      const source = this.source(conversationId, sourceMessageId);
      if (!this.isStrictIsoDate(input.remindAt)) throw new MemoryError('提醒时间必须是有效且包含明确时区的 ISO 时间。');
      const remindAt = Date.parse(input.remindAt);
      if (!Number.isSafeInteger(remindAt) || !Number.isFinite(new Date(remindAt).getTime()) || remindAt < 0) throw new MemoryError('提醒时间无效。');
      const key = input.key.trim();
      const recurrence: ReminderRecurrence = input.recurrence ?? 'once';
      const receipt = this.db.prepare(`SELECT owner_person_id,input_hash FROM work_delivery_receipts WHERE origin_message_id=? AND idempotency_key=?`).get(sourceMessageId,key);
      if (receipt) {
        if (receipt.owner_person_id !== source.personId || receipt.input_hash !== this.inputHash(source.personId,input.goal.trim(),remindAt,input.timezone,JSON.stringify(source.route),recurrence))
          throw new MemoryError('相同幂等键已用于不同提醒内容。');
        throw new MemoryError('该提醒已提醒，不能重复安排。');
      }
      const existing = this.db.prepare(`SELECT * FROM work_items WHERE origin_message_id=? AND idempotency_key=?`)
        .get(sourceMessageId, key);
      if (existing) {
        const existingRecurrence = this.getRecurrence(String(existing.id));
        if (existing.owner_person_id !== source.personId || existing.goal !== input.goal.trim() || Number(existing.remind_at) !== remindAt || existing.timezone !== input.timezone || existing.source_route_json !== JSON.stringify(source.route) || existingRecurrence !== recurrence)
          throw new MemoryError('相同幂等键已用于不同提醒内容。');
        return this.mapWork(existing);
      }
      if (remindAt <= Date.now()) throw new MemoryError('提醒时间必须晚于当前时间。');
      const id = randomUUID(), now = Date.now(), goal = input.goal.trim(), routeJson = JSON.stringify(source.route);
      this.db.prepare(`INSERT INTO work_items VALUES(?,?, 'reminder', ?,?,?,?,?,'scheduled',1,?,?,?,?)`)
        .run(id, source.personId, key, goal, sourceMessageId, conversationId, routeJson, remindAt, input.timezone, now, now);
      this.db.prepare('INSERT INTO work_reminder_rules(work_id, recurrence) VALUES(?, ?)').run(id, recurrence);
      this.db.prepare('INSERT INTO work_authorizations VALUES(?,?,?,?,?,NULL)')
        .run(id, source.personId, routeJson, source.actorId, now);
      this.event(id, 'created', now, null, sourceMessageId);
      return this.getWork(id);
    });
  }

  listReminders(conversationId: string, sourceMessageId: string, page: ReminderListOptions = {}): WorkItem[] {
    const source = this.source(conversationId, sourceMessageId);
    const offset=page.offset??0,limit=page.limit??100,scope=page.scope??'current';
    if(!Number.isSafeInteger(offset)||offset<0||offset>1_000_000||!Number.isSafeInteger(limit)||limit<1||limit>101)
      throw new MemoryError('提醒列表范围无效。');
    if (scope !== 'current' && scope !== 'all') throw new MemoryError('提醒查询范围无效。');
    const route=source.route;
    const rows=route.roomType==='private'
      ? (scope==='all'
        ? this.db.prepare(`SELECT * FROM work_items WHERE owner_person_id=? AND kind='reminder' ORDER BY created_at DESC,id LIMIT ? OFFSET ?`).all(source.personId,limit,offset)
        : this.db.prepare(`SELECT * FROM work_items WHERE owner_person_id=? AND kind='reminder' AND json_extract(source_route_json,'$.roomType')='private' ORDER BY created_at DESC,id LIMIT ? OFFSET ?`).all(source.personId,limit,offset))
      : this.db.prepare(`SELECT * FROM work_items WHERE owner_person_id=? AND kind='reminder'
          AND json_extract(source_route_json,'$.channel')=? AND json_extract(source_route_json,'$.accountId')=?
          AND json_extract(source_route_json,'$.roomType')=? AND json_extract(source_route_json,'$.roomId')=?
          ORDER BY created_at DESC,id LIMIT ? OFFSET ?`).all(source.personId,route.channel,route.accountId,route.roomType,route.roomId,limit,offset);
    return rows.map(row => this.mapWork(row));
  }

  listRecentSent(conversationId: string, sourceMessageId: string, options: { scope?: 'current' | 'all'; now?: string | number; limit?: number } = {}): ReminderHistoryItem[] {
    const source = this.source(conversationId, sourceMessageId);
    const scope = options.scope ?? 'current';
    if (scope !== 'current' && scope !== 'all') throw new MemoryError('提醒查询范围无效。');
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new MemoryError('已发送提醒记录读取数量无效。');
    const at = this.toMs(options.now ?? Date.now());
    const route = source.route;
    const rows = route.roomType === 'private'
      ? (scope === 'all'
        ? this.db.prepare(`SELECT * FROM work_reminder_history WHERE owner_person_id=? AND expires_at>? ORDER BY sent_at DESC,notification_id LIMIT ?`).all(source.personId, at, limit)
        : this.db.prepare(`SELECT * FROM work_reminder_history WHERE owner_person_id=? AND expires_at>? AND json_extract(source_route_json,'$.roomType')='private' ORDER BY sent_at DESC,notification_id LIMIT ?`).all(source.personId, at, limit))
      : this.db.prepare(`SELECT * FROM work_reminder_history WHERE owner_person_id=? AND expires_at>?
          AND json_extract(source_route_json,'$.channel')=? AND json_extract(source_route_json,'$.accountId')=?
          AND json_extract(source_route_json,'$.roomType')=? AND json_extract(source_route_json,'$.roomId')=?
          ORDER BY sent_at DESC,notification_id LIMIT ?`).all(source.personId, at, route.channel, route.accountId, route.roomType, route.roomId, limit);
    return rows.map(r => ({
      notificationId: String(r.notification_id),
      workId: String(r.work_id),
      goal: String(r.goal),
      remindAt: iso(Number(r.remind_at)),
      sentAt: iso(Number(r.sent_at)),
      recurrence: (VALID_RECURRENCES.has(r.recurrence as ReminderRecurrence) ? r.recurrence : 'once') as ReminderRecurrence,
      roomType: (JSON.parse(String(r.source_route_json)) as ChannelRoute).roomType,
    }));
  }

  getReminder(conversationId: string, sourceMessageId: string, workId: string): WorkItem {
    const source = this.source(conversationId, sourceMessageId);
    const row = this.db.prepare(`SELECT * FROM work_items WHERE id=? AND owner_person_id=? AND kind='reminder'`).get(workId, source.personId);
    if (!row || !this.visibleInSource(source.route, JSON.parse(String(row.source_route_json)) as ChannelRoute)) throw new MemoryError('提醒不存在。');
    return this.mapWork(row);
  }

  updateReminder(conversationId: string, sourceMessageId: string, workId: string, expectedVersion: number, patch: ReminderUpdatePatch): WorkItem {
    return this.transaction(() => {
      const source = this.source(conversationId, sourceMessageId);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new MemoryError('提醒更新参数无效。');
      const allowed = new Set(['remindAt', 'goal', 'recurrence']);
      if (Object.keys(patch).some(k => !allowed.has(k))) throw new MemoryError('提醒更新参数包含未允许字段。');
      if (patch.remindAt === undefined && patch.goal === undefined && patch.recurrence === undefined) {
        throw new MemoryError('请至少提供一项需要更新的提醒内容。');
      }
      let nextRemindAt: number | undefined;
      if (patch.remindAt !== undefined) {
        if (typeof patch.remindAt !== 'string' || patch.remindAt.length > 64 || !this.isStrictIsoDate(patch.remindAt)) {
          throw new MemoryError('提醒时间必须是有效且包含明确时区的 ISO 时间。');
        }
        nextRemindAt = Date.parse(patch.remindAt);
        if (!Number.isSafeInteger(nextRemindAt) || !Number.isFinite(new Date(nextRemindAt).getTime()) || nextRemindAt < 0) {
          throw new MemoryError('提醒时间无效。');
        }
        if (nextRemindAt <= Date.now()) throw new MemoryError('提醒时间必须晚于当前时间。');
      }
      let nextGoal: string | undefined;
      if (patch.goal !== undefined) {
        if (typeof patch.goal !== 'string' || !patch.goal.trim() || patch.goal.trim().length > MAX_GOAL) {
          throw new MemoryError('提醒事项无效或超出长度限制。');
        }
        nextGoal = patch.goal.trim();
      }
      if (patch.recurrence !== undefined && !VALID_RECURRENCES.has(patch.recurrence)) {
        throw new MemoryError('提醒周期无效。');
      }
      const row = this.db.prepare(`SELECT * FROM work_items WHERE id=? AND owner_person_id=? AND kind='reminder'`).get(workId, source.personId);
      if (!row || !this.visibleInSource(source.route, JSON.parse(String(row.source_route_json)) as ChannelRoute)) throw new MemoryError('提醒不存在。');
      if (!Number.isSafeInteger(expectedVersion) || Number(row.version) !== expectedVersion) throw new MemoryError('提醒版本已变化，请重新查询后重试。');
      if (row.status !== 'scheduled') throw new MemoryError('只能修改尚未触发的待提醒任务。');
      const now = Date.now();
      const updatedGoal = nextGoal ?? String(row.goal);
      const updatedRemindAt = nextRemindAt ?? Number(row.remind_at);
      const changed = this.db.prepare(`UPDATE work_items SET goal=?,remind_at=?,version=version+1,updated_at=? WHERE id=? AND version=? AND status='scheduled'`)
        .run(updatedGoal, updatedRemindAt, now, workId, expectedVersion).changes;
      if (changed !== 1) throw new MemoryError('提醒状态或版本已变化，请重新查询后重试。');
      if (patch.recurrence !== undefined) {
        this.db.prepare('INSERT INTO work_reminder_rules(work_id, recurrence) VALUES(?, ?) ON CONFLICT(work_id) DO UPDATE SET recurrence=excluded.recurrence')
          .run(workId, patch.recurrence);
      }
      this.event(workId, 'updated', now, null, sourceMessageId);
      return this.getWork(workId);
    });
  }

  cancelReminder(conversationId: string, sourceMessageId: string, workId: string, expectedVersion: number): WorkItem {
    return this.transaction(() => {
      const source = this.source(conversationId, sourceMessageId);
      const row = this.db.prepare(`SELECT * FROM work_items WHERE id=? AND owner_person_id=? AND kind='reminder'`).get(workId, source.personId);
      if (!row || !this.visibleInSource(source.route, JSON.parse(String(row.source_route_json)) as ChannelRoute)) throw new MemoryError('提醒不存在。');
      if (!Number.isSafeInteger(expectedVersion) || Number(row.version) !== expectedVersion) throw new MemoryError('提醒版本已变化，请重新查询后重试。');
      if (row.status === 'cancelled') return this.mapWork(row);
      if (row.status === 'completed') {
        const now=Date.now();
        const notification=this.db.prepare('SELECT id,status FROM work_notifications WHERE work_id=? ORDER BY event_seq DESC LIMIT 1').get(workId);
        if (notification && notification.status !== 'queued') {
          this.event(workId,'cancel_after_notification_dispatch',now,'通知已开始发送或已结束，保留实际投递状态',sourceMessageId);
          return this.getWork(workId);
        }
        this.db.prepare(`UPDATE work_items SET status='cancelled',version=version+1,updated_at=? WHERE id=? AND version=?`).run(now,workId,expectedVersion);
        if (notification) {
          this.db.prepare('DELETE FROM work_notification_retries WHERE notification_id=?').run(String(notification.id));
          this.db.prepare(`UPDATE work_notifications SET status='rejected',updated_at=? WHERE id=? AND status='queued'`).run(now,String(notification.id));
        }
        this.event(workId,'cancelled',now,'本人取消尚未发送的提醒通知',sourceMessageId);
        return this.getWork(workId);
      }
      const status = row.status === 'running' ? 'cancel_requested' : 'cancelled';
      const now = Date.now();
      this.db.prepare('UPDATE work_items SET status=?,version=version+1,updated_at=? WHERE id=? AND version=?').run(status, now, workId, expectedVersion);
      this.event(workId, status, now, '本人取消提醒', sourceMessageId);
      if (status === 'cancelled') this.db.prepare(`UPDATE work_attempts SET status='cancelled',finished_at=? WHERE work_id=? AND status='running'`).run(now, workId);
      return this.getWork(workId);
    });
  }

  claimDue(now: string | number, allowedRoutes: readonly ChannelRoute[]): ReminderLease | null {
    const at = this.toMs(now);
    if (!this.db.prepare(`SELECT 1 FROM work_items WHERE kind='reminder' AND status='scheduled' AND remind_at<=? LIMIT 1`).get(at)) return null;
    return this.transaction(() => {
      const rows = this.db.prepare(`SELECT w.* FROM work_items w WHERE w.kind='reminder' AND w.status='scheduled' AND w.remind_at<=? ORDER BY w.remind_at,w.id LIMIT 20`).all(at);
      for (const row of rows) {
        const routeJson = String(row.source_route_json);
        const auth = this.db.prepare('SELECT * FROM work_authorizations WHERE work_id=?').get(String(row.id));
        let source: ReturnType<WorkLedgerStore['source']> | null = null;
        try { source = this.source(String(row.source_conversation_id), String(row.origin_message_id)); }
        catch (error) { if (!(error instanceof MemoryError)) throw error; }
        if (!source || !auth || auth.revoked_at != null || row.owner_person_id !== source.personId || auth.owner_person_id !== source.personId || auth.source_actor_id !== source.actorId
          || auth.source_route_json !== routeJson || routeKey(source.route) !== routeKey(JSON.parse(routeJson) as ChannelRoute) || !allowedRoutes.some(route => routeKey(route) === routeKey(source.route))) {
          const time = Date.now();
          this.db.prepare(`UPDATE work_items SET status='waiting_user',version=version+1,updated_at=? WHERE id=? AND status='scheduled'`).run(time,String(row.id));
          this.event(String(row.id),'authorization_changed',time,'提醒来源身份或路由授权已变化',String(row.origin_message_id));
          continue;
        }
        const workId = String(row.id), attempt = Number(this.db.prepare('SELECT COALESCE(MAX(attempt),0)+1 AS n FROM work_attempts WHERE work_id=?').get(workId)?.n);
        const token = randomUUID(), leaseUntil = at + LEASE_MS;
        this.db.prepare(`INSERT INTO work_attempts VALUES(?,?,'running',?,?,?,NULL)`).run(workId,attempt,token,leaseUntil,at);
        this.db.prepare(`UPDATE work_items SET status='running',updated_at=? WHERE id=? AND status='scheduled' AND version=?`).run(at,workId,Number(row.version));
        this.event(workId,'claimed',at,null,null);
        return {workId,version:Number(row.version),attempt,token,goal:String(row.goal),route:JSON.parse(routeJson) as ChannelRoute,ownerPersonId:String(row.owner_person_id)};
      }
      return null;
    });
  }

  completeReminder(lease: ReminderLease, now: string | number, allowedRoutes: readonly ChannelRoute[]): WorkNotification {
    return this.transaction(() => {
      const at = this.toMs(now), row = this.assertLease(lease, at, allowedRoutes);
      this.db.prepare(`UPDATE work_items SET status='completed',updated_at=? WHERE id=? AND version=? AND status='running'`).run(at,lease.workId,lease.version);
      this.db.prepare(`UPDATE work_attempts SET status='completed',finished_at=? WHERE work_id=? AND attempt=? AND lease_token=?`).run(at,lease.workId,lease.attempt,lease.token);
      const event = this.event(lease.workId,'completed',at,null,null), id = randomUUID();
      const text = `提醒：${String(row.goal)}`;
      const route=JSON.parse(String(row.source_route_json)) as ChannelRoute;
      this.db.prepare(`INSERT INTO work_notifications VALUES(?,?,?,?,?,'queued',NULL,?,?)`).run(id,lease.workId,event,JSON.stringify(route),text,at,at);
      return this.getNotification(id);
    });
  }

  beginNotification(id: string, now: string | number, allowedRoutes: readonly ChannelRoute[]): WorkNotification {
    return this.transaction(() => {
      const at=this.toMs(now), row=this.db.prepare('SELECT * FROM work_notifications WHERE id=?').get(id);
      if (!row) throw new MemoryError('通知不存在。');
      if (row.status !== 'queued') throw new MemoryError('通知不处于可发送状态。');
      const work=this.db.prepare('SELECT * FROM work_items WHERE id=?').get(String(row.work_id));
      if(!work||work.status!=='completed') throw new MemoryError('提醒已取消或状态不可通知。');
      const auth=this.db.prepare('SELECT * FROM work_authorizations WHERE work_id=?').get(String(row.work_id));
      const routeJson=String(row.route_json);
      let source: ReturnType<WorkLedgerStore['source']> | null = null;
      try { source=this.source(String(work.source_conversation_id),String(work.origin_message_id)); }
      catch(error) { if(!(error instanceof MemoryError)) throw error; }
      if(!source||!auth||auth.revoked_at!=null||work.owner_person_id!==source.personId||auth.owner_person_id!==source.personId||auth.source_actor_id!==source.actorId
        ||auth.source_route_json!==routeJson||work.source_route_json!==routeJson||routeKey(source.route)!==routeKey(JSON.parse(routeJson) as ChannelRoute)
        ||!allowedRoutes.some(route=>routeKey(route)===routeKey(JSON.parse(routeJson) as ChannelRoute))) {
        this.db.prepare(`UPDATE work_notifications SET status='rejected',updated_at=? WHERE id=? AND status='queued'`).run(at,id);
        this.event(String(row.work_id),'authorization_changed',at,'通知发送前身份或路由授权已变化',String(work.origin_message_id));
        return this.getNotification(id);
      }
      this.db.prepare(`UPDATE work_notifications SET status='sending',lease_until=?,updated_at=? WHERE id=? AND status='queued'`).run(at+LEASE_MS,at,id);
      return this.getNotification(id);
    });
  }

  listPendingNotifications(limit = 20, now: string | number = Date.now()): WorkNotification[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new MemoryError('待发送通知读取数量无效。');
    const at = this.toMs(now);
    return this.db.prepare(`SELECT n.id FROM work_notifications n
      LEFT JOIN work_notification_retries r ON r.notification_id=n.id
      WHERE n.status='queued' AND (r.next_retry_at IS NULL OR r.next_retry_at<=?)
      ORDER BY n.created_at,n.id LIMIT ?`).all(at, limit)
      .map(row => this.getNotification(String(row.id)));
  }

  ackNotification(id: string, outcome: NotificationOutcome, now: string | number, externalMessageId?: string): WorkNotification {
    return this.transaction(() => {
      if (!['sent','rejected','uncertain'].includes(outcome)) throw new MemoryError('通知回执状态无效。');
      if (outcome==='sent' && (typeof externalMessageId!=='string'||!externalMessageId.trim()||externalMessageId.length>512)) throw new MemoryError('成功送达必须提供真实外部消息编号。');
      const at=this.toMs(now), row=this.db.prepare('SELECT status,work_id FROM work_notifications WHERE id=?').get(id);
      if (!row) throw new MemoryError('通知不存在。');
      if (row.status !== 'sending') throw new MemoryError('通知尚未预约发送。');
      if (outcome==='sent') {
        const notification={...this.getNotification(id),status:'sent' as const};
        const work=this.db.prepare('SELECT * FROM work_items WHERE id=?').get(String(row.work_id));
        if (!work) throw new MemoryError('提醒不存在。');
        const recurrence = this.getRecurrence(String(work.id));
        this.db.prepare(`INSERT INTO work_reminder_history(notification_id,work_id,owner_person_id,goal,remind_at,source_route_json,recurrence,sent_at,expires_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(
          id, String(work.id), String(work.owner_person_id), String(work.goal),
          Number(work.remind_at), String(work.source_route_json), recurrence, at, at + REMINDER_RECEIPT_RETENTION_MS);
        if (recurrence === 'once') {
          this.db.prepare(`INSERT INTO work_delivery_receipts VALUES(?,?,?,?,?,?,'sent',?,?,?)`).run(
            String(work.id),String(work.origin_message_id),String(work.idempotency_key),String(work.owner_person_id),
            this.inputHash(String(work.owner_person_id),String(work.goal),Number(work.remind_at),String(work.timezone),String(work.source_route_json),'once'),
            id,externalMessageId!,at,at+REMINDER_RECEIPT_RETENTION_MS);
          this.db.prepare('DELETE FROM work_notifications WHERE work_id=?').run(String(work.id));
          this.db.prepare('DELETE FROM work_attempts WHERE work_id=?').run(String(work.id));
          this.db.prepare('DELETE FROM work_events WHERE work_id=?').run(String(work.id));
          this.db.prepare('DELETE FROM work_authorizations WHERE work_id=?').run(String(work.id));
          this.db.prepare('DELETE FROM work_items WHERE id=?').run(String(work.id));
        } else {
          const nextDueMs = nextRecurrenceMs(Number(work.remind_at), at, recurrence);
          this.db.prepare(`UPDATE work_notifications SET status='sent',updated_at=? WHERE id=? AND status='sending'`).run(at, id);
          this.db.prepare('DELETE FROM work_notification_retries WHERE notification_id=?').run(id);
          this.db.prepare(`UPDATE work_items SET status='scheduled',remind_at=?,version=version+1,updated_at=? WHERE id=?`).run(nextDueMs, at, String(work.id));
          this.event(String(work.id), 'recurrence_scheduled', at, recurrence, null);
        }
        return notification;
      }
      if (outcome==='rejected') {
        const retry=this.db.prepare('SELECT retry_count FROM work_notification_retries WHERE notification_id=?').get(id);
        const retryCount=retry ? Number(retry.retry_count) : 0;
        if (retryCount < 2) {
          const nextRetryAt = at + (retryCount === 0 ? 60_000 : 300_000);
          this.db.prepare(`INSERT INTO work_notification_retries(notification_id,retry_count,next_retry_at) VALUES(?,?,?)
            ON CONFLICT(notification_id) DO UPDATE SET retry_count=excluded.retry_count,next_retry_at=excluded.next_retry_at`)
            .run(id, retryCount + 1, nextRetryAt);
          this.db.prepare(`UPDATE work_notifications SET status='queued',updated_at=? WHERE id=? AND status='sending'`).run(at, id);
          this.event(String(row.work_id), 'delivery_retry_scheduled', at, null, null);
          return this.getNotification(id);
        }
      }
      this.db.prepare('UPDATE work_notifications SET status=?,updated_at=? WHERE id=? AND status=\'sending\'').run(outcome,at,id);
      return this.getNotification(id);
    });
  }

  purgeExpiredReceipts(now: string | number): number {
    const at = this.toMs(now);
    const hasReceipts = Boolean(this.db.prepare('SELECT 1 FROM work_delivery_receipts WHERE expires_at<=? LIMIT 1').get(at));
    const hasHistory = Boolean(this.db.prepare('SELECT 1 FROM work_reminder_history WHERE expires_at<=? LIMIT 1').get(at));
    if (!hasReceipts && !hasHistory) return 0;
    return this.transaction(() => {
      let deleted = 0;
      if (hasReceipts) {
        deleted += Number(this.db.prepare(`DELETE FROM work_delivery_receipts WHERE work_id IN
          (SELECT work_id FROM work_delivery_receipts WHERE expires_at<=? ORDER BY expires_at,work_id LIMIT ?)`)
          .run(at,MAINTENANCE_BATCH).changes);
      }
      if (hasHistory) {
        deleted += Number(this.db.prepare(`DELETE FROM work_reminder_history WHERE notification_id IN
          (SELECT notification_id FROM work_reminder_history WHERE expires_at<=? ORDER BY expires_at,notification_id LIMIT ?)`)
          .run(at,MAINTENANCE_BATCH).changes);
      }
      return deleted;
    });
  }

  recoverAfterRestart(now: string | number): void {
    const at = this.toMs(now);
    if (!this.db.prepare(`SELECT 1 FROM work_notifications WHERE status='sending' AND lease_until<=? LIMIT 1`).get(at)
      && !this.db.prepare(`SELECT 1 FROM work_attempts a JOIN work_items w ON w.id=a.work_id
        WHERE a.status='running' AND a.lease_until<=? AND w.kind='reminder' AND w.status IN ('running','cancel_requested') LIMIT 1`).get(at)) {
      return;
    }
    this.transaction(() => {
      this.db.prepare(`UPDATE work_notifications SET status='uncertain',updated_at=? WHERE id IN
        (SELECT id FROM work_notifications WHERE status='sending' AND lease_until<=? ORDER BY lease_until,id LIMIT ?)`).run(at,at,MAINTENANCE_BATCH);
      const attempts=this.db.prepare(`SELECT a.*,w.status AS work_status FROM work_attempts a JOIN work_items w ON w.id=a.work_id
        WHERE a.status='running' AND a.lease_until<=? AND w.kind='reminder' AND w.status IN ('running','cancel_requested')
        ORDER BY a.lease_until,a.work_id,a.attempt LIMIT ?`).all(at,MAINTENANCE_BATCH);
      for(const a of attempts){
        const next=a.work_status==='cancel_requested'?'cancelled':'scheduled';
        this.db.prepare(`UPDATE work_attempts SET status='interrupted',finished_at=? WHERE work_id=? AND attempt=?`).run(at,String(a.work_id),Number(a.attempt));
        this.db.prepare('UPDATE work_items SET status=?,version=version+1,updated_at=? WHERE id=?').run(next,at,String(a.work_id));
        this.event(String(a.work_id),'interrupted',at,'重启时工作租约未完成',null);
      }
    });
  }

  nextWakeDelayMs(now: string | number, checkQueued = true): number {
    const at = this.toMs(now);
    if (checkQueued && this.db.prepare(`SELECT 1 FROM work_notifications n
      LEFT JOIN work_notification_retries r ON r.notification_id=n.id
      WHERE n.status='queued' AND (r.next_retry_at IS NULL OR r.next_retry_at<=?) LIMIT 1`).get(at)) return 50;
    let earliest: number | undefined;
    const consider = (candidate: unknown) => {
      if (candidate == null) return;
      const value = Number(candidate);
      if (Number.isFinite(value)) earliest = earliest === undefined ? value : Math.min(earliest, value);
    };
    if (checkQueued) {
      consider(this.db.prepare(`SELECT MIN(r.next_retry_at) AS at FROM work_notifications n
        JOIN work_notification_retries r ON r.notification_id=n.id
        WHERE n.status='queued' AND r.next_retry_at>?`).get(at)?.at);
    }
    consider(this.db.prepare(`SELECT MIN(remind_at) AS at FROM work_items WHERE kind='reminder' AND status='scheduled'`).get()?.at);
    consider(this.db.prepare(`SELECT MIN(lease_until) AS at FROM work_notifications WHERE status='sending'`).get()?.at);
    consider(this.db.prepare(`SELECT MIN(lease_until) AS at FROM work_attempts WHERE status='running'`).get()?.at);
    return earliest === undefined ? 30_000 : Math.max(50, Math.min(30_000, earliest - at));
  }

  private validateInput(input: ReminderInput): void {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new MemoryError('提醒参数无效。');
    const keys = Object.keys(input);
    const allowed = new Set(['key', 'goal', 'remindAt', 'timezone', 'recurrence']);
    if (keys.some(k => !allowed.has(k)) || !('key' in input && 'goal' in input && 'remindAt' in input && 'timezone' in input)) {
      throw new MemoryError('提醒参数无效。');
    }
    if (typeof input.key!=='string'||!input.key.trim()||input.key.length>128 || typeof input.goal!=='string'||!input.goal.trim()||input.goal.trim().length>MAX_GOAL
      || typeof input.remindAt!=='string'||input.remindAt.length>64||input.timezone!=='Asia/Shanghai') throw new MemoryError('提醒参数无效或超出长度限制。');
    if (input.recurrence !== undefined && !VALID_RECURRENCES.has(input.recurrence)) throw new MemoryError('提醒周期无效。');
  }
  private source(conversationId: string, messageId: string): {personId:string;actorId:string;route:ChannelRoute} {
    const row=this.db.prepare(`SELECT m.actor_id,a.kind,ap.person_id,r.channel,r.account,r.external_chat_id,r.room_type
      FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN rooms r ON r.id=c.room_id
      JOIN actors a ON a.id=m.actor_id AND a.room_id=c.room_id LEFT JOIN actor_person_bindings ap ON ap.actor_id=a.id
      WHERE m.id=? AND m.conversation_id=? AND m.role='user'`).get(messageId,conversationId);
    if(!row||row.kind!=='external-user'||!row.person_id) throw new MemoryError('操作来源必须是当前绑定人物的真实用户消息。');
    return {personId:String(row.person_id),actorId:String(row.actor_id),route:{channel:String(row.channel),accountId:String(row.account),roomId:String(row.external_chat_id),roomType:row.room_type as ChannelRoute['roomType']}};
  }
  private event(workId:string,type:string,at:number,reason:string|null,sourceMessageId:string|null):number {
    const seq=Number(this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM work_events WHERE work_id=?').get(workId)?.n);
    this.db.prepare('INSERT INTO work_events VALUES(?,?,?,?,?,?)').run(workId,seq,type,at,reason,sourceMessageId); return seq;
  }
  private assertLease(lease:ReminderLease,at:number,allowedRoutes:readonly ChannelRoute[]):Record<string,unknown>{
    const row=this.db.prepare('SELECT * FROM work_items WHERE id=?').get(lease.workId);
    const attempt=this.db.prepare('SELECT * FROM work_attempts WHERE work_id=? AND attempt=?').get(lease.workId,lease.attempt);
    if(!row||!attempt||Number(row.version)!==lease.version||row.status!=='running'||attempt.status!=='running'||attempt.lease_token!==lease.token||Number(attempt.lease_until)<at) throw new MemoryError('提醒租约已失效。');
    const source=this.source(String(row.source_conversation_id),String(row.origin_message_id));
    const auth=this.db.prepare('SELECT * FROM work_authorizations WHERE work_id=?').get(lease.workId);
    const routeJson=String(row.source_route_json);
    if(source.personId!==lease.ownerPersonId||source.personId!==row.owner_person_id||!auth||auth.revoked_at!=null||source.actorId!==auth.source_actor_id
      ||auth.owner_person_id!==source.personId||auth.source_route_json!==routeJson||routeKey(source.route)!==routeKey(JSON.parse(routeJson) as ChannelRoute)
      ||!allowedRoutes.some(route=>routeKey(route)===routeKey(source.route))) throw new MemoryError('提醒授权已变化。');
    return row;
  }
  private toMs(value:string|number):number { const ms=typeof value==='number'?value:Date.parse(value); if(!Number.isSafeInteger(ms)||!Number.isFinite(new Date(ms).getTime())||ms<0) throw new MemoryError('时间参数无效。'); return ms; }
  private isStrictIsoDate(value: string): boolean {
    const match=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
    if(!match) return false;
    const [,yearText,monthText,dayText,hourText,minuteText,secondText]=match;
    const year=Number(yearText),month=Number(monthText),day=Number(dayText),hour=Number(hourText),minute=Number(minuteText),second=Number(secondText);
    if(month<1||month>12||day<1||hour>23||minute>59||second>59) return false;
    const calendar=new Date(0); calendar.setUTCFullYear(year,month-1,day); calendar.setUTCHours(hour,minute,second,0);
    return calendar.getUTCFullYear()===year&&calendar.getUTCMonth()===month-1&&calendar.getUTCDate()===day
      &&Number.isFinite(Date.parse(value));
  }
  private visibleInSource(queryRoute:ChannelRoute,workRoute:ChannelRoute):boolean {
    return queryRoute.roomType==='private' || routeKey(queryRoute)===routeKey(workRoute);
  }
  private getRecurrence(workId: string): ReminderRecurrence {
    const row = this.db.prepare('SELECT recurrence FROM work_reminder_rules WHERE work_id=?').get(workId);
    return (row && VALID_RECURRENCES.has(row.recurrence as ReminderRecurrence) ? row.recurrence : 'once') as ReminderRecurrence;
  }
  private getWork(id:string):WorkItem { const row=this.db.prepare('SELECT * FROM work_items WHERE id=?').get(id); if(!row) throw new MemoryError('提醒不存在。'); return this.mapWork(row); }
  private inputHash(owner:string,goal:string,remindAt:number,timezone:string,routeJson:string,recurrence:ReminderRecurrence='once'):string {
    const parts = [owner,goal,remindAt,timezone,routeKey(JSON.parse(routeJson) as ChannelRoute)];
    if (recurrence !== 'once') parts.push(recurrence);
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  }
  private getNotification(id:string):WorkNotification {
    const r=this.db.prepare(`SELECT n.*,w.remind_at,a.external_user_id AS sender_id FROM work_notifications n
      JOIN work_items w ON w.id=n.work_id JOIN messages m ON m.id=w.origin_message_id JOIN actors a ON a.id=m.actor_id WHERE n.id=?`).get(id);
    if(!r) throw new MemoryError('通知不存在。');
    return {id:String(r.id),workId:String(r.work_id),eventSeq:Number(r.event_seq),route:JSON.parse(String(r.route_json)) as ChannelRoute,text:String(r.text),
      senderId:String(r.sender_id),remindAt:iso(Number(r.remind_at)),status:r.status as WorkNotification['status']};
  }
  private mapWork(r:Record<string,unknown>):WorkItem {
    const id = String(r.id);
    const status = r.status as WorkItem['status'];
    const notification = (status === 'completed' || status === 'cancelled')
      ? this.db.prepare('SELECT status FROM work_notifications WHERE work_id=? ORDER BY event_seq DESC LIMIT 1').get(id)
      : undefined;
    return {id,ownerPersonId:String(r.owner_person_id),kind:'reminder',goal:String(r.goal),originMessageId:String(r.origin_message_id),sourceConversationId:String(r.source_conversation_id),sourceRoute:JSON.parse(String(r.source_route_json)) as ChannelRoute,status,version:Number(r.version),remindAt:iso(Number(r.remind_at)),timezone:'Asia/Shanghai',recurrence:this.getRecurrence(id),createdAt:iso(Number(r.created_at)),updatedAt:iso(Number(r.updated_at)),
      ...(notification?{notificationStatus:notification.status as WorkNotification['status']}:{})};
  }
}
