import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { startCodexReadService } from '../dist/codex-read-service.js';

test('read worker returns the saved report after restart without a second CLI start', async t => {
  const root = await mkdtemp(join(tmpdir(),'pa-cr-replay-'));
  const repository = join(root,'repo'), directory = join(root,'state'), codexHome = join(root,'auth');
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\cr-' + randomUUID() : join(root,'x.sock');
  const starts = join(root,'starts'), codexBin = join(root,'fake-codex.cjs');
  let service;
  t.after(async () => { try { await service?.close(); } finally { await rm(root,{recursive:true,force:true}); } });
  for (const dir of [repository,directory,codexHome]) await mkdir(dir,{mode:0o700});
  const git = (...args) => execFileSync('git',['-C',repository,...args],{encoding:'utf8'}).trim();
  git('init','-q');
  await writeFile(join(repository,'README.md'),'Pinned README\n');
  git('add','README.md'); git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','test');
  const commit = git('rev-parse','HEAD');
  const config = {socket,directory,codexHome,codexBin,projects:[{name:'demo',repository,commit,files:['README.md']}]};
  const report = 'README.md: Pinned README';
  let localStarts = 0;
  let run;
  if (process.platform === 'linux') {
    // Keep the production child-process path and replace only the paid executable.
    await writeFile(codexBin,'#!'+process.execPath+'\n'+
      'const fs=require("node:fs"); const args=process.argv.slice(2);\n'+
      'if (!args.includes("--ignore-user-config") || !args.includes("read-only") || !fs.readFileSync(0,"utf8").includes("Pinned README")) process.exit(2);\n'+
      'fs.appendFileSync('+JSON.stringify(starts)+',"start\\n");\n'+
      'fs.writeFileSync(args[args.indexOf("--output-last-message")+1],'+JSON.stringify(report)+');\n',{mode:0o700});
  } else { run = async () => { localStarts++; return report; }; }
  service = await startCodexReadService(config,run);
  function call(method,path,data) {
    return new Promise((resolve,reject) => {
      const req=request({socketPath:socket,path,method,agent:false}, async res=>{
        try { const body=JSON.parse(Buffer.concat(await Array.fromAsync(res)).toString()); resolve({code:res.statusCode,body}); }
        catch (error) { reject(error); }
      });
      req.on('error',reject); req.end(data && JSON.stringify(data));
    });
  }
  const msg = {attemptKey:randomUUID(),project:'demo',commit,goal:'What is documented?',deadlineAt:Date.now()+30_000};
  assert.equal((await call('POST','/attempts',{...msg,commit:'0'.repeat(40)})).code,403);
  assert.equal((await call('POST','/attempts',msg)).code,202);
  const path='/attempts/'+msg.attemptKey;
  let result;
  for(let i=0;i<200;i++) {
    result=(await call('GET',path)).body;
    if(result.state!=='running') break;
    await wait(30);
  }
  assert.equal(result.state,'succeeded');
  assert.equal(result.text,report);
  await service.close();
  service=await startCodexReadService(config,run);
  assert.deepEqual((await call('POST','/attempts',msg)).body,result);
  assert.equal((await call('POST','/attempts',{...msg,goal:'changed'})).code,409);
  assert.deepEqual((await call('GET',path)).body,result);
  if (process.platform !== 'linux') {
    assert.equal(localStarts,1);
    return;
  }
  assert.equal(await readFile(starts,'utf8'),'start\n');
  await service.close();
  service = undefined;

  const registry = join(root,'registry.json');
  await writeFile(registry,JSON.stringify(config.projects));
  const env = {
    PATH:process.env.PATH, HOME:codexHome,
    PA_CODEX_READ_SOCKET:socket, PA_CODEX_READ_STATE_DIR:directory, PA_CODEX_READ_HOME:codexHome,
    PA_CODEX_READ_BIN:codexBin, PA_CODEX_READ_PROJECTS_FILE:registry,
  };
  const gate = join(root,'release-cli');
  const cliReady = join(root,'cli-started');
  await writeFile(codexBin,`#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(cliReady)}, 'started\\n');
function finish() { fs.writeFileSync(args[args.indexOf('--output-last-message')+1], 'done'); }
if (fs.existsSync(${JSON.stringify(gate)})) finish();
else {
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(timer); finish(); }
  }, 20);
  // The guard bounds the lifetime of this child if the harness itself vanishes.
  setTimeout(() => process.exit(1), 20000).unref();
}
`);
  let daemon;
  const entry = fileURLToPath(new URL('../dist/codex-read-service.js',import.meta.url));
  async function launch() {
    const child = spawn(process.execPath,[entry],{env,stdio:['ignore','pipe','pipe']});
    const exited = new Promise((ok,fail) => { child.once('exit',(code,signal)=>ok({code,signal})); child.once('error',fail); });
    daemon = {child,exited};
    let stderr = '';
    child.stderr.on('data',part => { stderr += part; });
    const ready = new Promise((ok,fail) => {
      child.stdout.setEncoding('utf8');
      let output = '';
      child.stdout.on('data',part => {
        output += part;
        if (output.includes('PA read-only Codex worker ready.')) ok();
      });
      exited.then(({code,signal})=>fail(new Error('service exited '+(signal??code)+' '+stderr)),fail);
    });
    await ready;
  }
  async function until(read, predicate, description) {
    const end = Date.now()+8000;
    let value;
    do {
      value = await read();
      if (predicate(value)) return value;
      await wait(25);
    } while (Date.now()<end);
    throw new Error('Timed out waiting for '+description+'; last value: '+JSON.stringify(value));
  }
  const count = async () => {
    try { return (await readFile(cliReady,'utf8')).trimEnd().split('\n').length; }
    catch (error) { if(error.code==='ENOENT') return 0; throw error; }
  };
  try {
    await launch();
    const lost = {...msg,attemptKey:randomUUID(),deadlineAt:Date.now()+30000};
    const lostPath='/attempts/'+lost.attemptKey;
    assert.equal((await call('POST','/attempts',lost)).code,202);
    await until(count,n=>n===1,'first CLI actually starting');
    daemon.child.kill('SIGKILL');
    assert.equal((await daemon.exited).signal,'SIGKILL');
    // SIGKILL leaves the dead listener at the registered socket. Restart against
    // that exact path; the fixture must not clear it for the service.
    assert.ok((await lstat(socket)).isSocket());
    await launch();

    const pending = (await call('GET',lostPath)).body;
    assert.equal(pending.state,'unknown');
    assert.notEqual(pending.stopped,true);
    assert.deepEqual((await call('POST','/attempts',lost)).body,pending);
    const next = {...lost,attemptKey:randomUUID()};
    const busy = await call('POST','/attempts',next);
    assert.equal(busy.code,409);
    assert.equal(busy.body.error,'worker_busy');
    assert.equal(await count(),1);

    await writeFile(gate,'go');
    const stopped = await until(async ()=>(await call('GET',lostPath)).body, r=>r.stopped===true,'orphaned CLI to stop');
    assert.equal(stopped.state,'unknown');
    assert.deepEqual((await call('POST','/attempts',lost)).body,stopped);
    assert.equal((await call('POST','/attempts',next)).code,202);
    const completed = await until(async ()=>(await call('GET','/attempts/'+next.attemptKey)).body,r=>r.state!=='running','next independent report');
    assert.equal(completed.state,'succeeded');
    assert.equal(completed.text,'done');
    assert.equal(await count(),2);
    t.diagnostic('Linux SIGKILL: restarted on original stale socket, rejected second attempt while first CLI lived, verified stopped before reuse, 1 start per distinct key.');
  } finally {
    await writeFile(gate,'go');
    if (daemon) { daemon.child.kill('SIGTERM'); await daemon.exited; }
  }
});
