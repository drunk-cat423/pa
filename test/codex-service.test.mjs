import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readLegacyCodexHistory } from '../dist/codex-service.js';

test('旧 Codex 历史按本人读取封存状态，隐藏原命令输出和补丁', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-legacy-history-'));
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\pa-history-' + randomUUID() : join(directory, 'history.sock');
  const routes = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    routes.push([req.method, url.pathname, url.searchParams.get('owner')]);
    const record = {id:'old-1', revision:2, status:'running', summary:'执行前的说明。\n```sh\nPRIVATE_OUTPUT\n```',
      diff:'diff --git a/private b/private\nPRIVATE_PATCH'};
    res.end(JSON.stringify(url.pathname === '/tasks' ? {tasks:[record]} : record));
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, {recursive:true, force:true});
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
  const list = await readLegacyCodexHistory(socket, 'owner-id');
  const detail = await readLegacyCodexHistory(socket, 'owner-id', 'old-1');
  assert.match(list, /old-1.*封存时状态.*最终结果未确认/);
  assert.match(detail, /执行前的说明/);
  assert.doesNotMatch(detail, /PRIVATE_OUTPUT|PRIVATE_PATCH/);
  await assert.rejects(readLegacyCodexHistory(socket, 'owner-id', '../releases'), /旧任务编号无效/);
  assert.deepEqual(routes, [['GET','/tasks','owner-id'], ['GET','/tasks/old-1','owner-id']]);
});
