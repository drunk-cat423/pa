import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {ConversationStore } from '../dist/store.js';
import {BackgroundMemory} from '../dist/auto-memory.js';
import {acquireConversationLock} from '../dist/conversation-lock.js';
import {DiagnosticLog} from '../dist/diagnostics.js';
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
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version,33);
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
