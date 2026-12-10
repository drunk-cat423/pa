import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BriefingService } from '../dist/briefing-service.js';
import { BriefingStore, briefingRouteKey } from '../dist/briefing-store.js';
import { ChannelHarness, channelConversationKey } from '../dist/channel-harness.js';
import { readBriefingConfig, readConfig } from '../dist/config.js';
import { ConversationStore } from '../dist/store.js';
import { TaskCoordinatorStore } from '../dist/task-coordinator/store.js';
import { TrendingStore } from '../dist/trending-store.js';
import { conversationMessages } from './fixtures/turn-preparation.mjs';

const dmRoute = { channel: 'qq', accountId: 'bot', roomType: 'private', roomId: 'user-1' };
const dmRoute2 = { channel: 'qq', accountId: 'bot', roomType: 'private', roomId: 'user-2' };
const groupRoute = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'group-1' };

const bjMs = (day, hhmmss) => Date.parse(`${day}T${hhmmss}+08:00`);

function ownerKeyFor(route, senderId = route.roomId) {
  return createHash('sha256')
    .update(JSON.stringify([route.channel, route.accountId, route.roomType, route.roomId, senderId]))
    .digest('hex');
}

function makeTempFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-briefing-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) {
      await close();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    track(close) {
      closers.push(close);
    },
  };
}

test('readBriefingConfig 校验默认值、时间格式、用户白名单和 Trending 开关', () => {
  const baseEnv = { PA_PROVIDER: 'bailian', PA_MODEL: 'qwen', PA_API_KEY: 'test-key' };
  const defaults = readConfig(baseEnv);
  assert.deepEqual(defaults.briefing, {
    enabled: false,
    time: '09:00',
    userIds: [],
    includeTrending: true,
  });

  const custom = readBriefingConfig({
    PA_BRIEFING_ENABLED: 'true',
    PA_BRIEFING_TIME: '07:15',
    PA_BRIEFING_USER_IDS: ' u1, u2 , u1 ',
    PA_BRIEFING_INCLUDE_TRENDING: 'false',
    PA_QQ_ALLOWED_USERS: 'u1,u2,u3',
  });
  assert.deepEqual(custom, {
    enabled: true,
    time: '07:15',
    userIds: ['u1', 'u2'],
    includeTrending: false,
  });

  assert.throws(() => readBriefingConfig({ PA_BRIEFING_ENABLED: 'yes' }), /PA_BRIEFING_ENABLED/);
  assert.throws(() => readBriefingConfig({ PA_BRIEFING_TIME: '25:00' }), /PA_BRIEFING_TIME/);
  assert.throws(() => readBriefingConfig({ PA_BRIEFING_TIME: '8:30' }), /PA_BRIEFING_TIME/);
  assert.throws(() => readBriefingConfig({ PA_BRIEFING_TIME: '12:60' }), /PA_BRIEFING_TIME/);
  assert.throws(() => readBriefingConfig({ PA_BRIEFING_INCLUDE_TRENDING: 'no' }), /PA_BRIEFING_INCLUDE_TRENDING/);
  assert.throws(() => readBriefingConfig({
    PA_BRIEFING_ENABLED: 'true',
    PA_BRIEFING_USER_IDS: 'u1,u9',
    PA_QQ_ALLOWED_USERS: 'u1,u2',
  }), /PA_QQ_ALLOWED_USERS/);
});

test('BriefingStore 账本隔离、幂等键、崩溃恢复零空写且不重试 uncertain', t => {
  const f = makeTempFixture(t);
  const dbPath = join(f.dir, 'briefing.sqlite');
  const store = new BriefingStore(dbPath);
  f.track(() => store.close());

  assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  const rawDb = new DatabaseSync(dbPath, { readOnly: true });
  f.track(() => rawDb.close());
  assert.equal(rawDb.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(rawDb.prepare('PRAGMA synchronous').get().synchronous, 2);

  let writes = 0;
  const origExec = store.db.exec.bind(store.db);
  store.db.exec = (sql, ...rest) => {
    if (/BEGIN\s+IMMEDIATE/i.test(sql)) writes++;
    return origExec(sql, ...rest);
  };

  // No 'sending' or expired rows -> zero write transactions.
  assert.equal(store.recover(1000), 0);
  assert.equal(store.expireBefore('2026-12-09', 1000), 0);
  assert.equal(writes, 0);

  const key = briefingRouteKey(dmRoute);
  const first = store.createScheduled({
    date: '2026-12-09',
    routeKey: key,
    text: 'text-1',
    summaryText: 'sum-1',
    now: 1000,
  });
  assert.equal(first.status, 'pending');
  assert.equal(first.manual, false);

  // Scheduled uniqueness on (date, route_key) WHERE manual=0 returns existing row untouched.
  const duplicate = store.createScheduled({
    date: '2026-12-09',
    routeKey: key,
    text: 'text-2',
    summaryText: 'sum-2',
    now: 2000,
  });
  assert.equal(duplicate.id, first.id);
  assert.equal(duplicate.text, 'text-1');

  assert.equal(store.beginSend(first.id, 3000), true);
  assert.equal(store.beginSend(first.id, 3100), false);

  // Simulate crash mid-send: recover marks sending -> uncertain and never auto-retries.
  assert.equal(store.recover(4000), 1);
  const recovered = store.getScheduled('2026-12-09', key);
  assert.equal(recovered.status, 'uncertain');
  assert.equal(store.beginSend(recovered.id, 5000), false);

  // Manual records do not collide with scheduled unique index.
  const m1 = store.recordManual({ date: '2026-12-09', routeKey: key, status: 'sent', text: 'm1', summaryText: 'ms1', externalMessageId: 'ext-1', now: 6000 });
  const m2 = store.recordManual({ date: '2026-12-09', routeKey: key, status: 'sent', text: 'm2', summaryText: 'ms2', externalMessageId: 'ext-2', now: 7000 });
  assert.notEqual(m1.id, m2.id);

  // Expiry only expires older pending scheduled editions.
  const oldPending = store.createScheduled({ date: '2026-12-08', routeKey: key, text: 'old', summaryText: 'old', now: 8000 });
  assert.equal(store.expireBefore('2026-12-09', 9000), 1);
  assert.equal(store.get(oldPending.id).status, 'expired');
  assert.equal(store.get(recovered.id).status, 'uncertain');
});

test('BriefingService 只读聚合三端数据（零 LLM 调用）且优雅跳过缺失库表', async t => {
  const f = makeTempFixture(t);
  const futureBase = Date.now() + 7 * 86_400_000;
  const today = new Date(futureBase + 8 * 3_600_000).toISOString().slice(0, 10);
  const tomorrow = new Date(futureBase + 8 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);
  const nowMs = bjMs(today, '08:30:00');
  const config = {
    cwd: f.dir,
    dataDir: f.dir,
    provider: 'offline',
    model: 'offline',
    apiKey: 'offline',
    contextWindow: 32768,
    maxOutputTokens: 2048,
    timeoutMs: 2000,
    briefing: { enabled: false, time: '08:30', userIds: [], includeTrending: true },
  };

  // 1) No DB files exist at all -> clean fallback without creating any sqlite files.
  const emptyService = new BriefingService(config, [dmRoute], () => [dmRoute], async (_r, op) => op(), async () => ({ status: 'rejected' }), e => { throw e; }, { now: () => nowMs });
  f.track(() => emptyService.close());
  const empty = await emptyService.generateNow(dmRoute);
  assert.ok(empty.displayText.includes(`# 今日晨报（${today}）`));
  assert.ok(empty.displayText.includes('暂无今日待办提醒'));
  assert.ok(empty.displayText.includes('暂无近期研究或后台任务'));
  assert.ok(empty.displayText.includes('暂无近期 GitHub Trending 精选'));
  assert.ok(empty.displayText.includes('可直接回复，例如「把第2个项目加入研究清单」或「把今天第1个提醒改到下午3点」。'));
  assert.equal(existsSync(join(f.dir, 'pa.sqlite')), false);
  assert.equal(existsSync(join(f.dir, 'task-coordinator.sqlite')), false);
  assert.equal(existsSync(join(f.dir, 'trending.sqlite')), false);

  // 2) Populate pa.sqlite (reminders + research), task-coordinator.sqlite, and trending.sqlite.
  const convStore = new ConversationStore(join(f.dir, 'pa.sqlite'));
  f.track(() => convStore.close());
  const dmConv = convStore.ensureConversation(channelConversationKey(dmRoute), '/dm.jsonl', dmRoute);
  const groupConv = convStore.ensureConversation(channelConversationKey(groupRoute), '/group.jsonl', groupRoute);

  convStore.recordInbound(dmConv.id, '帮我记住提醒', { eventId: 'ev-dm-1', senderId: dmRoute.roomId, modelInputText: '帮我记住提醒' });
  const dmMsg = convStore.externalMessage(dmConv.id, 'ev-dm-1');
  const dmPersonId = convStore.autoMemory.personForActor(dmMsg.actorId);
  assert.ok(dmPersonId);

  // Bind group user-1 to the same person so group reminder shows [群聊].
  convStore.recordInbound(groupConv.id, '群里提醒', { eventId: 'ev-gr-1', senderId: dmRoute.roomId, modelInputText: '群里提醒' });
  const groupMsg = convStore.externalMessage(groupConv.id, 'ev-gr-1');
  convStore.db.prepare('INSERT OR REPLACE INTO actor_person_bindings(actor_id, person_id) VALUES (?, ?)').run(groupMsg.actorId, dmPersonId);

  // Create today's reminders (15:00 group, 09:30 DM) and tomorrow's reminder (excluded).
  const remAfternoon = convStore.workLedger.createReminder(groupConv.id, groupMsg.id, {
    key: 'r-pm',
    goal: '核对季度财务报表',
    remindAt: `${today}T15:00:00+08:00`,
    timezone: 'Asia/Shanghai',
  });
  const remMorning = convStore.workLedger.createReminder(dmConv.id, dmMsg.id, {
    key: 'r-am',
    goal: '提交周报给张经理',
    remindAt: `${today}T09:30:00+08:00`,
    timezone: 'Asia/Shanghai',
  });
  convStore.workLedger.createReminder(dmConv.id, dmMsg.id, {
    key: 'r-tmr',
    goal: '明天的提醒不应出现',
    remindAt: `${tomorrow}T09:00:00+08:00`,
    timezone: 'Asia/Shanghai',
  });

  // Create research tasks (1 completed with report, 1 archived excluded).
  const resActive = convStore.research.create(dmConv.id, dmMsg.id, {
    key: 'res-1',
    title: 'Multi-Agent 编排框架调研',
    goal: '对比主流编排协议',
    urls: ['https://example.com/a'],
    requiresOriginal: false,
  });
  const resClaimed = convStore.research.claim(resActive.id, { maxModelCalls: 8, maxToolCalls: 12, maxSearchCalls: 4 });
  assert.ok(resClaimed);
  convStore.research.finish(resActive.id, resClaimed.attempt, {
    status: 'completed',
    title: 'Multi-Agent 编排框架调研',
    abstract: '总结了 3 种主流多智能体编排模式的优缺点。',
    keywords: ['agent', 'orchestration'],
    markdown: '# Report\n\nBody',
    plainText: 'Report Body',
  });
  convStore.db.prepare('UPDATE research_tasks SET updated_at = ? WHERE id = ?')
    .run(new Date(nowMs - 3_600_000).toISOString(), resActive.id);
  const resArchived = convStore.research.create(dmConv.id, dmMsg.id, {
    key: 'res-2',
    title: '已归档研究不应出现',
    goal: '归档测试',
    urls: [],
    requiresOriginal: false,
  });
  convStore.research.archive(dmConv.id, dmMsg.id, { ids: [resArchived.id], reason: '已过期' });

  // Create task-coordinator.sqlite tasks.
  const tcStore = new TaskCoordinatorStore(join(f.dir, 'task-coordinator.sqlite'));
  f.track(() => tcStore.close());
  const tcOwner = ownerKeyFor(dmRoute);
  const tcReceipt = tcStore.submit(tcOwner, 'src-1', {
    goal: '重构登录鉴权模块并补充单测',
    capability: 'codex-text',
    materials: [],
    deadlineAt: nowMs + 3_600_000,
    budget: 1,
  }, nowMs - 600_000);
  tcStore.settle(tcOwner, tcReceipt.taskId, tcReceipt.revision, {
    status: 'succeeded',
    summary: '已完成鉴权模块重构及 12 项单元测试。',
  });
  const tcRaw = new DatabaseSync(join(f.dir, 'task-coordinator.sqlite'));
  try {
    tcRaw.prepare('UPDATE task_conclusions SET created_at = ? WHERE task_id = ?').run(nowMs - 300_000, tcReceipt.taskId);
  } finally {
    tcRaw.close();
  }

  // Create trending.sqlite edition.
  const trendingStore = new TrendingStore(join(f.dir, 'trending.sqlite'));
  f.track(() => trendingStore.close());
  const trendingSnapshot = {
    fetchedAt: new Date(nowMs - 300_000).toISOString(),
    sections: [
      {
        period: 'daily',
        sourceUrl: 'https://github.com/trending?since=daily',
        projects: [
          { slug: 'acme/alpha-agent', url: 'https://github.com/acme/alpha-agent', description: 'Alpha' },
          { slug: 'acme/beta-sqlite', url: 'https://github.com/acme/beta-sqlite', description: 'Beta' },
        ],
      },
    ],
  };
  trendingStore.create({
    id: today,
    date: today,
    manual: false,
    state: 'delivered',
    routes: [groupRoute],
    attempts: 1,
    nextAttemptAt: 0,
    createdAt: nowMs - 300_000,
    updatedAt: nowMs - 60_000,
    snapshot: trendingSnapshot,
    digest: {
      snapshot: trendingSnapshot,
      sections: [
        {
          period: 'daily',
          text: '## GitHub Trending 日榜\n\n1. acme/alpha-agent\n轻量级本地智能体运行时工具\nhttps://github.com/acme/alpha-agent\n\n2. acme/beta-sqlite\n高性能嵌入式 SQLite 向量扩展\nhttps://github.com/acme/beta-sqlite',
        },
      ],
    },
  });

  const fullService = new BriefingService(config, [dmRoute], () => [dmRoute], async (_r, op) => op(), async () => ({ status: 'rejected' }), e => { throw e; }, { now: () => nowMs });
  f.track(() => fullService.close());
  const content = await fullService.generateNow(dmRoute);

  // Order of reminders: 09:30 [私聊] before 15:00 [群聊]; tomorrow excluded.
  const idxAm = content.displayText.indexOf(`09:30 [私聊] 提交周报给张经理 (#${remMorning.id.slice(0, 8)})`);
  const idxPm = content.displayText.indexOf(`15:00 [群聊] 核对季度财务报表 (#${remAfternoon.id.slice(0, 8)})`);
  assert.ok(idxAm > 0 && idxPm > idxAm);
  assert.equal(content.displayText.includes('明天的提醒不应出现'), false);

  // Research + Coordinator tasks included, archived excluded.
  assert.ok(content.displayText.includes('Multi-Agent 编排框架调研'));
  assert.equal(content.displayText.includes('已归档研究不应出现'), false);
  assert.ok(content.displayText.includes('重构登录鉴权模块并补充单测'));

  // Trending numbered sequentially 1., 2. with slug & summary.
  assert.ok(content.displayText.includes('1. acme/alpha-agent — 轻量级本地智能体运行时工具 (https://github.com/acme/alpha-agent)'));
  assert.ok(content.displayText.includes('2. acme/beta-sqlite — 高性能嵌入式 SQLite 向量扩展 (https://github.com/acme/beta-sqlite)'));

  // contextSummary <= 2000 chars and retains exact IDs + slugs/URLs.
  assert.ok([...content.contextSummary].length <= 2000);
  assert.ok(content.contextSummary.startsWith(`[每日晨报摘要] ${today}`));
  assert.ok(content.contextSummary.includes(remMorning.id));
  assert.ok(content.contextSummary.includes(remAfternoon.id));
  assert.ok(content.contextSummary.includes(resActive.id));
  assert.ok(content.contextSummary.includes(tcReceipt.taskId));
  assert.ok(content.contextSummary.includes('acme/beta-sqlite'));
  assert.ok(content.contextSummary.includes('https://github.com/acme/beta-sqlite'));

  // includeTrending = false omits Trending section.
  const noTrendService = new BriefingService(
    { ...config, briefing: { ...config.briefing, includeTrending: false } },
    [dmRoute],
    () => [dmRoute],
    async (_r, op) => op(),
    async () => ({ status: 'rejected' }),
    e => { throw e; },
    { now: () => nowMs },
  );
  f.track(() => noTrendService.close());
  const noTrend = await noTrendService.generateNow(dmRoute);
  assert.equal(noTrend.displayText.includes('## 今日精选 / Trending'), false);
  assert.equal(noTrend.contextSummary.includes('acme/alpha-agent'), false);
});

test('BriefingService 定时投递、2小时补发窗口、空闲零写事务与重启 uncertain 不重发', async t => {
  const f = makeTempFixture(t);
  let clock = bjMs('2026-12-09', '08:25:00');
  let allowRun = true;
  const sentMessages = [];
  const deliveredCallbacks = [];
  const errors = [];
  const config = {
    cwd: f.dir,
    dataDir: f.dir,
    provider: 'offline',
    model: 'offline',
    apiKey: 'offline',
    contextWindow: 32768,
    maxOutputTokens: 2048,
    timeoutMs: 2000,
    briefing: { enabled: true, time: '08:30', userIds: ['user-1'], includeTrending: true },
  };

  let sendBehavior = async message => {
    sentMessages.push(message);
    return { status: 'sent', externalMessageId: `msg-${sentMessages.length}`, referenceIndex: `ref-${sentMessages.length}` };
  };

  const service = new BriefingService(
    config,
    [dmRoute, dmRoute2, groupRoute],
    () => [dmRoute, dmRoute2, groupRoute],
    async (_route, op) => op(),
    async message => sendBehavior(message),
    error => errors.push(error),
    {
      now: () => clock,
      onDelivered: (route, summaryText, externalId, referenceIndex) => {
        deliveredCallbacks.push({ route, summaryText, externalId, referenceIndex });
      },
    },
    () => allowRun,
  );
  f.track(() => service.close());

  service.prepare();
  const inspectStore = new BriefingStore(join(f.dir, 'briefing.sqlite'));
  f.track(() => inspectStore.close());
  let idleWrites = 0;
  const storeRef = service.store;
  const origExec = storeRef.db.exec.bind(storeRef.db);
  storeRef.db.exec = (sql, ...rest) => {
    if (/BEGIN\s+IMMEDIATE/i.test(sql)) idleWrites++;
    return origExec(sql, ...rest);
  };

  // Before 08:30 -> zero sends, zero write transactions.
  service.poll();
  await service.wait();
  assert.equal(sentMessages.length, 0);
  assert.equal(idleWrites, 0);

  // mayRun=false -> zero sends, zero writes even when due.
  clock = bjMs('2026-12-09', '08:30:00');
  allowRun = false;
  service.poll();
  await service.wait();
  assert.equal(sentMessages.length, 0);
  assert.equal(idleWrites, 0);

  // Within catch-up window (09:15) -> delivers once to user-1 only (not user-2 or groupRoute).
  allowRun = true;
  clock = bjMs('2026-12-09', '09:15:00');
  service.poll();
  await service.wait();
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].route.roomId, 'user-1');
  assert.equal(sentMessages[0].deliveryMode, 'active');
  assert.equal(sentMessages[0].markdown, true);
  assert.equal(sentMessages[0].partIndex, 0);
  assert.equal(deliveredCallbacks.length, 1);
  assert.equal(deliveredCallbacks[0].externalId, 'msg-1');
  assert.equal(deliveredCallbacks[0].referenceIndex, 'ref-1');
  assert.ok(deliveredCallbacks[0].summaryText.includes('[每日晨报摘要] 2026-12-09'));

  // Subsequent idle poll within catch-up window -> 0 sends, 0 write transactions!
  const writesAfterSend = idleWrites;
  service.poll();
  await service.wait();
  assert.equal(sentMessages.length, 1);
  assert.equal(idleWrites, writesAfterSend);

  // Next day (2026-12-10): after 2-hour catch-up window (10:30:00) -> does NOT send.
  clock = bjMs('2026-12-10', '10:30:00');
  service.poll();
  await service.wait();
  assert.equal(sentMessages.length, 1);

  // Day 3 (2026-12-11): simulate crash leaving 'sending' row -> restart marks 'uncertain' and NEVER retries.
  const key = briefingRouteKey(dmRoute);
  const crashed = inspectStore.createScheduled({
    date: '2026-12-11',
    routeKey: key,
    text: 'crashed-text',
    summaryText: 'crashed-summary',
    now: bjMs('2026-12-11', '08:30:00'),
  });
  assert.equal(inspectStore.beginSend(crashed.id, bjMs('2026-12-11', '08:30:01')), true);
  await service.close();

  clock = bjMs('2026-12-11', '08:40:00');
  const restarted = new BriefingService(
    config,
    [dmRoute],
    () => [dmRoute],
    async (_route, op) => op(),
    async message => sendBehavior(message),
    error => errors.push(error),
    { now: () => clock },
    () => true,
  );
  f.track(() => restarted.close());
  restarted.prepare();
  restarted.poll();
  await restarted.wait();
  assert.equal(sentMessages.length, 1);
  assert.equal(inspectStore.getScheduled('2026-12-11', key).status, 'uncertain');
  assert.deepEqual(errors, []);
});

test('ChannelHarness 支持 /briefing 与 /晨报 本地命令、群聊拦截，并将摘要注入后续 LLM 对话上下文', async t => {
  const f = makeTempFixture(t);
  const llmRequests = [];
  const sent = [];

  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    llmRequests.push(body);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'fix', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: '已收到，正在处理第2个项目。' }, finish_reason: null }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ id: 'fix', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  f.track(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const config = {
    cwd: f.dir,
    dataDir: join(f.dir, 'data'),
    provider: 'fixture',
    model: 'fixture',
    apiKey: 'local-key',
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    contextWindow: 32768,
    maxOutputTokens: 2048,
    timeoutMs: 10000,
    briefing: { enabled: false, time: '08:30', userIds: [], includeTrending: true },
  };

  // Seed trending.sqlite so /briefing returns a numbered project.
  const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  const trendingStore = new TrendingStore(join(config.dataDir, 'trending.sqlite'));
  trendingStore.create({
    id: today,
    date: today,
    manual: false,
    state: 'delivered',
    routes: [groupRoute],
    attempts: 1,
    nextAttemptAt: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    snapshot: {
      fetchedAt: new Date().toISOString(),
      sections: [{
        period: 'daily',
        sourceUrl: 'https://github.com/trending?since=daily',
        projects: [
          { slug: 'org/first-repo', url: 'https://github.com/org/first-repo', description: 'First' },
          { slug: 'org/second-repo', url: 'https://github.com/org/second-repo', description: 'Second' },
        ],
      }],
    },
    digest: {
      snapshot: {
        fetchedAt: new Date().toISOString(),
        sections: [{
          period: 'daily',
          sourceUrl: 'https://github.com/trending?since=daily',
          projects: [
            { slug: 'org/first-repo', url: 'https://github.com/org/first-repo', description: 'First' },
            { slug: 'org/second-repo', url: 'https://github.com/org/second-repo', description: 'Second' },
          ],
        }],
      },
      sections: [{
        period: 'daily',
        text: '## 日榜\n\n1. org/first-repo\n首个示例项目\nhttps://github.com/org/first-repo\n\n2. org/second-repo\n第二个示例项目\nhttps://github.com/org/second-repo',
      }],
    },
  });
  trendingStore.close();

  const harness = new ChannelHarness(config, [dmRoute, groupRoute], {
    send: async message => {
      sent.push(message);
      return { status: 'sent', externalMessageId: `out-${sent.length}` };
    },
  }, 0);
  f.track(() => harness.close());
  await harness.start();

  // 1) Group chat /briefing -> rejected with DM-only prompt, 0 LLM calls.
  const groupRes = await harness.handle({
    route: groupRoute,
    eventId: 'ev-group-briefing',
    senderId: 'user-1',
    text: '/briefing',
    sentAt: new Date().toISOString(),
    mentioned: true,
  });
  assert.equal(groupRes, 'sent');
  assert.equal(sent.at(-1).text, '晨报汇总仅支持在 QQ 私聊查看。');
  assert.equal(llmRequests.length, 0);

  // 2) DM /晨报 works even with scheduled briefing disabled -> 0 LLM calls, injects summary into context.
  const dmRes = await harness.handle({
    route: dmRoute,
    eventId: 'ev-dm-briefing',
    senderId: 'user-1',
    text: '/晨报',
    sentAt: new Date().toISOString(),
    mentioned: true,
  });
  assert.equal(dmRes, 'sent');
  assert.ok(sent.at(-1).text.includes('# 今日晨报'));
  assert.ok(sent.at(-1).text.includes('2. org/second-repo — 第二个示例项目'));
  assert.equal(llmRequests.length, 0);

  // 3) Immediate follow-up LLM turn sees [每日晨报摘要] in conversationContext!
  const followRes = await harness.handle({
    route: dmRoute,
    eventId: 'ev-dm-followup',
    senderId: 'user-1',
    text: '把第2个项目加入研究清单',
    sentAt: new Date().toISOString(),
    mentioned: true,
  });
  assert.equal(followRes, 'sent');
  assert.equal(llmRequests.length, 1);
  const serializedPrompt = JSON.stringify(llmRequests[0]);
  assert.ok(serializedPrompt.includes('[每日晨报摘要]'));
  assert.ok(serializedPrompt.includes('org/second-repo'));

  // 4) Direct ConversationStore.recordSystemNotice works and populates conversation_context_messages.
  const reader = new ConversationStore(join(config.dataDir, 'pa.sqlite'));
  f.track(() => reader.close());
  const convRow = reader.db.prepare("SELECT c.id FROM conversations c JOIN rooms r ON r.id=c.room_id WHERE r.room_type='private' AND r.external_chat_id=?").get(dmRoute.roomId);
  const noticeId = reader.recordSystemNotice(String(convRow.id), '[每日晨报摘要] 手动推送测试', 'ext-notice-1', 'ref-notice-1');
  const ctx = reader.autoMemory.conversationContext(String(convRow.id));
  assert.ok(ctx.messages.some(m => m.id === noticeId && m.text.includes('手动推送测试')));
});

test('BriefingService 优雅跳过缺失列与空表，且 ChannelHarness 定时推送自动写入上下文摘要', async t => {
  const f = makeTempFixture(t);
  const dataDir = join(f.dir, 'partial-data');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(dataDir, { recursive: true });

  // Create partial SQLite DBs with missing expected columns/tables.
  for (const [file, ddl] of [
    ['pa.sqlite', 'CREATE TABLE rooms(id TEXT); CREATE TABLE work_items(id TEXT); CREATE TABLE research_tasks(id TEXT);'],
    ['task-coordinator.sqlite', 'CREATE TABLE tasks(id TEXT);'],
    ['trending.sqlite', 'CREATE TABLE editions(id TEXT);'],
  ]) {
    const db = new DatabaseSync(join(dataDir, file));
    try { db.exec(ddl); } finally { db.close(); }
  }

  const partialCfg = {
    cwd: f.dir,
    dataDir,
    provider: 'offline',
    model: 'offline',
    apiKey: 'offline',
    contextWindow: 32768,
    maxOutputTokens: 2048,
    timeoutMs: 2000,
    briefing: { enabled: false, time: '08:30', userIds: [], includeTrending: true },
  };
  const partialSvc = new BriefingService(partialCfg, [dmRoute], () => [dmRoute], async (_r, op) => op(), async () => ({ status: 'rejected' }), e => { throw e; });
  f.track(() => partialSvc.close());
  const partial = await partialSvc.generateNow(dmRoute);
  assert.ok(partial.displayText.includes('暂无今日待办提醒'));
  assert.ok([...partial.contextSummary].length <= 2000);

  // Verify scheduled push inside ChannelHarness invokes onDelivered -> recordSystemNotice -> visible in conversationContext.
  const now = Date.now();
  const shanghaiNow = new Date(now + 8 * 3_600_000);
  const currentHHmm = shanghaiNow.toISOString().slice(11, 16);
  const sent = [];
  const harnessDir = join(f.dir, 'sched-data');
  const harnessCfg = {
    cwd: f.dir,
    dataDir: harnessDir,
    provider: 'fixture',
    model: 'fixture',
    apiKey: 'local-key',
    baseUrl: 'http://127.0.0.1:1',
    contextWindow: 32768,
    maxOutputTokens: 2048,
    timeoutMs: 2000,
    briefing: { enabled: true, time: currentHHmm, userIds: [], includeTrending: false },
  };
  const harness = new ChannelHarness(harnessCfg, [dmRoute, groupRoute], {
    send: async message => {
      sent.push(message);
      return { status: 'sent', externalMessageId: `sched-${sent.length}`, referenceIndex: `sref-${sent.length}` };
    },
  }, 0);
  f.track(() => harness.close());
  await harness.start();
  const deadline = Date.now() + 3000;
  while (sent.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].route.roomId, dmRoute.roomId);
  assert.equal(sent[0].deliveryMode, 'active');

  const reader = new ConversationStore(join(harnessDir, 'pa.sqlite'));
  f.track(() => reader.close());
  const convRow = reader.db.prepare("SELECT c.id FROM conversations c JOIN rooms r ON r.id=c.room_id WHERE r.room_type='private' AND r.external_chat_id=?").get(dmRoute.roomId);
  const ctx = reader.autoMemory.conversationContext(String(convRow.id));
  assert.ok(ctx.messages.some(m => m.role === 'assistant' && m.text.startsWith('[每日晨报摘要]')));
});

test('BriefingService 定时推送复用分段 Markdown 与纯文本降级逻辑，不发送裸源码且不重试 uncertain', async t => {
  const f = makeTempFixture(t);
  const futureBase = Date.now() + 7 * 86_400_000;
  const futureDay = new Date(futureBase + 8 * 3_600_000).toISOString().slice(0, 10);
  const clock = bjMs(futureDay, '09:05:00');
  const convStore = new ConversationStore(join(f.dir, 'pa.sqlite'));
  f.track(() => convStore.close());
  const dmConv = convStore.ensureConversation(channelConversationKey(dmRoute), '/dm.jsonl', dmRoute);
  convStore.recordInbound(dmConv.id, '记录提醒', { eventId: 'ev-rem', senderId: dmRoute.roomId, modelInputText: '记录提醒' });
  const dmMsg = convStore.externalMessage(dmConv.id, 'ev-rem');
  for (let i = 0; i < 16; i++) {
    convStore.workLedger.createReminder(dmConv.id, dmMsg.id, {
      key: `rem-${i}`,
      goal: `第${i + 1}项长提醒事项：` + '重要事项内容'.repeat(12),
      remindAt: `${futureDay}T${String(9 + Math.floor(i / 2)).padStart(2, '0')}:30:00+08:00`,
      timezone: 'Asia/Shanghai',
    });
  }

  const attempts = [];
  const config = {
    cwd: f.dir,
    dataDir: f.dir,
    provider: 'offline',
    model: 'offline',
    apiKey: 'offline',
    contextWindow: 32768,
    maxOutputTokens: 2048,
    timeoutMs: 2000,
    briefing: { enabled: true, time: '09:00', userIds: ['user-1'], includeTrending: false },
  };
  const service = new BriefingService(
    config,
    [dmRoute],
    () => [dmRoute],
    async (_route, op) => op(),
    async message => {
      attempts.push(message);
      if (message.markdown) return { status: 'rejected' };
      return { status: 'sent', externalMessageId: `plain-${attempts.length}` };
    },
    error => { throw error; },
    { now: () => clock },
    () => true,
  );
  f.track(() => service.close());
  service.prepare();
  service.poll();
  await service.wait();

  const mdAttempts = attempts.filter(m => m.markdown === true);
  const plainAttempts = attempts.filter(m => m.plainText === true);
  assert.ok(mdAttempts.length >= 2, 'long briefing splits into multiple Markdown chunks');
  assert.equal(plainAttempts.length, mdAttempts.length, 'each rejected Markdown part falls back once to plainText');
  assert.ok(plainAttempts.every(m => Buffer.byteLength(m.text) <= 1500));
  assert.doesNotMatch(plainAttempts.map(m => m.text).join('\n'), /^#{1,6}\s/m);
  const store = new BriefingStore(join(f.dir, 'briefing.sqlite'));
  f.track(() => store.close());
  assert.equal(store.getScheduled(futureDay, briefingRouteKey(dmRoute))?.status, 'sent');
});
