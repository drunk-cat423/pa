import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ChannelHarness } from '../dist/channel-harness.js';
import { readConfig } from '../dist/config.js';
import { currentMessage, isPreparationRequest, preparationDelta } from './fixtures/turn-preparation.mjs';

function modelReply(res, delta, finish) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, reason] of [[delta, null], [{}, finish]]) {
    const data = { id: 'local', object: 'chat.completion.chunk', model: 'local', created: 1,
      choices: [{ index: 0, delta: part, finish_reason: reason }] };
    res.write('data: ' + JSON.stringify(data) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
}

async function until(predicate) {
  const deadline = Date.now() + 12_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error('等待后台回执超时');
    await wait(25);
  }
}

test('本人私聊按登记项目和固定提交接分析任务，重放与拒绝不触发额外执行', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-codex-qq-'));
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\pa-code-read-' + randomUUID() : join(directory, 'read.sock');
  const commit = 'a'.repeat(40), env = { PA_PROVIDER: 'fixture', PA_MODEL: 'fixture', PA_API_KEY: 'local',
    PA_TASK_COORDINATOR_ENABLED: 'true', PA_CODEX_READ_SOCKET: '/run/pa-codex-read.sock',
    PA_CODEX_READ_PROJECTS: JSON.stringify({ daily: commit, other: commit }) };
  assert.deepEqual(readConfig(env).codexRead.projects, { daily: commit, other: commit });
  for (const bad of ['../daily', 'constructor', 'prototype', '__proto__']) {
    assert.throws(() => readConfig({ ...env, PA_CODEX_READ_PROJECTS: JSON.stringify({ [bad]: commit }) }), /项目/);
  }
  assert.throws(() => readConfig({ ...env, PA_CODEX_READ_PROJECTS: '{"daily":"main"}' }), /提交号/);

  const owner = { channel: 'qq', accountId: 'fixture', roomType: 'private', roomId: 'owner' };
  const guest = { ...owner, roomId: 'guest' };
  const policy = { version: 1, ownerBindings: [{ route: owner, senderId: owner.roomId }] };
  const natural = '请让 Codex 分析 daily 项目如何生成日报。';
  const report = '# daily 的分析结果\n从固定提交读取。';
  const uploads = [], sent = [], starts = [], projections = new Map();
  let allowCompletion = false, textJobs = 0, harness;
  const remote = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/attempts') {
      starts.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
      res.end(JSON.stringify({ state: 'running' })); return;
    }
    const key = decodeURIComponent(req.url.slice('/attempts/'.length));
    const state = starts.some(s => s.attemptKey === key) ? (allowCompletion ? 'succeeded' : 'running') : 'absent';
    res.end(JSON.stringify({ state, ...(state === 'succeeded' ? { text: report } : {}) }));
  });
  const model = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    if (isPreparationRequest(body)) return modelReply(res, preparationDelta('prepare'), 'tool_calls');
    const event = currentMessage(body)?.eventId;
    const tools = body.tools?.map(t => t.function.name) ?? [];
    projections.set(event, tools);
    if ((event === 'analysis' || event === 'wrong') && !body.messages.some(message => message.role === 'tool' && message.name === 'analyze_project')) {
      return modelReply(res, { role:'assistant',tool_calls:[{index:0,id:'analysis-local',type:'function',
        function:{name:'analyze_project',arguments:JSON.stringify({project:event === 'wrong' ? 'other' : 'daily'})}}] }, 'tool_calls');
    }
    return modelReply(res, { role:'assistant',content:'请写明需要分析的登记项目。' }, 'stop');
  });
  const transport = { async send(message) {
    sent.push(message);
    if (message.file) uploads.push(Buffer.from(message.file.data).toString());
    return {status:'sent',externalMessageId:'out-' + sent.length};
  } };
  t.after(async () => {
    await harness?.close();
    for (const server of [remote, model]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([new Promise(resolve => remote.listen(socketPath, resolve)), new Promise(resolve => model.listen(0, '127.0.0.1', resolve))]);
  const open = async codexRead => {
    const config = {cwd:directory,dataDir:directory,provider:'fixture',model:'fixture',apiKey:'local',
      baseUrl:'http://127.0.0.1:' + model.address().port,contextWindow:65536,maxOutputTokens:4096,timeoutMs:7000,
      taskCoordinator:{enabled:true}, ...(codexRead ? {codexRead} : {})};
    harness = new ChannelHarness(config,[owner,guest],transport,0,policy,undefined,undefined,undefined,{
      taskGenerator:async () => { textJobs++; return '文字任务正常'; },
    });
    await harness.start();
  };
  const inbound = (eventId, text, route=owner) => harness.handle({route,eventId,text,senderId:route.roomId,
    senderName:'fixture',mentioned:true,sentAt:new Date().toISOString()});
  const latest = () => sent.at(-1)?.text;
  const read = sql => {
    const db=new DatabaseSync(join(directory,'task-coordinator.sqlite'),{readOnly:true});
    try {return db.prepare(sql).all();} finally {db.close();}
  };

  await open();
  await inbound('disabled', '说明后台支持哪些任务。');
  assert.ok(!projections.get('disabled').includes('analyze_project'));
  await harness.close();
  await open({socketPath,projects:{daily:commit,other:commit}});
  await inbound('guest', '请让 Codex 分析 daily 的入口', guest);
  assert.ok(!projections.get('guest').includes('analyze_project'));
  await inbound('forbidden', '/task 分析 daily 检查入口', guest);
  assert.match(latest(), /仅对.*本人/);
  await inbound('unknown', '/task 分析 /etc/daily 检查入口');
  assert.match(latest(), /登记的项目/);
  await inbound('write', '/task 分析 daily 修改代码并部署');
  assert.match(latest(), /只读/);
  await inbound('wrong', '请让 Codex 分析 daily。');
  assert.equal(read('SELECT count(*) n FROM tasks')[0].n, 0);

  assert.equal(await inbound('analysis', natural), 'sent');
  assert.ok(projections.get('analysis').includes('analyze_project'));
  assert.match(latest(), new RegExp('任务 1.*项目 daily，提交 ' + commit));
  assert.equal(await inbound('analysis', natural), 'duplicate');
  await until(() => starts.length === 1);
  assert.equal(starts[0].project,'daily');
  assert.equal(starts[0].commit,commit);
  assert.equal(starts[0].goal,natural);
  await inbound('text', '/task 新建 整理笔记');
  await until(() => uploads.includes('文字任务正常'));
  assert.equal(textJobs, 1);
  allowCompletion = true;
  await until(() => uploads.includes(report));
  await inbound('reclaim', '/task 重领 1 1');
  await until(() => uploads.filter(text => text === report).length === 2);
  assert.equal(starts.length,1);
  await harness.close();
  await open({socketPath,projects:{daily:'b'.repeat(40),other:commit}});
  assert.equal(await inbound('analysis', natural), 'duplicate');
  await inbound('status', '/task 查询 1');
  assert.match(latest(),new RegExp('已完成[\\s\\S]*' + commit));
  assert.equal(starts.length,1);
  assert.equal(read('SELECT count(*) n FROM task_attempts')[0].n,2);
  const foregroundCalls = projections.size;
  await inbound('command', '/task 分析 daily 配置从哪里读取？');
  assert.match(latest(),new RegExp('任务 3.*项目 daily，提交 ' + 'b'.repeat(40)));
  assert.equal(projections.size,foregroundCalls);
  await until(() => starts.length === 2);
  assert.equal(starts[1].goal,'配置从哪里读取？');
  assert.equal(starts[1].commit,'b'.repeat(40));
});
