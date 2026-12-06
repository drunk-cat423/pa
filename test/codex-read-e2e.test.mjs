import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { ChannelHarness } from '../dist/channel-harness.js';
import { startCodexReadService } from '../dist/codex-read-service.js';

test('QQ analysis reads only the pinned files while an independent text task finishes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pa-codex-read-'));
  const repo = join(root, 'project');
  const directory = join(root, 'worker');
  const codexHome = join(root, 'worker-home');
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\pa-cr-' + randomUUID() : join(root,'cr.sock');
  const release = Promise.withResolvers();
  let harness, service;
  t.after(async () => {
    release.resolve();
    try { await harness?.close(); } finally {
      try { await service?.close(); } finally { await rm(root,{recursive:true,force:true}); }
    }
  });
  for (const path of [repo,directory,codexHome]) await mkdir(path,{mode:0o700});
  const git = (...args) => execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
  git('init','-q');
  await writeFile(join(repo,'report.ts'),'export const weekday = "Monday";\n');
  await writeFile(join(repo,'private.txt'),'unregistered private notes');
  git('add','report.ts','private.txt');
  git('-c','user.name=Fixture','-c','user.email=local@example.invalid','commit','-qm','fixture');
  const commit = git('rev-parse','HEAD');
  await writeFile(join(repo,'report.ts'),'uncommitted local draft\n');
  const runs = [];
  service = await startCodexReadService({
    directory,socket,codexBin:process.execPath,codexHome,
    projects:[{name:'daily',repository:repo,commit,files:['report.ts']}],
  },async input => {
    runs.push(input);
    await release.promise;
    return '日报在周一生成，见 report.ts。';
  });

  const route = {channel:'qq',accountId:'app',roomType:'private',roomId:'owner'};
  const sent = [];
  const config = {cwd:root,dataDir:join(root,'pa'),provider:'fixture',apiKey:'local-test',model:'fixture',
    baseUrl:'http://127.0.0.1:1',contextWindow:131072,maxOutputTokens:4096,timeoutMs:6000,
    taskCoordinator:{enabled:true},codexRead:{socketPath:socket,projects:{daily:commit}}};
  const text = '文字任务已经单独完成。';
  harness = new ChannelHarness(config,[route],{
    send:async message => { sent.push(message); return {status:'sent',externalMessageId:'receipt-'+sent.length}; },
  },0,{version:1, ownerBindings:[{route,senderId:'owner'}]},undefined,undefined,undefined,{taskGenerator:async()=>text});
  await harness.start();
  const send = (eventId,question) => harness.handle({route,eventId,senderId:'owner',text:question,mentioned:false,sentAt:new Date().toISOString()});
  async function until(condition) {
    for (let i=0; i<200; i++) { if (condition()) return; await wait(50); }
    assert.fail('timed out awaiting QQ delivery: ' + JSON.stringify(sent.map(m=>m.text)));
  }
  const files = () => sent.filter(m=>m.file).map(m=>m.file.data.toString('utf8'));
  const question = '/task 分析 daily 日报在哪天生成？请指出相关文件。';
  assert.equal(await send('read-1',question),'sent');
  assert.ok(sent.some(m=>m.text.includes('任务 1') && m.text.includes('daily') && m.text.includes(commit.slice(0,8))), JSON.stringify(sent));
  await until(()=>runs.length===1);
  assert.equal(runs[0].commit,commit);
  assert.deepEqual(runs[0].files.map(f=>[f.path,f.text]),[['report.ts','export const weekday = "Monday";\n']]);
  assert.equal(await send('read-1',question),'duplicate');
  assert.equal(await send('text-1','/task 新建 整理一份简短提纲'),'sent');
  await until(()=>files().includes(text));
  assert.equal(files().length,1);
  release.resolve();
  await until(()=>files().some(f=>f.includes('report.ts')));
  assert.equal(await send('reclaim-1','/task 重领 1 1'),'sent');
  await until(()=>files().length===3);
  assert.equal(files()[2],files()[1]);
  assert.equal(runs.length,1);
  assert.equal(await readFile(join(repo,'report.ts'),'utf8'),'uncommitted local draft\n');
});
