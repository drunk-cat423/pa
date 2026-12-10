import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {ChannelHarness} from '../dist/channel-harness.js';
import {ConversationStore} from '../dist/store.js';
import {ReminderService} from '../dist/reminder-service.js';
import {requestTimeData} from '../dist/request-time.js';

const route={channel:'qq',accountId:'fixture',roomType:'group',roomId:'group-one'};
async function until(predicate){const deadline=Date.now()+4000;while(!predicate()){if(Date.now()>deadline)throw new Error('等待提醒超时');await new Promise(r=>setTimeout(r,10));}}
function storageFixture(t){
  const dir=mkdtempSync(join(tmpdir(),'pa-reminder-service-')),config={dataDir:dir};
  const store=new ConversationStore(join(dir,'pa.sqlite')),room=store.ensureConversation('fixture',join(dir,'session.jsonl'),route);
  store.recordInbound(room.id,'请提醒我提交报销',{eventId:'source',senderId:'member_A',modelInputText:'请提醒我提交报销'});
  const source=store.externalMessage(room.id,'source').id;
  const due=Date.now()+60_000,services=[];
  const create=(key)=>store.workLedger.createReminder(room.id,source,{key,goal:'提交报销',remindAt:new Date(due).toISOString(),timezone:'Asia/Shanghai'});
  t.after(async()=>{await Promise.all(services.map(s=>s.close()));store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,room,source,due,create,service(send,clock=()=>due,output=(_route,operation)=>operation(),allowed=()=>[route],onError=error=>{throw error;}){
    const s=new ReminderService(config,allowed,output,send,onError,clock);services.push(s);return s;
  }};
}

// Fixed responses verify persistence and source binding, not real-model interpretation of the clarification.
test('真实harness落库后确认，重开服务由1秒循环补提醒，群目标正确且不再请求模型',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pa-reminder-flow-')),requests=[],sent=[],errors=[],services=[];
  const due=Date.now()+60_000,text='明天下午三点提醒我提交报销';
  const server=createServer(async(req,res)=>{
    try{
      let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);requests.push(body);
      const lastTool=body.messages.findLast(m=>m.role==='tool');
      const delta=lastTool
        ? {role:'assistant',content:JSON.parse(lastTool.content.split('\n').at(-1)).confirmation}
        : {role:'assistant',tool_calls:[{index:0,id:'reminder-create',type:'function',function:{name:'create_reminder',arguments:JSON.stringify({
          key:'expense',goal:'提交报销',remindAt:new Date(due).toISOString(),timezone:'Asia/Shanghai'})}}]};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const [value,finish]of[[delta,null],[{},delta.tool_calls?'tool_calls':'stop']])res.write('data: '+JSON.stringify({id:'fixture',choices:[{index:0,delta:value,finish_reason:finish}]})+'\n\n');
      res.end('data: [DONE]\n\n');
    }catch(e){errors.push(e);res.writeHead(500);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const config={cwd:dir,dataDir:join(dir,'data'),provider:'fixture',model:'fixture',apiKey:'offline',baseUrl:`http://127.0.0.1:${server.address().port}`,
    contextWindow:131072,maxOutputTokens:1024,timeoutMs:5000,memory:{enabled:false}};
  const h=new ChannelHarness(config,[route],{send:async message=>{
    const inspect=new ConversationStore(join(config.dataDir,'pa.sqlite'));
    try{assert.equal(inspect.db.prepare('SELECT count(*) n FROM work_items').get().n,1,'确认发送前任务必须已提交');}finally{inspect.close();}
    sent.push(message);return {status:'sent',externalMessageId:'confirmation'};
  }},0);
  t.after(async()=>{await h.close();await Promise.all(services.map(s=>s.close()));server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true});assert.deepEqual(errors,[]);});
  await h.start();assert.equal(await h.handle({route,eventId:'create',senderId:'member_A',text,mentioned:true,sentAt:new Date().toISOString()}),'sent');
  assert.match(sent[0].text,/已安排.*北京时间/);assert.equal(requests.length,2);await h.close();
  const inspect=new ConversationStore(join(config.dataDir,'pa.sqlite'));
  try{
    const saved=inspect.db.prepare(`SELECT w.owner_person_id,w.origin_message_id,w.source_conversation_id,w.source_route_json,
      m.text,m.actor_id,ap.person_id FROM work_items w JOIN messages m ON m.id=w.origin_message_id
      JOIN actor_person_bindings ap ON ap.actor_id=m.actor_id WHERE w.id=(SELECT id FROM work_items LIMIT 1)`).get();
    assert.ok(saved);assert.equal(saved.text,text,'提醒来源是本轮的真实消息');assert.deepEqual(JSON.parse(saved.source_route_json),route);
    assert.equal(saved.owner_person_id,saved.person_id);assert.equal(inspect.db.prepare('SELECT count(*) n FROM work_items').get().n,1);
    inspect.recordInbound(saved.source_conversation_id,'查一下这条提醒',{eventId:'other-person',senderId:'member_B',modelInputText:'查一下这条提醒'});
    const otherSource=inspect.externalMessage(saved.source_conversation_id,'other-person').id;
    const otherRoute={...route,roomId:'group-two'};
    const otherRoom=inspect.ensureConversation('fixture',join(dir,'other-session.jsonl'),otherRoute);
    inspect.recordInbound(otherRoom.id,'查一下这条提醒',{eventId:'other-route',senderId:'member_A',modelInputText:'查一下这条提醒'});
    const routeSource=inspect.externalMessage(otherRoom.id,'other-route').id;
    inspect.configurePersons([{id:saved.person_id,bindings:[{route,senderId:'member_A'},{route:otherRoute,senderId:'member_A'}]}]);
    assert.equal(inspect.db.prepare('SELECT person_id FROM actor_person_bindings WHERE actor_id=(SELECT actor_id FROM messages WHERE id=?)').get(routeSource).person_id,saved.person_id);
    const authProbe=new ReminderService(config,()=>[route],(_r,op)=>op(),async()=>({status:'rejected'}),()=>{},()=>Date.now());
    try{
      const id=inspect.db.prepare('SELECT id FROM work_items LIMIT 1').get().id;
      assert.throws(()=>authProbe.context(saved.source_conversation_id,otherSource).execute('get_reminder',{id}),/提醒不存在/);
      assert.throws(()=>authProbe.context(otherRoom.id,routeSource).execute('get_reminder',{id}),/提醒不存在/);
    }finally{await authProbe.close();}
  }finally{inspect.close();}
  let clock=due-1000;
  const resumed=new ReminderService(config,()=>[route],(_route,op)=>op(),async m=>{sent.push(m);return {status:'sent',externalMessageId:'reminder-sent'};},e=>errors.push(e),()=>clock);
  services.push(resumed);resumed.start();await resumed.wait();assert.equal(sent.length,1);
  clock=due+10*60_000;await until(()=>sent.length===2);await resumed.wait();
  assert.equal(sent[1].mentionSenderId,'member_A');assert.equal(sent[1].route.roomId,route.roomId);assert.equal(sent[1].deliveryMode,'active');
  assert.match(sent[1].text,/原定北京时间.*现补提醒一次/);assert.equal(requests.length,2);
  resumed.poll();await resumed.wait();assert.equal(sent.length,2);
  const finalInspect=new ConversationStore(join(config.dataDir,'pa.sqlite'));
  try{assert.equal(finalInspect.db.prepare('SELECT count(*) n FROM work_items').get().n,0);assert.equal(finalInspect.db.prepare('SELECT count(*) n FROM work_notifications').get().n,0);
    assert.equal(finalInspect.db.prepare('SELECT count(*) n FROM work_delivery_receipts').get().n,1);
    assert.equal(finalInspect.db.prepare("SELECT text FROM messages WHERE external_event_id='create'").get().text,text);
  }finally{finalInspect.close();}
});

// Fixed model responses verify multi-turn context and persistence, not real-model clarification semantics.
test('私聊补充时间继承原事项，第二轮两次模型请求后绑定本条来源并落库',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pa-reminder-private-flow-')),requests=[],sent=[],errors=[];
  const route={channel:'qq',accountId:'fixture',roomType:'private',roomId:'private-one'};
  const firstText='后天之前提醒我提交材料',clarification='明天晚上8点可以吗？',secondText='20点吧';
  const nextDay=requestTimeData(new Date(Date.now()+24*60*60_000)).currentTime.slice(0,10);
  const remindAt=`${nextDay}T20:00:00+08:00`;
  const server=createServer(async(req,res)=>{
    try{
      let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);requests.push(body);
      let delta;
      const lastTool=body.messages.findLast(m=>m.role==='tool');
      if(requests.length===1)delta={role:'assistant',content:clarification};
      else if(lastTool)delta={role:'assistant',content:JSON.parse(lastTool.content.split('\n').at(-1)).confirmation};
      else {
        assert.equal(requests.length,2);
        const context=JSON.stringify(body.messages);
        assert.ok(context.includes(firstText));assert.ok(context.includes(clarification));assert.ok(context.includes(secondText));
        delta={role:'assistant',tool_calls:[{index:0,id:'reminder-create-private',type:'function',function:{name:'create_reminder',arguments:JSON.stringify({
          key:'materials',goal:'提交材料',remindAt,timezone:'Asia/Shanghai'})}}]};
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const [value,finish]of[[delta,null],[{},delta.tool_calls?'tool_calls':'stop']])res.write('data: '+JSON.stringify({id:'fixture',choices:[{index:0,delta:value,finish_reason:finish}]})+'\n\n');
      res.end('data: [DONE]\n\n');
    }catch(e){errors.push(e);res.writeHead(500);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const config={cwd:dir,dataDir:join(dir,'data'),provider:'fixture',model:'fixture',apiKey:'offline',baseUrl:`http://127.0.0.1:${server.address().port}`,
    contextWindow:131072,maxOutputTokens:1024,timeoutMs:5000,memory:{enabled:false}};
  const h=new ChannelHarness(config,[route],{send:async message=>{sent.push(message);return {status:'sent',externalMessageId:`confirmation-${sent.length}`};}},0);
  t.after(async()=>{await h.close();server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true});assert.deepEqual(errors,[]);});
  await h.start();
  assert.equal(await h.handle({route,eventId:'private-first',senderId:'member_private',text:firstText,mentioned:false,sentAt:new Date().toISOString()}),'sent');
  assert.equal(sent.length,1);assert.match(sent[0].text,/明天晚上8点/);assert.equal(requests.length,1);
  assert.equal(await h.handle({route,eventId:'private-second',senderId:'member_private',text:secondText,mentioned:false,sentAt:new Date().toISOString()}),'sent');
  assert.equal(requests.length,3);assert.equal(sent.length,2);assert.match(sent[1].text,/已安排.*北京时间/);
  const createTool=requests[2].tools.find(tool=>tool.function.name==='create_reminder');
  assert.ok(createTool);assert.ok(!('requestQuote' in createTool.function.parameters.properties));
  const inspect=new ConversationStore(join(config.dataDir,'pa.sqlite'));
  try{
    const saved=inspect.db.prepare(`SELECT w.owner_person_id,w.origin_message_id,w.source_conversation_id,w.source_route_json,
      w.remind_at,m.text,ap.person_id FROM work_items w JOIN messages m ON m.id=w.origin_message_id
      JOIN actor_person_bindings ap ON ap.actor_id=m.actor_id`).get();
    assert.ok(saved);assert.equal(saved.text,secondText);assert.equal(saved.remind_at,Date.parse(remindAt));
    assert.equal(saved.owner_person_id,saved.person_id);assert.deepEqual(JSON.parse(saved.source_route_json),route);
    assert.equal(inspect.db.prepare('SELECT count(*) n FROM work_items').get().n,1);
    const first=inspect.db.prepare('SELECT conversation_id FROM messages WHERE external_event_id=?').get('private-first');
    assert.equal(saved.source_conversation_id,first.conversation_id);
    assert.equal(inspect.db.prepare('SELECT count(*) n FROM work_notifications').get().n,0,'未到期不投递提醒');
  }finally{inspect.close();}
});

test('等待房间输出期间取消或撤销权限不发送；未知投递重开后不重发',async t=>{
  const f=storageFixture(t),sent=[];let release;const gate=new Promise(r=>release=r);
  const item=f.create('cancel'),waiting=f.service(async m=>{sent.push(m);return {status:'sent',externalMessageId:'no'};},()=>f.due,async(_r,op)=>{await gate;await op();});
  waiting.poll();f.store.workLedger.cancelReminder(f.room.id,f.source,item.id,item.version);release();await waiting.wait();assert.equal(sent.length,0);await waiting.close();
  f.create('permission');let routes=[route],unlock;const hold=new Promise(r=>unlock=r);
  const revoked=f.service(async m=>{sent.push(m);return {status:'sent',externalMessageId:'no'};},()=>f.due,async(_r,op)=>{await hold;await op();},()=>routes);
  revoked.poll();routes=[];unlock();await revoked.wait();assert.equal(sent.length,0);await revoked.close();
  const unknown=f.create('unknown');const uncertain=f.service(async m=>{sent.push(m);return {status:'uncertain'};});
  uncertain.poll();await uncertain.wait();assert.equal(sent.length,1);await uncertain.close();
  const restarted=f.service(async m=>{sent.push(m);return {status:'sent',externalMessageId:'duplicate'};},()=>f.due+120_000);
  restarted.start();await restarted.wait();assert.equal(sent.length,1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM work_notifications WHERE status='uncertain'").get().n,1);
  const result=restarted.context(f.room.id,f.source).execute('get_reminder',{id:unknown.id});
  assert.equal(result.status,'delivery_uncertain');assert.equal(result.notificationStatus,'uncertain');
});

test('零待办时事件驱动休眠不空查，有回执仅按1小时清理，超长定时分段唤醒且kick立即调度', async t => {
  const f = storageFixture(t);
  let nowMs = Date.now();
  const scheduledDelays = [];
  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    scheduledDelays.push(delay);
    return origSetTimeout(fn, delay, ...args);
  });

  // 1. Completely empty work_* tables -> nextWakeDelayMs returns null, zero timer armed after start().
  assert.equal(f.store.workLedger.nextWakeDelayMs(nowMs, true), null);
  const svc = f.service(async () => ({ status: 'sent', externalMessageId: 'ok' }), () => nowMs);
  let polls = 0;
  const origPoll = svc.poll.bind(svc);
  t.mock.method(svc, 'poll', () => { polls++; return origPoll(); });
  svc.start();
  assert.equal(polls, 1);
  assert.deepEqual(scheduledDelays, [], 'idle reminder service with empty tables must not arm a 30s timer');

  // 2. Adding a retention receipt (with 0 pending reminders) arms 1-hour (3_600_000ms) purge timer, not 30s.
  f.store.db.prepare(`INSERT INTO work_delivery_receipts VALUES('w-r','m-r','k-r','p-r','h-r','n-r','sent','ext-r',?,?)`)
    .run(nowMs, nowMs + 10_000);
  scheduledDelays.length = 0;
  svc.poll();
  assert.deepEqual(scheduledDelays, [3_600_000]);

  // 3. Far-future reminder (40 days) returns exact ms from nextWakeDelayMs and segments timer at 24h cap.
  f.store.db.prepare('DELETE FROM work_delivery_receipts').run();
  const farIso = new Date(nowMs + 40 * 24 * 60 * 60 * 1000).toISOString();
  const created = svc.context(f.room.id, f.source).execute('create_reminder', {
    key: 'far-future', goal: '40天后提醒', remindAt: farIso, timezone: 'Asia/Shanghai',
  });
  assert.equal(created.saved, true);
  assert.equal(f.store.workLedger.nextWakeDelayMs(nowMs, true), 40 * 24 * 60 * 60 * 1000);
  // kick() scheduled immediate 0ms poll; wait one macrotask for poll() + scheduleNext() to compute segmented 24h timer.
  await new Promise(r => origSetTimeout(r, 30));
  assert.equal(scheduledDelays.at(-1), 24 * 60 * 60 * 1000);

  // 4. Updating reminder to 2 seconds ahead calls kick() and schedules exact 2000ms timer.
  const soonIso = new Date(nowMs + 2000).toISOString();
  svc.context(f.room.id, f.source).execute('update_reminder', { id: created.id, remindAt: soonIso });
  await new Promise(r => origSetTimeout(r, 30));
  assert.equal(scheduledDelays.at(-1), 2000);
});
