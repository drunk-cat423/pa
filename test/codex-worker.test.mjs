import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexWorkerConfig, startCodexWorker } from '../dist/codex-worker.js';

test('Retired Codex worker rejects submissions and serves unchanged owner history across restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-codex-history-'));
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\legacy-codex-' + randomUUID() : join(dir, 'history.sock');
  const owner = 'a'.repeat(64), other = 'b'.repeat(64);
  const config = codexWorkerConfig({ PA_CODEX_STATE_DIR: dir, PA_CODEX_OWNER: owner, PA_CODEX_SOCKET: socket });
  const first = randomUUID(), queued = randomUUID(), foreign = randomUUID();
  const oldDate = '2020-01-01T00:00:00.000Z';
  const task = (id, revision, status, who = owner) => ({
    id, revision, status, owner: who, requestId: id + '-' + revision,
    mode: 'fix', prompt: '历史要求', createdAt: oldDate, updatedAt: oldDate,
    threadId: 'original-thread', model: 'historical-model', reasoning: 'high',
  });
  const data = JSON.stringify({ version: 1, requests: {}, tasks: [
    task(first, 1, 'completed'), task(first, 2, 'running'), task(queued, 1, 'queued'), task(foreign, 1, 'failed', other),
  ] });
  const ledger = join(dir, 'tasks.json');
  writeFileSync(ledger, data);
  const result = join(dir, 'results', first + '-1');
  mkdirSync(result, { recursive: true });
  writeFileSync(join(result, 'summary.txt'), '首版结论');
  writeFileSync(join(result, 'diff.txt'), '未发布的改动');
  const workspace = join(dir, 'workspaces', first);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'unpublished.txt'), '工作副本');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  function call(method, path, input) {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath: socket, method, path, agent: false }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', reject);
      req.end(input ? JSON.stringify(input) : undefined);
    });
  }
  for (let start = 0; start < 2; start++) {
    const server = await startCodexWorker(config);
    try {
      for (const extra of [{}, { taskId: first }]) {
        assert.equal((await call('POST', '/tasks', { owner, requestId: 'new', mode: 'fix', prompt: '继续', ...extra })).status, 405);
      }
      assert.equal((await call('GET', '/tasks?owner=' + other)).status, 403);
      assert.equal((await call('GET', '/tasks/' + foreign + '?owner=' + owner)).status, 404);
      const rows = (await call('GET', '/tasks?owner=' + owner)).body.tasks;
      assert.deepEqual(rows.map(({ id, revision, status }) => ({ id, revision, status })), [
        { id: first, revision: 2, status: 'running' }, { id: queued, revision: 1, status: 'queued' },
      ]);
      const history = (await call('GET', '/tasks/' + first + '?owner=' + owner + '&revision=1')).body;
      assert.equal(history.summary, '首版结论');
      assert.equal(history.diff, '未发布的改动');
      assert.deepEqual((await call('GET', '/tasks?owner=' + owner + '&requestId=' + first + '-1')).body.tasks, [history]);
      if (process.platform !== 'win32') {
        await assert.rejects(startCodexWorker(config), { code: 'EADDRINUSE' });
        assert.equal((await call('GET', '/tasks?owner=' + owner)).status, 200);
      }
    } finally { await server.close(); }
    if (process.platform !== 'win32') assert.equal(existsSync(socket), false, 'close releases the pathname for the next start');
    assert.equal(readFileSync(ledger, 'utf8'), data);
    assert.equal(readFileSync(join(workspace, 'unpublished.txt'), 'utf8'), '工作副本');
  }
});
