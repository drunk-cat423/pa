import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PaConfig } from '../config.js';
import type { ChannelRoute, DeliveryResult, InboundMessage, OutboundMessage } from '../channel-types.js';
import type { TaskToolContext, TaskToolName } from '../codex-tools.js';
import { codexOwnerKey } from '../codex-service.js';
import type { HarnessPolicy } from '../harness-policy.js';
import { MemoryError } from '../memory-types.js';
import { TaskDeliveryStore } from './delivery-store.js';
import { TaskDeliveryWorker, type ChannelDeliveryPart } from './delivery.js';
import { createTaskExecutionHost, TASK_TEXT_CAPABILITY, TASK_TEXT_RESULT_FORMAT, type TaskTextGenerator } from './execution-host.js';
import { PROJECT_READ_CAPABILITY } from './codex-read-adapter.js';
import { decodeCodexReadMaterialRef, encodeCodexReadMaterialRef, isCodexReadRefSpec } from '../codex-read-project.js';
import { inImmediateTransaction, isTransientSqliteBusy } from './schema.js';
import { TaskCoordinatorError, TaskCoordinatorStore, type TaskReceipt } from './store.js';

type Binding = HarnessPolicy['ownerBindings'][number];
type LegacyStatus = (id?: string) => Promise<string>;
type QueueOutput = (operation: () => Promise<boolean>) => Promise<boolean>;

const databaseName = 'task-coordinator.sqlite';
const idleFallbackIntervalMs = 1000;
const maxTransientTickFailures = 5;
const taskCommand = /^\/task(?:\s+([\s\S]*))?$/u;
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sourceKeyPattern = /^qq-task:[a-f0-9]{64}$/;
const legacyPublishCommand = /^(?:可以[，,\s]*)?(?:把这版上线|把任务\s+[A-Za-z0-9_-]{1,100}\s*第\s*[1-9]\d{0,5}\s*版上线)[。！!]?$/u;
const explicitDispatch = /后台|异步|委派|派给|交给|开(?:个|一项|\s*个)?任务|建(?:个|一项|\s*个)?任务/u;
const continueGate = /续办|继续|再做|再写|再改|修改|润色|补充|追加|调整|改一下|改改|重写|优化|完善|更新|加(?:上|入|个|点|些|一段|几句|内容|结论|标题|说明)/u;
const reclaimGate = /重领|领取|发我|发给我|发一下|发过来|再发|补发|重发|重新发|没收到|未收到/u;
const cancelGate = /取消|停止|中止|作废|撤回|不用做|别做/u;
const asksCodex = /(?:让|请|用|交给|派给|委派|调用|叫|ask\s+|have\s+|use\s+)\s*Codex\b|^\s*Codex\b/iu;
const readIntent = /分析|检查|查看|看[看下]|看一[下眼]|阅读|读一读|审查|梳理|解释|说明|了解|inspect|review|analy[sz]e|explain/iu;
// Reject direct requests to act while allowing questions such as “解释如何部署”.
const actionRequest = /(?:^|[，。；,;]|顺便|并且?|然后)\s*(?:(?:请|帮我|直接|再|先|马上)\s*)*(?:修改|修复|重写|删除|提交|合并|推送|部署|上线|运行|执行|(?:把|将).{1,40}(?:改成|改为|改了|部署|上线)|(?:edit|fix|deploy|push|run|commit|merge)\b)/iu;
const state = {
  queued: '排队中', waiting_input: '等待补充材料', waiting_dependency: '等待前置任务',
  running: '正在处理', reconciling: '正在核对执行结果', closed: '已结案',
  succeeded: '已完成', partial: '部分完成', failed: '失败', cancelled: '已取消',
  timed_out: '已超期', dependency_failed: '前置任务未完成', outcome_unknown: '结果未确认',
  pending: '待发送', sending: '发送中', sent: '已送达', rejected: '发送失败', unknown: '送达未确认',
};

function label(value: string): string { return state[value as keyof typeof state] ?? value; }
const usage = [
  '/task 列表',
  '/task 新建 <要求>',
  '/task 查询 <任务号> [版本]',
  '/task 续办 <任务号> [版本] <新要求>',
  '/task 取消 <任务号> [版本]',
  '/task 重领 <任务号> [版本]',
  '/task 历史 [旧任务号]',
].join('\n');

function requiredVersion(value: unknown): number {
  const revision = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
    throw new MemoryError('请填写有效的版本号。');
  }
  return revision;
}

function requiredGoal(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4000) {
    throw new MemoryError('请说明要后台完成的文字工作，最多 4000 字符。');
  }
  return value.trim();
}

function businessError(error: unknown): MemoryError {
  if (error instanceof MemoryError) return error;
  if (!(error instanceof TaskCoordinatorError)) throw error;
  const explanations = {
    invalid_request: '任务参数不符合要求，请核对任务号、版本和内容。',
    not_found: '这条私聊下没有找到该任务或结果。',
    conflict: '任务版本或请求内容已变化。请先查最新状态，再决定是否操作。',
    invalid_state: '目前无法执行该操作。请先查任务状态。',
  };
  return new MemoryError(explanations[error.code]);
}

function safeText(text: string): string { return text.replace(/<(?=\/?(?:qqbot-|@))/gi, '〈'); }

function extractQuoteText(quote?: InboundMessage['quote']): string {
  if (!quote) return '';
  const parts: string[] = [];
  const legacyText = (quote as { text?: unknown }).text;
  if (typeof legacyText === 'string' && legacyText.trim()) parts.push(legacyText.trim());
  if (Array.isArray(quote.inlineMessages)) {
    for (const item of quote.inlineMessages) {
      if (typeof item?.text === 'string' && item.text.trim()) parts.push(item.text.trim());
    }
  }
  return parts.join('\n');
}

function withQuoteContext(goal: string, quoteText: string): string {
  if (!quoteText || goal.includes(quoteText)) return goal;
  const header = '\n\n[引用内容]\n';
  if (goal.length + header.length >= 4000) return goal;
  const budget = 4000 - goal.length - header.length;
  if (quoteText.length <= budget) return goal + header + quoteText;
  let clipped = '';
  for (const ch of quoteText) {
    if (clipped.length + ch.length > Math.max(0, budget - 1)) break;
    clipped += ch;
  }
  return clipped ? goal + header + clipped + '…' : goal;
}

export function hasQQCoordinatorCutover(dataDir: string): boolean {
  const file = join(dataDir, databaseName);
  if (!existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='qq_task_sources'").get();
  } finally { db.close(); }
}

export class QQTaskRouter {
  private readonly owner: string;
  private readonly route: ChannelRoute;
  private readonly roomKey: string;
  private readonly senderId: string;
  private readonly databasePath: string;
  private readonly configured: boolean;
  private readonly awaitingReply = new Set<string>();
  private readonly quotes = new Map<string, InboundMessage['quote']>();
  private store?: TaskCoordinatorStore;
  private deliveryStore?: TaskDeliveryStore;
  private evidence?: DatabaseSync;
  private host?: ReturnType<typeof createTaskExecutionHost>;
  private delivery?: TaskDeliveryWorker;
  private timer: NodeJS.Timeout | undefined;
  private kickTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private sending: Promise<boolean> | undefined;
  private kickWhileSending = false;
  private transientFailures = 0;
  private closed = false;
  private failed = false;
  private numbersAvailable = false;
  private executionFaults = 0;

  constructor(
    private readonly config: PaConfig,
    binding: Binding,
    private readonly available: () => boolean,
    private readonly send: (message: OutboundMessage, signal: AbortSignal) => Promise<DeliveryResult>,
    private readonly serializeOutput: QueueOutput,
    private readonly deliveryAvailable: () => boolean,
    private readonly generate?: TaskTextGenerator,
    private readonly history?: LegacyStatus,
    private readonly onFailure?: () => void,
  ) {
    this.owner = codexOwnerKey(binding);
    this.route = { ...binding.route };
    this.roomKey = JSON.stringify([this.route.channel, this.route.accountId, this.route.roomType, this.route.roomId]);
    this.senderId = binding.senderId;
    this.databasePath = join(config.dataDir, databaseName);
    this.configured = config.taskCoordinator?.enabled === true;
  }

  get enabled(): boolean { return this.configured; }
  info() { return { enabled: this.configured, failed: this.failed, executionFaults: this.executionFaults }; }

  matches(route: ChannelRoute): boolean {
    return JSON.stringify([route.channel, route.accountId, route.roomType, route.roomId]) === this.roomKey;
  }

  isCommand(message: InboundMessage): boolean {
    const text = message.text.trim();
    return Boolean(taskCommand.exec(text))
      || (legacyPublishCommand.test(text) && this.canUse(message.route, message.senderId));
  }

  setQuote(sourceId: string, quote?: InboundMessage['quote']): void {
    if (quote && sourceId) this.quotes.set(sourceId, quote);
  }

  start(): void {
    if (this.store || this.closed || !this.available()) return;
    try {
      if (!this.configured) {
        if (!hasQQCoordinatorCutover(this.config.dataDir)) return;
        this.store = new TaskCoordinatorStore(this.databasePath, { readOnly: true });
        this.deliveryStore = new TaskDeliveryStore(this.databasePath, { readOnly: true });
        this.evidence = new DatabaseSync(this.databasePath, { readOnly: true });
        this.numbersAvailable = !!this.evidence.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='qq_task_numbers'").get();
        return;
      }
      mkdirSync(this.config.dataDir, { recursive: true });
      this.store = new TaskCoordinatorStore(this.databasePath);
      this.deliveryStore = new TaskDeliveryStore(this.databasePath);
      this.evidence = new DatabaseSync(this.databasePath);
      this.evidence.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
      this.host = createTaskExecutionHost({
        store: this.store, config: this.config, deliveryStore: this.deliveryStore, owner: this.owner,
        ...(this.generate ? { generate: this.generate } : {}),
        onError: () => { this.executionFaults++; },
        onSettled: () => { this.kick(); },
      });
      this.delivery = new TaskDeliveryWorker(this.deliveryStore, {
        resolveRoute: source => {
          if (this.closed || !this.available() || !this.deliveryAvailable() || this.awaitingReply.has(source.sourceKey)) {
            throw new Error('QQ temporarily unavailable');
          }
          return this.hasSource(source.owner, source.sourceKey) ? { roomKey: this.roomKey, recipientKey: this.senderId } : undefined;
        },
        sendPart: (part, signal) => this.sendPart(part, signal),
      });
      this.evidence.exec('CREATE TABLE IF NOT EXISTS qq_task_sources (source_key TEXT PRIMARY KEY, owner TEXT NOT NULL, recorded_at INTEGER NOT NULL) STRICT;');
      const db = this.evidence;
      inImmediateTransaction(db, () => {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='qq_task_numbers'").get()) {
          db.exec(`CREATE TABLE qq_task_numbers (
              number INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL UNIQUE REFERENCES tasks(task_id)
            ) STRICT;
            INSERT INTO qq_task_numbers(task_id) SELECT t.task_id FROM tasks t JOIN qq_task_sources s
              ON t.origin_source_key=s.source_key AND t.owner=s.owner ORDER BY t.created_at,t.rowid;
            CREATE TRIGGER qq_number_new_task AFTER INSERT ON tasks
              WHEN EXISTS (SELECT 1 FROM qq_task_sources WHERE source_key=NEW.origin_source_key AND owner=NEW.owner)
              BEGIN INSERT INTO qq_task_numbers(task_id) VALUES(NEW.task_id); END;`);
        }
      });
      this.numbersAvailable = true;
      this.timer = setInterval(() => this.tick(), idleFallbackIntervalMs);
      this.timer.unref();
      this.kick();
    } catch (error) {
      void this.close().catch(() => undefined);
      throw error;
    }
  }

  kick(): void {
    if (this.closed || this.failed || !this.store || !this.host || !this.available()) return;
    if (this.sending) this.kickWhileSending = true;
    if (this.kickTimer || this.retryTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = undefined;
      this.tick();
    }, 0);
    this.kickTimer.unref();
  }

  private tick(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.closed || this.failed || !this.available()) return;
    try {
      const round = this.host!.scheduler.tick();
      for (const active of round.dispatches) {
        void active.then(result => {
          this.transientFailures = 0;
          if (result.disposition === 'rejected' || result.disposition === 'unknown'
            || this.deliveryStore?.hasPendingDelivery(this.host!.scheduler.now())) this.kick();
        }, error => this.handleTickError(error));
      }
      for (const active of round.recoveries) {
        void active.then(() => {
          this.transientFailures = 0;
          this.kick();
        }, error => this.handleTickError(error));
      }
      if (this.sending || !this.deliveryAvailable()) {
        if (!round.dispatches.length && !round.recoveries.length && !this.sending) this.transientFailures = 0;
        return;
      }
      if (!this.deliveryStore!.hasPendingDelivery(this.host!.scheduler.now())) {
        if (!round.dispatches.length && !round.recoveries.length) this.transientFailures = 0;
        return;
      }
      this.kickWhileSending = false;
      const sending = this.serializeOutput(() => this.closed || !this.available() || !this.deliveryAvailable()
        ? Promise.resolve(false) : this.delivery!.tick());
      this.sending = sending;
      void sending.then(delivered => {
        this.transientFailures = 0;
        this.sending = undefined;
        if ((delivered || this.kickWhileSending) && !this.closed && !this.failed) {
          this.kickWhileSending = false;
          this.kick();
        }
      }, error => {
        this.sending = undefined;
        this.handleTickError(error);
      });
    } catch (error) { this.handleTickError(error); }
  }

  private handleTickError(error: unknown): void {
    if (this.closed || this.failed) return;
    if (isTransientSqliteBusy(error)) {
      this.transientFailures++;
      if (this.transientFailures < maxTransientTickFailures) {
        if (!this.retryTimer) {
          const delayMs = Math.min(idleFallbackIntervalMs, 50 * 2 ** (this.transientFailures - 1));
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            this.tick();
          }, delayMs);
          this.retryTimer.unref();
        }
        return;
      }
    }
    this.fail();
  }

  private fail(): void {
    if (this.failed || this.closed) return;
    this.failed = true;
    clearInterval(this.timer);
    clearTimeout(this.kickTimer);
    clearTimeout(this.retryTimer);
    this.timer = undefined;
    this.kickTimer = undefined;
    this.retryTimer = undefined;
    this.onFailure?.();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.kickTimer);
    clearTimeout(this.retryTimer);
    this.timer = undefined;
    this.kickTimer = undefined;
    this.retryTimer = undefined;
    const results = await Promise.allSettled([this.host?.close(), this.delivery?.close(), this.sending]);
    this.evidence?.close();
    this.deliveryStore?.close();
    this.store?.close();
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }

  private canUse(route: ChannelRoute, senderId: string): boolean {
    return !this.closed && this.available() && this.matches(route) && senderId === this.senderId;
  }

  private hasSource(owner: string, sourceKey: string): boolean {
    return owner === this.owner && sourceKeyPattern.test(sourceKey)
      && !!this.evidence?.prepare('SELECT 1 FROM qq_task_sources WHERE source_key=? AND owner=?').get(sourceKey, owner);
  }

  private sourceKey(sourceId: string): string {
    return 'qq-task:' + createHash('sha256').update(JSON.stringify([this.owner, sourceId])).digest('hex');
  }

  finishReply(sourceId: string): void {
    this.quotes.delete(sourceId);
    if (this.awaitingReply.size && this.awaitingReply.delete(this.sourceKey(sourceId))) {
      this.kick();
    }
  }

  private source(sourceId: string): { key: string; deadlineAt: number } {
    if (!this.configured || !this.store || !this.deliveryStore || !this.evidence || this.failed || !sourceId) {
      throw new MemoryError('后台任务服务暂不可用。');
    }
    const key = this.sourceKey(sourceId);
    this.evidence.prepare('INSERT OR IGNORE INTO qq_task_sources VALUES(?,?,?)').run(key, this.owner, Date.now());
    const recordedAt = Number(this.evidence.prepare('SELECT recorded_at FROM qq_task_sources WHERE source_key=? AND owner=?')
      .get(key, this.owner)?.recorded_at);
    if (!Number.isSafeInteger(recordedAt)) throw new Error('QQ task source was not saved');
    // Let this request's QQ reply finish before releasing its delivery. Other
    // results, including recovered results after a restart, can still be sent.
    this.awaitingReply.add(key);
    return { key, deadlineAt: recordedAt + Math.max(600_000, this.config.timeoutMs) };
  }

  private displayId(taskId: string): string {
    if (!this.numbersAvailable) return taskId;
    const row = this.evidence!.prepare('SELECT number FROM qq_task_numbers WHERE task_id=?').get(taskId);
    return String(row?.number ?? taskId);
  }

  private formatReceipt(receipt: TaskReceipt): string {
    return '任务 ' + this.displayId(receipt.taskId) + '（第 ' + receipt.revision + ' 版）';
  }

  private requiredId(value: unknown): string {
    if (typeof value === 'string' && taskIdPattern.test(value)) return value.toLowerCase();
    if (typeof value !== 'string' || !/^#?[1-9]\d{0,15}$/.test(value)) throw new MemoryError('请填写回执里的任务号，例如 1。');
    const number = value.replace(/^#/, '');
    const row = this.numbersAvailable && this.evidence!.prepare(
      'SELECT n.task_id FROM qq_task_numbers n JOIN tasks t USING(task_id) WHERE n.number=? AND t.owner=?'
    ).get(number, this.owner);
    if (!row) throw new MemoryError('这条私聊下没有找到该任务。');
    return String(row.task_id);
  }

  private queue(sourceId: string, goal: string, delivery: 'text' | 'markdown'): string {
    const { key, deadlineAt } = this.source(sourceId);
    const formats = delivery === 'markdown' ? [TASK_TEXT_RESULT_FORMAT] : [];
    const receipt = this.store!.submit(this.owner, key, {
      goal, capability: TASK_TEXT_CAPABILITY, materials: [], deadlineAt, budget: 1,
      outputFormats: formats, ...(formats.length ? { requiredArtifactFormats: formats } : {}),
    });
    this.kick();
    return '已接下后台' + this.formatReceipt(receipt) + '。完成后会发到这条私聊。用 /task 查询 ' + this.displayId(receipt.taskId) + ' 可查进度。';
  }

  private analyze(sourceId: string, project: unknown, goal: string): string {
    const config = this.config.codexRead;
    if (!config || !this.configured) throw new MemoryError('当前未启用 Codex 项目分析。');
    if (actionRequest.test(goal)) throw new MemoryError('当前 Codex 只支持只读分析，请写明希望了解的问题。');
    if (typeof project !== 'string' || !Object.hasOwn(config.projects, project)) {
      throw new MemoryError('请指定已登记的项目：' + Object.keys(config.projects).sort().join('、') + '。');
    }
    const { key, deadlineAt } = this.source(sourceId);
    const existing = this.store!.lookupRequest(this.owner, key);
    const previous = existing && this.store!.status(this.owner, existing.taskId, existing.revision);
    // A configuration refresh can move the pin between delivery of the same QQ event.
    const pin = previous?.spec.capability === PROJECT_READ_CAPABILITY && previous.spec.materials[0] === project
      ? previous.spec : undefined;
    const commit = (pin?.materials[1] ? decodeCodexReadMaterialRef(pin.materials[1]) : undefined) ?? config.projects[project];
    if (!commit || !isCodexReadRefSpec(commit)) {
      throw new MemoryError('登记项目缺少有效的提交号或分支引用配置。');
    }
    const receipt = this.store!.submit(this.owner, key, {
      goal, capability: PROJECT_READ_CAPABILITY, materials: [project, encodeCodexReadMaterialRef(commit)],
      deadlineAt: pin?.deadlineAt ?? deadlineAt, budget: 1,
      inputFormats: [], outputFormats: [TASK_TEXT_RESULT_FORMAT], requiredArtifactFormats: [TASK_TEXT_RESULT_FORMAT],
    });
    this.kick();
    const refText = (/^[0-9a-f]{40}$/.test(commit) ? '提交 ' : '引用 ') + commit;
    return '已接下 Codex 只读分析' + this.formatReceipt(receipt) + '。项目 ' + project + '，' + refText
      + '。完成后会把分析报告发到这条私聊。用 /task 查询 ' + this.displayId(receipt.taskId) + ' 可查进度。';
  }

  private status(taskId: string, revision?: number): string {
    if (!this.store || !this.deliveryStore || this.failed) throw new MemoryError('后台任务服务暂不可用。');
    const status = this.store.status(this.owner, taskId, revision);
    if (!status) throw new MemoryError('这条私聊下没有找到该任务。');
    const result = status.phase === 'closed' ? this.deliveryStore.result(this.owner, status) : undefined;
    const deliveries = result?.deliveries ?? [];
    const report = deliveries.find(entry => entry.purpose === 'automatic');
    const files = result?.artifacts.map(item => item.reference + (item.available ? '' : '（暂不可领取）')).join('、');
    return [
      this.formatReceipt(status) + ' · ' + label(status.conclusion?.status ?? status.phase),
      ...(status.spec.capability === PROJECT_READ_CAPABILITY
        ? [(() => {
            const ref = status.spec.materials[1] ? decodeCodexReadMaterialRef(status.spec.materials[1]) : '';
            return 'Codex 只读分析：项目 ' + status.spec.materials[0] + '，'
              + (/^[0-9a-f]{40}$/.test(ref) ? '提交 ' : '引用 ') + ref + '。';
          })()]
        : []),
      ...(!this.configured && status.phase !== 'closed' ? ['后台执行当前已暂停。'] : []),
      ...(status.cancelRequestedAt !== undefined && status.phase !== 'closed' ? ['已请求取消，等待确认。'] : []),
      ...(status.conclusion ? [[...safeText(status.conclusion.summary)].slice(0, 650).join('')] : []),
      ...(report ? ['自动通知' + label(report.status) + '。'
        + (report.status === 'rejected' || report.status === 'unknown' ? '可发 /task 重领 ' + this.displayId(status.taskId) + ' 重新发送。' : '')] : []),
      ...(files ? ['文件：' + files] : []),
    ].join('\n');
  }

  private headRevision(taskId: string): number {
    if (!this.store || this.failed) throw new MemoryError('后台任务服务暂不可用。');
    const current = this.store.status(this.owner, taskId);
    if (!current) throw new MemoryError('这条私聊下没有找到该任务。');
    return current.revision;
  }

  private list(limit = 10): string {
    if (this.failed) throw new MemoryError('后台任务服务暂不可用。');
    if (!this.store) {
      if (this.configured) throw new MemoryError('后台任务服务暂不可用。');
      return '当前还没有后台任务。';
    }
    const items = this.store.listTasks(this.owner, limit);
    if (!items.length) return '当前还没有后台任务。';
    return items.map(item => {
      const normalized = safeText(item.goal).replace(/\s+/g, ' ').trim();
      const chars = [...normalized];
      const preview = chars.length > 40 ? chars.slice(0, 40).join('') + '…' : normalized;
      return `任务 ${this.displayId(item.taskId)}（第 ${item.headRevision} 版）· ${label(item.conclusionStatus ?? item.phase)} · ${preview}`;
    }).join('\n');
  }

  private cancel(taskId: string, revision: number): string {
    if (!this.store || this.failed) throw new MemoryError('后台任务服务暂不可用。');
    const result = this.store.cancel(this.owner, taskId, revision);
    if (result.disposition === 'already_closed') return '这版任务已经结案。';
    this.kick();
    return result.disposition === 'cancelled' ? '这版任务已取消。' : '已请求取消，执行方是否停止还在核对。';
  }

  private revise(sourceId: string, taskId: string, revision: number, goal: string): string {
    if (this.store?.status(this.owner, taskId, revision)?.spec.capability === PROJECT_READ_CAPABILITY) {
      throw new MemoryError('当前只读分析请用 /task 分析 提交新的问题。');
    }
    const { key, deadlineAt } = this.source(sourceId);
    const receipt = this.store!.revise(this.owner, key, taskId, revision, goal, { deadlineAt });
    this.kick();
    return '已接下' + this.formatReceipt(receipt) + '的续办。完成后会发到这条私聊。';
  }

  private reclaim(sourceId: string, taskId: string, revision: number): string {
    const { key } = this.source(sourceId);
    this.deliveryStore!.reclaim(this.owner, key, { taskId, revision });
    this.kick();
    return '已登记重领' + this.formatReceipt({ taskId, revision }) + '。会发送保存的结果。';
  }

  private async sendPart(part: ChannelDeliveryPart, signal: AbortSignal) {
    if (signal.aborted || this.closed || !this.available() || !this.deliveryAvailable() || !this.hasSource(part.owner, part.sourceKey)
      || part.route.roomKey !== this.roomKey || part.route.recipientKey !== this.senderId) return { status: 'rejected' as const };
    const body = part.body;
    const text = body.kind === 'text'
      ? safeText(part.partNumber !== 1 ? body.text : body.text.replace(/^任务 ([0-9a-f-]{36})(（第 \d+ 版） · )([a-z_]+)(?=\n)/,
        (_, id: string, version: string, status: string) => '任务 ' + this.displayId(id) + version + label(status)))
      : '';
    if (body.kind === 'artifact' && (body.artifact.format !== TASK_TEXT_RESULT_FORMAT || body.artifact.byteCount > 1024 * 1024
      || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,170}\.md$/i.test(body.artifact.reference))) return { status: 'rejected' as const };
    const sent = await this.send({ route: this.route, deliveryMode: 'active', text,
      ...(body.kind === 'text' ? { markdown: true } : {
        file: { name: body.artifact.reference, data: Buffer.from(body.artifact.bytes) },
        plainText: true,
      }),
    }, signal);
    return sent.status === 'sent' && sent.externalMessageId
      ? { status: 'sent' as const, receipt: sent.externalMessageId }
      : { status: sent.status === 'rejected' ? 'rejected' as const : 'unknown' as const };
  }

  async command(message: InboundMessage, sourceId: string): Promise<string | undefined> {
    const text = message.text.trim();
    if (legacyPublishCommand.test(text)
        && this.canUse(message.route, message.senderId)) return '旧 Codex 任务的 QQ 发布入口已停用。';
    const command = taskCommand.exec(text);
    if (!command) return undefined;
    if (!this.canUse(message.route, message.senderId)) return '此入口仅对已配置的本人 QQ 私聊开放。';
    const [, action = '', args = ''] = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(command[1]?.trim() ?? '') ?? [];
    const [, id, rest = ''] = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(args) ?? [];
    const [, version, goal] = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(rest) ?? [];
    try {
      if (action === '列表') {
        if (version || (id && !/^[1-9]\d*$/.test(id))) return usage;
        return this.list(id ? Math.min(20, requiredVersion(id)) : 10);
      }
      if (action === '历史') {
        if (version) throw new MemoryError('请输入 /task 历史 [旧任务号]。');
        return this.history ? await this.history(id) : '暂未配置旧任务查询。原有任务记录继续保留。';
      }
      if (action === '查询') {
        if (goal) return usage;
        return this.status(this.requiredId(id), version === undefined ? undefined : requiredVersion(version));
      }
      if (!this.configured) return '后台任务当前只开放查询。用 /task 查询 查看任务，用 /task 列表 查看任务列表，用 /task 历史 查看已配置的旧任务。';
      if (message.images?.length || message.imageSources?.length) return '后台任务只接收文字要求，请把所需信息写在消息里。';
      if (action === '分析') {
        const [, project, question] = /^(\S+)\s+([\s\S]+)$/u.exec(args) ?? [];
        if (!question) return '用法：/task 分析 <已登记项目> <问题>';
        return this.analyze(sourceId, project, requiredGoal(question));
      }
      switch (action) {
        case '新建':
        case '发起':
          if (asksCodex.test(args)) throw new MemoryError(this.config.codexRead
            ? '需要 Codex 查项目时，请用 /task 分析 <已登记项目> <问题>。' : '当前未启用 Codex 项目分析。');
          return this.queue(sourceId, withQuoteContext(requiredGoal(args), extractQuoteText(message.quote)), 'markdown');
        case '续办': {
          const taskId = this.requiredId(id);
          const [, rawToken2, rawToken3 = ''] = /^(\S+)\s+([\s\S]*)$/u.exec(rest.trim()) ?? [];
          const hasExplicitVersion = Boolean(rawToken2 && /^[1-9]\d*$/.test(rawToken2) && rawToken3.trim());
          const targetRevision = hasExplicitVersion ? requiredVersion(rawToken2) : this.headRevision(taskId);
          return this.revise(sourceId, taskId, targetRevision, requiredGoal(hasExplicitVersion ? rawToken3 : rest));
        }
        case '取消': {
          if (goal) return usage;
          const taskId = this.requiredId(id);
          const targetRevision = version === undefined ? this.headRevision(taskId) : requiredVersion(version);
          return this.cancel(taskId, targetRevision);
        }
        case '重领': {
          if (goal) return usage;
          const taskId = this.requiredId(id);
          const targetRevision = version === undefined ? this.headRevision(taskId) : requiredVersion(version);
          return this.reclaim(sourceId, taskId, targetRevision);
        }
        default: return this.config.codexRead ? usage + '\n/task 分析 <已登记项目> <问题>' : usage;
      }
    } catch (error) { return businessError(error).message; }
  }

  context(route: ChannelRoute, senderId: string, sourceId: string, currentText: string,
    hasImages: boolean, quote?: InboundMessage['quote']): TaskToolContext | undefined {
    if (!this.configured || !this.canUse(route, senderId)) return undefined;
    return { execute: async (name, params) => {
      try {
        if (!this.canUse(route, senderId) || this.failed) throw new MemoryError('后台任务服务暂不可用。');
        return this.execute(name, params, sourceId, currentText, hasImages, quote ?? this.quotes.get(sourceId));
      } catch (error) { throw businessError(error); }
    } };
  }

  private execute(name: TaskToolName, params: unknown, sourceId: string, currentText: string, hasImages: boolean,
    quote?: InboundMessage['quote']) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new MemoryError('任务参数无效。');
    const input = params as Record<string, unknown>;
    const fields = { analyze_project: ['project'], delegate_task: ['prompt', 'delivery'], continue_coding_task: ['id', 'revision', 'prompt'],
      coding_status: ['id', 'revision'], send_coding_result: ['id', 'revision'], list_tasks: ['limit'], cancel_task: ['id', 'revision'] }[name];
    if (!fields || Object.keys(input).some(key => !fields.includes(key))) throw new MemoryError('任务参数包含未允许字段。');
    if (name === 'coding_status') return { status: this.status(this.requiredId(input.id),
      input.revision === undefined ? undefined : requiredVersion(input.revision)) };
    if (name === 'list_tasks') {
      if (!this.store || this.failed) throw new MemoryError('后台任务服务暂不可用。');
      const limit = input.limit === undefined ? 10 : requiredVersion(input.limit);
      if (limit > 20) throw new MemoryError('任务列表数量需为 1 到 20 的整数。');
      const items = this.store.listTasks(this.owner, limit);
      return {
        tasks: items.map(item => ({
          id: this.displayId(item.taskId),
          revision: item.headRevision,
          status: label(item.conclusionStatus ?? item.phase),
          goal: item.goal,
          updatedAt: item.updatedAt,
        })),
        summary: this.list(limit),
      };
    }
    if (hasImages) throw new MemoryError('后台文字任务只处理文字要求。');
    if (name === 'analyze_project') {
      if (!asksCodex.test(currentText) || !readIntent.test(currentText)) {
        throw new MemoryError('需要本人当前消息明确请 Codex 只读分析某个登记项目。');
      }
      const requested: readonly string[] = currentText.match(/[A-Za-z0-9._/\\:-]+/g) ?? [];
      const names = Object.keys(this.config.codexRead?.projects ?? {}).filter(name => requested.includes(name));
      if (names.length !== 1 || names[0] !== input.project) throw new MemoryError('请在当前消息中明确写出一个登记项目名。');
      return { saved: true, confirmation: this.analyze(sourceId, names[0], requiredGoal(currentText)) };
    }
    if (name === 'delegate_task') {
      if (asksCodex.test(currentText)) throw new MemoryError('后台文字任务不能代替 Codex 读取项目。');
      if (!explicitDispatch.test(currentText)) throw new MemoryError('需由本人当前私聊明确交给后台处理。也可用 /task 新建。');
      if (input.delivery !== undefined && input.delivery !== 'markdown' && input.delivery !== 'text') {
        throw new MemoryError('交付格式需为 markdown 或 text。');
      }
      const goal = withQuoteContext(requiredGoal(input.prompt), extractQuoteText(quote));
      return { saved: true, confirmation: this.queue(sourceId, goal, input.delivery === 'text' ? 'text' : 'markdown') };
    }
    const id = this.requiredId(input.id);
    const version = input.revision === undefined ? this.headRevision(id) : requiredVersion(input.revision);
    if (name === 'continue_coding_task') {
      if (!continueGate.test(currentText)) throw new MemoryError('需由本人当前私聊明确续办。');
      return { saved: true, confirmation: this.revise(sourceId, id, version, requiredGoal(input.prompt)) };
    }
    if (name === 'cancel_task') {
      if (!cancelGate.test(currentText)) throw new MemoryError('需由本人当前私聊明确要求取消。');
      return { saved: true, confirmation: this.cancel(id, version) };
    }
    if (!reclaimGate.test(currentText)) throw new MemoryError('需由本人当前私聊明确重领。');
    return { saved: true, confirmation: this.reclaim(sourceId, id, version) };
  }
}
