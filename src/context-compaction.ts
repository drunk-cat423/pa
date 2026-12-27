import type { AutoMemoryMessage, ContextSummary, ContextSummaryItem, RetiredTopic } from './auto-memory-types.js';

export const CONTEXT_COMPACTION_LIMITS = {
  recentMs: 24 * 60 * 60 * 1000,
  recentEstimatedTokens: 16_000,
  summaryCharacters: 8_000,
  itemCount: 80,
  archiveCount: 40,
  archiveCharacters: 2_000,
  sourcesPerItem: 32,
  summarySources: 256,
  archiveSources: 128,
} as const;

function isSummaryKind(value: string): value is ContextSummaryItem['kind'] {
  switch (value) {
    case 'background': case 'proposal': case 'decision': case 'open': case 'shared': case 'correction': return true;
    default: return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function topicSlot(slot: unknown): { slot?: number } {
  if (slot === undefined) return {};
  if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0 || slot >= CONTEXT_COMPACTION_LIMITS.itemCount) {
    throw new Error('同源事项编号越界。');
  }
  return {slot};
}

export function topicSourceKey(item: {messageIds: string[]; slot?: number}): string {
  return JSON.stringify([item.slot ?? 0, [...item.messageIds].sort()]);
}

export function renderContextSummary(summary: ContextSummary): string {
  return [summary.overview, ...summary.items.map(item => `${item.kind}: ${item.text}`)].filter(Boolean).join('\n');
}

export function validateContextSummary(value: unknown, knownMessageIds: ReadonlySet<string>): ContextSummary {
  if (!isRecord(value)) throw new Error('结构化续聊摘要无效。');
  const object = value;
  if (Object.keys(object).some(key => !['overview', 'items'].includes(key))
    || typeof object.overview !== 'string' || !object.overview.trim()
    || [...object.overview].length > CONTEXT_COMPACTION_LIMITS.summaryCharacters
    || !Array.isArray(object.items) || object.items.length > CONTEXT_COMPACTION_LIMITS.itemCount) {
    throw new Error('结构化续聊摘要无效。');
  }
  let sourceCount = 0;
  let characters = [...object.overview].length;
  const items: ContextSummaryItem[] = object.items.map(value => {
    if (!isRecord(value)) throw new Error('结构化摘要条目无效。');
    const item = value;
    if (Object.keys(item).some(key => !['kind', 'text', 'messageIds', 'slot'].includes(key))
      || typeof item.kind !== 'string' || !isSummaryKind(item.kind)
      || typeof item.text !== 'string' || !item.text.trim() || [...item.text].length > 2_000
      || !Array.isArray(item.messageIds) || !item.messageIds.length || item.messageIds.length > CONTEXT_COMPACTION_LIMITS.sourcesPerItem
      || item.messageIds.some(id => typeof id !== 'string' || !knownMessageIds.has(id))
      || new Set(item.messageIds).size !== item.messageIds.length) throw new Error('结构化摘要条目或来源无效。');
    sourceCount += item.messageIds.length;
    characters += [...item.text].length;
    if (sourceCount > CONTEXT_COMPACTION_LIMITS.summarySources) throw new Error('结构化摘要来源超过输出预算。');
    if (characters > CONTEXT_COMPACTION_LIMITS.summaryCharacters) throw new Error('结构化摘要总字符数超过输出预算。');
    return { kind: item.kind, text: item.text, ...topicSlot(item.slot), messageIds: item.messageIds.filter((id): id is string => typeof id === 'string') };
  });
  return { overview: object.overview, items };
}

export function validateRetiredTopics(value: unknown, knownMessageIds: ReadonlySet<string>): RetiredTopic[] {
  if (!Array.isArray(value) || value.length > CONTEXT_COMPACTION_LIMITS.archiveCount) throw new Error('压缩归档条目无效。');
  let characters = 0;
  let sources = 0;
  return value.map(value => {
    if (!isRecord(value)) throw new Error('压缩归档条目无效。');
    const item = value;
    if (Object.keys(item).some(key => !['summary', 'messageIds', 'slot'].includes(key))
      || typeof item.summary !== 'string' || !item.summary.trim() || [...item.summary].length > 1_000
      || !Array.isArray(item.messageIds) || !item.messageIds.length || item.messageIds.length > CONTEXT_COMPACTION_LIMITS.sourcesPerItem
      || item.messageIds.some(id => typeof id !== 'string' || !knownMessageIds.has(id))
      || new Set(item.messageIds).size !== item.messageIds.length) throw new Error('压缩归档来源无效。');
    characters += [...item.summary].length;
    sources += item.messageIds.length;
    if (characters > CONTEXT_COMPACTION_LIMITS.archiveCharacters) throw new Error('压缩归档超过输出预算。');
    if (sources > CONTEXT_COMPACTION_LIMITS.archiveSources) throw new Error('压缩归档来源超过输出预算。');
    return { summary: item.summary, ...topicSlot(item.slot), messageIds: [...item.messageIds] as string[] };
  });
}

export function validateCompressionOutput(
  summaryValue: unknown, archiveValue: unknown, knownMessageIds: ReadonlySet<string>,
  options: { counts?: unknown; steps?: number; maxCharacters?: number } = {},
): { contextSummary: ContextSummary; retiredTopics: RetiredTopic[] } {
  const contextSummary = validateContextSummary(summaryValue, knownMessageIds);
  if (!Array.isArray(archiveValue)) throw new Error('压缩归档清单无效。');
  const counts = options.counts ?? [archiveValue.length];
  if (!Array.isArray(counts) || counts.length !== (options.steps ?? 1) || counts.length < 1
    || counts.some(n => !Number.isSafeInteger(n) || n < 0 || n > CONTEXT_COMPACTION_LIMITS.archiveCount)
    || counts.reduce((sum,n) => sum + n, 0) !== archiveValue.length) throw new Error('压缩归档分步回执不完整。');

  const retiredTopics: RetiredTopic[] = [];
  const claimed = new Set(contextSummary.items.map(topicSourceKey));
  let lastCharacters = 0;
  for (const count of counts) {
    const step = validateRetiredTopics(archiveValue.slice(retiredTopics.length,retiredTopics.length+count), knownMessageIds);
    lastCharacters = 0;
    for (const topic of step) {
      const key = topicSourceKey(topic);
      if (claimed.has(key)) throw new Error('同一事项不能重复归档或同时留在摘要中。');
      claimed.add(key);
      retiredTopics.push(topic);
      lastCharacters += [...topic.summary].length;
    }
  }
  const limit = Math.min(CONTEXT_COMPACTION_LIMITS.summaryCharacters, options.maxCharacters ?? Infinity);
  if ([...renderContextSummary(contextSummary)].length + lastCharacters > limit) {
    throw new Error('结构化摘要和归档超过本步骤的输出预算。');
  }
  return {contextSummary,retiredTopics};
}

type BoundaryMessage = {
  id: string; role: string; textLength: number; createdAt: string; sentAt?: string; replyToMessageId?: string; runStatus?: string;
};

export function selectCompressionPrefix(messages: readonly AutoMemoryMessage[], now: number): AutoMemoryMessage[] {
  return messages.slice(0,selectCompressionBoundary(messages.map(message => ({...message,textLength:message.text.length})), now));
}

export function selectCompressionBoundary(messages: readonly BoundaryMessage[], now: number): number {
  if (!Number.isSafeInteger(now)) return 0;
  const cutoff = now - CONTEXT_COMPACTION_LIMITS.recentMs;
  const earliest = messages.findIndex(message => message.role === 'user' &&
    (message.runStatus === 'running' || Date.parse(message.sentAt ?? message.createdAt) >= cutoff));
  if (earliest < 0) return messages.length;

  const positions = new Map(messages.map((message,index) => [message.id,index]));
  let cut = messages.length;
  let earliestQuestionForRetainedAnswers = cut;
  let estimate = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    estimate += message.textLength + 96;
    if (message.replyToMessageId) earliestQuestionForRetainedAnswers = Math.min(earliestQuestionForRetainedAnswers, positions.get(message.replyToMessageId) ?? index);
    if (message.role !== 'user' || index > earliestQuestionForRetainedAnswers) continue;
    if (cut < messages.length && estimate > CONTEXT_COMPACTION_LIMITS.recentEstimatedTokens) break;
    cut = index;
    if (index <= earliest) break;
  }
  return cut;
}
