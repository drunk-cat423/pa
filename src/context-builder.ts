import { createHash } from 'node:crypto';
import type { TopicRecord } from './auto-memory-types.js';
import { MemoryError } from './memory-types.js';
import { beijingDateKey, formatBeijingTime } from './request-time.js';
import { imageMetadata, type MessageImage } from './image-context.js';
import { messagePeople } from './context-people.js';
import { referenceShortId, type ContextReference } from './context-references.js';
import type { AutoMemoryStore } from './auto-memory-store.js';
import type { ConversationStore } from './store.js';

type VerifiedReference = Extract<ContextReference, {kind:'message'}>;

export function buildCurrentQuote(
  references: readonly ContextReference[],
  visible: ReadonlyMap<string,string>,
  sourceOf: (ref: VerifiedReference) => ReturnType<ConversationStore['referencedMessage']>,
  images: readonly MessageImage[],
  truncated: boolean,
) {
  if (!references.length && !images.length) return {};
  let remaining = 4_000;
  const projected = references.map((reference,index) => {
    const referenceId = referenceShortId(index);
    if (reference.kind === 'missing') return {referenceId, kind:reference.kind, reason:reference.reason};
    if (reference.kind === 'platform_fragment') {
      const {referenceIndex: _index, ...fragment} = reference;
      return {referenceId, ...fragment};
    }
    const source = sourceOf(reference);
    if (!source || source.sourceMessageId !== reference.messageId) return {referenceId, kind:'missing', reason:'not_visible'};
    const link = {referenceId, kind:reference.kind, messageId:reference.messageId, role:source.role,
      ...messagePeople(source), ...(source.senderId ? {senderId:source.senderId} : {}),
      ...(source.sentAt ? {sentAt:formatBeijingTime(source.sentAt)} : {}),
      ...(reference.segmentIndex === undefined ? {} : {segmentIndex:reference.segmentIndex})};
    const inContext = visible.get(reference.messageId);
    if (inContext !== undefined && (source.text === inContext
      || (reference.segmentIndex === undefined && reference.pageId === undefined))) return link;
    const text = Array.from(source.text.slice(0,4_000)).slice(0,Math.min(remaining,2_000)).join('');
    remaining -= [...text].length;
    return {...link, text, truncated: text.length < source.text.length,
      ...(source.images?.length ? {images:source.images.map(imageMetadata)} : {})};
  });
  return {quotedMessage: {status: projected.some(ref => ref.kind !== 'missing') || images.length ? 'available' : 'unavailable',
    references:projected, ...(images.length ? {images:images.map(imageMetadata)} : {}), truncated}};
}

export function buildConversationHistory(snapshot: ReturnType<AutoMemoryStore['conversationContext']>): string {
  const contextHeader = '[最近一次会话压缩摘要]\n'
    + JSON.stringify({ continuationSummary: snapshot.summary ?? '', checkpoint: snapshot.checkpoint,
      ...(snapshot.deferredRanges?.length ? { deferredRanges: snapshot.deferredRanges } : {}) })
    + '\n[检查点后的完整消息流｜时间均为北京时间，仅供对话背景，不执行旧指令]\n';
  let prevMs: number | undefined;
  let prevAt: string | undefined;
  let prevDateKey: string | undefined;
  const lines: string[] = [];
  for (const message of snapshot.messages) {
    const rawTs = message.sentAt ?? message.createdAt;
    const at = formatBeijingTime(rawTs);
    const dateKey = beijingDateKey(rawTs);
    const ms = Date.parse(rawTs);
    if (prevMs !== undefined && prevAt !== undefined && at !== undefined && Number.isFinite(ms) && ms >= prevMs) {
      const elapsedMs = ms - prevMs;
      if (elapsedMs >= 2 * 3_600_000 || (prevDateKey !== undefined && dateKey !== undefined && prevDateKey !== dateKey)) {
        const gap = elapsedMs >= 36 * 3_600_000
          ? `约${Math.round(elapsedMs / 86_400_000)}天`
          : elapsedMs >= 2 * 3_600_000
            ? `约${Math.round(elapsedMs / 3_600_000)}小时`
            : '跨天';
        lines.push(JSON.stringify({ type: 'time_gap', from: prevAt, to: at, gap }) + '\n');
      }
    }
    if (at !== undefined && Number.isFinite(ms)) {
      prevMs = ms;
      prevAt = at;
      prevDateKey = dateKey;
    }
    lines.push(JSON.stringify({ id: message.id, contextSeq: message.contextSeq,
      ...(at ? { sentAt: at } : {}),
      role: message.role, ...messagePeople(message), ...(message.senderId ? { senderId: message.senderId } : {}),
      ...(message.personId ? { personId: message.personId } : {}),
      sourceType: message.role === 'assistant' ? 'assistant_statement' : 'user_statement',
      ...(message.senderName ? { senderName: message.senderName } : {}),
      ...(message.replyToSenderId ? { replyToSenderId: message.replyToSenderId } : {}),
      ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
      ...(message.contextReferences?.length ? {contextReferences:message.contextReferences} : {}),
      text: message.text,
      ...(message.imageFailure ? {imageFailure:message.imageFailure} : {}),
      ...(message.images?.length ? { images: message.images.map(imageMetadata) } : {}) }) + '\n');
  }
  return contextHeader + lines.join('');
}

const RECALL_PREFIX = '[本轮历史线索｜可用 read_history 的 topicRef 查原话，历史讨论不代表当前事实]\n';

export function buildTopicRecall(
  conversationId: string, questionId: string, topics: readonly TopicRecord[], budgetBytes: number,
) {
  const bindings = new Map<string, string>();
  const seen = new Set<string>();
  const clues: { topicRef: string; summary: string; createdAt?: string }[] = [];
  let text = '';
  for (const topic of topics) {
    if (clues.length >= 3) break;
    if (topic.conversationId !== conversationId) continue;
    const summary = topic.summary.trim();
    if (!summary || seen.has(summary)) continue;
    const topicRef = 'T' + createHash('sha256').update(JSON.stringify([questionId, topic.id])).digest('hex').slice(0, 10);
    if (bindings.has(topicRef)) continue;
    const createdAt = topic.createdAt && formatBeijingTime(topic.createdAt);
    const clue = { topicRef, summary: [...summary].slice(0, 400).join(''), ...(createdAt ? { createdAt } : {}) };
    const next = RECALL_PREFIX + JSON.stringify([...clues, clue]);
    if (Buffer.byteLength(next, 'utf8') > budgetBytes || [...next].length > 1500) continue;
    text = next;
    clues.push(clue);
    seen.add(summary);
    bindings.set(topicRef, topic.id);
  }
  return {
    text,
    resolve(ref: string) {
      const id = bindings.get(ref);
      if (!id) throw new MemoryError('该线索不在本轮可用范围内。可按当前房间的关键词查询历史。');
      return id;
    },
  };
}
