import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { TaskDeliveryStore } from '../dist/task-coordinator/delivery-store.js';
import { createTaskExecutionHost } from '../dist/task-coordinator/execution-host.js';
import { TaskCoordinatorStore } from '../dist/task-coordinator/store.js';

test('Codex pool preserves old text capacity and reconciles the original socket after admission is disabled', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-read-adapter-'));
  const file = join(dir, 'coordinator.sqlite');
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\pa-read-' + randomUUID() : join(dir, 'read.sock');
  const commit = 'a'.repeat(40);
  const config = { timeoutMs: 3000, codexRead: { socketPath: socket, projects: { demo: commit } } };
  let store = new TaskCoordinatorStore(file), delivery = new TaskDeliveryStore(file);
  let responseState = { state:'absent' }, host, timer = Date.now();
  const starts = [], inspections = [], owner = 'operator';
  const result = '# 项目分析\n真实版本标记。';
  const server = createServer(async (request, response) => {
    if (request.method === 'POST') {
      starts.push(JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8')));
      return response.destroy(); // Boundary crossed: PA cannot know whether the call has started.
    }
    inspections.push(request.url);
    response.end(JSON.stringify(responseState));
  });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(socket, ok); });
  t.after(async () => {
    await host?.close();
    store.close(); delivery.close();
    await new Promise(resolve => server.close(resolve));
    await rm(dir,{ recursive:true, force:true });
  });
  function openHost(options) {
    return createTaskExecutionHost({ store, owner, deliveryStore:delivery, config: options, now:() => timer,
      generate: async attempt => '文字任务：' + attempt.goal });
  }
  async function tick() {
    const round = host.scheduler.tick();
    await Promise.all([...round.dispatches, ...round.recoveries]);
  }
  function submit(key, capability, materials) {
    return store.submit(owner, key, { goal:key, capability, materials, deadlineAt:timer+30000,
      budget:1, outputFormats:['text/markdown'], requiredArtifactFormats:['text/markdown'] });
  }
  const plain = { timeoutMs:3000 };
  host = openHost(plain);
  const old = submit('既有文字工作','write',[]);
  await tick();
  await host.close();
  assert.ok(delivery.readArtifact(owner, old, 'result.md'));
  host = openHost(config);
  const inspectDb = new DatabaseSync(file, {readOnly:true});
  try {
    const [global,perOwner,pools] = JSON.parse(inspectDb.prepare('select limits_json from task_scheduler_policy').get().limits_json);
    assert.deepEqual([global,perOwner], [2,2]);
    assert.deepEqual(Object.fromEntries(pools), { 'pa-text-model':2,'codex-read-local':1 });
  } finally { inspectDb.close(); }
  const task = submit('分析版本','project-read',['demo',commit]);
  await tick();
  assert.equal(starts.length,1);
  const attemptKey = starts[0].attemptKey;
  assert.deepEqual(starts[0], {attemptKey, project:'demo',commit,goal:'分析版本',deadlineAt:timer+30000});
  await tick(); // GET absent while a POST may be in transit cannot prove non-execution.
  assert.equal(host.scheduler.usage().global,1);
  const nextCodex = submit('下一个分析','project-read',['demo',commit]);
  const nextText = submit('另外的文字工作','write',[]);
  await tick();
  assert.equal(store.status(owner,nextCodex.taskId).phase,'queued');
  assert.ok(delivery.readArtifact(owner,nextText,'result.md'));
  await host.close();
  store.close(); delivery.close();
  store = new TaskCoordinatorStore(file); delivery = new TaskDeliveryStore(file);
  assert.throws(() => openHost({...config,codexRead:{...config.codexRead,socketPath:socket+'.other'}}), /inconsistent_worker_socket/);
  host = openHost(plain);
  timer += 2000; responseState = { state:'succeeded', text:result };
  await tick();
  assert.equal(starts.length,1);
  assert.ok(inspections.length > 0 && inspections.every(path => path === '/attempts/'+attemptKey));
  assert.equal(host.scheduler.usage().global,0);
  assert.equal(store.status(owner,nextCodex.taskId).phase,'queued');
  assert.equal(store.status(owner,task.taskId).conclusion.status,'succeeded');
  assert.ok(store.status(owner,task.taskId).conclusion.summary.includes(commit));
  assert.equal(Buffer.from(delivery.readArtifact(owner, task,'result.md').bytes).toString(),result);

  await host.close();
  host = openHost(config);
  responseState = { state:'unknown' };
  await tick();
  timer += 2000;
  await tick();
  assert.equal(host.scheduler.usage().global,1, 'unknown alone cannot release a potentially running call');
  timer += 65_000;
  await tick();
  const closed = store.status(owner,nextCodex.taskId).conclusion;
  assert.equal(closed.status,'outcome_unknown');
  assert.equal(host.scheduler.usage().global,1, 'closing the revision does not release a live process');
  const later = submit('恢复后继续接单','project-read',['demo',commit]);
  await tick();
  assert.equal(store.status(owner,later.taskId).phase,'queued');
  responseState = { state:'unknown', stopped:true };
  timer += 2000;
  await tick();
  assert.equal(host.scheduler.usage().global,0);
  assert.deepEqual(store.status(owner,nextCodex.taskId).conclusion,closed);
  assert.equal(starts.length,2, 'neither original submission was repeated');
  await tick();
  assert.equal(starts.length,3);
  assert.equal(starts[2].goal,'恢复后继续接单');
  responseState = {state:'succeeded',text:'新任务的报告'};
  timer += 2000;
  await tick();
  assert.equal(store.status(owner,later.taskId).conclusion.status,'succeeded');
  const changed = submit('更换登记版本','project-read',['demo','b'.repeat(40)]);
  await tick();
  assert.equal(starts.length,3);
  assert.equal(store.status(owner,changed.taskId).conclusion.status,'failed');
});
