import { posix, resolve } from 'node:path';
import { isCodexReadRefSpec } from './codex-read-project.js';
import { bailianSearchEndpoint, type WebSearchConfig } from './web-search.js';
import type { WebFetchConfig } from './web-fetch.js';
import { parseWebFetchProxyUrl } from './web-fetch-proxy.js';

export type ChatThinkingLevel = 'off' | 'low' | 'medium' | 'high';

export interface PaConfig {
  cwd: string;
  dataDir: string;
  provider: string;
  model: string;
  prepareModel?: string;
  chatThinking?: ChatThinkingLevel;
  apiKey: string;
  baseUrl?: string;
  contextWindow: number;
  maxOutputTokens: number;
  timeoutMs: number;
  tasks?: { maxConcurrent: number };
  loop?: { maxModelCalls: number; maxToolCalls: number };
  memory?: AutoMemoryConfig;
  search?: WebSearchConfig;
  fetch?: WebFetchConfig;
  research?: { enabled: boolean; maxModelCalls: number; maxToolCalls: number; maxSearchCalls: number };
  trending?: { enabled: boolean; groupIds: string[] };
  briefing?: { enabled: boolean; time: string; userIds: string[]; includeTrending: boolean };
  codexRead?: { socketPath: string; projects: Readonly<Record<string, string>> };
  taskCoordinator?: { enabled: boolean };
}

export interface AutoMemoryConfig {
  enabled: boolean;
  /** 0 disables the per-start extraction call limit. */
  maxCalls: number;
  timeoutMs: number;
  maxOutputTokens?: number;
  /** Days before uncompacted conversation context triggers periodic compression; 0 disables it. */
  compressionIntervalDays?: number;
}

export function readDataDir(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return resolve(cwd, env.PA_DATA_DIR?.trim() || '.local/pa');
}

function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name]?.trim();
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} 必须是正整数。`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} 必须是正整数。`);
  return parsed;
}

function nonNegativeInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name]?.trim();
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} 必须是 0（不限次数）或正整数。`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${name} 必须是 0（不限次数）或正整数。`);
  return parsed;
}

function memoryCallLimit(env: NodeJS.ProcessEnv): number {
  const value = env.PA_MEMORY_MAX_CALLS?.trim() || '20';
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('PA_MEMORY_MAX_CALLS 必须为 0（不限次数）或正整数。');
  }
  return parsed;
}

function readCodexRead(env: NodeJS.ProcessEnv): PaConfig['codexRead'] {
  const socketPath = env.PA_CODEX_READ_SOCKET?.trim();
  const registry = env.PA_CODEX_READ_PROJECTS?.trim();
  if (!socketPath && !registry) return undefined;
  if (!socketPath || !registry) throw new Error('PA_CODEX_READ_SOCKET 和 PA_CODEX_READ_PROJECTS 需要同时配置。');
  const legacySocket = env.PA_CODEX_SOCKET?.trim();
  if (!socketPath.startsWith('/') || socketPath.endsWith('/') || socketPath !== posix.normalize(socketPath)
    || Buffer.byteLength(socketPath) > 100 || /[\0\r\n]/.test(socketPath)
    || (legacySocket && socketPath === posix.normalize(legacySocket))) throw new Error('PA_CODEX_READ_SOCKET 需要新的本机 Unix socket 绝对路径。');
  let parsed: unknown;
  try { parsed = JSON.parse(registry); } catch { throw new Error('PA_CODEX_READ_PROJECTS 必须是 JSON 对象。'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.keys(parsed).length) {
    throw new Error('PA_CODEX_READ_PROJECTS 需要至少一个登记项目。');
  }
  for (const [name, commit] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name) || name === 'prototype' || Object.hasOwn(Object.prototype, name)
      || typeof commit !== 'string' || !isCodexReadRefSpec(commit)) {
      throw new Error('登记项目需要简短标识和完整的 40 位小写 Git 提交号、"*" 或 "branch:<分支名>"。');
    }
  }
  return { socketPath, projects: Object.freeze(parsed as Record<string, string>) };
}

export function readConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): PaConfig {
  const provider = env.PA_PROVIDER?.trim();
  const model = env.PA_MODEL?.trim();
  const apiKey = env.PA_API_KEY?.trim();
  const missing = [!provider && 'PA_PROVIDER', !model && 'PA_MODEL', !apiKey && 'PA_API_KEY'].filter(Boolean);
  if (missing.length) {
    throw new Error(`缺少配置：${missing.join('、')}。请复制 .env.example 为 .env 并填写，参见 README。`);
  }
  const rawPrepareModel = env.PA_PREPARE_MODEL?.trim();
  if (rawPrepareModel && !/^[a-zA-Z0-9_.:/-]{1,120}$/.test(rawPrepareModel)) {
    throw new Error('PA_PREPARE_MODEL 格式无效，仅允许 1 到 120 位字母、数字或 _ . : / - 字符。');
  }
  const prepareModel = rawPrepareModel && rawPrepareModel !== model ? rawPrepareModel : undefined;
  const rawChatThinking = env.PA_CHAT_THINKING?.trim() || 'off';
  if (!['off', 'low', 'medium', 'high'].includes(rawChatThinking)) {
    throw new Error('PA_CHAT_THINKING 必须为 off、low、medium 或 high。');
  }
  const chatThinking = rawChatThinking as ChatThinkingLevel;
  const contextWindow = positiveInteger(env, 'PA_CONTEXT_WINDOW', 32768);
  const maxOutputTokens = positiveInteger(env, 'PA_MAX_OUTPUT_TOKENS', 2048);
  const timeoutMs = positiveInteger(env, 'PA_TIMEOUT_MS', 60000);
  const maxConcurrentTasks = positiveInteger(env, 'PA_MAX_CONCURRENT_TASKS', 2);
  if (maxConcurrentTasks > 16) throw new Error('PA_MAX_CONCURRENT_TASKS 必须在 1 到 16 之间。');
  const loop = { maxModelCalls: positiveInteger(env, 'PA_LOOP_MAX_MODEL_CALLS', 6),
    maxToolCalls: positiveInteger(env, 'PA_LOOP_MAX_TOOL_CALLS', 8) };
  const researchFlag = env.PA_RESEARCH_ENABLED?.trim() || 'true';
  if (!['true', 'false'].includes(researchFlag)) throw new Error('PA_RESEARCH_ENABLED 必须为 true 或 false。');
  const research = { enabled: researchFlag === 'true',
    maxModelCalls: positiveInteger(env, 'PA_RESEARCH_MAX_MODEL_CALLS', 16),
    maxToolCalls: positiveInteger(env, 'PA_RESEARCH_MAX_TOOL_CALLS', 24),
    maxSearchCalls: positiveInteger(env, 'PA_RESEARCH_MAX_SEARCH_CALLS', 6) };
  if (research.maxModelCalls < 2 || research.maxModelCalls > 50 || research.maxToolCalls > 100
    || research.maxSearchCalls > research.maxToolCalls) throw new Error('研究预算要求模型2到50次、工具最多100次、搜索不超过工具次数。');
  if (maxOutputTokens >= contextWindow) {
    throw new Error('PA_MAX_OUTPUT_TOKENS 必须小于 PA_CONTEXT_WINDOW。');
  }
  if (timeoutMs > 2147483647) throw new Error('PA_TIMEOUT_MS 超出 Node 定时器范围。');
  const baseUrl = env.PA_BASE_URL?.trim();
  const codexRead = readCodexRead(env);
  const taskCoordinatorFlag = env.PA_TASK_COORDINATOR_ENABLED?.trim() || 'false';
  if (!['true', 'false'].includes(taskCoordinatorFlag)) throw new Error('PA_TASK_COORDINATOR_ENABLED 必须为 true 或 false。');
  // Pi treats these Vertex values as ADC selectors, rather than explicit API keys.
  if (!baseUrl && provider === 'google-vertex'
    && (apiKey === 'gcp-vertex-credentials' || /^<[^>]+>$/.test(apiKey!))) {
    throw new Error('内置 google-vertex 仅允许显式 API 密钥，不能使用 ADC 标记或占位密钥。');
  }
  if (baseUrl) {
    let url: URL;
    try { url = new URL(baseUrl); } catch { throw new Error('PA_BASE_URL 必须是有效的 HTTP(S) 地址。'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('PA_BASE_URL 必须是 HTTP(S) 地址，且不能包含账号、密码、查询参数或片段。');
    }
  }
  return {
    cwd: resolve(cwd),
    dataDir: readDataDir(env, cwd),
    provider: provider!,
    model: model!,
    ...(prepareModel ? { prepareModel } : {}),
    ...(chatThinking !== 'off' ? { chatThinking } : {}),
    apiKey: apiKey!,
    ...(baseUrl ? { baseUrl } : {}),
    contextWindow,
    maxOutputTokens,
    timeoutMs,
    tasks: { maxConcurrent: maxConcurrentTasks },
    loop,
    research,
    trending: readTrendingConfig(env),
    briefing: readBriefingConfig(env),
    ...(codexRead ? { codexRead } : {}),
    ...(taskCoordinatorFlag === 'true' ? { taskCoordinator: { enabled: true } } : {}),
    memory: readAutoMemoryConfig(env),
    search: readWebSearchConfig(env, provider!, baseUrl),
    fetch: readWebFetchConfig(env),
  };
}

export function readTrendingConfig(env:NodeJS.ProcessEnv):NonNullable<PaConfig['trending']> {
  const flag=env.PA_TRENDING_ENABLED?.trim()||'false';
  if(!['true','false'].includes(flag))throw new Error('PA_TRENDING_ENABLED 必须为 true 或 false。');
  const groupIds=[...new Set((env.PA_TRENDING_GROUP_IDS??'').split(',').map(id=>id.trim()).filter(Boolean))];
  const allowed=new Set((env.PA_QQ_ALLOWED_GROUPS??'').split(',').map(id=>id.trim()).filter(Boolean));
  if(flag==='true'&&(!groupIds.length||groupIds.some(id=>!allowed.has(id))))
    throw new Error('开启 Trending 需要显式 PA_TRENDING_GROUP_IDS，且必须是 PA_QQ_ALLOWED_GROUPS 的非空子集。');
  return {enabled:flag==='true',groupIds};
}

export function readBriefingConfig(env: NodeJS.ProcessEnv): NonNullable<PaConfig['briefing']> {
  const flag = env.PA_BRIEFING_ENABLED?.trim() || 'false';
  if (!['true', 'false'].includes(flag)) throw new Error('PA_BRIEFING_ENABLED 必须为 true 或 false。');
  const time = env.PA_BRIEFING_TIME?.trim() || '09:00';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error('PA_BRIEFING_TIME 必须是 24 小时制 HH:mm 格式（例如 09:00）。');
  }
  const userIds = [...new Set((env.PA_BRIEFING_USER_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean))];
  if (flag === 'true' && userIds.length && env.PA_QQ_ALLOWED_USERS !== undefined) {
    const allowedUsers = new Set(env.PA_QQ_ALLOWED_USERS.split(',').map(id => id.trim()).filter(Boolean));
    if (userIds.some(id => !allowedUsers.has(id))) {
      throw new Error('PA_BRIEFING_USER_IDS 必须是 PA_QQ_ALLOWED_USERS 的子集。');
    }
  }
  const includeTrendingFlag = env.PA_BRIEFING_INCLUDE_TRENDING?.trim() || 'true';
  if (!['true', 'false'].includes(includeTrendingFlag)) {
    throw new Error('PA_BRIEFING_INCLUDE_TRENDING 必须为 true 或 false。');
  }
  return {
    enabled: flag === 'true',
    time,
    userIds,
    includeTrending: includeTrendingFlag === 'true',
  };
}

export function readWebFetchConfig(env: NodeJS.ProcessEnv): WebFetchConfig {
  const flag = env.PA_FETCH_ENABLED?.trim() || 'false';
  if (!['true', 'false'].includes(flag)) throw new Error('PA_FETCH_ENABLED 必须为 true 或 false。');
  const publicDns = env.PA_FETCH_PUBLIC_DNS?.trim() || 'false';
  if (!['true', 'false'].includes(publicDns)) throw new Error('PA_FETCH_PUBLIC_DNS 必须为 true 或 false。');
  const proxyUrl = env.PA_FETCH_PROXY_URL?.trim();
  if (proxyUrl) {
    try { parseWebFetchProxyUrl(proxyUrl); }
    catch { throw new Error('PA_FETCH_PROXY_URL 必须是无认证、路径、查询参数或片段的 HTTP 地址。'); }
  }
  const config: WebFetchConfig = { enabled: flag === 'true',
    publicDns: publicDns === 'true',
    ...(proxyUrl ? { proxyUrl } : {}),
    timeoutMs: positiveInteger(env, 'PA_FETCH_TIMEOUT_MS', 15000),
    maxResponseBytes: positiveInteger(env, 'PA_FETCH_MAX_BYTES', 1048576),
    maxTextChars: positiveInteger(env, 'PA_FETCH_MAX_CHARS', 8000) };
  if (config.timeoutMs > 30000 || config.maxResponseBytes > 1048576 || config.maxTextChars > 16000) {
    throw new Error('网页抓取配置超出允许范围。');
  }
  return config;
}

export function readWebSearchConfig(env: NodeJS.ProcessEnv, provider: string, baseUrl?: string): WebSearchConfig {
  const flag = env.PA_SEARCH_ENABLED?.trim() || 'false';
  if (!['true', 'false'].includes(flag)) throw new Error('PA_SEARCH_ENABLED 必须为 true 或 false。');
  const budgetId = env.PA_SEARCH_BUDGET_ID?.trim() || '';
  if (flag === 'true' && (!/^[a-zA-Z0-9_-]{1,80}$/.test(budgetId)
    || !(provider === 'bailian' ? bailianSearchEndpoint(baseUrl)
      : provider === 'deepseek' && (!baseUrl || /^https:\/\/api\.deepseek\.com\/?(?:v1\/?)?$/.test(baseUrl))))) {
    throw new Error('搜索需官方 DeepSeek 或已支持的百炼地址（dashscope.aliyuncs.com / 北京工作空间）及明确的 PA_SEARCH_BUDGET_ID；密钥不会跨供应商发送。');
  }
  const result: WebSearchConfig = { enabled: flag === 'true', budgetId,
    model: env.PA_SEARCH_MODEL?.trim() || (provider === 'bailian' ? 'deepseek-v4.1-flash-1214' : 'deepseek-flash'),
    maxRequests: nonNegativeInteger(env, 'PA_SEARCH_MAX_REQUESTS', 0),
    maxUses: nonNegativeInteger(env, 'PA_SEARCH_MAX_USES', 0),
    maxTokens: positiveInteger(env, 'PA_SEARCH_MAX_TOKENS', 2048),
    timeoutMs: positiveInteger(env, 'PA_SEARCH_TIMEOUT_MS', 60000),
    maxResults: positiveInteger(env, 'PA_SEARCH_MAX_RESULTS', 5) };
  if (result.maxRequests > 100 || result.maxUses > 5 || result.maxTokens > 4096
    || result.timeoutMs > 120000 || result.maxResults > 10 || !/^[a-zA-Z0-9_.-]{1,100}$/.test(result.model)) {
    throw new Error('搜索预算、模型或结果上限超出支持范围。');
  }
  return result;
}

export function readAutoMemoryConfig(env: NodeJS.ProcessEnv): AutoMemoryConfig {
  const flag = env.PA_MEMORY_ENABLED?.trim() || 'false';
  if (!['true', 'false'].includes(flag)) throw new Error('PA_MEMORY_ENABLED 必须为 true 或 false。');
  const compressionIntervalDays = nonNegativeInteger(env, 'PA_MEMORY_COMPRESSION_INTERVAL_DAYS', 7);
  if (compressionIntervalDays > 365) {
    throw new Error('PA_MEMORY_COMPRESSION_INTERVAL_DAYS 后台记忆周期压缩天数不能超过365天。');
  }
  const result: AutoMemoryConfig = { enabled: flag === 'true',
    maxCalls: memoryCallLimit(env),
    timeoutMs: positiveInteger(env, 'PA_MEMORY_TIMEOUT_MS', 120000),
    maxOutputTokens: positiveInteger(env, 'PA_MEMORY_MAX_OUTPUT_TOKENS', 8192),
    compressionIntervalDays };
  if (result.timeoutMs > 2147483647) throw new Error('后台记忆超时配置超出范围。');
  return result;
}
