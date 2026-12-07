import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { codexOwnerKey } from '../dist/codex-service.js';
import { ChannelHarness } from '../dist/channel-harness.js';
import { QQChannel } from '../dist/qq-channel.js';
import { QQTaskRouter } from '../dist/task-coordinator/qq-router.js';
import { currentMessage, isPreparationRequest, preparationDelta } from './fixtures/turn-preparation.mjs';

const account = 'fixture-app';
const member = 'owner-private';
const otherMember = 'guest-private';
const ownerRoute = { channel: 'qq', accountId: account, roomType: 'private', roomId: member };
const guestRoute = { ...ownerRoute, roomId: otherMember };
const originalFile = '# 第一版报价对比\n\n保留第一份内容。\n';
const revisedFile = '# 第二版报价对比\n\n按涨幅排列。\n';
const initialGoal = '把两份说明整理成一张对比表';
const revisedGoal = '改为按涨幅排列';
const independentGoal = '写一份会议议程';
const independentFile = '# 会议议程\n\n确认议题，分配时间。\n';

async function observe(read, description) {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const found = read();
    if (found) return found;
    if (Date.now() >= deadline) throw new Error('没有观察到' + description);
    await wait(15);
  }
}

function renderText(payload) {
  return payload?.markdown?.content ?? payload?.content ?? '';
}

function readDb(path, read) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

function replyModel(response, delta, stop) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [value, reason] of [[delta, null], [{}, stop]]) {
    response.write('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta: value, finish_reason: reason }],
    }) + '\n\n');
  }
  response.end('data: [DONE]\n\n');
}

test('V11 QQ task entry preserves authorized versioned delivery across cutover and restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-p6-qq-'));
  const dataDir = join(directory, 'data');
  const legacyDb = join(dataDir, 'codex-delivery.sqlite');
  const tasksDb = join(dataDir, 'task-coordinator.sqlite');
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\pa-p6-' + randomUUID() : join(directory, 'legacy.sock');
  const sent = [], uploads = [], modelRequests = [], legacyWrites = [], legacyReads = [], workerStarts = [], errors = [];
  const originalTask = { id: 'OLD-42', revision: 1, status: 'completed', mode: 'read', requestId: 'old-source', summary: '旧任务已有结论，仅供查询。' };
  const revisionGate = Promise.withResolvers();
  let harness, qq, dispatchGateway, inbound;
  const coordinatorFailures = [];
  const model = createServer(async (request, response) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf-8'));
      modelRequests.push(body);
      if (isPreparationRequest(body)) return replyModel(response, preparationDelta('prepare-local'), 'tool_calls');
      if (body.messages.some(message => message.role === 'system' && message.content.includes('本次后台文字任务'))) {
        assert.deepEqual(body.tools ?? [], []);
        const { content } = body.messages.find(message => message.role === 'user');
        const input = JSON.parse(typeof content === 'string' ? content : content.map(block => block.text).join(''));
        workerStarts.push(input);
        if (input.goal === revisedGoal) await revisionGate.promise;
        const outputs = { [initialGoal]: originalFile, [revisedGoal]: revisedFile, [independentGoal]: independentFile };
        assert.ok(Object.hasOwn(outputs, input.goal), 'unexpected task ' + input.goal);
        return replyModel(response, { role: 'assistant', content: outputs[input.goal] }, 'stop');
      }
      const tools = body.tools?.map(tool => tool.function.name) ?? [];
      if (!tools.includes('delegate_task')) {
        replyModel(response, { role: 'assistant', content: '普通聊天回复。' }, 'stop');
        return;
      }
      const delegate = body.tools.find(tool => tool.function.name === 'delegate_task');
      assert.equal('mode' in delegate.function.parameters.properties, false);
      const args = { prompt: initialGoal, delivery: 'markdown' };
      replyModel(response, { role: 'assistant', tool_calls: [{ index: 0, id: 'delegation-local',
        type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify(args) } }] }, 'tool_calls');
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  const legacy = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://legacy-local');
      if (request.method !== 'GET') {
        legacyWrites.push(url.pathname);
        response.writeHead(405).end();
      } else {
        assert.equal(url.searchParams.get('owner'), codexOwnerKey({ route: ownerRoute, senderId: member }));
        legacyReads.push(url.pathname);
        response.end(JSON.stringify(url.pathname === '/tasks'
          ? { tasks: [originalTask] } : originalTask));
      }
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  t.after(async () => {
    revisionGate.resolve();
    try { await harness?.close(); } finally {
      qq?.close();
      await Promise.all([model, legacy].map(server => {
        server.closeAllConnections();
        return server.listening ? new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : undefined;
      }));
      await rm(directory, { recursive: true, force: true });
    }
    assert.deepEqual(errors, []);
  });
  await Promise.all([
    new Promise(resolve => model.listen(0, '127.0.0.1', resolve)),
    new Promise(resolve => legacy.listen(socketPath, resolve)),
  ]);

  const config = {
    cwd: directory, dataDir, provider: 'fixture', model: 'fixture', apiKey: 'local-key',
    baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', contextWindow: 131072,
    maxOutputTokens: 4096, timeoutMs: 5_000, codex: { socketPath },
  };
  const policy = { version: 1, ownerBindings: [{ route: ownerRoute, senderId: member }] };
  const run = async enabled => {
    // Recreation discards both the gateway session and PA in-memory state.
    qq = new QQChannel({ appId: account, clientSecret: 'local-fixture' }, {
      onMessage(message) { harness.handle(message).then(inbound.resolve, inbound.reject); },
    }, {
      async fetch(url, init) {
        if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'fixture-token', expires_in: 7200 });
        if (url.endsWith('/gateway/bot')) return Response.json({ url: 'wss://api.bot.qq.com/ws' });
        const body = JSON.parse(init.body);
        if (url.endsWith('/files')) {
          uploads.push({ url, bytes: Buffer.from(body.file_data, 'base64'), name: body.file_name });
          assert.equal(body.srv_send_msg, false);
          return Response.json({ file_info: 'file-' + uploads.length });
        }
        assert.ok(url.endsWith('/messages'), url);
        sent.push({ url, body });
        if (body.media?.file_info === 'file-1') throw new Error('fixture lost the first coordinator file receipt');
        return Response.json({ id: 'qq-' + sent.length });
      },
      webSocketFactory() {
        const listeners = new Map();
        dispatchGateway = payload => listeners.get('message')({ data: JSON.stringify(payload) });
        queueMicrotask(() => dispatchGateway({
          op: 0, t: 'READY', d: { user: { id: 'fixture-bot' }, session_id: randomUUID() },
        }));
        return { readyState: 1, addEventListener(name, listener) { listeners.set(name, listener); }, send() {}, close() {} };
      },
    });
    await qq.start();
    harness = new ChannelHarness({ ...config, ...(enabled ? { taskCoordinator: { enabled: true } } : {}) },
      [ownerRoute, guestRoute], qq, 0, policy, undefined, undefined, undefined, {
        onCoordinatorFailure: () => coordinatorFailures.push(harness.info().taskCoordinator),
      });
    await harness.start();
  };
  const stop = async () => {
    await harness.close();
    qq.close();
    harness = qq = undefined;
  };
  const receive = (id, content, sender = member) => {
    inbound = Promise.withResolvers();
    dispatchGateway({ op: 0, t: 'C2C_MESSAGE_CREATE',
      d: { id, content, timestamp: new Date().toISOString(), author: { user_openid: sender } } });
    return inbound.promise;
  };
  const userReply = id => sent.find(({ body }) => body.msg_id === id);
  const taskReceipt = id => {
    const reply = userReply(id);
    const taskId = renderText(reply?.body).match(/任务 (\d+)（第 1 版）/)?.[1];
    assert.ok(taskId, JSON.stringify(reply));
    return taskId;
  };
  const readDelivery = () => readDb(tasksDb, db => db.prepare(
    'SELECT task_id, revision, status FROM task_notifications ORDER BY notification_id',
  ).all().map(({ task_id, revision, status }) => [task_id, revision, status]));
  const expectFileDelivery = async (count, status = 'sent') => {
    await observe(() => readDelivery()[count - 1]?.[2] === status, '第 ' + count + ' 次 QQ 文件发送结果持久记录');
    assert.equal(sent.filter(({ body }) => body.msg_type === 7).length, count);
    assert.equal(uploads.length, count);
    assert.ok(uploads[count - 1].url.includes('/users/' + member + '/files'));
    assert.match(uploads[count - 1].name, /\.md$/);
    return uploads[count - 1].bytes;
  };
  const countTasks = () => readDb(tasksDb, db => db.prepare('SELECT count(*) AS count FROM tasks').get().count);
  const readLegacy = () => readDb(legacyDb, db => ({
    requests: db.prepare('SELECT * FROM requests ORDER BY request_id').all(),
    notifications: db.prepare('SELECT * FROM notifications ORDER BY task_id').all(),
  }));

  await mkdir(dataDir, { recursive: true });
  const previous = new DatabaseSync(legacyDb);
  try {
    previous.exec(`CREATE TABLE requests(request_id TEXT PRIMARY KEY, task_id TEXT, revision INTEGER, done INTEGER NOT NULL,
        owner TEXT NOT NULL, checked_at INTEGER NOT NULL, misses INTEGER NOT NULL, resolution TEXT);
      CREATE TABLE notifications(task_id TEXT NOT NULL, revision INTEGER NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL,
        PRIMARY KEY(task_id,revision,purpose))`);
    previous.prepare('INSERT INTO requests VALUES(?,?,1,0,?,0,0,?)')
      .run(originalTask.requestId, originalTask.id, codexOwnerKey(policy.ownerBindings[0]), 'accepted');
    previous.prepare('INSERT INTO notifications VALUES(?,1,?,?)')
      .run(originalTask.id, codexOwnerKey(policy.ownerBindings[0]) + ':automatic', 'uncertain');
  } finally { previous.close(); }
  const oldState = readLegacy();
  await run(false);
  const oldInput = '帮我查一下服务器的代码，交给 Codex 做';
  assert.equal(await receive('legacy-event', oldInput), 'sent');
  assert.ok(modelRequests.every(call => !call.tools?.some(tool => tool.function.name === 'delegate_task')));
  const callCount = modelRequests.length;
  assert.equal(await receive('old-publish', '把这版上线'), 'sent');
  assert.match(renderText(userReply('old-publish')?.body), /入口已停用/);
  assert.equal(await receive('guest-legacy', '/task 历史 OLD-42', otherMember), 'sent');
  assert.match(renderText(userReply('guest-legacy')?.body), /仅对已配置的本人 QQ 私聊开放/);
  assert.equal(legacyReads.length, 0);
  assert.equal(await receive('owner-history', '/task 历史 OLD-42'), 'sent');
  assert.match(renderText(userReply('owner-history')?.body), /旧任务已有结论/);
  assert.deepEqual(legacyReads, ['/tasks/OLD-42']);
  assert.equal(modelRequests.length, callCount);
  assert.equal(legacyWrites.length, 0);
  assert.equal(existsSync(tasksDb), false);
  assert.equal(existsSync(join(dataDir, 'codex-publication.sqlite')), false);
  await stop();
  const oldReadCount = legacyReads.length;
  const oldSends = () => sent.filter(({ body }) => !body.msg_id && renderText(body).includes('旧任务已有结论')).length;
  assert.equal(oldSends(), 0);

  await run(true);
  assert.equal(await receive('legacy-event', oldInput), 'duplicate');
  assert.equal(await receive('legacy-query', '/task 历史 OLD-42'), 'sent');
  assert.match(renderText(userReply('legacy-query')?.body), /OLD-42/);
  assert.match(renderText(userReply('legacy-query')?.body), /旧任务已有结论/);
  assert.ok(legacyReads.includes('/tasks/OLD-42'));
  assert.equal(await receive('guest-submit', '/task 新建 其他用户的任务', otherMember), 'sent');
  assert.match(renderText(userReply('guest-submit')?.body), /仅对已配置的本人 QQ 私聊开放/);
  assert.equal(countTasks(), 0);

  const request = '请交给后台，' + initialGoal;
  assert.equal(await receive('new-event', request), 'sent');
  const taskId = taskReceipt('new-event');
  assert.equal(await receive('new-event', request), 'duplicate');
  assert.deepEqual(await expectFileDelivery(1, 'unknown'), Buffer.from(originalFile));

  assert.equal(await receive('guest-read', '/task 查询 ' + taskId + ' 1', otherMember), 'sent');
  assert.match(renderText(userReply('guest-read')?.body), /仅对已配置的本人 QQ 私聊开放/);
  assert.equal(await receive('guest-reclaim', '/task 重领 ' + taskId + ' 1', otherMember), 'sent');
  assert.match(renderText(userReply('guest-reclaim')?.body), /仅对已配置的本人 QQ 私聊开放/);
  assert.equal(uploads.length, 1);
  assert.equal(await receive('status-1', '/task 查询 ' + taskId + ' 1'), 'sent');
  assert.match(renderText(userReply('status-1')?.body), /已完成[\s\S]*送达未确认/);

  assert.equal(await receive('independent-event', '/task 新建 ' + independentGoal), 'sent');
  const independentId = taskReceipt('independent-event');
  assert.notEqual(independentId, taskId);
  assert.deepEqual(await expectFileDelivery(2), Buffer.from(independentFile));
  assert.equal(await receive('independent-status', '/task 查询 ' + independentId + ' 1'), 'sent');
  assert.match(renderText(userReply('independent-status')?.body), /已完成[\s\S]*已送达/);

  assert.ok(sent.some(({body}) => !body.msg_id && renderText(body).includes('任务 1（第 1 版）')));
  const revise = '/task 续办 ' + taskId + ' 1 ' + revisedGoal;
  assert.equal(await receive('revise-2', revise), 'sent');
  const revisionStart = await observe(() => workerStarts.find(attempt => attempt.goal === revisedGoal), '第二版开始执行');
  assert.equal(revisionStart.priorResult, originalFile);
  assert.equal(await receive('status-running', '/task 查询 ' + taskId + ' 2'), 'sent');
  assert.match(renderText(userReply('status-running')?.body), /(?:执行中|处理中|运行中|正在)/);
  revisionGate.resolve();
  assert.deepEqual(await expectFileDelivery(3), Buffer.from(revisedFile));
  await stop();

  // A pre-numbering QQ database has tasks and source bindings but no number table.
  const existing = new DatabaseSync(tasksDb);
  try { existing.exec('DROP TRIGGER qq_number_new_task; DROP TABLE qq_task_numbers'); }
  finally { existing.close(); }
  await run(true);
  assert.equal(await receive('revise-2', revise), 'duplicate');
  assert.equal(await receive('cancel-closed', '/task 取消 ' + taskId + ' 2'), 'sent');
  assert.match(renderText(userReply('cancel-closed')?.body), /已经?结案/);
  const reclaim = '/task 重领 ' + taskId + ' 1';
  assert.equal(await receive('reclaim-1', reclaim), 'sent');
  assert.equal(await receive('reclaim-1', reclaim), 'duplicate');
  assert.deepEqual(await expectFileDelivery(4), Buffer.from(originalFile));
  await stop();

  await run(true);
  const faultDb = new DatabaseSync(tasksDb);
  try {
    faultDb.exec('ALTER TABLE task_scheduler_policy RENAME TO unavailable_policy');
    await observe(() => coordinatorFailures.length, '无新 QQ 消息时协调器主动上报停止');
    assert.equal(coordinatorFailures.length, 1);
    assert.equal(coordinatorFailures[0].failed, true);
    assert.equal(harness.info().taskCoordinator.failed, true);
  } finally {
    faultDb.exec('ALTER TABLE unavailable_policy RENAME TO task_scheduler_policy');
    faultDb.close();
    await stop();
  }
  await run(false);
  assert.equal(await receive('status-after-disable', '/task 查询 ' + taskId + ' 1'), 'sent');
  assert.equal(renderText(userReply('status-after-disable')?.body), renderText(userReply('status-1')?.body));
  const attemptsBefore = modelRequests.length;
  assert.equal(await receive('rollback-new', '请帮我重新整理记录'), 'sent');
  const callsAfterRollback = modelRequests.slice(attemptsBefore);
  assert.ok(callsAfterRollback.length > 0);
  assert.ok(callsAfterRollback.every(call => !call.tools?.some(tool => tool.function.name === 'delegate_task')));
  assert.equal(legacyWrites.length, 0);
  assert.deepEqual(legacyReads.slice(oldReadCount), ['/tasks/OLD-42']);
  assert.equal(oldSends(), 0);
  assert.deepEqual(readLegacy(), oldState);
  assert.equal(countTasks(), 2);
  assert.deepEqual(workerStarts, [{ goal: initialGoal }, { goal: independentGoal }, { goal: revisedGoal, priorResult: originalFile }]);
  assert.equal(taskId, '1');
  assert.equal(independentId, '2');
  const fullId = number => readDb(tasksDb, db => db.prepare('SELECT task_id FROM qq_task_numbers WHERE number=?').get(number).task_id);
  assert.equal(await receive('old-long-id', '/task 查询 ' + fullId(taskId)), 'sent');
  assert.match(renderText(userReply('old-long-id')?.body), /任务 1（第 2 版）/);
  const attempts = readDb(tasksDb, db => db.prepare('SELECT task_id, revision FROM task_attempts ORDER BY rowid').all()
    .map(({ task_id, revision }) => [task_id, revision]));
  assert.deepEqual(attempts, [[fullId(taskId), 1], [fullId(independentId), 1], [fullId(taskId), 2]]);
  const delivery = readDelivery();
  assert.deepEqual(delivery, [[fullId(taskId), 1, 'unknown'], [fullId(independentId), 1, 'sent'], [fullId(taskId), 2, 'sent'], [fullId(taskId), 1, 'sent']]);
  t.diagnostic(JSON.stringify({ taskId, independentId, attempts,
    delivery, uploads: uploads.map(file => ({ name: file.name, size: file.bytes.length })),
    legacyWrites: legacyWrites.length, legacyUnknownPreserved: true }));
});

test('idle QQTaskRouter does not invoke serializeOutput when no delivery is pending and tolerates transient SQLITE_BUSY', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-p6-idle-'));
  const dataDir = join(directory, 'data');
  await mkdir(dataDir, { recursive: true });
  let serializeCalls = 0;
  let failures = 0;
  const sentMessages = [];
  const router = new QQTaskRouter(
    {
      cwd: directory, dataDir, provider: 'fixture', model: 'fixture', apiKey: 'local-key',
      baseUrl: 'http://127.0.0.1:1/v1', contextWindow: 131072, maxOutputTokens: 4096,
      timeoutMs: 5_000, taskCoordinator: { enabled: true },
    },
    { route: ownerRoute, senderId: member },
    () => true,
    async message => {
      sentMessages.push(message);
      return { status: 'sent', externalMessageId: 'qq-msg-' + sentMessages.length };
    },
    operation => {
      serializeCalls++;
      return operation();
    },
    () => true,
    async attempt => '# 完成\n\n' + attempt.goal + '\n',
    undefined,
    () => { failures++; },
  );
  t.after(async () => {
    await router.close();
    await rm(directory, { recursive: true, force: true });
  });

  router.start();
  await wait(1_150);
  assert.equal(serializeCalls, 0, 'idle ticks must not acquire serializeOutput/ChannelHarness.outputs');
  assert.equal(failures, 0);

  const reply = await router.command(
    { eventId: 'evt-1', route: ownerRoute, senderId: member, text: '/task 新建 验证即时唤醒', sentAt: new Date().toISOString() },
    'source-1',
  );
  assert.match(reply, /已接下后台任务 1/);
  router.finishReply('source-1');
  await observe(() => sentMessages.length >= 2, 'kick 唤醒并完成投递');
  assert.ok(serializeCalls >= 1);
  assert.equal(failures, 0);

  const busyError = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5, errstr: 'database is locked' });
  for (let i = 0; i < 4; i++) {
    router.handleTickError(busyError);
    assert.equal(router.info().failed, false, `transient SQLITE_BUSY #${i + 1} must not fail coordinator`);
  }
  router.handleTickError(busyError);
  assert.equal(router.info().failed, true, '5 consecutive transient SQLITE_BUSY ticks should fail');
  assert.equal(failures, 1);
});

test('QQ /task 列表、省略版本续办取消重领、引用正文透传、自然语言工具门禁与送达重领提示', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-p6-ux-'));
  const dataDir = join(directory, 'data');
  await mkdir(dataDir, { recursive: true });
  const sent = [], toolCalls = [], startedGoals = [], errors = [];
  let failNextFile = true;
  const holdGate = Promise.withResolvers();
  const model = createServer(async (request, response) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'));
      if (isPreparationRequest(body)) return replyModel(response, preparationDelta('prepare-ux'), 'tool_calls');
      const userText = currentMessage(body)?.text ?? '';
      const hasActionResult = body.messages.some(message => message.role === 'assistant'
        && message.tool_calls?.some(tc => tc.function.name !== 'prepare_turn'));
      if (hasActionResult) {
        const lastTool = body.messages.findLast(message => message.role === 'tool');
        return replyModel(response, { role: 'assistant', content: `工具回执：${lastTool.content}` }, 'stop');
      }
      let call;
      if (userText.includes('异步整理')) call = { name: 'delegate_task', arguments: { prompt: '整理这段会议纪要' } };
      else if (userText.includes('任务1加一段结论')) call = { name: 'continue_coding_task', arguments: { id: '1', prompt: '加一段总结结论' } };
      else if (userText.includes('润色任务1')) call = { name: 'continue_coding_task', arguments: { id: '1', prompt: '润色全文措辞' } };
      else if (userText.includes('任务1没收到')) call = { name: 'send_coding_result', arguments: { id: '1' } };
      else if (userText.includes('再发一次任务1')) call = { name: 'send_coding_result', arguments: { id: '1' } };
      else if (userText.includes('列出最近任务')) call = { name: 'list_tasks', arguments: { limit: 5 } };
      else if (userText.includes('取消任务3')) call = { name: 'cancel_task', arguments: { id: '3' } };
      if (!call) return replyModel(response, { role: 'assistant', content: '收到。' }, 'stop');
      toolCalls.push(call);
      return replyModel(response, { role: 'assistant', tool_calls: [{
        index: 0, id: `ux-${toolCalls.length}`, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }] }, 'tool_calls');
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const config = {
    cwd: directory, dataDir, provider: 'fixture', model: 'fixture', apiKey: 'local-key',
    baseUrl: `http://127.0.0.1:${model.address().port}/v1`, contextWindow: 131072, maxOutputTokens: 2048,
    timeoutMs: 5000, taskCoordinator: { enabled: true },
  };
  const policy = { version: 1, ownerBindings: [{ route: ownerRoute, senderId: member }] };
  const harness = new ChannelHarness(config, [ownerRoute], {
    async send(message) {
      sent.push(message);
      if (message.file && failNextFile) {
        failNextFile = false;
        return { status: 'unknown' };
      }
      return { status: 'sent', externalMessageId: `msg-${sent.length}` };
    },
  }, 0, policy, undefined, undefined, undefined, {
    async taskGenerator(attempt) {
      startedGoals.push(attempt.goal);
      if (attempt.goal.includes('阻塞待取消')) await holdGate.promise;
      return `# 结果\n\n${attempt.goal}\n`;
    },
  });
  t.after(async () => {
    holdGate.resolve();
    await harness.close();
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  await harness.start();

  const sendMsg = (eventId, text, extra = {}) => harness.handle({
    route: ownerRoute, eventId, senderId: member, senderName: '主人', mentioned: true,
    sentAt: new Date().toISOString(), text, ...extra,
  });
  const replyFor = eventId => sent.find(item => item.replyToMessageId === eventId)?.text ?? '';

  assert.equal(await sendMsg('list-empty', '/task 列表'), 'sent');
  assert.match(replyFor('list-empty'), /还没有后台任务/);

  assert.equal(await sendMsg('new-quote', '/task 新建 整理引用要点', {
    quote: { messageId: 'q-1', inlineMessages: [{ text: '需要整理的第一段引用原文' }] },
  }), 'sent');
  assert.match(replyFor('new-quote'), /任务 1（第 1 版）/);
  await observe(() => startedGoals.length === 1, '任务 1 开始执行');
  assert.match(startedGoals[0], /整理引用要点\n\n\[引用内容\]\n需要整理的第一段引用原文/);
  await observe(() => sent.some(item => item.file && item.deliveryMode === 'active'), '任务 1 文件首次发送');

  assert.equal(await sendMsg('query-unknown', '/task 查询 1'), 'sent');
  assert.match(replyFor('query-unknown'), /送达未确认。可发 \/task 重领 1 重新发送。/);

  assert.equal(await sendMsg('nat-dispatch', '异步整理这段会议纪要'), 'sent');
  assert.match(replyFor('nat-dispatch'), /任务 2（第 1 版）/);
  await observe(() => startedGoals.length === 2, '任务 2 开始执行');

  assert.equal(await sendMsg('revise-no-ver', '/task 续办 1 改为分点列出'), 'sent');
  assert.match(replyFor('revise-no-ver'), /任务 1（第 2 版）/);
  await observe(() => startedGoals.length === 3, '任务 1 第 2 版开始执行');

  assert.equal(await sendMsg('nat-cont-1', '任务1加一段结论'), 'sent');
  assert.match(replyFor('nat-cont-1'), /任务 1（第 3 版）/);
  await observe(() => startedGoals.length === 4, '任务 1 第 3 版开始执行');

  assert.equal(await sendMsg('nat-cont-2', '润色任务1'), 'sent');
  assert.match(replyFor('nat-cont-2'), /任务 1（第 4 版）/);
  await observe(() => startedGoals.length === 5, '任务 1 第 4 版开始执行');

  assert.equal(await sendMsg('nat-reclaim-1', '任务1没收到'), 'sent');
  assert.match(replyFor('nat-reclaim-1'), /已登记重领任务 1（第 4 版）/);
  assert.equal(await sendMsg('nat-reclaim-2', '再发一次任务1'), 'sent');
  assert.match(replyFor('nat-reclaim-2'), /已登记重领任务 1（第 4 版）/);

  assert.equal(await sendMsg('list-cmd', '/task 列表'), 'sent');
  assert.match(replyFor('list-cmd'), /任务 2（第 1 版）[\s\S]*任务 1（第 4 版）/);

  assert.equal(await sendMsg('nat-list', '列出最近任务'), 'sent');
  assert.match(replyFor('nat-list'), /任务 2（第 1 版）[\s\S]*任务 1（第 4 版）/);

  assert.equal(await sendMsg('new-cancel', '/task 新建 阻塞待取消任务'), 'sent');
  await observe(() => startedGoals.some(goal => goal.includes('阻塞待取消')), '任务 3 进入执行');
  assert.equal(await sendMsg('nat-cancel', '取消任务3'), 'sent');
  assert.match(replyFor('nat-cancel'), /取消/);
  holdGate.resolve();
  assert.equal(await sendMsg('cmd-cancel', '/task 取消 2'), 'sent');
  assert.match(replyFor('cmd-cancel'), /已经结案/);
});
