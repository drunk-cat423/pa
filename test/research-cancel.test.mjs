import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ConversationStore } from '../dist/store.js';
import { ResearchService } from '../dist/research-service.js';
import { openConversation } from '../dist/runtime.js';
import { preparationDelta } from './fixtures/turn-preparation.mjs';

const route = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'group-1' };
const dmRoute = { channel: 'qq', accountId: 'bot', roomType: 'private', roomId: 'dm-1' };

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待研究取消超时');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('ResearchStore.cancel 取消排队任务、阻止终态取消、校验权限并允许后续续作', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-research-cancel-store-'));
  const dbPath = join(dir, 'pa.sqlite');
  const store = new ConversationStore(dbPath);
  const db = new DatabaseSync(dbPath);
  const conv = store.ensureConversation('group', join(dir, 'g.jsonl'), route);
  store.recordInbound(conv.id, 'task 1', { eventId: 'm1', senderId: 'alice', modelInputText: 'task 1' });
  store.recordInbound(conv.id, 'task 2', { eventId: 'm2', senderId: 'bob', modelInputText: 'task 2' });
  const aliceMsg = store.externalMessage(conv.id, 'm1').id;
  const bobMsg = store.externalMessage(conv.id, 'm2').id;
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const task = store.research.create(conv.id, aliceMsg, { key: 'k1', title: '可取消研究', goal: '调研 A' });
  // Unauthorized person cannot cancel
  assert.throws(() => store.research.cancel(conv.id, bobMsg, task.id), /没有属于你的该研究任务/);

  // Cancel queued task -> interrupted immediately
  const cancelled = store.research.cancel(conv.id, aliceMsg, task.id);
  assert.deepEqual(cancelled, { id: task.id, status: 'interrupted', cancelled: true, wasRunning: false });
  assert.equal(store.research.claim(task.id, { maxModelCalls: 6, maxToolCalls: 8, maxSearchCalls: 3 }), undefined);
  assert.equal(store.research.nextNotification([route]), undefined);
  assert.equal(store.research.notificationObsolete(task.id, 1), true);

  // Cancel again when already terminal -> cancelled: false
  const again = store.research.cancel(conv.id, aliceMsg, task.id);
  assert.equal(again.cancelled, false);
  assert.equal(again.status, 'interrupted');

  // Continue on cancelled task starts attempt=2 which is NOT blocked by attempt=1 cancellation
  const retried = store.research.retry(conv.id, aliceMsg, { id: task.id, key: 'retry-1', requirements: '继续' });
  assert.equal(retried.attempt, 2);
  assert.equal(retried.status, 'queued');
  assert.equal(store.research.isCancelled(task.id, 2), false);
  const claimed = store.research.claim(task.id, { maxModelCalls: 6, maxToolCalls: 8, maxSearchCalls: 3 });
  assert.ok(claimed);
  assert.equal(claimed.attempt, 2);
});

test('ResearchService.cancel_research 中止正在运行的任务而不关闭服务且不发通知', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-research-cancel-running-'));
  let releasePending;
  const pendingGate = new Promise(resolve => { releasePending = resolve; });
  let requestCount = 0;
  const server = createServer(async (req, res) => {
    requestCount++;
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const userText = body.messages.findLast(m => m.role === 'user')?.content ?? '';
    const payload = typeof userText === 'string' ? JSON.parse(userText) : {};
    if (payload.task?.title === '正在运行的任务') {
      // Hold response open until test cleanup so only runtime.abort() can interrupt it
      await pendingGate;
      if (!res.writableEnded) res.end();
      return;
    }
    const delta = { role: 'assistant', content: '收集完毕。' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [v, reason] of [[delta, null], [{}, 'stop']]) {
      res.write(`data: ${JSON.stringify({ id: 'fix', choices: [{ index: 0, delta: v, finish_reason: reason }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const store = new ConversationStore(join(dir, 'pa.sqlite'));
  const conv = store.ensureConversation('group', join(dir, 'g.jsonl'), route);
  store.recordInbound(conv.id, 'run 1', { eventId: 'r1', senderId: 'alice', modelInputText: 'run 1' });
  const msg1 = store.externalMessage(conv.id, 'r1').id;
  store.close();

  const sent = [];
  const service = new ResearchService({
    cwd: dir, dataDir: dir, provider: 'fixture', model: 'fixture', apiKey: 'k',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    contextWindow: 131072, maxOutputTokens: 1024, timeoutMs: 30_000,
    research: { enabled: true, maxModelCalls: 6, maxToolCalls: 8, maxSearchCalls: 2 },
  }, [route], async msg => { sent.push(msg); return { status: 'sent', externalMessageId: 'n-1' }; }, () => {});

  t.after(async () => {
    releasePending?.();
    await service.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  service.start();
  const created = await service.context(conv.id, msg1).execute('create_research', {
    key: 'running-1', title: '正在运行的任务', goal: '长时间研究',
  });
  await until(() => requestCount === 1 && service.info().running === created.id);

  const cancelRes = await service.context(conv.id, msg1).execute('cancel_research', { id: created.id });
  assert.deepEqual(cancelRes, { id: created.id, status: 'running', cancelling: true, cancelled: true, wasRunning: true });

  await until(() => service.info().running === undefined);
  await service.wait();

  const inspect = new ConversationStore(join(dir, 'pa.sqlite'));
  try {
    const task = inspect.research.get(created.id);
    assert.equal(task.status, 'interrupted');
    assert.match(task.reason, /用户已取消/);
    assert.equal(inspect.research.nextNotification([route]), undefined);
  } finally {
    inspect.close();
  }
  assert.equal(sent.length, 0);

  // Service stays open and can run subsequent tasks
  const nextTask = await service.context(conv.id, msg1).execute('create_research', {
    key: 'after-cancel', title: '后续任务', goal: '后续研究',
  });
  await until(() => service.info().running === undefined);
  const checkAfter = new ConversationStore(join(dir, 'pa.sqlite'));
  try {
    assert.notEqual(checkAfter.research.get(nextTask.id).status, 'queued');
  } finally {
    checkAfter.close();
  }
});

test('runtime 接线 cancel_research 允许确认取消且不被 saveClaim 拦截', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-research-cancel-runtime-'));
  const requests = [], runtimes = [], errors = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      requests.push(body);
      const delta = requests.length === 1
        ? preparationDelta('prepare')
        : requests.length === 2
          ? { role: 'assistant', tool_calls: [{ index: 0, id: 'c-1', type: 'function', function: { name: 'cancel_research', arguments: JSON.stringify({ id: 'R' + '0'.repeat(32) }) } }] }
          : { role: 'assistant', content: '已为你取消该研究任务。' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [v, finish] of [[delta, null], [{}, delta.tool_calls ? 'tool_calls' : 'stop']]) {
        res.write(`data: ${JSON.stringify({ id: 'fix', choices: [{ index: 0, delta: v, finish_reason: finish }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    } catch (e) { errors.push(e); res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await Promise.allSettled(runtimes.map(r => r.close()));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const runtime = await openConversation({
    cwd: dir, dataDir: join(dir, 'data'), provider: 'fixture', model: 'fixture', apiKey: 'k',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, contextWindow: 131072, maxOutputTokens: 1024, timeoutMs: 5000,
    research: { enabled: true },
  }, 'cancel-research-conv', { enableSearch: true });
  runtimes.push(runtime);
  const answer = await runtime.prompt('取消那个研究', {
    runId: 'cancel-res-run',
    companionTools: {
      prepareTurn: plan => ({ prepared: true, mode: plan.mode, saved: [] }),
      readHistory: () => [],
      research: {
        execute: async (name, params) => {
          assert.equal(name, 'cancel_research');
          return { id: params.id, status: 'interrupted', cancelled: true, wasRunning: false };
        },
      },
    },
  });
  assert.equal(answer, '已为你取消该研究任务。');
  assert.equal(requests.length, 3);
});

test('PA_RESEARCH_AUTO_ATTACH_DM=true 仅对私聊已完成且 <=512KB 报告自动附带 txt 文件', async t => {
  const prevEnv = process.env.PA_RESEARCH_AUTO_ATTACH_DM;
  const dir = mkdtempSync(join(tmpdir(), 'pa-research-dm-attach-'));
  const store = new ConversationStore(join(dir, 'pa.sqlite'));
  const dmConv = store.ensureConversation('dm', join(dir, 'dm.jsonl'), dmRoute);
  const grpConv = store.ensureConversation('grp', join(dir, 'grp.jsonl'), route);
  store.recordInbound(dmConv.id, 'dm1', { eventId: 'dm1', senderId: 'alice', modelInputText: 'dm1' });
  store.recordInbound(dmConv.id, 'dm2', { eventId: 'dm2', senderId: 'alice', modelInputText: 'dm2' });
  store.recordInbound(dmConv.id, 'dm3', { eventId: 'dm3', senderId: 'alice', modelInputText: 'dm3' });
  store.recordInbound(grpConv.id, 'g1', { eventId: 'g1', senderId: 'alice', modelInputText: 'g1' });
  const dmMsg1 = store.externalMessage(dmConv.id, 'dm1').id;
  const dmMsg2 = store.externalMessage(dmConv.id, 'dm2').id;
  const dmMsg3 = store.externalMessage(dmConv.id, 'dm3').id;
  const grpMsg1 = store.externalMessage(grpConv.id, 'g1').id;

  const budget = { maxModelCalls: 6, maxToolCalls: 8, maxSearchCalls: 2 };
  const smallDm = store.research.create(dmConv.id, dmMsg1, { key: 's', title: '小报告', goal: 'goal' });
  store.research.claim(smallDm.id, budget);
  store.research.finish(smallDm.id, 1, { status: 'completed', markdown: '# 报告\n\n小正文', abstract: '摘要', keywords: ['a'] });

  const largeDm = store.research.create(dmConv.id, dmMsg2, { key: 'l', title: '超大报告', goal: 'goal' });
  store.research.claim(largeDm.id, budget);
  // > 512 * 1024 bytes (~540KB), using <= 200,000 chars: 180,000 * 3 bytes = 540,000 bytes!
  const bigMarkdown = '测'.repeat(180_000);
  store.research.finish(largeDm.id, 1, { status: 'completed', markdown: bigMarkdown, abstract: '大摘要', keywords: ['b'] });

  const grpTask = store.research.create(grpConv.id, grpMsg1, { key: 'g', title: '群报告', goal: 'goal' });
  store.research.claim(grpTask.id, budget);
  store.research.finish(grpTask.id, 1, { status: 'completed', markdown: '# 群报告', abstract: '群摘要', keywords: ['c'] });

  // Also test env unset case
  const unsetDm = store.research.create(dmConv.id, dmMsg3, { key: 'u', title: '未开启', goal: 'goal' });
  store.research.claim(unsetDm.id, budget);
  store.research.finish(unsetDm.id, 1, { status: 'completed', markdown: '# 未开启', abstract: '摘要', keywords: ['d'] });
  store.close();

  const sent = [];
  let service;
  t.after(async () => {
    if (prevEnv === undefined) delete process.env.PA_RESEARCH_AUTO_ATTACH_DM;
    else process.env.PA_RESEARCH_AUTO_ATTACH_DM = prevEnv;
    await service?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) First run with unset env for unsetDm? Wait: notifications process all 4 if started, so mark smallDm/largeDm/grpTask after?
  // Easier: test with PA_RESEARCH_AUTO_ATTACH_DM = 'true' for smallDm, largeDm, grpTask, and a separate check when unset.
  process.env.PA_RESEARCH_AUTO_ATTACH_DM = 'true';
  service = new ResearchService({
    cwd: dir, dataDir: dir, provider: 'fixture', model: 'fixture', apiKey: 'k',
    baseUrl: 'http://127.0.0.1:1/v1', contextWindow: 131072, maxOutputTokens: 1024, timeoutMs: 5000,
    research: budget,
  }, [dmRoute, route], async msg => { sent.push(msg); return { status: 'sent', externalMessageId: `m-${sent.length}` }; }, () => {});
  service.prepare();
  // Drain notifications by calling wake via private or start (no queued tasks exist, so only notifications run)
  service.start();
  await until(() => sent.length === 4);
  await service.wait();

  const byTitle = name => sent.find(m => m.text.includes(name));
  assert.equal(byTitle('小报告').file?.name, `${smallDm.id}-v1.txt`);
  assert.equal(byTitle('小报告').file?.data.toString('utf8'), '# 报告\n\n小正文');
  assert.equal(byTitle('超大报告').file, undefined);
  assert.equal(byTitle('群报告').file, undefined);
  await service.close();
  service = undefined;

  // 2) Verify unset env does NOT attach file
  delete process.env.PA_RESEARCH_AUTO_ATTACH_DM;
  const dir2 = mkdtempSync(join(tmpdir(), 'pa-research-dm-noattach-'));
  const store2 = new ConversationStore(join(dir2, 'pa.sqlite'));
  const dm2 = store2.ensureConversation('dm2', join(dir2, 'dm2.jsonl'), dmRoute);
  store2.recordInbound(dm2.id, 'dm', { eventId: 'dm-only', senderId: 'alice', modelInputText: 'dm' });
  const m2 = store2.externalMessage(dm2.id, 'dm-only').id;
  const task2 = store2.research.create(dm2.id, m2, { key: 'noattach', title: '关闭自动附带', goal: 'goal' });
  store2.research.claim(task2.id, budget);
  store2.research.finish(task2.id, 1, { status: 'completed', markdown: '# 正文', abstract: '摘要', keywords: ['e'] });
  store2.close();
  const sent2 = [];
  const service2 = new ResearchService({
    cwd: dir2, dataDir: dir2, provider: 'fixture', model: 'fixture', apiKey: 'k',
    baseUrl: 'http://127.0.0.1:1/v1', contextWindow: 131072, maxOutputTokens: 1024, timeoutMs: 5000,
    research: budget,
  }, [dmRoute], async msg => { sent2.push(msg); return { status: 'sent', externalMessageId: 'm-noattach' }; }, () => {});
  t.after(async () => {
    await service2.close();
    rmSync(dir2, { recursive: true, force: true });
  });
  service2.start();
  await until(() => sent2.length === 1);
  await service2.wait();
  assert.equal(sent2[0].file, undefined);
});
