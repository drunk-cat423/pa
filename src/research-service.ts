import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PaConfig } from './config.js';
import type { ChannelRoute, DeliveryResult, OutboundMessage } from './channel-types.js';
import { ConversationStore } from './store.js';
import { openConversation, RequestError, type ConversationRuntime } from './runtime.js';
import { MemoryError } from './memory-types.js';
import { normalizeWebFetchUrl } from './web-fetch.js';
import { WebFetchReader } from './web-fetch-reader.js';
import type { ResearchToolContext, ResearchToolName, ResearchRuntimeEvent } from './research-tools.js';
import type { ContinueResearchInput, CreateResearchInput, ResearchCancelResult, ResearchListParams, ResearchReadParams, ResearchTask, ResearchTaskMetadata } from './research-types.js';
import { toPlainText } from './plain-text.js';
import { projectResearchMaterials, withMaterialOmissionGap } from './research-materials.js';
import { ResearchMaterialReader } from './research-material-reader.js';
import { assembleResearchReport, hasFetchedSource, isResearchSourceMaterial, lightweightResearchPlan, parseResearchPlan, parseResearchReview, parseResearchSection, researchSources, researchStagePrompt } from './research-workflow.js';
import type { ResearchPhase, ResearchSection } from './research-workflow-types.js';
import { routeKey, truncateUtf8 } from './channel-utils.js';

export type ResearchSender = (message: Pick<OutboundMessage, 'text' | 'file'>) => Promise<DeliveryResult>;
const boundedText = (text: string, bytes: number) => truncateUtf8(text, bytes, '\n[此材料片段已截断]');
const publicTask = (task: ResearchTask) => ({ id: task.id, title: task.title, status: task.status, attempt: task.attempt,
  reportVersion: task.reportVersion, createdAt: task.createdAt });
const shortPlain = (value: string, limit: number) => {
  const points = [...toPlainText(value).replace(/\s+/gu,' ').trim()];
  return points.length <= limit ? points.join('') : points.slice(0,limit-1).join('') + '…';
};
const shortResearchId = (id: string) => id.slice(0, 7);
const RESEARCH_STATUS_LABELS = {
  queued: '排队中',
  running: '执行中',
  completed: '已完成',
  partial: '阶段性报告',
  blocked: '暂时受阻',
  failed: '执行失败',
  interrupted: '已中断',
} as const;
const RESEARCH_COMMAND_PATTERN = /^\/(?:research|研究)(?:\s+([\s\S]*))?$/iu;
const RESEARCH_COMMAND_USAGE = [
  '研究快捷指令用法（支持 #序号 或 >=6位短前缀，也可用 /研究）：',
  '- /research 或 /research list：查看研究清单',
  '- /research <编号|短号> [draft]：查看摘要、状态或草稿',
  '- /research file <编号|短号> [txt|md]：领取并发送报告文件',
  '- /research cancel <编号|短号>：取消排队或运行中的研究',
].join('\n');

/** One worker per harness. Research state and paid-call markers outlive the Pi loop. */
export class ResearchService {
  private store: ConversationStore | undefined;
  private allowed: Set<string>;
  private closed = false;
  private active: Promise<void> | undefined;
  private notifications: Promise<void> | undefined;
  private wakeRequested = false;
  private notificationWakeRequested = false;
  private runtime: ConversationRuntime | undefined;
  private fatal?: unknown;
  private activeTask: string | undefined;
  private cancellingTaskId: string | undefined;
  constructor(private readonly config: PaConfig, private readonly routes: readonly ChannelRoute[],
    private readonly send: (message: OutboundMessage, shouldSend?: () => boolean) => Promise<DeliveryResult>, private readonly onError: () => void,
    private readonly mayRun: () => boolean = () => true) {
    this.allowed = new Set(routes.map(routeKey));
  }

  start(): void {
    if (this.closed) return;
    this.prepare();
    this.wake();
  }
  prepare(): void {
    if (this.closed || this.store) return;
    this.store = new ConversationStore(join(this.config.dataDir, 'pa.sqlite'));
    this.store.research.recover();
  }
  /** Local operator entry: claim exactly one pre-authorized queued attempt.
   * No queue pump, memory worker, notification or automatic network retry. */
  async runOnce(id: string, expectedAttempt: number): Promise<ResearchTask> {
    if (this.closed || this.store || this.active) throw new MemoryError('单任务研究必须使用独立且未启动的服务实例。');
    this.store = new ConversationStore(join(this.config.dataDir, 'pa.sqlite'));
    const task = this.store.research.get(id);
    if (!task || task.status !== 'queued' || task.attempt !== expectedAttempt || !this.allowed.has(routeKey(task.route))) {
      throw new MemoryError('单任务研究的编号、批次、状态或允许场景不匹配。');
    }
    const claimed = this.store.research.claim(id, this.config.research!, expectedAttempt);
    if (!claimed) throw new MemoryError('指定研究批次未能领取，不重试。');
    this.active = this.run(claimed, { notify: false, retryNetwork: false });
    try { await this.active; return this.store.research.get(id)!; }
    finally { this.active = undefined; this.activeTask = undefined; }
  }
  info() { return { running: this.activeTask, failed: Boolean(this.fatal) }; }
  context(conversationId: string, sourceMessageId: string, send?: ResearchSender): ResearchToolContext {
    return { ...(this.store ? { target: this.store.research.targetContext(conversationId, sourceMessageId) } : {}),
      execute: (name, params) => this.execute(conversationId, sourceMessageId, name, params, send) };
  }
  async handleCommand(
    conversationId: string,
    sourceMessageId: string,
    text: string,
    send?: ResearchSender,
  ): Promise<{ text: string; file?: { name: string; data: Buffer } } | undefined> {
    const match = RESEARCH_COMMAND_PATTERN.exec(text.normalize('NFKC').trim());
    if (!match) return undefined;
    if (this.closed || this.fatal || !this.store) return { text: '研究服务尚未就绪或已停止。' };
    const store = this.store.research;
    const args = (match[1] ?? '').trim();
    try {
      if (/^(?:help|帮助|\?)$/iu.test(args)) {
        return { text: RESEARCH_COMMAND_USAGE };
      }
      const listMatch = /^(?:list|列表)(?:\s+([\s\S]*))?$/iu.exec(args);
      if (!args || listMatch) {
        const listArg = (listMatch?.[1] ?? '').trim();
        let params: ResearchListParams = { limit: 10 };
        if (listArg) {
          if (/^[1-9]\d{0,4}$/.test(listArg)) params = { limit: 10, offset: (Number(listArg) - 1) * 10 };
          else params = { query: listArg, limit: 10 };
        }
        const list = store.list(conversationId, sourceMessageId, params);
        if (!list.items.length) {
          return {
            text: params.query
              ? `未找到与“${params.query}”匹配的研究任务。可发送 /research list 查看全部研究清单。`
              : params.offset
                ? `该页没有更多研究任务（共 ${list.total} 条）。可发送 /research list 查看最新清单。`
                : '当前还没有属于你的研究任务。需要深度调研时可在对话中让我建立后台研究任务。',
          };
        }
        const offset = list.offset;
        const lines = list.items.map((item, index) => {
          const noticeTag = item.noticeStatus === 'uncertain'
            ? ' [通知未确认]'
            : item.noticeStatus === 'rejected'
              ? ' [通知失败]'
              : '';
          const versionTag = item.reportVersion ? ` (v${item.reportVersion})` : '';
          return `#${offset + index + 1} [${shortResearchId(item.id)}] ${RESEARCH_STATUS_LABELS[item.status]} · ${shortPlain(item.title, 40)}${versionTag}${noticeTag}`;
        });
        const header = params.query
          ? `匹配“${params.query}”的研究任务（共 ${list.total} 条）：`
          : list.total > list.items.length
            ? `你的研究任务（第 ${offset + 1}-${offset + list.items.length} 条，共 ${list.total} 条）：`
            : `你的研究任务（共 ${list.total} 条）：`;
        return {
          text: `${header}\n${lines.join('\n')}\n\n用法：/research <#短号|短前缀> 查看摘要，/research file <#短号|短前缀> [txt|md] 领取文件，/research cancel <#短号|短前缀> 取消。`,
        };
      }
      const cancelMatch = /^(?:cancel|取消)(?:\s+([\s\S]*))?$/iu.exec(args);
      if (cancelMatch) {
        const rest = (cancelMatch[1] ?? '').trim();
        if (!rest) return { text: '请指定要取消的研究编号，例如：/research cancel #1\n可先发送 /research list 查看编号。' };
        const tokens = rest.split(/\s+/u);
        if (tokens.length > 1) return { text: '用法：/research cancel <#短号|短前缀>' };
        const result = await this.execute(conversationId, sourceMessageId, 'cancel_research', { id: tokens[0]! }) as ResearchCancelResult;
        const tag = shortResearchId(result.id);
        if (result.cancelled && result.wasRunning) return { text: `已请求取消研究 ${tag}，正在中止当前执行。` };
        if (result.cancelled) return { text: `已取消排队中的研究 ${tag}。` };
        return { text: `研究 ${tag} 当前状态为「${RESEARCH_STATUS_LABELS[result.status]}」，${result.reason ?? '无需取消。'}` };
      }
      const fileMatch = /^(?:file|文件|下载|导出)(?:\s+([\s\S]*))?$/iu.exec(args);
      if (fileMatch) {
        const rest = (fileMatch[1] ?? '').trim();
        if (!rest) return { text: '请指定要领取报告的研究编号，例如：/research file #1 [txt|md]\n可先发送 /research list 查看编号。' };
        const tokens = rest.split(/\s+/u);
        if (tokens.length > 2) return { text: '用法：/research file <#短号|短前缀> [txt|md]' };
        const formatRaw = tokens[1]?.toLowerCase();
        if (formatRaw !== undefined && formatRaw !== 'txt' && formatRaw !== 'md') {
          return { text: '报告文件格式仅支持 txt 或 md，例如：/research file #1 txt' };
        }
        const format = (formatRaw ?? 'txt') as 'txt' | 'md';
        const result = await this.execute(conversationId, sourceMessageId, 'send_research_report', { id: tokens[0]!, format }, send) as {
          id: string; version: number; status: string; repeated?: boolean;
        };
        const title = shortPlain(store.metadata(result.id)?.title ?? result.id, 40);
        const tag = shortResearchId(result.id);
        if (result.repeated) {
          if (result.status === 'sent') return { text: `该条消息已发送过研究《${title}》（${tag}，v${result.version}）的报告文件。` };
          if (result.status === 'uncertain') return { text: `研究《${title}》（${tag}，v${result.version}）的文件投递结果尚待确认，暂不重复发送。` };
          return { text: `该条消息已尝试过发送研究《${title}》（${tag}，v${result.version}，状态：${result.status}）。` };
        }
        if (result.status === 'sent') return { text: `已发送研究报告《${title}》（${tag}，v${result.version}，${format} 文件）。` };
        if (result.status === 'rejected') {
          return { text: `研究报告《${title}》（${tag}，v${result.version}）文件发送被平台拒绝。可稍后再试或发送 /research ${tag} 查看摘要。` };
        }
        return { text: `研究报告《${title}》（${tag}，v${result.version}）文件投递结果未确认，请先确认是否收到，暂不自动重复发送。` };
      }
      const tokens = args.split(/\s+/u);
      const isDraft = tokens.length === 2 && /^(?:draft|草稿)$/iu.test(tokens[1]!);
      if (tokens.length > 2 || (tokens.length === 2 && !isDraft)) {
        return { text: RESEARCH_COMMAND_USAGE };
      }
      const read = store.read(conversationId, sourceMessageId, { id: tokens[0]!, ...(isDraft ? { draft: true } : {}), offset: 0, limit: 1200 });
      const task = store.metadata(read.id)!;
      const delivery = store.deliveryStatus(read.id);
      const tag = shortResearchId(task.id);
      const lines = [
        `研究 ${tag}（${task.id}）`,
        `标题：${task.title}`,
        `状态：${RESEARCH_STATUS_LABELS[task.status]}（第 ${task.attempt} 轮${task.reportVersion ? `，报告 v${task.reportVersion}` : ''}）`,
      ];
      if (task.reason) lines.push(`说明：${task.reason}`);
      if (delivery.notice === 'uncertain') {
        lines.push(`通知状态：送达未确认（完整结果已保留在本地，可用 /research file ${tag} 领取报告文件）。`);
      } else if (delivery.notice === 'rejected') {
        lines.push(`通知状态：自动通知发送失败（可用 /research file ${tag} 手动领取报告文件）。`);
      }
      if (delivery.file === 'uncertain') {
        lines.push(`最近文件投递：送达未确认（请先确认是否收到，需要时可新发 /research file ${tag}）。`);
      } else if (delivery.file === 'rejected') {
        lines.push(`最近文件投递：发送失败（可发 /research file ${tag} 重新领取）。`);
      }
      if (read.abstract) lines.push(`摘要：${read.abstract}`);
      else if (read.text) lines.push(`${isDraft ? '草稿' : '内容'}：${read.text}${read.totalChars > 1200 ? `…（共 ${read.totalChars} 字）` : ''}`);
      if (task.reportVersion) lines.push(`\n可发 /research file ${tag} [txt|md] 领取完整报告文件。`);
      else if (task.status === 'queued' || task.status === 'running') lines.push(`\n可发 /research cancel ${tag} 取消此任务。`);
      return { text: lines.join('\n') };
    } catch (error) {
      if (error instanceof MemoryError) {
        if (/没有属于你的该研究任务/.test(error.message)) {
          return { text: `${error.message}可发送 /research list 查看你的研究清单。` };
        }
        if (/研究编号无效/.test(error.message)) {
          return { text: `${error.message}可发送 /research list 查看研究编号，或使用 #1 等短号。` };
        }
        return { text: error.message };
      }
      throw error;
    }
  }

  private async execute(conversationId: string, sourceMessageId: string, name: ResearchToolName, params: unknown,
    send?: ResearchSender): Promise<unknown> {
    if (this.closed || this.fatal || !this.store) throw new MemoryError('研究服务尚未就绪或已停止。');
    const store = this.store.research;
    switch (name) {
      case 'create_research': {
        const task = store.create(conversationId, sourceMessageId, params as CreateResearchInput);
        this.wake();
        return { ...publicTask(task), saved: true };
      }
      case 'list_research': return store.list(conversationId, sourceMessageId, params as ResearchListParams);
      case 'read_research': return store.read(conversationId, sourceMessageId, params as ResearchReadParams);
      case 'archive_research': {
        const { id } = params as { id: string };
        const result = store.archive(conversationId, sourceMessageId, { ids: [id], reason: '用户通过聊天要求从研究清单移除任务。' });
        return { ...result, archived: true, materialsRetained: true, reportsRetained: true };
      }
      case 'cancel_research': {
        const { id } = params as { id: string };
        const result = store.cancel(conversationId, sourceMessageId, id);
        if (result.cancelled && result.wasRunning && this.activeTask === result.id) {
          this.cancellingTaskId = result.id;
          void this.runtime?.abort().catch(() => {});
        }
        return result;
      }
      case 'continue_research': {
        const task = store.retry(conversationId, sourceMessageId, params as ContinueResearchInput);
        this.wake();
        return { ...publicTask(task), saved: true };
      }
      case 'send_research_report': {
        const input = params as { id: string; version?: number; format?: 'txt' | 'md' };
        const receipt = store.reserveDelivery(conversationId, sourceMessageId, { ...input, format: input.format ?? 'txt' });
        if (!receipt.shouldSend) return { id: receipt.reportId, version: receipt.version, status: receipt.status, repeated: true };
        let result: DeliveryResult;
        try {
          result = this.closed ? { status: 'rejected' } : await (send
            ? send({ text: receipt.text!, file: receipt.file! })
            : this.send({ route: receipt.route, deliveryMode: 'active', text: receipt.text!, file: receipt.file! }));
        } catch { result = { status: 'uncertain' }; }
        store.finishDelivery(receipt.deliveryId, result.status, result.status === 'sent' ? result.externalMessageId : undefined,
          result.status === 'sent' ? result.referenceIndex : undefined);
        return { id: receipt.reportId, version: receipt.version, status: result.status };
      }
    }
  }

  private wake(): void {
    if (!this.mayRun()) return;
    this.wakeNotifications();
    this.wakeRequested = true;
    if (this.closed || this.active || this.fatal || !this.store) return;
    this.wakeRequested = false;
    this.active = Promise.resolve().then(async () => {
      while (!this.closed && !this.fatal && this.mayRun()) {
        this.wakeRequested = false;
        const task = this.store!.research.claimNext(this.config.research!,this.routes);
        if (!task) break;
        await this.run(task);
      }
    }).catch(error => { this.fatal = error; this.onError(); }).finally(() => {
      this.active = undefined; this.activeTask = undefined;
      if (this.wakeRequested) this.wake();
    });
  }
  /** One delivery at a time; durable task state remains the notification queue. */
  private wakeNotifications(): void {
    if (!this.mayRun()) return;
    this.notificationWakeRequested = true;
    if (this.closed || this.notifications || this.fatal || !this.store) return;
    this.notificationWakeRequested = false;
    this.notifications = Promise.resolve().then(async () => {
      while (!this.closed && !this.fatal && this.mayRun()) {
        this.notificationWakeRequested = false;
        const task = this.store!.research.nextNotification(this.routes);
        if (!task) break;
        await this.notify(task);
      }
    }).catch(error => { this.fatal = error; this.onError(); }).finally(() => {
      this.notifications = undefined;
      if (this.notificationWakeRequested) this.wakeNotifications();
    });
  }
  async wait(): Promise<void> {
    while (this.active || this.notifications) await Promise.all([this.active,this.notifications]);
  }
  async abort(): Promise<void> {
    this.closed = true;
    await this.runtime?.abort();
    await this.wait();
  }
  async close(): Promise<void> {
    await this.abort();
    this.store?.close(); this.store = undefined;
  }

  private async run(task: ResearchTaskMetadata, options = { notify: true, retryNetwork: true }): Promise<void> {
    this.activeTask = task.id;
    const store = this.store!.research;
    const budget = this.config.research!;
    let current = { modelCalls: 0, toolCalls: 0, searchCalls: 0 };
    let persistenceFailed = false;
    let activeCycle: number | undefined;
    let cancelledByUser = false;
    const isCancelled = () => this.cancellingTaskId === task.id || persist(() => store.isCancelled(task.id, task.attempt));
    const persist = <T>(operation: () => T): T => {
      try { return operation(); } catch (error) { persistenceFailed = !(error instanceof MemoryError); throw error; }
    };
    const blockedThisAttempt = new Set<string>();
    // One cache and total read budget per attempt, surviving individual Pi cycles.
    const fetchReader = this.config.fetch?.enabled ? new WebFetchReader(this.config.fetch, {
      maxResultBytes: 16_000, maxReads: budget.maxToolCalls, maxTotalBytes: 16_000 * budget.maxToolCalls,
      ...(options.retryNetwork ? { maxNetworkAttempts: 2 as const } : {}), onNetworkAttempt: (url, attempt) => persist(() => store.checkpoint(task.id, task.attempt,
        { ...current, evidence: { tool: 'web_fetch_network', input: { url, attempt } } })),
    }) : undefined;
    try {
      // New tasks need no paid chapter-planning call. The persisted protocol is
      // fixed once; existing v1 plans and their reviews are never rewritten.
      if (!persist(() => store.workflow.load(task.id)).plan) {
        const cycle = persist(() => store.workflow.begin(task.id, task.attempt, { phase: 'plan',
          input: { origin: 'program', protocol: 2, goal: task.goal, originalRequest: task.originalText } }));
        activeCycle = cycle;
        persist(() => store.workflow.savePlan(task.id, task.attempt, cycle, lightweightResearchPlan()));
        activeCycle = undefined;
      }
      while (current.modelCalls < budget.maxModelCalls) {
        if (this.fatal) throw this.fatal;
        if (this.closed) throw new RequestError('研究服务正在关闭。', 'cancelled');
        if (isCancelled()) throw new RequestError('用户已取消研究任务。', 'cancelled');
        const workflow = persist(() => store.workflow.load(task.id));
        const lightweight = workflow.plan?.version === 2;
        if (workflow.plan && workflow.sections.every(section => section.status === 'approved')) break;
        // Review a newly written chapter before spending on the next one. Blocked chapters
        // are revisited only by a new, explicitly requested attempt, never in a busy loop.
        const section = workflow.collected ? workflow.sections.find(item => item.status === 'written')
          ?? workflow.sections.find(item => item.status !== 'approved' && !blockedThisAttempt.has(item.id)) : undefined;
        if (workflow.plan && workflow.collected && !section) break;
        const phase: ResearchPhase = !workflow.plan ? 'plan' : !workflow.collected ? 'collect' : !lightweight && section!.status === 'written' ? 'review' : 'write';
        // Do not spend the last available call gathering material with no room
        // left to answer. A saved checkpoint remains available for continuation.
        if (lightweight && phase === 'collect' && budget.maxModelCalls - current.modelCalls < 2) break;
        const saved = persist(() => store.get(task.id)!);
        const material = saved.evidence.map((evidence, index) => ({ id: `e${index + 1}`, ...evidence }))
          .filter(evidence => ['web_fetch', 'web_search', ...(lightweight ? ['read_research_material'] : [])].includes(evidence.tool)
            && (!lightweight || evidence.result !== undefined || evidence.error !== undefined));
        const materialQuery = {goal:task.goal,followups:saved.followups,gaps:workflow.sections.flatMap(item=>item.gaps)};
        const failedMaterials = material.filter(item=>item.error).slice(-8);
        const lightweightProjection = lightweight && phase !== 'review' ? projectResearchMaterials(material,materialQuery,phase==='collect'?'collect':'write') : undefined;
        const previousMaterial = lightweightProjection ?? boundedText(JSON.stringify(material.slice(-24).map(item => ({ ...item,
          result: item.result === undefined ? undefined : boundedText(JSON.stringify(item.result), phase === 'write' ? 24_000 : 4500) }))), phase === 'write' ? 120_000 : 45_000);
        const reviewCoverage = new Map<string, { total: number; ranges: [number, number][] }>();
        const reviewSources = new Set<string>();
        let reviewBytes = 60_000;
        const reviewMaterial = phase !== 'review' ? [] : material.filter(item => isResearchSourceMaterial(item, section!.sources)).map(item => {
          const evidence = saved.evidence[Number(item.id.slice(1)) - 1]!;
          for (const url of researchSources([evidence])) reviewSources.add(url);
          const encoded = JSON.stringify(evidence), points = [...encoded];
          const end = Buffer.byteLength(encoded) <= reviewBytes ? points.length : Math.min(points.length, Math.floor(reviewBytes / 4));
          const text = points.slice(0, end).join('');
          reviewBytes -= Buffer.byteLength(text);
          reviewCoverage.set(item.id, { total: points.length, ranges: end ? [[0, end]] : [] });
          return { id: item.id, text, totalChars: points.length, hasMore: end < points.length,
            ...(end < points.length ? { nextOffset: end } : {}) };
        });
        const bodyReader = lightweight && phase === 'collect' ? new ResearchMaterialReader(id => {
          const evidence = store.evidence(task.id,Number(id.slice(1)));
          return evidence ? {...evidence,id} : undefined;
        }) : undefined;
        const input = { ...(bodyReader ? {materialReadProtocol:'body-v1'} : {}), task: { id: task.id, title: task.title, goal: task.goal, originalRequest: task.originalText,
          followups: saved.followups,
          urls: task.urls, requiresOriginal: task.requiresOriginal }, phase, researchedAt: new Date().toISOString(),
          ...(['collect','write'].includes(phase) ? {remainingGaps:workflow.sections.flatMap(item=>item.gaps),previousMaterial}:{}),
          ...(lightweight && phase === 'write' ? { collectionNote: boundedText(String(saved.evidence.findLast(item => item.tool === 'collection_note')?.result ?? ''), 8000) } : {}),
          ...(phase === 'review' ? { reviewMaterial } : {}),
          // Projection entries already carry exact evidence IDs and source URLs.
          // Only errors need a separate small index in the lightweight flow.
          ...(phase === 'collect' ? {materialIndex: (lightweight ? failedMaterials : material.slice(-64)).map(item => ({ id: item.id, tool: item.tool,
            input: lightweight ? boundedText(JSON.stringify(item.input), 1000) : item.input, error: item.error,
            ...(lightweight && item.error && item.result!==undefined ? {failure:boundedText(JSON.stringify(item.result),1000)}:{}) }))}:{}),
          ...(phase === 'write' && failedMaterials.length ? {sourceFailures:failedMaterials.map(item=>({tool:item.tool,
            request:boundedText(JSON.stringify(item.input),1000),error:boundedText(item.error!,500),
            ...(item.result && typeof item.result==='object' && 'code' in item.result && typeof item.result.code==='string'
              ? {code:boundedText(item.result.code,100)}:{})}))}:{}),
          ...(!lightweight && phase === 'collect' ? {plan:workflow.plan}:{}),
          ...(!lightweight && phase !== 'plan' ? {progress:workflow.sections.filter(item=>item.id!==section?.id)
            .map(({id,title,status,summary})=>({id,title,status,summary}))}:{}),
          ...(section && (phase === 'write' || phase === 'review') ? {
            ...(!lightweight ? {section:phase==='review'?section:sectionProjection(section)}
              : section.version>0 ? {section:lightweightSectionProjection(section)}:{}),
            ...(phase === 'write' ? {writeMode:section.status==='draft'?'append':'replace'}:{}) }:{}),
          ...(phase === 'plan' && task.reportVersion ? { previousReport: boundedText(store.report(task.id, task.reportVersion).markdown, 12_000) } : {}) };
        const cycle = persist(() => store.workflow.begin(task.id, task.attempt, { phase, input,
          ...(section ? { sectionId: section.id, expectedVersion: section.version } : {}) }));
        activeCycle = cycle;
        const base = { ...current };
        let lastRecordedEvidence: { id: string; tool: string; input: unknown; result: unknown } | undefined;
        const record = (event: ResearchRuntimeEvent) => {
          current = { modelCalls: base.modelCalls + event.modelCalls, toolCalls: base.toolCalls + event.toolCalls,
            searchCalls: base.searchCalls + event.searchCalls };
          const evidenceId = persist(() => store.checkpoint(task.id, task.attempt, { ...current,
            ...(event.tool ? { evidence: { tool: event.tool, input: event.input, result: event.result,
              ...(event.error ? { error: event.error } : {}) } } : {}) }));
          if (evidenceId && event.tool && !event.error) {
            lastRecordedEvidence = { id: evidenceId, tool: event.tool, input: event.input, result: event.result };
          }
        };
        let stopReason = 'unknown';
        const remaining = budget.maxModelCalls - current.modelCalls;
        // Collection stops after successful tool execution at its own boundary.
        // Writing starts a clean, tool-free session and never inherits that loop.
        const modelCalls = phase === 'collect' ? lightweight ? Math.min(6, remaining - 1)
          : Math.min(8, Math.max(1, remaining - workflow.sections.filter(item => item.status !== 'approved').length * 2))
          : phase === 'review' ? Math.min(4, remaining) : 1;
        try {
          this.runtime = await openConversation({ ...this.config, loop: { maxModelCalls: modelCalls, maxToolCalls: budget.maxToolCalls } },
            `research:${task.id}:${task.attempt}:cycle:${cycle}`, { enableSearch: true, research: {
              phase, systemPrompt: researchStagePrompt(phase, lightweight), maxToolCalls: phase === 'write' || phase === 'plan' ? 0 : budget.maxToolCalls - current.toolCalls,
              maxSearchCalls: budget.maxSearchCalls - current.searchCalls, record,
              ...(bodyReader ? {materialReadProtocol:'body-v1' as const}:{}),
              ...(lightweight ? {compactResearchContext:true,resolveMaterialReference:(tool:string,toolInput:unknown,result:unknown)=>{
                if(tool==='read_research_material' && result && typeof result==='object' && 'id' in result && typeof result.id==='string' && /^e[1-9][0-9]*$/.test(result.id)) {
                  const original=store.evidence(task.id,Number(result.id.slice(1)));
                  return original && ['web_fetch','web_search'].includes(original.tool) ? {id:result.id}:undefined;
                }
                if (lastRecordedEvidence && lastRecordedEvidence.tool === tool
                  && lastRecordedEvidence.input === toolInput && lastRecordedEvidence.result === result) {
                  return { id: lastRecordedEvidence.id };
                }
                const evidence=store.get(task.id)!.evidence;
                const index=evidence.findLastIndex(item=>item.tool===tool&&JSON.stringify(item.input)===JSON.stringify(toolInput)&&JSON.stringify(item.result)===JSON.stringify(result));
                return index>=0?{id:`e${index+1}`}:undefined;
              }}:{}),
              ...(fetchReader ? { fetchReader } : {}),
              readMaterial: (params,maxResultBytes) => {
                if (bodyReader) return bodyReader.read(params,maxResultBytes);
                if (!/^e[1-9][0-9]*$/u.test(params.id)) throw new MemoryError('材料编号无效。');
                const evidence = store.evidence(task.id,Number(params.id.slice(1)));
                if (!evidence || !['web_fetch', 'web_search'].includes(evidence.tool)) throw new MemoryError('该材料不属于当前任务的联网资料。');
                const text = JSON.stringify(evidence), points = [...text], offset = params.offset ?? 0;
                if (!Number.isSafeInteger(offset) || offset < 0 || offset > points.length) throw new MemoryError('材料读取位置无效。');
                const end = Math.min(points.length, offset + 2800);
                reviewCoverage.get(params.id)?.ranges.push([offset, end]);
                return { id: params.id, text: points.slice(offset, end).join(''), offset, totalChars: points.length,
                  ...(end < points.length ? { nextOffset: end } : {}) };
              }, onFinalResponse: response => { stopReason = response.stopReason; },
            } });
          if (this.fatal) throw this.fatal;
          if (this.closed) throw new RequestError('研究服务正在关闭。', 'cancelled');
          if (isCancelled()) throw new RequestError('用户已取消研究任务。', 'cancelled');
          const output = await this.runtime.prompt(JSON.stringify(input), { runId: randomUUID(), taskId: task.id, conversationId: task.conversationId });
          if (isCancelled()) throw new RequestError('用户已取消研究任务。', 'cancelled');
          persist(() => store.checkpoint(task.id, task.attempt, { ...current, evidence: { tool: phase === 'collect' ? 'collection_note' : 'report_draft',
            input: { attempt: task.attempt, cycle, phase, sectionId: section?.id, stopReason,
              truncated: stopReason === 'length', storedExcerpt: Buffer.byteLength(output) > 90_000 }, result: boundedText(output, 90_000) } }));
          if (phase === 'plan') persist(() => store.workflow.savePlan(task.id, task.attempt, cycle, parseResearchPlan(output, stopReason)));
          else if (phase === 'collect') persist(() => store.workflow.saveCollection(task.id, task.attempt, cycle,
            { reason: current.modelCalls - base.modelCalls >= modelCalls || current.toolCalls >= budget.maxToolCalls ? 'budget' : 'complete',
              note: [...output].slice(0, 4000).join('') }));
          else if (phase === 'write') {
            const proposal = parseResearchSection(output, stopReason, section!, store.get(task.id)!.evidence);
            if (lightweightProjection) proposal.gaps = withMaterialOmissionGap(proposal.gaps,lightweightProjection.requiredOmissionCount);
            persist(() => store.workflow.saveSection(task.id, task.attempt, cycle, proposal));
            if (proposal.status === 'blocked') blockedThisAttempt.add(section!.id);
            // One answer, not a review/rewrite loop. Only an actual incomplete
            // draft can continue automatically within the remaining budget.
            if (lightweight && proposal.status !== 'draft') { activeCycle = undefined; break; }
          } else {
            const review = parseResearchReview(output, stopReason, section!);
            const evidence = store.get(task.id)!.evidence;
            const originalPages = fetchedPages(evidence);
            if (review.verdict === 'pass' && (section!.sources.some(url => !reviewSources.has(url))
              || [...reviewCoverage.values()].some(value => !rangesCover(value.ranges, value.total)))) {
              review.verdict = 'blocked'; review.reason = '本章所引资料的后半部分尚未进入本次审查上下文，不能仅审查摘录开头即通过。';
            } else if (review.verdict === 'pass' && task.requiresOriginal
              && (!task.urls.length || task.urls.some(url => !fullyRead(originalPages, normalizeWebFetchUrl(url))))) {
              review.verdict = 'blocked'; review.reason = '指定原始资料尚未完整读取；保留章节，补充原文后才可继续核验。';
            } else if (review.verdict === 'pass' && !hasFetchedSource(section!, evidence)) {
              review.verdict = 'blocked'; review.reason = '本章尚无实际读取的网页来源，不能仅凭模型审查通过完成归档。';
            }
            persist(() => store.workflow.saveReview(task.id, task.attempt, cycle, review));
            if (review.verdict === 'blocked') blockedThisAttempt.add(section!.id);
          }
          activeCycle = undefined;
        } finally {
          const runtime = this.runtime; this.runtime = undefined;
          await runtime?.close();
        }
      }
      if (this.fatal) throw this.fatal;
      if (this.closed) throw new RequestError('研究服务正在关闭。', 'cancelled');
      if (isCancelled()) throw new RequestError('用户已取消研究任务。', 'cancelled');
      const workflow = persist(() => store.workflow.load(task.id));
      const lightweight = workflow.plan?.version === 2;
      const allEvidence = store.get(task.id)!.evidence;
      const pages = fetchedPages(allEvidence);
      const hasSearchEvidence = allEvidence.some(e => e.tool === 'web_search' && e.result && typeof e.result === 'object'
        && (('summary' in e.result && typeof e.result.summary === 'string' && e.result.summary.trim())
          || ('sources' in e.result && Array.isArray(e.result.sources) && e.result.sources.length > 0)));
      const originalMissing = task.requiresOriginal && (!task.urls.length || task.urls.some(url => !fullyRead(pages, normalizeWebFetchUrl(url))));
      const done = Boolean(workflow.plan) && workflow.sections.every(section => lightweight
        ? section.status === 'written' && section.gaps.length === 0 && section.sources.length > 0
        : section.status === 'approved');
      const reason = originalMissing ? '指定原始资料尚未完整读取；章节、材料和检查点已保存，需补充资料或明确要求继续。'
        : !pages.length && !hasSearchEvidence ? '尚未取得可用的联网资料；已保留研究进度，需补充资料或明确要求继续。'
        : lightweight ? (current.modelCalls >= budget.maxModelCalls || budget.maxModelCalls - current.modelCalls < 2
          ? '本批预算不足以继续完成答复；材料和正文已保存，需明确要求继续。'
          : '答复尚有核心问题缺少依据或有效来源；已有内容已保存，需补充资料或明确要求继续。')
        : current.modelCalls >= budget.maxModelCalls ? '本批模型调用预算用完，尚有章节未完成或未通过审查；已保存检查点，需明确要求继续。'
        : '尚有章节因证据不足未通过审查；已保存检查点，需补充资料或明确要求继续。';
      const hasText = workflow.sections.some(section => section.markdown.trim());
      const report = !originalMissing && (pages.length || hasSearchEvidence) && hasText
        ? assembleResearchReport(task, workflow, done ? 'completed' : 'partial', done ? undefined : reason)
        : { status: 'blocked' as const, reason };
      persist(() => store.finish(task.id, task.attempt, report));
    } catch (error) {
      const userCancelled = this.cancellingTaskId === task.id || store.isCancelled(task.id, task.attempt);
      if (persistenceFailed || this.fatal) throw error;
      if (activeCycle !== undefined) persist(() => store.workflow.failCycle(task.id, task.attempt, activeCycle!,
        userCancelled ? '用户已取消研究任务。'
          : error instanceof MemoryError ? error.message : '调用未确认成功；不自动重复，需检查原始诊断。', !(userCancelled || error instanceof MemoryError)));
      if (userCancelled) cancelledByUser = true;
      // Unknown provider outcomes and invalid contracts stop this attempt, not a paid retry.
      store.finish(task.id, task.attempt, { status: this.closed || userCancelled ? 'interrupted' : 'failed',
        reason: userCancelled ? '用户已取消研究任务。'
          : this.closed ? '服务停止，执行已中断；不会自动重复模型调用。'
          : error instanceof MemoryError ? error.message : '研究调用未成功完成；已有资料和调用记录已保留，需明确要求继续。' });
    } finally {
      fetchReader?.dispose();
      if (this.cancellingTaskId === task.id) this.cancellingTaskId = undefined;
      if (this.activeTask === task.id) this.activeTask = undefined;
    }
    if (!this.closed && !cancelledByUser && options.notify) this.wakeNotifications();
  }

  private async notify(task: ResearchTaskMetadata): Promise<void> {
    if (this.store!.research.notificationObsolete(task.id,task.attempt)) return;
    try { await this.notifyCurrent(task); }
    catch (error) {
      // Expiry or an explicit continuation can race the notification snapshot.
      // Only these known obsolete states may suppress a notification failure.
      if (error instanceof MemoryError && this.store!.research.notificationObsolete(task.id,task.attempt)) return;
      throw error;
    }
  }

  private async notifyCurrent(task: ResearchTaskMetadata): Promise<void> {
    const state = { completed: '已完成', partial: '已有阶段性报告', blocked: '暂时受阻', failed: '执行失败', interrupted: '执行中断', running: '执行中', queued: '排队中' }[task.status];
    let text = `研究 ${task.id}「${shortPlain(task.title,60)}」${state}。`;
    if (task.status === 'completed' || task.status === 'partial') {
      // Summarize the persisted report, not a new independent research/chat call.
      const report = this.store!.research.report(task.id,task.reportVersion!);
      text += `\n报告 v${report.version} 摘要：${shortPlain(report.abstract,240)}`;
      if (task.status === 'partial') {
        const gaps = this.store!.research.workflow.load(task.id).sections.flatMap(section=>section.gaps).join('；');
        text += `\n待补充：${shortPlain(gaps || task.reason || '关键问题仍待核实。',90)}`;
      }
      text += '\n完整报告已保存，需要时可发送文件。';
    } else text += shortPlain(task.reason ?? '可查询清单或明确要求继续。',260);
    const receipt = this.store!.research.reserveNotification(task.id, task.attempt, text);
    if (!receipt.shouldSend) return;
    let stateFailed = false, stateError: unknown;
    const shouldSend = () => {
      try { return !this.closed && !this.fatal && !this.store!.research.notificationObsolete(task.id,task.attempt); }
      catch (error) { stateFailed = true; stateError = error; throw error; }
    };
    let file: { name: string; data: Buffer } | undefined;
    if (process.env.PA_RESEARCH_AUTO_ATTACH_DM === 'true' && task.route.roomType === 'private'
      && task.status === 'completed' && task.reportVersion !== undefined) {
      const attachment = this.store!.research.reportTextAttachment(task.id, task.reportVersion);
      if (attachment.data.length > 0 && attachment.data.length <= 512 * 1024) file = attachment;
    }
    let result: DeliveryResult;
    try { result = await this.send({ route: receipt.route, deliveryMode: 'active', text, plainText: true, ...(file ? { file } : {}) },shouldSend); }
    catch { if (stateFailed) throw stateError; result = { status: 'uncertain' }; }
    this.store!.research.finishDelivery(receipt.deliveryId, result.status,
      result.status === 'sent' ? result.externalMessageId : undefined, result.status === 'sent' ? result.referenceIndex : undefined);
  }
}

function sectionProjection(section: ResearchSection): ResearchSection & { markdownIsTail: boolean } {
  const tail = section.status === 'draft' && [...section.markdown].length > 8000;
  return { ...section, markdown: tail ? [...section.markdown].slice(-8000).join('') : section.markdown, markdownIsTail: tail };
}

function lightweightSectionProjection(section: ResearchSection) {
  const {markdown,markdownIsTail,sources} = sectionProjection(section);
  return {markdown,markdownIsTail,sources};
}

interface Coverage { offset: number; end: number; totalChars: number; contentHash: string }
function rangesCover(ranges: [number, number][], total: number): boolean {
  let end = 0;
  for (const range of [...ranges].sort((a, b) => a[0] - b[0])) { if (range[0] > end) return false; end = Math.max(end, range[1]); }
  return end >= total;
}
function fetchedPages(evidence: ResearchTask['evidence']): { url: string; coverage?: Coverage }[] {
  return evidence.filter(e => e.tool === 'web_fetch' && !e.error && e.result && typeof e.result === 'object'
    && 'url' in e.result && typeof e.result.url === 'string' && 'text' in e.result
    && typeof e.result.text === 'string' && e.result.text.trim()).map(e => e.result as { url: string; coverage?: Coverage });
}
function fullyRead(pages: { url: string; coverage?: Coverage }[], url: string): boolean {
  const ranges = pages.filter(page => page.url === url && page.coverage).map(page => page.coverage!);
  // A source can change between attempts: only merge ranges from identical text.
  for (const hash of new Set(ranges.map(range => range.contentHash))) {
    const document = ranges.filter(range => range.contentHash === hash);
    const total = document[0]!.totalChars;
    let covered = 0;
    for (const range of document.sort((a, b) => a.offset - b.offset)) {
      if (range.offset > covered) break;
      covered = Math.max(covered, range.end);
    }
    if (total > 0 && covered >= total) return true;
  }
  return false;
}
