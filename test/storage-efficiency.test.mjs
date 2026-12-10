import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import {ConversationStore } from '../dist/store.js';
import {BackgroundMemory} from '../dist/auto-memory.js';
import {acquireConversationLock} from '../dist/conversation-lock.js';
import {DiagnosticLog} from '../dist/diagnostics.js';
import { queryDiagnostics } from '../dist/logs.js';
import {ReminderService} from '../dist/reminder-service.js';
import {openConversation} from '../dist/runtime.js';
import {TrendingService} from '../dist/trending-service.js';
import {TrendingStore} from '../dist/trending-store.js';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'pa-storage-efficiency-')),path=join(dir,'pa.sqlite');
  const store=new ConversationStore(path),db=store.db;
  const room=store.ensureConversation('room','/fixture/room.jsonl',{channel:'qq',accountId:'fixture',roomType:'group',roomId:'room'});
  let sequence=0;
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const add=()=>{
    const eventId=String(++sequence);
    store.recordInbound(room.id,`message ${eventId}`,{eventId,senderId:'alice',modelInputText:`message ${eventId}`});
    return store.externalMessage(room.id,eventId).id;
  };
  return {dir,path,store,db,room,add};
}

function legacyMessages(db,ids){
  const parse=value=>JSON.parse(String(value));
  return ids.map(id=>{
    const r=db.prepare(`SELECT m.*,p.person_id,coalesce(r.status,CASE WHEN cf.status='sent' THEN 'failed' WHEN rd.status='sent' THEN 'completed' END) AS run_status,coalesce(d.status,rd.status,cf.status) AS delivery_status,input.ingest_seq AS turn_input_seq,
      context.seq AS context_seq,a.external_user_id AS sender_id,inputa.external_user_id AS reply_sender_id,inputp.person_id AS reply_person_id,coalesce(r.input_message_id,rd.source_message_id,failed_task.message_id) AS input_message_id FROM messages m
      LEFT JOIN actor_person_bindings p ON p.actor_id=m.actor_id LEFT JOIN agent_runs r ON r.input_message_id=m.id OR r.response_message_id=m.id
      LEFT JOIN research_deliveries rd ON rd.message_id=m.id LEFT JOIN channel_task_failures cf ON cf.message_id=m.id LEFT JOIN channel_tasks failed_task ON failed_task.id=cf.task_id
      LEFT JOIN messages input ON input.id=coalesce(r.input_message_id,rd.source_message_id,failed_task.message_id) LEFT JOIN deliveries d ON d.message_id=m.id
      LEFT JOIN actors a ON a.id=m.actor_id LEFT JOIN actors inputa ON inputa.id=input.actor_id LEFT JOIN actor_person_bindings inputp ON inputp.actor_id=input.actor_id
      LEFT JOIN conversation_context_messages context ON context.message_id=m.id WHERE m.id=?`).get(id);
    const images=db.prepare('SELECT metadata_json FROM message_images WHERE message_id=? ORDER BY ordinal').all(id).map(row=>parse(row.metadata_json));
    const context=db.prepare('SELECT mentioned_sender_ids_json FROM message_profile_context WHERE message_id=?').get(id);
    return {id:String(r.id),conversationId:String(r.conversation_id),role:r.role,text:String(r.text),ingestSeq:Number(r.ingest_seq),createdAt:String(r.created_at),
      ...(images.length?{images}:{}),...(context?{mentionedSenderIds:parse(context.mentioned_sender_ids_json)}:{}),
      ...(r.image_failure==null?{}:{imageFailure:String(r.image_failure)}),...(r.turn_input_seq==null?{}:{turnInputSeq:Number(r.turn_input_seq)}),
      ...(r.context_seq==null?{}:{contextSeq:Number(r.context_seq)}),...(r.sender_id==null?{}:{senderId:String(r.sender_id)}),...(r.sender_name==null?{}:{senderName:String(r.sender_name)}),
      ...(r.role!=='assistant'||r.input_message_id==null?{}:{replyToMessageId:String(r.input_message_id),...(r.reply_sender_id==null?{}:{replyToSenderId:String(r.reply_sender_id)}),...(r.reply_person_id==null?{}:{replyToPersonId:String(r.reply_person_id)})}),
      ...(r.actor_id==null?{}:{actorId:String(r.actor_id)}),...(r.person_id==null?{}:{personId:String(r.person_id)}),...(r.sent_at==null?{}:{sentAt:String(r.sent_at)}),
      ...(r.run_status==null?{}:{runStatus:String(r.run_status)}),...(r.delivery_status==null?{}:{deliveryStatus:String(r.delivery_status)})};
  });
}

test('批量历史读取保持1000条逐条查询结果并将SQL准备次数降为常数级',t=>{
  const f=fixture(t),ids=[];
  for(let i=0;i<500;i++){
    const id=f.add();ids.push(id);
    if(i%3===0)f.db.prepare('INSERT INTO message_images(message_id,image_id,ordinal,metadata_json) VALUES(?,?,?,?)').run(id,`image-${i}`,0,JSON.stringify({id:`image-${i}`,mimeType:'image/jpeg'}));
    if(i%7===0)f.db.prepare('INSERT INTO message_profile_context VALUES(?,?)').run(id,JSON.stringify([`mentioned-${i}`]));
    const eventId=String(f.db.prepare('SELECT external_event_id FROM messages WHERE id=?').get(id).external_event_id);
    const run=f.store.beginRun(f.room.id,`message ${i+1}`,'fixture-provider','fixture-model',[],{existingMessageId:id,eventId,senderId:'alice'});
    const delivery=f.store.completeRun(run.id,`AI reply ${i}`,undefined,undefined);f.store.ackDelivery(delivery.deliveryId,'sent');
    ids.push(delivery.messageId);
  }
  const queryIds=ids.slice(0,990).concat(ids.slice(0,10));
  const original=f.db.prepare.bind(f.db);let prepares=0;
  t.mock.method(f.db,'prepare',sql=>{prepares++;return original(sql);});
  const oldTimes=[],newTimes=[];let oldCalls=0,newCalls=0;
  for(let i=0;i<3;i++){
    prepares=0;let start=performance.now();const old=legacyMessages(f.db,queryIds);oldTimes.push(performance.now()-start);oldCalls=prepares;
    prepares=0;start=performance.now();const batch=f.store.autoMemory.messages(queryIds);newTimes.push(performance.now()-start);newCalls=prepares;
    assert.deepEqual(batch,old);
  }
  assert.equal(oldCalls,queryIds.length*3);
  assert.equal(newCalls,9,'1000 IDs require three batched reads for each of three chunks');
  console.log(`history-batch benchmark (local SQLite; 1000 requested rows): old=${oldCalls} prepare calls, ${oldTimes.map(n=>n.toFixed(1)).join('/')}ms; batch=${newCalls} prepare calls, ${newTimes.map(n=>n.toFixed(1)).join('/')}ms`);
});

test('热路径索引不升业务版本，空闲后台与提醒及Trending零写事务且1小时回执清理随假时钟触发',async t=>{
  const f=fixture(t);
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version,34);
  assert.equal(f.db.prepare('PRAGMA temp_store').get().temp_store,2);
  const indexes=new Set(f.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r=>String(r.name)));
  for(const name of [
    'messages_conversation_ingest','messages_actor_sender_name','person_profile_pending_source',
    'auto_memory_context_message_membership','auto_memory_recoveries_root','memory_topics_conversation',
    'work_notifications_by_work',
  ]) assert.ok(indexes.has(name),`missing index ${name}`);

  const msgId=f.add();
  const run=f.store.beginRun(f.room.id,'message 1','fixture-provider','fixture-model',[],{existingMessageId:msgId,eventId:'1',senderId:'alice',senderName:'Alice'});
  const delivery=f.store.completeRun(run.id,'hello',undefined,undefined);
  f.store.ackDelivery(delivery.deliveryId,'sent','out-1');
  f.store.recordInbound(f.room.id,'named msg',{eventId:'2',senderId:'alice',senderName:'Alice',modelInputText:'named msg'});
  const listed=f.store.listMessages('room',10,{channel:'qq',accountId:'fixture',roomType:'group',roomId:'room'});
  assert.equal(listed.length,3);
  assert.equal(listed[0].runStatus,'completed');
  assert.equal(listed[1].replyToMessageId,undefined);
  assert.equal(f.store.identityCard(f.room.id,'alice',{version:1,ownerBindings:[]}).displayName,'Alice');

  const trendingStore=new TrendingStore(join(f.dir,'trending.sqlite'));
  try{assert.equal(trendingStore.db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');}finally{trendingStore.close();}

  // Verify idle BackgroundMemory + ReminderService + TrendingService produce 0 write transactions over 1.2s.
  let writes=0;
  const origExec=f.db.exec.bind(f.db);
  f.db.exec=(sql,...rest)=>{if(/BEGIN\s+IMMEDIATE/i.test(sql))writes++;return origExec(sql,...rest);};
  assert.equal(f.store.autoMemory.reserveMaterialsIfDue(f.room.id,Date.now()),undefined);
  assert.equal(writes,1,'initial material state initialization runs once');
  writes=0;
  for(let i=0;i<5;i++) assert.equal(f.store.autoMemory.reserveMaterialsIfDue(f.room.id,Date.now()),undefined);
  assert.equal(writes,0,'idle reserveMaterialsIfDue skips BEGIN IMMEDIATE');

  const route={channel:'qq',accountId:'fixture',roomType:'group',roomId:'room'};
  let clock=1_700_000_000_000;
  const config={cwd:f.dir,dataDir:f.dir,provider:'fixture',model:'fixture',apiKey:'offline',baseUrl:'http://127.0.0.1:1/v1',
    contextWindow:32768,maxOutputTokens:1024,timeoutMs:2000,memory:{enabled:true,maxCalls:10,timeoutMs:1000},
    trending:{enabled:true,groupIds:[route.roomId]}};
  const mem=new BackgroundMemory(config,f.store.autoMemory,f.room.id,{extract:async()=>{throw new Error('unexpected');}});
  const rem=new ReminderService(config,()=>[route],(_r,op)=>op(),async()=>({status:'rejected'}),e=>{throw e;},()=>clock);
  const tr=new TrendingService(config,[route],()=>[route],(_r,op)=>op(),async()=>({status:'rejected'}),e=>{throw e;},{now:()=>clock,collector:async()=>{throw new Error('unexpected');},generator:async()=>{throw new Error('unexpected');}});
  try {
    mem.start();rem.start();tr.start();
    await new Promise(r=>setTimeout(r,1200));
    assert.equal(writes,0,'idle workers do not start SQLite write transactions');

    // ReminderService throttles purgeExpiredReceipts to 1h and triggers when fake clock advances >= 1h.
    f.db.prepare(`INSERT INTO work_delivery_receipts VALUES('w1','m1','k1','p1','h1','n1','sent','ext1',?,?)`).run(clock,clock+1000);
    clock+=10_000;rem.poll();
    assert.equal(f.db.prepare('SELECT count(*) n FROM work_delivery_receipts').get().n,1,'throttled within 1h');
    clock+=3_600_000;rem.poll();
    assert.equal(f.db.prepare('SELECT count(*) n FROM work_delivery_receipts').get().n,0,'purged once 1h elapsed');
  } finally {
    await mem.close();await rem.close();await tr.close();
  }
});

test('诊断连接复用保持脱敏与删库重创安全，锁目录自动清理且运行时暴露常量窗口', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-pr1-efficiency-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });

  const lockA = await acquireConversationLock(dir, 'throwaway-message-lock');
  assert.equal(existsSync(lockA.directory), true);
  await lockA.release();
  assert.equal(existsSync(lockA.directory), false, 'empty per-message lock directory must be removed on release');

  const lockB = await acquireConversationLock(dir, 'kept-ledger-lock');
  writeFileSync(join(lockB.directory, 'ledger.jsonl'), '');
  await lockB.release();
  assert.equal(existsSync(lockB.directory), true, 'non-empty lock directory must remain untouched');

  // Verify rapid release()+acquire() interleaving on the same key never surfaces ENOENT.
  for (let i = 0; i < 20; i++) {
    const first = await acquireConversationLock(dir, 'rapid-reacquire');
    const [, second] = await Promise.all([
      first.release(),
      acquireConversationLock(dir, 'rapid-reacquire').catch(err => {
        if (err instanceof Error && err.message.startsWith('此会话已被锁定：')) return null;
        throw err;
      }),
    ]);
    await second?.release();
  }

  const diagDir = join(dir, 'diag-data');
  const log = new DiagnosticLog(diagDir, ['sk-secret-key-999']);
  const plainJsonString = JSON.stringify({ note: '普通上下文', count: 3 });
  const nestedSensitiveString = JSON.stringify({
    authHeader: 'Bearer raw-bearer-token',
    nested: { apiKey: 'raw-api-key', password: 'raw-password', safeCount: 1 },
  });
  const callId = log.startCall(
    { traceId: 'trace-redaction', kind: 'chat', provider: 'deepseek', model: 'deepseek-chat', phase: 'request' },
    {
      plain: plainJsonString,
      nested: nestedSensitiveString,
      leaked: 'prefix sk-secret-key-999 suffix',
      image: { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      usage: { inputTokens: 12 },
    },
  );
  log.event({ traceId: 'trace-redaction' }, 'request', 'model.request_prepared', { ok: true }, callId);
  log.saveResponse(callId, { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 12, cacheRead: 0, cacheWrite: 0, output: 3, totalTokens: 15 } });
  log.finishCall(callId, 'completed', 'response');

  const requestArtifact = JSON.stringify(log.artifact(callId, 'request'));
  assert.equal(log.artifact(callId, 'request').plain, plainJsonString);
  assert.doesNotMatch(requestArtifact, /sk-secret-key-999|raw-bearer-token|raw-api-key|raw-password|AAAA/);
  assert.match(requestArtifact, /"inputTokens":12/);
  assert.match(requestArtifact, /"localImage":true/);
  log.close();

  rmSync(join(diagDir, 'diagnostics'), { recursive: true, force: true });
  const freshLog = new DiagnosticLog(diagDir, ['sk-secret-key-999']);
  const callId2 = freshLog.startCall(
    { traceId: 'trace-recreate', kind: 'chat', provider: 'deepseek', model: 'deepseek-chat', phase: 'request' },
    { ok: true },
  );
  freshLog.finishCall(callId2, 'completed', 'response');
  assert.equal(freshLog.calls().length, 1);
  freshLog.close();

  const runtime = await openConversation({
    cwd: dir,
    dataDir: join(dir, 'rt-data'),
    provider: 'deepseek',
    model: 'deepseek-chat',
    apiKey: 'sk-secret-key-999',
    baseUrl: 'http://127.0.0.1:1/v1',
    contextWindow: 65536,
    maxOutputTokens: 2048,
    timeoutMs: 5000,
  }, 'conv-window', { enableSearch: true });
  try {
    assert.equal(runtime.contextWindow, runtime.estimate('').contextWindow);
    const est = runtime.estimate('测试问题', undefined, { channel: true });
    assert.equal(est.contextWindow, runtime.contextWindow);
    assert.ok(est.inputTokens > 0);
  } finally {
    await runtime.close();
  }
});

test('诊断校准样本仅保留最新8条blocks并有界滚动清理30天/5000行旧索引', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-diag-pruning-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const log = new DiagnosticLog(dir);
  t.after(() => { log.close(); });

  const calKey = createHash('sha256').update('scope-key-1').digest('hex');
  const blockHash = (n) => createHash('sha256').update(`block-${n}`).digest('hex');
  const callIds = [];
  for (let i = 0; i < 10; i++) {
    const calibration = {
      version: 2,
      key: calKey,
      footprint: {
        bytes: 1000 + i,
        blocks: [{ hash: blockHash(i), bytes: 1000 + i, count: 1 }],
      },
    };
    const id = log.startCall(
      { traceId: `trace-${i}`, kind: 'chat', provider: 'deepseek', model: 'deepseek-chat', phase: 'request', contextCalibration: calibration },
      { messages: [{ role: 'user', content: `hi-${i}` }] },
    );
    log.saveResponse(id, { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 500 + i, cacheRead: 0, cacheWrite: 0, output: 10, totalTokens: 510 + i } });
    log.finishCall(id, 'completed', 'response');
    callIds.push(id);
  }

  // calibrationCalls still returns the newest 8 valid samples in reverse chronological order.
  const samples = log.calibrationCalls(calKey, 100);
  assert.equal(samples.length, 8);
  assert.deepEqual(samples.map(s => s.callId), callIds.slice(2).reverse());
  assert.ok(samples.every(s => s.contextCalibration.footprint.blocks.length === 1));

  // Older 2 records had footprint.blocks trimmed to [], while keeping bytes, usage, and queryDiagnostics intact.
  const allCalls = log.calls({ limit: 20 });
  const olderTwo = allCalls.filter(c => callIds.slice(0, 2).includes(c.callId));
  assert.equal(olderTwo.length, 2);
  for (const old of olderTwo) {
    assert.deepEqual(old.contextCalibration.footprint.blocks, []);
    assert.ok(old.contextCalibration.footprint.bytes >= 1000);
    assert.ok(old.usage && typeof old.usage === 'object');
  }
  const summary = queryDiagnostics(log, { limit: 20 }, false);
  assert.equal(summary.calls.length, 10);
  log.close();

  // Verify finishCall/pruneCalibrationBlocks does not throw when calls contains a malformed JSON row.
  const persistentLog = new DiagnosticLog(dir, [], { persistent: true });
  t.after(() => { persistentLog.close(); });
  const extraId = persistentLog.startCall(
    {
      traceId: 'trace-malformed-guard',
      kind: 'chat',
      provider: 'deepseek',
      model: 'deepseek-chat',
      phase: 'request',
      contextCalibration: { version: 2, key: calKey, footprint: { bytes: 1011, blocks: [{ hash: blockHash(11), bytes: 1011, count: 1 }] } },
    },
    { messages: [{ role: 'user', content: 'guard' }] },
  );
  persistentLog.saveResponse(extraId, { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 511, cacheRead: 0, cacheWrite: 0, output: 10, totalTokens: 521 } });
  const rawGuardDb = new DatabaseSync(join(dir, 'diagnostics', 'index.sqlite'));
  try {
    rawGuardDb.exec('DROP INDEX IF EXISTS calls_calibration_eligible_v1');
    rawGuardDb.prepare('INSERT INTO calls(call_id,job_id,task_id,trace_id,record_json) VALUES (?,?,?,?,?)')
      .run('30000000-0000-4000-8000-000000000001', null, null, 'malformed-call', '{broken');
  } finally {
    rawGuardDb.close();
  }
  assert.doesNotThrow(() => persistentLog.finishCall(extraId, 'completed', 'response'));
  assert.equal(persistentLog.calls({ callId: extraId })[0]?.status, 'completed');
  persistentLog.close();

  // Seed 5020 rows + >30d expired rows + a malformed JSON row in a fresh DB to verify startup/first-write bounded cleanup.
  const bulkDir = mkdtempSync(join(tmpdir(), 'pa-diag-bulk-'));
  t.after(() => { rmSync(bulkDir, { recursive: true, force: true }); });
  const seedLog = new DiagnosticLog(bulkDir);
  const seedId = seedLog.startCall(
    { traceId: 'seed', kind: 'chat', provider: 'deepseek', model: 'deepseek-chat', phase: 'request' },
    { ok: true },
  );
  seedLog.finishCall(seedId, 'completed', 'response');
  seedLog.close();
  const rawDb = new DatabaseSync(join(bulkDir, 'diagnostics', 'index.sqlite'));
  try {
    rawDb.exec('BEGIN IMMEDIATE');
    const oldIso = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    const freshIso = new Date().toISOString();
    const insCall = rawDb.prepare('INSERT INTO calls(call_id,job_id,task_id,trace_id,record_json) VALUES (?,?,?,?,?)');
    const insEvent = rawDb.prepare('INSERT INTO events(id,call_id,job_id,task_id,trace_id,event_json) VALUES (?,?,?,?,?,?)');
    for (let i = 0; i < 5020; i++) {
      const ts = i < 5 ? oldIso : freshIso;
      insCall.run(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, null, null, `bulk-${i}`,
        JSON.stringify({ callId: `c-${i}`, updatedAt: ts, createdAt: ts, status: 'completed', kind: 'chat' }));
      insEvent.run(`10000000-0000-4000-8000-${String(i).padStart(12, '0')}`, null, null, null, `bulk-${i}`,
        JSON.stringify({ id: `e-${i}`, at: ts, phase: 'response', event: 'call_completed' }));
    }
    insEvent.run('20000000-0000-4000-8000-000000000001', null, null, null, 'bad-json', '{broken');
    rawDb.exec('COMMIT');
  } finally {
    rawDb.close();
  }

  // Write up to the 64-write maintenance boundary (seed=2, start=1, 60 events, finish=1 -> 64).
  const cleanupLog = new DiagnosticLog(bulkDir);
  t.after(() => { cleanupLog.close(); });
  const freshId = cleanupLog.startCall(
    { traceId: 'trace-after-cleanup', kind: 'chat', provider: 'deepseek', model: 'deepseek-chat', phase: 'request' },
    { ok: true },
  );
  for (let i = 0; i < 60; i++) {
    cleanupLog.event({ traceId: 'trace-after-cleanup' }, 'request', 'tick', { i }, freshId);
  }
  cleanupLog.finishCall(freshId, 'completed', 'response');
  cleanupLog.close();

  const verifyDb = new DatabaseSync(join(bulkDir, 'diagnostics', 'index.sqlite'), { readOnly: true });
  try {
    const callCount = verifyDb.prepare('SELECT COUNT(*) AS n FROM calls').get().n;
    const eventCount = verifyDb.prepare('SELECT COUNT(*) AS n FROM events').get().n;
    assert.ok(callCount <= 5000, `expected calls <= 5000, got ${callCount}`);
    assert.ok(eventCount <= 5000, `expected events <= 5000, got ${eventCount}`);
    assert.equal(verifyDb.prepare("SELECT COUNT(*) AS n FROM calls WHERE trace_id='bulk-0'").get().n, 0, '31-day-old call must be pruned');
    assert.equal(verifyDb.prepare("SELECT COUNT(*) AS n FROM events WHERE trace_id='bulk-0'").get().n, 0, '31-day-old event must be pruned');
    assert.ok(verifyDb.prepare('SELECT 1 FROM calls WHERE call_id=?').get(freshId));
  } finally {
    verifyDb.close();
  }
});

test('store 停止写入 answer_documents 冗余拷贝且 /result 无 answer_documents 时无缝回退读取', t => {
  const f = fixture(t);
  assert.equal('answerPage' in ConversationStore.prototype, false);
  assert.equal('ensureHotPathIndexes' in ConversationStore.prototype, false);

  const inbound = (eventId, text) => ({
    route: { channel: 'qq', accountId: 'fixture', roomType: 'group', roomId: 'room' },
    eventId,
    senderId: 'alice',
    text,
    mentioned: true,
    sentAt: new Date().toISOString(),
  });

  // 1. prepareMarkdownDelivery writes delivery_parts only (0 rows in answer_documents), /result falls back to delivery_parts.
  const adm1 = f.store.admitChannelMessage(f.room.id, inbound('evt-md', '问题1'));
  f.store.claimChannelTask(adm1.task.id);
  const run1 = f.store.beginRun(f.room.id, '问题1', 'fixture', 'fixture-model', [], {
    existingMessageId: adm1.source.id, eventId: 'evt-md', senderId: 'alice',
  });
  const del1 = f.store.completeRun(run1.id, '原始正文1', undefined, undefined);
  f.store.finishChannelTask(adm1.task.id, 'completed', del1.deliveryId);
  f.store.prepareMarkdownDelivery(f.room.id, del1.deliveryId, '完整正文1\n\n[参考链接]\nhttps://example.com', ['完整正文1', '\n\n[参考链接]\nhttps://example.com']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM answer_documents').get().n, 0);
  const res1 = f.store.latestTaskResult(f.room.id, 'alice', adm1.task.id);
  assert.equal(res1?.text, '完整正文1\n\n[参考链接]\nhttps://example.com');

  // 2. Without answer_documents and without delivery_parts, /result falls back to messages.text.
  const adm2 = f.store.admitChannelMessage(f.room.id, inbound('evt-msg', '问题2'));
  f.store.claimChannelTask(adm2.task.id);
  const run2 = f.store.beginRun(f.room.id, '问题2', 'fixture', 'fixture-model', [], {
    existingMessageId: adm2.source.id, eventId: 'evt-msg', senderId: 'alice',
  });
  const del2 = f.store.completeRun(run2.id, '仅消息正文2', undefined, undefined);
  f.store.finishChannelTask(adm2.task.id, 'completed', del2.deliveryId);
  const res2 = f.store.latestTaskResult(f.room.id, 'alice', adm2.task.id);
  assert.equal(res2?.text, '仅消息正文2');

  // 3. Legacy answer_documents row still takes priority for backward compatibility.
  f.db.prepare(`INSERT INTO answer_documents(id,conversation_id,summary,pages_json,rendered_body,created_at) VALUES (?,?,?,?,?,?)`)
    .run(del2.deliveryId, f.room.id, '', '[]', '历史文档正文2', new Date().toISOString());
  const res2Legacy = f.store.latestTaskResult(f.room.id, 'alice', adm2.task.id);
  assert.equal(res2Legacy?.text, '历史文档正文2');
});
