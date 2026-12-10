import type { WebFetchReader } from './web-fetch-reader.js';
import type { MaterialReadParams } from './research-material-reader.js';

/** Foreground tools deliberately carry no caller-controlled identity or filesystem path. */
export type ResearchToolName = 'create_research' | 'list_research' | 'read_research' | 'send_research_report' | 'continue_research' | 'archive_research' | 'cancel_research';
export interface ResearchToolContext {
  target?: { kind: string; sourceMessageId?: string; urls: readonly string[] };
  execute(name: ResearchToolName, params: unknown): Promise<unknown>;
}

export const RESEARCH_USAGE_PROMPT = `【研究】默认直答可搜；复杂/含链非建任务。仅明确后台出报告或续接设intent=research调create_research/continue_research(提醒/待办/定时研究勿入或即执行，不清先问)。入队按回执简认不先搜抓，多项同批逐入不虚报，数量状态版本须查。后台轻比不扩源码审计；goal仅带必需背景(含PA约束)，勿编现状或塞无关聊/画像。查现清单list_research不传date(明示传北京date)，按person_id查本人跨室勿自称并。支持#短号/短前缀(>=6位hex)与/research(或/研究)查清单、摘要、cancel取消、file领文件。报告发本室；讨论先定id按需read_research(不当事实)；失败草稿draft=true不重开，缺失实说。对象以target及当前问为准(勿被他链替，“这个/刚才”优先本人，不明先问，被拒修正)。索文件send_research_report(默认txt，仅sent算收，uncertain不称成且不重试)。续同题continue_research(requirements带全新增，完成必填，败不自费试；新版替旧正文，旧不可读发；无关另建)。移先定id调archive_research(运行禁移，资料留，非永久删除)；取消调cancel_research按回执认。工具无文件/终端/服务器权限。`;

const id = { type: 'string', minLength: 1, maxLength: 100 };
const version = { type: 'integer', minimum: 1 };
export const RESEARCH_TOOL_SPECS = [
  { name: 'create_research', label: '创建后台研究', description: '明确后台出报告入队；key稳定；须严格总结原文设requiresOriginal=true。',
    parameters: { type: 'object', properties: { key: { type: 'string', minLength: 1, maxLength: 80 }, title: { type: 'string', minLength: 1, maxLength: 200 },
      goal: { type: 'string', minLength: 1, maxLength: 4000 }, urls: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 2000 } },
      requiresOriginal: { type: 'boolean' } }, required: ['key', 'title', 'goal'], additionalProperties: false } },
  { name: 'list_research', label: '查询研究清单', description: '查本人跨室研究；date为YYYY-MM-DD(今天须传)，不传查全；query/offset检索翻页。',
    parameters: { type: 'object', properties: { date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, query: { type: 'string', maxLength: 500 },
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, additionalProperties: false } },
  { name: 'read_research', label: '读取研究报告', description: '按id读报告片段(默认最新，旧正式版不可读)；nextOffset续读，勿冒充全文。',
    parameters: { type: 'object', properties: { id, version, draft: { type: 'boolean', description: 'true读最新草稿' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 6000 } }, required: ['id'], additionalProperties: false } },
  { name: 'send_research_report', label: '发送报告文件', description: '发最新报告(默认txt可选md)；同消息同版限一次，依sent/rejected/uncertain确认。',
    parameters: { type: 'object', properties: { id, version, format: { type: 'string', enum: ['txt', 'md'] } }, required: ['id'], additionalProperties: false } },
  { name: 'continue_research', label: '继续研究任务', description: '续研同题(已完成必填requirements)；生新版替旧正文；key稳定。',
    parameters: { type: 'object', properties: { id, key: { type: 'string', minLength: 1, maxLength: 80 },
      requirements: { type: 'string', minLength: 1, maxLength: 4000 } }, required: ['id', 'key'], additionalProperties: false } },
  { name: 'archive_research', label: '从清单移除研究任务', description: '归档隐藏已结束本人任务(运行中拒)；资料留，非永久删除。',
    parameters: { type: 'object', properties: { id }, required: ['id'], additionalProperties: false } },
  { name: 'cancel_research', label: '取消研究任务', description: '取消本人排队/进行中研究(已结束不取)；按回执认。',
    parameters: { type: 'object', properties: { id }, required: ['id'], additionalProperties: false } },
] as const;

export interface ResearchRuntimeEvent {
  modelCalls: number;
  toolCalls: number;
  searchCalls: number;
  kind: 'model_request' | 'tool_start' | 'tool_result';
  tool?: string;
  input?: unknown;
  result?: unknown;
  error?: string;
}
export interface ResearchRuntimeOptions {
  phase?: 'plan' | 'collect' | 'write' | 'review';
  systemPrompt?: string;
  /** Lightweight collection only; projects older persisted tool bodies on the wire. */
  compactResearchContext?: boolean;
  resolveMaterialReference?(tool: string, input: unknown, result: unknown): { id: string } | undefined;
  materialReadProtocol?: 'body-v1';
  readMaterial?(params: MaterialReadParams, maxResultBytes: number): unknown | Promise<unknown>;
  /** Owned by the task attempt; its document cache and cursors outlive one cycle. */
  fetchReader?: WebFetchReader;
  maxToolCalls?: number;
  maxSearchCalls: number;
  record(event: ResearchRuntimeEvent): void;
  onFinalResponse?(response: { stopReason: string }): void;
}

// Minimal fallback exports kept for runtime.ts until phase-less call paths are retired.
export const RESEARCH_STAGE_PROMPT = `你是后台研究阶段执行器，仅依据已提供材料完成当前阶段，不虚构来源或权限。`;

export const RESEARCH_WORKER_PROMPT = RESEARCH_STAGE_PROMPT;
