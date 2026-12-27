import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readConfig } from '../dist/config.js';
import { openRecordedConversation } from '../dist/conversation.js';
import { memoryWords } from '../dist/memory-text.js';
import { decodeMemoryWireResponse, prepareMemoryWireExtraction } from '../dist/memory-wire.js';
import { selectCompressionPrefix } from '../dist/context-compaction.js';
import { assertMemoryOutputFits, memoryOutputBudget } from '../dist/memory-work.js';
import { applyModelPayload, isBailianDeepSeek, supportsImageInput } from '../dist/model-capabilities.js';
import { openConversation } from '../dist/runtime.js';
import { bailianSearchEndpoint } from '../dist/web-search.js';
import { ConversationStore } from '../dist/store.js';
import { buildRemoteSwitchScript } from '../scripts/ops/deploy-release.mjs';
import { conversationContext } from './fixtures/conversation-context.mjs';

function sseReply(res, delta, finishReason, usage) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4.1-flash-1214', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4.1-flash-1214', choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`);
  if (usage) {
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4.1-flash-1214', choices: [], usage })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

test('Bailian 1214 模型识别、DashScope 搜索端点与 config 校验', () => {
  assert.equal(isBailianDeepSeek({ provider: 'bailian', model: 'deepseek-v4.1-flash-1214' }), true);
  assert.equal(isBailianDeepSeek({ provider: 'bailian', model: 'deepseek-v4.1-flash-1017' }), true);
  assert.equal(isBailianDeepSeek({ provider: 'bailian', model: 'deepseek-v4.1-flash' }), true);
  assert.equal(isBailianDeepSeek({ provider: 'bailian', model: 'deepseek-v4-pro' }), true);
  assert.equal(isBailianDeepSeek({ provider: 'bailian', model: 'qwen-max' }), false);
  assert.equal(supportsImageInput({ provider: 'deepseek', model: 'deepseek-flash' }), true);
  assert.equal(supportsImageInput({ provider: 'bailian', model: 'deepseek-v4.1-flash-1214' }), true);
  assert.equal(supportsImageInput({ provider: 'bailian', model: 'deepseek-v4-pro' }), false);
  assert.equal(supportsImageInput({ provider: 'bailian', model: 'deepseek-v4.1-pro-1214' }), false);

  const lowPayload = applyModelPayload(
    { provider: 'bailian', model: 'deepseek-v4.1-flash-1214' },
    { model: 'deepseek-v4.1-flash-1214', thinking: { type: 'disabled' } },
    { thinking: true, maxTokens: 2048, reasoningEffort: 'low' },
  );
  assert.equal(lowPayload.enable_thinking, true);
  assert.equal(lowPayload.reasoning_effort, 'low');
  assert.equal('thinking' in lowPayload, false);

  const offPayload = applyModelPayload(
    { provider: 'bailian', model: 'deepseek-v4.1-flash-1214' },
    { model: 'deepseek-v4.1-flash-1214', reasoning_effort: 'low' },
    { thinking: false, maxTokens: 2048 },
  );
  assert.equal(offPayload.enable_thinking, false);
  assert.equal('reasoning_effort' in offPayload, false);

  assert.equal(
    bailianSearchEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1'),
    'https://dashscope.aliyuncs.com/apps/anthropic/v1/messages',
  );
  assert.equal(
    bailianSearchEndpoint('https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/'),
    'https://ws-abc123.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages',
  );
  assert.equal(bailianSearchEndpoint('https://evil.example.com/compatible-mode/v1'), undefined);

  const baseEnv = {
    PA_PROVIDER: 'bailian',
    PA_MODEL: 'deepseek-v4.1-flash-1214',
    PA_API_KEY: 'test-key',
    PA_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    PA_SEARCH_ENABLED: 'true',
    PA_SEARCH_BUDGET_ID: 'bailian-check',
  };
  const cfg = readConfig({ ...baseEnv, PA_CHAT_THINKING: 'low' });
  assert.equal(cfg.chatThinking, 'low');
  assert.equal(cfg.memory?.compressionIntervalDays, 7);
  assert.equal(cfg.search?.model, 'deepseek-v4.1-flash-1214');

  const disabledPeriodic = readConfig({ ...baseEnv, PA_MEMORY_COMPRESSION_INTERVAL_DAYS: '0' });
  assert.equal(disabledPeriodic.memory?.compressionIntervalDays, 0);

  assert.throws(() => readConfig({ ...baseEnv, PA_CHAT_THINKING: 'ultra' }), /PA_CHAT_THINKING/);
  assert.throws(() => readConfig({ ...baseEnv, PA_MEMORY_COMPRESSION_INTERVAL_DAYS: '-1' }), /PA_MEMORY_COMPRESSION_INTERVAL_DAYS/);
  assert.throws(() => readConfig({ ...baseEnv, PA_MEMORY_COMPRESSION_INTERVAL_DAYS: '366' }), /PA_MEMORY_COMPRESSION_INTERVAL_DAYS/);
});

test('历史消息输出北京时间 sentAt 与跨天/间隔 time_gap，追加消息保持 KV 前缀完全稳定，Topic 带 createdAt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-time-gap-'));
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    sseReply(res, { role: 'assistant', content: '收到。' }, 'stop');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const config = {
    cwd: directory,
    dataDir: join(directory, 'data'),
    provider: 'bailian',
    model: 'deepseek-v4.1-flash-1214',
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    contextWindow: 1000000,
    maxOutputTokens: 512,
    timeoutMs: 5000,
    memory: { enabled: true, maxCalls: 0, timeoutMs: 5000, compressionIntervalDays: 0 },
  };
  const route = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'gap-room' };
  const conv = await openRecordedConversation(config, 'gap-room', route);
  t.after(async () => {
    await conv.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });

  // Record historical messages across multiple days.
  conv.ingest('12月10日的话题', { eventId: 'e1', senderId: 'u1', senderName: '巧克力', sentAt: '2026-12-10T01:40:00Z', modelInputText: '12月10日的话题' });
  conv.ingest('12月12日的6.3发了', { eventId: 'e2', senderId: 'u2', senderName: '佑', sentAt: '2026-12-12T00:52:00Z', modelInputText: '12月12日的6.3发了' });
  conv.ingest('同日五分钟后补充', { eventId: 'e3', senderId: 'u2', senderName: '佑', sentAt: '2026-12-12T00:57:00Z', modelInputText: '同日五分钟后补充' });

  const r1 = await conv.prompt('ds发新版本了吗', {
    eventId: 'e4',
    senderId: 'u2',
    senderName: '佑',
    sentAt: '2026-12-14T12:19:00Z',
    modelInputText: 'ds发新版本了吗',
  });
  conv.acknowledge(r1.deliveryId, 'sent', 'out-1');

  const ctx1 = conversationContext(requests[0]);
  assert.equal(ctx1.messages.length, 3);
  assert.equal(ctx1.messages[0].sentAt, '2026-12-10 09:40');
  assert.equal(ctx1.messages[1].sentAt, '2026-12-12 08:52');
  assert.equal(ctx1.messages[2].sentAt, '2026-12-12 08:57');
  // Only one time_gap between Dec 10 and Dec 12; none between 08:52 and 08:57.
  const gaps1 = ctx1.entries.filter(item => item.type === 'time_gap');
  assert.equal(gaps1.length, 1);
  assert.equal(gaps1[0].from, '2026-12-10 09:40');
  assert.equal(gaps1[0].to, '2026-12-12 08:52');
  assert.match(gaps1[0].gap, /约2天/);

  const r2 = await conv.prompt('再问一句', {
    eventId: 'e5',
    senderId: 'u2',
    senderName: '佑',
    sentAt: '2026-12-14T12:20:00Z',
    modelInputText: '再问一句',
  });
  conv.acknowledge(r2.deliveryId, 'sent', 'out-2');

  const ctx2 = conversationContext(requests[1]);
  assert.ok(ctx2.historyRaw.startsWith(ctx1.historyRaw), 'appending new messages must strictly preserve earlier history bytes');
  const gaps2 = ctx2.entries.filter(item => item.type === 'time_gap');
  assert.ok(gaps2.length >= 2, `expected at least 2 time_gap separators, got ${gaps2.length}`);
  assert.equal(gaps2[1].from, '2026-12-12 08:57');
  assert.equal(gaps2[1].to, '2026-12-14 20:19');
  assert.match(gaps2[1].gap, /约2天/);

  // An archived topic keeps its date in the separate recall slot.
  const store = new ConversationStore(join(config.dataDir, 'pa.sqlite'));
  const topicDb = new DatabaseSync(join(config.dataDir, 'pa.sqlite'));
  topicDb.function('history_tokens', { deterministic: true }, value => memoryWords(String(value ?? '')).join(' '));
  try {
    const convRow = topicDb.prepare('SELECT id FROM conversations LIMIT 1').get();
    topicDb.prepare(`INSERT INTO auto_memory_jobs(id,conversation_id,reason,status,start_seq,end_seq,created_at,pipeline)
      VALUES ('job-topic-1',?,'idle','done',1,1,'2026-11-10T03:15:00.000Z','materials')`).run(convRow.id);
    topicDb.prepare(`INSERT INTO memory_topics(id,conversation_id,job_id,summary,version,content_hash,created_at)
      VALUES ('topic-1',?,'job-topic-1','DeepSeek 新版本与路线图讨论',1,'hash-1','2026-11-10T03:15:00.000Z')`).run(convRow.id);
    const first = topicDb.prepare('SELECT seq,message_id FROM conversation_context_messages WHERE conversation_id=? ORDER BY seq LIMIT 1').get(convRow.id);
    topicDb.prepare('INSERT INTO memory_topic_messages(topic_id,message_id) VALUES (?,?)').run('topic-1', first.message_id);
    topicDb.prepare('UPDATE conversation_context_state SET cursor=?,completed_seq=?,summary=? WHERE conversation_id=?')
      .run(first.seq, first.seq, '先前聊过模型路线图', convRow.id);
    const searchRes = store.autoMemory.searchTopics(String(convRow.id), { text: 'DeepSeek 新版本' });
    assert.equal(searchRes.topics.length, 1);
    assert.equal(searchRes.topics[0].createdAt, '2026-11-10T03:15:00.000Z');
  } finally {
    topicDb.close();
    store.close();
  }

  const r3 = await conv.prompt('DeepSeek 新版本有什么消息', {
    eventId: 'e6',
    senderId: 'u2',
    senderName: '佑',
    sentAt: '2026-12-14T12:21:00Z',
    modelInputText: 'DeepSeek 新版本有什么消息',
  });
  conv.acknowledge(r3.deliveryId, 'sent', 'out-3');
  const memoryMsg = requests[2].messages.find(m => JSON.stringify(m.content).includes('本轮历史线索'));
  assert.ok(memoryMsg, '检索到的旧话题应进入本轮独立历史线索区');
  const memStr = typeof memoryMsg.content === 'string' ? memoryMsg.content : memoryMsg.content.map(p => p.text).join('');
  assert.match(memStr, /"createdAt":"2026-11-10 11:15"/);
  assert.match(memStr, /"topicRef":"T[0-9a-f]{10}"/);
  assert.doesNotMatch(memStr, /sourceMessageIds|sourceRange|job-topic-1/);
});

test('PA_CHAT_THINKING=low 在普通聊天开启轻量思考并在工具续轮保留 reasoning_content', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-chat-thinking-'));
  const requests = [];
  let callIndex = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    callIndex++;
    if (callIndex === 1) {
      sseReply(res, {
        role: 'assistant',
        reasoning_content: '需要先查一下历史记录',
        tool_calls: [{ index: 0, id: 'call_h_1', type: 'function', function: { name: 'read_history', arguments: '{"query":"test"}' } }],
      }, 'tool_calls');
    } else {
      sseReply(res, { role: 'assistant', reasoning_content: '查完直接回答', content: '已完成核对。' }, 'stop');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const config = {
    cwd: directory,
    dataDir: join(directory, 'data'),
    provider: 'bailian',
    model: 'deepseek-v4.1-flash-1214',
    chatThinking: 'low',
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    contextWindow: 1000000,
    maxOutputTokens: 2048,
    timeoutMs: 5000,
  };
  const runtime = await openConversation(config, 'chat-thinking');
  t.after(async () => {
    await runtime.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });

  const answer = await runtime.prompt('帮我查一下', {
    runId: 'think-1',
    companionTools: {
      prepareTurn: plan => ({ prepared: true, mode: plan.mode, saved: [] }),
      readHistory: () => ({ messages: [] }),
    },
  });
  assert.equal(answer, '已完成核对。');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].enable_thinking, true);
  assert.equal(requests[0].reasoning_effort, 'low');
  assert.equal(requests[0].max_tokens, undefined);
  assert.equal(requests[0].max_completion_tokens, undefined);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /硬上限/);
  assert.equal(requests[1].enable_thinking, true);
  assert.equal(requests[1].reasoning_effort, 'low');
  assert.equal(requests[1].max_tokens, undefined);
  assert.equal(requests[1].max_completion_tokens, undefined);
  const assistantTurn = requests[1].messages.find(m => m.role === 'assistant');
  assert.equal(assistantTurn.reasoning_content, '需要先查一下历史记录');
  assert.deepEqual(requests[0].tools, requests[1].tools);
});

test('7天周期自动压缩：满足7天且空闲10分钟触发 interval 压缩，未满周期或活跃期不触发，完成后不重复循环，且与85%容量压缩并行', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-periodic-compact-'));
  const dbPath = join(directory, 'data', 'pa.sqlite');
  const store = new ConversationStore(dbPath);
  let db;
  t.after(async () => {
    db?.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const route = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'periodic-room' };
  const conv = store.ensureConversation('periodic-room', 'unused', route);
  db = new DatabaseSync(dbPath, { readOnly: true });

  const t0 = Date.parse('2026-12-01T00:00:00.000Z');
  const tOld = Date.parse('2026-12-08T00:00:00.000Z');
  const policy7d = { intervalMs: 7 * 86_400_000, idleMs: 600_000 };

  store.recordInbound(conv.id, '第一条旧消息', { eventId: 'm1', senderId: 'u1', sentAt: new Date(t0).toISOString(), modelInputText: '第一条旧消息' });
  store.recordInbound(conv.id, '六天后消息', { eventId: 'm2', senderId: 'u1', sentAt: new Date(tOld - 86_400_000).toISOString(), modelInputText: '六天后消息' });

  // Before 7 days: should not trigger.
  assert.equal(store.autoMemory.reserveCompressionIfDue(conv.id, tOld - 1000, policy7d), undefined);

  // At 7 days, if latest message was only 2 minutes ago (<10 min idle), wait for idle.
  store.recordInbound(conv.id, '刚刚活跃消息', { eventId: 'm3', senderId: 'u1', sentAt: new Date(tOld - 120_000).toISOString(), modelInputText: '刚刚活跃消息' });
  assert.equal(store.autoMemory.reserveCompressionIfDue(conv.id, tOld, policy7d), undefined);
  assert.equal(store.autoMemory.nextPeriodicCompressionAt(conv.id, policy7d), tOld - 120_000 + 600_000);

  // Once 10 min idle has elapsed, periodic interval compression is reserved.
  const dueNow = tOld - 120_000 + 600_000;
  const job = store.autoMemory.reserveCompressionIfDue(conv.id, dueNow, policy7d);
  assert.ok(job);
  assert.equal(job.pipeline, 'compression');
  assert.equal(job.reason, 'interval');
  assert.equal(job.messageIds.length, 2, '周期压缩保留最近完整问答');

  // While job is queued/running, duplicate call returns undefined.
  assert.equal(store.autoMemory.reserveCompressionIfDue(conv.id, dueNow + 60_000, policy7d), undefined);

  // The retained suffix has a separate future deadline.
  const claimed = store.autoMemory.claimNext(conv.id, { owner: 'worker', leaseMs: 60_000, now: Date.now(), pipeline: 'compression' });
  assert.equal(claimed?.id, job.id);
  store.autoMemory.commit(claimed.id, claimed.leaseToken, {
    ignoredMessageIds: [], topics: [], fragments: [], profiles: [],
    contextSummary: { overview: '7天周期压缩摘要', items: [{ kind: 'decision', text: '继续验证', messageIds: [claimed.messageIds[0]] }] },
    retiredTopics: [],
    processedRanges: [{ startOrdinal: 0, endOrdinal: claimed.messageIds.length - 1 }],
  });
  const storedContext = store.autoMemory.conversationContext(conv.id);
  assert.equal(storedContext.summary, '7天周期压缩摘要\ndecision: 继续验证');
  assert.deepEqual(storedContext.contextSummary?.items[0]?.messageIds, [claimed.messageIds[0]]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM context_summary_versions WHERE conversation_id=?').get(conv.id).count, 1);
  assert.equal(storedContext.messages.length, 1, '近期消息仍作为原文上下文');
  assert.equal(store.autoMemory.nextPeriodicCompressionAt(conv.id, policy7d, dueNow),
    tOld - 120_000 + policy7d.intervalMs, '保留尾部时按新最早未压缩消息计算下次周期');

  // Disabled policy (0) never triggers periodic compression, but capacity compression works in parallel.
  const tNew = dueNow + 30 * 86_400_000;
  store.recordInbound(conv.id, '新消息等待容量或禁用测试', { eventId: 'm4', senderId: 'u1', sentAt: new Date(dueNow + 60_000).toISOString(), modelInputText: '新消息等待容量或禁用测试' });
  assert.equal(store.autoMemory.reserveCompressionIfDue(conv.id, tNew, { intervalMs: 0, idleMs: 600_000 }), undefined);
  const capacityJob = store.autoMemory.reserveCompressionBatch(conv.id);
  assert.ok(capacityJob);
  assert.equal(capacityJob.reason, 'capacity');
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM auto_memory_jobs WHERE conversation_id=? AND reason='interval'").get(conv.id).c, 1);
});

test('结构化摘要只接受本批和上一版保留的来源短号', () => {
  const input = {
    memoryVersion: 2, pipeline: 'compression', extractionProtocol: 2, contextProtocol: 1, profileProtocol: 2,
    job: { id: 'wire-job', conversationId: 'wire-room', reason: 'capacity', status: 'running', startSeq: 1, endSeq: 1, messageIds: ['new-id'], attempts: 1 },
    roomType: 'group', messages: [{ id: 'new-id', conversationId: 'wire-room', role: 'user', text: '新增决定', ingestSeq: 1, createdAt: '2026-12-27T00:00:00Z' }],
    profiles: [], previousSummary: 'legacy summary without provenance',
    previousContextSummary: { overview: '旧结构摘要', items: [{ kind: 'background', text: '既有背景', messageIds: ['old-id'] }] },
  };
  const wire = prepareMemoryWireExtraction(input, 100_000);
  const projected = JSON.parse(wire.userContent);
  assert.equal(projected.previousContextSummary.items[0].sources[0], 'm1');
  assert.equal(projected.previousSummary, undefined, '已有结构时不重复发送渲染的摘要文本');
  const decoded = decodeMemoryWireResponse({ overview: '当前摘要', items: [{ kind: 'decision', text: '新增决定', sources: ['m0'] }],
    archive: [{ summary: '已退场主题', sources: ['m1'] }] }, input);
  assert.deepEqual(decoded.contextSummary.items[0].messageIds, ['new-id']);
  assert.deepEqual(decoded.retiredTopics[0].messageIds, ['old-id']);
  assert.throws(() => decodeMemoryWireResponse({ overview: '当前摘要', items: [{ kind: 'decision', text: '捏造', sources: ['m99'] }] }, input));
});

test('交错回复与尚在作答的问题不能被压缩切断，近期问答能自然到期', () => {
  const now = Date.parse('2026-12-27T12:00:00.000Z');
  const msg = (id, role, text, createdAt) => ({ id, role, text, createdAt, sentAt: createdAt, ingestSeq: 1 });
  const normal = [
    msg('old-user', 'user', 'old question', '2026-12-24T12:00:00.000Z'),
    msg('old-ai', 'assistant', 'old answer', '2026-12-24T12:01:00.000Z'),
    msg('recent-user', 'user', 'recent question', '2026-12-27T11:00:00.000Z'),
    msg('recent-ai', 'assistant', 'recent answer', '2026-12-27T11:01:00.000Z'),
  ];
  assert.deepEqual(selectCompressionPrefix(normal, now).map(message => message.id), ['old-user', 'old-ai']);
  const pressured = [...normal.slice(0, 2), msg('large-user', 'user', 'pressuretoken '.repeat(16_100), '2026-12-27T11:00:00.000Z'),
    msg('large-ai', 'assistant', 'pressure answer', '2026-12-27T11:01:00.000Z')];
  assert.deepEqual(selectCompressionPrefix(pressured, now).map(message => message.id), ['old-user', 'old-ai'],
    '单个近期问答跨过16K估算时仍保留整轮，等待硬窗压力或后续完整切点');
  const unanswered = [...normal.slice(0, 2), { ...msg('pending-user', 'user', '等待回答', '2026-12-20T11:00:00.000Z'), runStatus:'running' }];
  assert.deepEqual(selectCompressionPrefix(unanswered, now).map(message => message.id), ['old-user', 'old-ai'],
    '末尾尚未回答的用户消息不能随压缩退场');
  const interleaved = [normal[0], normal[2], {...normal[1],replyToMessageId:'old-user'}, {...normal[3],replyToMessageId:'recent-user'}];
  assert.deepEqual(selectCompressionPrefix(interleaved,now), [], '迟到的回答要与对应问题保留在同一侧');
  assert.equal(selectCompressionPrefix(normal, now+8*86_400_000).length, 4, '近期原文可以自然到期');
});

test('compression 输出预算与软目标提示及发布切换等待就绪校验', () => {
  const cfg = {
    cwd: process.cwd(),
    dataDir: join(tmpdir(), 'unused'),
    provider: 'bailian',
    model: 'deepseek-v4.1-flash-1214',
    apiKey: 'k',
    contextWindow: 1000000,
    maxOutputTokens: 2048,
    timeoutMs: 60000,
    memory: { enabled: true, maxCalls: 0, timeoutMs: 120000, maxOutputTokens: 8192 },
  };
  const budget = memoryOutputBudget(cfg, 'compression');
  assert.equal(budget.summaryCharacters, 8000);
  assert.equal(budget.topicTotalCharacters, 0);

  const wireInput = {
    pipeline: 'compression',
    extractionProtocol: 2,
    contextProtocol: 1,
    profileProtocol: 2,
    outputBudget: budget,
    job: { id: 'j1', conversationId: 'c1', reason: 'interval', status: 'running', startSeq: 1, endSeq: 1, messageIds: ['m1'], attempts: 1 },
    roomType: 'group',
    messages: [{ id: 'm1', conversationId: 'c1', role: 'user', text: 'hi', ingestSeq: 1, createdAt: '2026-12-16T00:00:00Z' }],
    profiles: [],
  };
  assertMemoryOutputFits(wireInput, cfg);
  const prepared = prepareMemoryWireExtraction(wireInput, cfg.contextWindow);
  assert.match(prepared.systemPrompt, /正文最多2000个Unicode字符/);
  assert.match(prepared.systemPrompt, /忽略纯表情包/);
  assert.doesNotMatch(prepared.systemPrompt, /8000/);

  const switchScript = buildRemoteSwitchScript({ sha: 'a'.repeat(40) });
  assert.match(switchScript, /qq-service\/status\.json/);
  assert.match(switchScript, /pa_service_did_not_become_ready/);
  assert.match(switchScript, /ready_waiting_for_mention/);
  assert.equal(switchScript.includes('QQ Gateway READY'), false);
});
