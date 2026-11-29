import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startPublisher } from '../scripts/deployment/pa-publisher.mjs';
import { selectChangedTests } from '../scripts/repo-check-scopes.mjs';
test('source-only publication selects existing regressions and includes new tests in the same acceptance', async () => {
  const root=await mkdtemp(join(tmpdir(),'pa-publish-tests-'));
  try {
    await mkdir(join(root,'test'));
    for(const name of ['runtime-search.test.mjs','runtime-cache-prefix.test.mjs','new-incident.test.mjs']) await writeFile(join(root,'test',name),'');
    const related=selectChangedTests(root,['src/web-search.ts','test/new-incident.test.mjs']);
    assert.ok(related.files.includes('runtime-search.test.mjs'));
    assert.ok(related.files.includes('new-incident.test.mjs'));
    assert.ok(related.files.includes('runtime-cache-prefix.test.mjs'));
    assert.equal(new Set(related.files).size,related.files.length);
    assert.deepEqual(selectChangedTests(root,['src/unknown-new-module.ts']).files,
      ['new-incident.test.mjs','runtime-cache-prefix.test.mjs','runtime-search.test.mjs']);
    assert.deepEqual(selectChangedTests(root,['test/new-incident.test.mjs']).files,['new-incident.test.mjs']);
    assert.deepEqual(selectChangedTests(root,['docs/usage.md']).files,[]);
    assert.deepEqual(selectChangedTests(root,['test/fixtures/request-text.mjs']).files,
      ['new-incident.test.mjs','runtime-cache-prefix.test.mjs','runtime-search.test.mjs']);
    assert.ok(!selectChangedTests(root,['src/web-search.ts','test/deleted.test.mjs']).files.includes('deleted.test.mjs'));
  }finally{await rm(root,{recursive:true,force:true});}
});

test('retired publisher refuses new and resumed releases and preserves the original ledger', async t => {
  const dir = await mkdtemp(join(tmpdir(),'pa-release-history-'));
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\pa-history-' + randomUUID() : join(dir,'publisher.sock');
  const owner = 'a'.repeat(64);
  const jobs = ['prepared', 'queued', 'running', 'succeeded'].map(status => ({id:randomUUID(), owner, status}));
  const original = JSON.stringify({version:1,releases:jobs});
  const path = join(dir,'releases.json');
  await writeFile(path,original);
  const server = await startPublisher({directory:dir,socket,owner});
  t.after(async () => { await server.close(); await rm(dir,{recursive:true,force:true}); });
  function call(method,path) {
    return new Promise((ok,fail) => {
      const req = request({socketPath:socket,method,path}, async res => {
        const chunks = [];
        for await (const part of res) chunks.push(part);
        ok({code:res.statusCode,body:JSON.parse(Buffer.concat(chunks))});
      });
      req.on('error',fail); req.end();
    });
  }
  assert.equal((await call('POST','/releases')).code,410);
  assert.equal((await call('POST','/releases/'+jobs[0].id+'/start')).code,410);
  assert.equal((await call('GET','/releases?owner=other')).code,403);
  assert.deepEqual((await call('GET','/releases?owner='+owner)).body.releases,jobs);
  assert.equal(await readFile(path,'utf8'),original);
});
