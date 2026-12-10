import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ConversationStore } from '../dist/store.js';
import { ResearchService } from '../dist/research-service.js';
import { RESEARCH_USAGE_PROMPT } from '../dist/research-tools.js';

const route = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'group-cmd' };
const budget = { maxModelCalls: 6, maxToolCalls: 8, maxSearchCalls: 2 };

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('ResearchStore 支持 #短号、>=6位短前缀与全量ID，歧义提示且跨人隔离', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-research-short-id-'));
  const dbPath = join(dir, 'pa.sqlite');
  const store = new ConversationStore(dbPath);
  const db = new DatabaseSync(dbPath);
  const conv = store.ensureConversation('group', join(dir, 'g.jsonl'), route);
  store.recordInbound(conv.id, 'm1', { eventId: 'e1', senderId: 'alice', modelInputText: 'm1' });
  store.recordInbound(conv.id, 'm2', { eventId: 'e2', senderId: 'alice', modelInputText: 'm2' });
  store.recordInbound(conv.id, 'm3', { eventId: 'e3', senderId: 'bob', modelInputText: 'm3' });
  const aliceMsg1 = store.externalMessage(conv.id, 'e1').id;
  const aliceMsg2 = store.externalMessage(conv.id, 'e2').id;
  const bobMsg = store.externalMessage(conv.id, 'e3').id;
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const t1 = store.research.create(conv.id, aliceMsg1, { key: 'k1', title: '第一个研究', goal: '目标一' });
  const t2 = store.research.create(conv.id, aliceMsg2, { key: 'k2', title: '第二个研究', goal: '目标二' });
  const bobTask = store.research.create(conv.id, bobMsg, { key: 'kb', title: '别人的研究', goal: '目标三' });

  // Force shared 6-hex prefix on t1 and t2, plus same prefix on bobTask to verify isolation
  const shared1 = 'Rabcdef11' + '0'.repeat(24);
  const shared2 = 'Rabcdef22' + '0'.repeat(24);
  const sharedBob = 'Rabcdef33' + '0'.repeat(24);
  db.exec('PRAGMA foreign_keys=OFF;');
  for (const [oldId, newId] of [[t1.id, shared1], [t2.id, shared2], [bobTask.id, sharedBob]]) {
    db.prepare('UPDATE research_attempts SET task_id=? WHERE task_id=?').run(newId, oldId);
    db.prepare('UPDATE research_report_fts SET task_id=? WHERE task_id=?').run(newId, oldId);
    db.prepare('UPDATE research_tasks SET id=? WHERE id=?').run(newId, oldId);
  }
  db.prepare("UPDATE research_tasks SET created_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(shared1);
  db.prepare("UPDATE research_tasks SET created_at='2026-01-02T00:00:00.000Z' WHERE id=?").run(shared2);
  db.exec('PRAGMA foreign_keys=ON;');

  // Complete shared2 so read() works on it
  store.research.claim(shared2, budget);
  store.research.finish(shared2, 1, {
    status: 'completed',
    markdown: '# 第二个研究\n\n完整正文内容。',
    abstract: '这是第二个研究的摘要。',
    keywords: ['测试'],
  });

  // #1 resolves to newest non-archived task (shared2), #2 to shared1
  assert.equal(store.research.read(conv.id, aliceMsg1, { id: '#1' }).id, shared2);
  assert.equal(store.research.read(conv.id, aliceMsg1, { id: '1' }).id, shared2);
  assert.equal(store.research.read(conv.id, aliceMsg1, { id: '#2' }).id, shared1);
  assert.equal(store.research.read(conv.id, aliceMsg1, { id: shared2 }).id, shared2);

  // Ambiguous 6-hex prefix throws clear error
  assert.throws(() => store.research.read(conv.id, aliceMsg1, { id: 'Rabcdef' }), /存在歧义/);
  assert.throws(() => store.research.read(conv.id, aliceMsg1, { id: 'abcdef' }), /存在歧义/);

  // Longer unique prefix resolves cleanly (with or without R)
  assert.equal(store.research.read(conv.id, aliceMsg1, { id: 'Rabcdef22' }).id, shared2);
  assert.equal(store.research.read(conv.id, aliceMsg1, { id: 'abcdef11' }).id, shared1);

  // Too short prefix (<6 hex without ordinal match) or invalid ID fails cleanly
  assert.throws(() => store.research.read(conv.id, aliceMsg1, { id: 'Rabcde' }), /研究编号无效/);
  assert.throws(() => store.research.read(conv.id, aliceMsg1, { id: '#99' }), /没有属于你的该研究任务/);

  // Bob's prefix does not leak to Alice, and Bob's own #1 is only Bob's task
  assert.throws(() => store.research.read(conv.id, aliceMsg1, { id: 'Rabcdef33' }), /没有属于你的该研究任务/);
  assert.equal(store.research.read(conv.id, bobMsg, { id: '#1' }).id, sharedBob);
  assert.equal(store.research.read(conv.id, bobMsg, { id: 'Rabcdef' }).id, sharedBob);

  // Cancel via short prefix cancels canonical ID
  const cancelled = store.research.cancel(conv.id, aliceMsg1, 'Rabcdef11');
  assert.equal(cancelled.id, shared1);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.status, 'interrupted');
});

test('ResearchService.handleCommand 零LLM快捷指令支持清单、摘要、取消、领文件与异常通知恢复可见', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-research-cmd-'));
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
    if (payload.task?.title === '运行中待取消任务') {
      await pendingGate;
      if (!res.writableEnded) res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const store = new ConversationStore(join(dir, 'pa.sqlite'));
  const conv = store.ensureConversation('group', join(dir, 'g.jsonl'), route);
  store.recordInbound(conv.id, 'u1', { eventId: 'e1', senderId: 'alice', modelInputText: 'u1' });
  store.recordInbound(conv.id, 'u2', { eventId: 'e2', senderId: 'alice', modelInputText: 'u2' });
  store.recordInbound(conv.id, 'u3', { eventId: 'e3', senderId: 'alice', modelInputText: 'u3' });
  store.recordInbound(conv.id, 'u4', { eventId: 'e4', senderId: 'alice', modelInputText: 'u4' });
  const msg1 = store.externalMessage(conv.id, 'e1').id;
  const msg2 = store.externalMessage(conv.id, 'e2').id;
  const msg3 = store.externalMessage(conv.id, 'e3').id;
  const msg4 = store.externalMessage(conv.id, 'e4').id;

  // Create one completed task with an in-flight ('sending') notice to simulate crash -> recover -> uncertain
  const doneTask = store.research.create(conv.id, msg1, { key: 'done-1', title: '架构对比研究', goal: '比较 A 与 B' });
  store.research.claim(doneTask.id, budget);
  store.research.finish(doneTask.id, 1, {
    status: 'completed',
    markdown: '# 架构对比研究\n\n## 结论\n方案 A 更简洁。',
    abstract: '方案 A 更适合当前架构。',
    keywords: ['架构'],
  });
  store.research.reserveNotification(doneTask.id, 1, '研究已完成');
  store.close();

  const sent = [];
  let nextSendStatus = 'sent';
  const service = new ResearchService({
    cwd: dir, dataDir: dir, provider: 'fixture', model: 'fixture', apiKey: 'k',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    contextWindow: 131072, maxOutputTokens: 1024, timeoutMs: 30_000,
    research: { enabled: true, maxModelCalls: 6, maxToolCalls: 8, maxSearchCalls: 2 },
  }, [route], async msg => {
    sent.push(msg);
    if (nextSendStatus === 'sent') return { status: 'sent', externalMessageId: `ext-${sent.length}` };
    return { status: nextSendStatus };
  }, () => {});

  t.after(async () => {
    releasePending?.();
    await service.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  service.prepare();
  assert.match(RESEARCH_USAGE_PROMPT, /\/research/);
  assert.match(RESEARCH_USAGE_PROMPT, /短号|短前缀/);

  // Non-command prefixes do not trigger handleCommand
  assert.equal(await service.handleCommand(conv.id, msg1, '普通问题'), undefined);
  assert.equal(await service.handleCommand(conv.id, msg1, '/researcher 看看'), undefined);
  assert.equal(await service.handleCommand(conv.id, msg1, '/研究一下这个'), undefined);

  // List shows #1 + short prefix + status + title + [通知未确认] recovered from 'sending'
  const listRes = await service.handleCommand(conv.id, msg1, '  /research list  ');
  assert.ok(listRes);
  assert.match(listRes.text, new RegExp(`#1 \\[${doneTask.id.slice(0, 7)}\\] 已完成 · 架构对比研究 \\(v1\\) \\[通知未确认\\]`));

  const cnList = await service.handleCommand(conv.id, msg1, '/研究');
  assert.ok(cnList);
  assert.match(cnList.text, /#1 \[/);

  // Detail view via #1 and short prefix surfaces abstract and notice recovery info
  const detail = await service.handleCommand(conv.id, msg1, `/research ${doneTask.id.slice(0, 7)}`);
  assert.ok(detail);
  assert.match(detail.text, /方案 A 更适合当前架构/);
  assert.match(detail.text, /通知状态：送达未确认/);

  // Invalid / missing ID gives friendly /research list guidance
  const missing = await service.handleCommand(conv.id, msg1, '/research #99');
  assert.ok(missing);
  assert.match(missing.text, /\/research list/);

  // File delivery via /research file #1 md sends once and prevents duplicate send on same message
  const fileRes = await service.handleCommand(conv.id, msg2, '/research file #1 md');
  assert.ok(fileRes);
  assert.match(fileRes.text, /已发送研究报告/);
  assert.match(fileRes.text, /md 文件/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].file?.name, `${doneTask.id}-v1.md`);

  const repeatRes = await service.handleCommand(conv.id, msg2, '/research file #1 md');
  assert.ok(repeatRes);
  assert.match(repeatRes.text, /已发送过/);
  assert.equal(sent.length, 1);

  // Start service to test cancelling a running task via /research cancel #1
  service.start();
  const running = await service.context(conv.id, msg3).execute('create_research', {
    key: 'running-cmd', title: '运行中待取消任务', goal: '长期研究',
  });
  await until(() => requestCount === 1 && service.info().running === running.id);

  const cancelRes = await service.handleCommand(conv.id, msg4, '/research cancel #1');
  assert.ok(cancelRes);
  assert.match(cancelRes.text, /正在中止当前执行/);
  await until(() => service.info().running === undefined);
  await service.wait();

  const afterList = await service.handleCommand(conv.id, msg4, '/研究 list');
  assert.ok(afterList);
  assert.match(afterList.text, /已中断 · 运行中待取消任务/);
  // Zero LLM calls were triggered by handleCommand itself (only the 1 background task call)
  assert.equal(requestCount, 1);
});
