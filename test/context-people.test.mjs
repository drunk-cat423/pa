import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ChannelHarness } from '../dist/channel-harness.js';
import { ConversationStore } from '../dist/store.js';
import { personLabel } from '../dist/context-people.js';
import { conversationContext, currentTurnInput } from './fixtures/conversation-context.mjs';
import { companionReply } from './fixtures/companion-tools.mjs';
import { emptyExtraction, legacyMaterialReservation } from './fixtures/memory-output.mjs';

async function fixture(t, answer = 'A说B以前用的免费插件，花了八个小时才写了几行代码。') {
  const directory = await mkdtemp(join(tmpdir(), 'pa-context-people-'));
  const requests = [], sent = [], harnesses = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw); requests.push(body);
    const reply = companionReply(body, typeof answer === 'function' ? answer(body) : answer);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [delta, finish] of [[reply.delta, null], [{}, reply.finishReason]])
      response.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = { cwd: directory, dataDir: join(directory, 'data'), provider: 'deepseek', model: 'fixture',
    apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${server.address().port}`, contextWindow: 1000000,
    maxOutputTokens: 256, timeoutMs: 10000, memory: { enabled: false } };
  const route = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'people-test' };
  const other = { ...route, roomId: 'other-room' };
  const policy = { version: 1, ownerBindings: [], persons: [
    { id: 'person-a', bindings: [{ route, senderId: 'a' }] },
    { id: 'person-b', bindings: [{ route, senderId: 'b' }] },
    { id: 'person-c', bindings: [{ route, senderId: 'c' }] },
  ] };
  const open = () => {
    const harness = new ChannelHarness(config, [route, other], { send: async message => {
      sent.push(message); return { status: 'sent', externalMessageId: `out-${sent.length}` };
    } }, 0, policy);
    harnesses.push(harness); return harness;
  };
  const message = (eventId, text, senderId, options = {}) => ({ route, eventId, text, senderId,
    senderName: '同名昵称', mentioned: true, sentAt: new Date().toISOString(), ...options });
  t.after(async () => {
    await Promise.allSettled(harnesses.map(harness => harness.close()));
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const conversationId = targetRoute => {
    const db = new DatabaseSync(join(config.dataDir, 'pa.sqlite'));
    try { return db.prepare(`SELECT c.id FROM conversations c JOIN rooms r ON r.id=c.room_id
      WHERE r.channel=? AND r.account=? AND r.external_chat_id=? AND r.room_type=?`)
      .get(targetRoute.channel, targetRoute.accountId, targetRoute.roomId, targetRoute.roomType)?.id; }
    finally { db.close(); }
  };
  return { config, route, other, requests, sent, open, message, conversationId };
}

test('speaker swap incident keeps source speaker, original AI reply target, quote identities, and history labels', async t => {
  const f = await fixture(t), harness = f.open();
  assert.equal(await harness.handle(f.message('a-source', '我之前用的免费插件，花了八个小时才写了几行代码。', 'a')), 'sent');
  assert.equal(f.sent.length, 1);
  const deliveredBotReplyId = 'out-1'; // fixture transport returned this externalMessageId for A's Bot reply
  const quoteStore = new ConversationStore(join(f.config.dataDir, 'pa.sqlite'));
  let deliveredBotReply;
  try { deliveredBotReply = quoteStore.quotedMessage(f.conversationId(f.route), deliveredBotReplyId); }
  finally { quoteStore.close(); }
  assert.equal(deliveredBotReply.role, 'assistant');
  assert.equal(deliveredBotReply.replyToPersonId, 'person-a');
  assert.equal(await harness.handle(f.message('b-question', '甲刚才说的是什么？我想记录这句话', 'b', { quote: {
    messageId: deliveredBotReplyId,
    referenceIndex: 'idx-bot-reply',
    inlineMessages: [
      { text: deliveredBotReply.text, senderId: 'unknown-platform-bot-author', senderName: '同名昵称' },
    ] } })), 'sent');

  const request = f.requests.at(-1), turn = currentTurnInput(request), context = conversationContext(request);
  const labelA = personLabel('person-a'), labelB = personLabel('person-b');
  const botReference = turn.currentMessage.quotedMessage.references[0];
  assert.equal(botReference.kind, 'message');
  assert.equal(botReference.referenceId, 'q0');
  assert.equal(botReference.messageId, deliveredBotReply.sourceMessageId);
  assert.equal(botReference.text, undefined, 'in-window references carry a short link without repeating the source text');
  assert.equal(turn.replyTarget.personLabel, labelB);
  assert.equal(turn.currentMessage.speakerLabel, labelB);
  assert.equal(botReference.role, 'assistant');
  assert.equal(botReference.replyToLabel, labelA);
  assert.equal(await harness.handle(f.message('b-index-only', '按引用索引再接一句', 'b', { quote: { referenceIndex: 'idx-bot-reply' } })), 'sent');
  const indexOnlyQuote = currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage.references[0];
  assert.equal(indexOnlyQuote.kind, 'message');
  assert.equal(indexOnlyQuote.messageId, deliveredBotReply.sourceMessageId);
  assert.equal(indexOnlyQuote.segmentIndex, deliveredBotReply.segmentIndex);
  assert.equal(indexOnlyQuote.text, undefined);
  assert.equal(await harness.handle(f.message('c-source', '丙的另一条真实原话', 'c')), 'sent');
  assert.equal(await harness.handle(f.message('b-index-collision', '引用索引同时指向另一条已确认原话', 'b', { quote: {
    messageId: 'c-source', referenceIndex: 'idx-bot-reply',
    inlineMessages: [{ text: '丙的另一条真实原话', senderId: 'c' }],
  } })), 'sent');
  assert.equal(currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage.references[0].reason, 'conflict');
  assert.equal(await harness.handle(f.message('b-index-collision-followup', '只凭冲突索引不能再选目标', 'b', { quote: {
    referenceIndex: 'idx-bot-reply',
  } })), 'sent');
  const ambiguousIndexOnly = currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage.references[0];
  assert.equal(ambiguousIndexOnly.kind, 'missing');
  assert.equal(ambiguousIndexOnly.reason, 'ambiguous');
  assert.equal(await harness.handle(f.message('b-bot-author-human', '引用Bot原文，但平台明确标为A', 'b', { quote: {
    messageId: deliveredBotReplyId, referenceIndex: 'idx-bot-author-conflict', inlineMessages: [
      { text: deliveredBotReply.text, senderId: 'a', senderName: '同名昵称' },
    ] } })), 'sent');
  const humanAttributedBotInline = currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage;
  assert.equal(humanAttributedBotInline.references[0].kind, 'missing');
  assert.equal(humanAttributedBotInline.references[0].reason, 'conflict');
  assert.equal(await harness.handle(f.message('b-index-mismatch', '引用索引互相冲突', 'b', { quote: {
    messageId: deliveredBotReplyId, referenceIndex: 'idx-top', inlineMessages: [
      { text: '伪造的引用正文', senderId: 'unknown-platform-author', referenceIndex: 'idx-inline' },
    ],
  } })), 'sent');
  assert.equal(currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage.references[0].reason,'conflict');
  const source = context.messages.find(item => item.text.includes('八个小时'));
  const oldReply = context.messages.find(item => item.role === 'assistant');
  assert.equal(source.speakerLabel, labelA);
  assert.equal(oldReply.speakerLabel, 'BOT');
  assert.equal(oldReply.replyToLabel, labelA);
  assert.notEqual(turn.replyTarget.personLabel, oldReply.replyToLabel);

  const humanStore = new ConversationStore(join(f.config.dataDir, 'pa.sqlite'));
  let humanSource;
  try { humanSource = humanStore.quotedMessage(f.conversationId(f.route), 'a-source'); }
  finally { humanStore.close(); }
  assert.equal(humanSource.role, 'user');
  assert.equal(await harness.handle(f.message('b-inline-human', '引用甲的原话和另一条同昵称内容', 'b', { quote: {
    messageId: 'a-source', inlineMessages: [
      { text: humanSource.text, senderId: 'a', senderName: '同名昵称' },
      { text: '冒用同昵称但身份未知', senderId: 'intruder', senderName: '同名昵称' },
    ] } })), 'sent');
  const humanQuote = currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage;
  assert.equal(humanQuote.references[0].kind, 'message');
  assert.equal(humanQuote.references[0].messageId, humanSource.sourceMessageId);
  assert.equal(humanQuote.references[0].text, undefined);
  assert.equal(humanQuote.references[1].kind, 'platform_fragment');
  assert.equal(humanQuote.references[1].text, '冒用同昵称但身份未知');

  assert.equal(await harness.handle({ ...f.message('other-room-source', '其他房间的私有原话', 'a'), route: f.other }), 'sent');
  assert.equal(await harness.handle(f.message('b-cross-room', '不要读取另一房间原话', 'b', { quote: {
    messageId: 'other-room-source', inlineMessages: [{ text: '其他房间的私有原话', senderId: 'a' }],
  } })), 'sent');
  const crossRoomQuote = currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage.references[0];
  assert.equal(crossRoomQuote.kind, 'platform_fragment');
  assert.equal(crossRoomQuote.senderId, 'a');
  assert.equal(crossRoomQuote.senderVerified, false);
  assert.equal(crossRoomQuote.text, '其他房间的私有原话');
  assert.equal(await harness.handle(f.message('b-self-reference', '不能引用当前输入自身', 'b', { quote: {
    messageId: 'b-self-reference', inlineMessages: [{ text: '不能引用当前输入自身', senderId: 'b' }],
  } })), 'sent');
  assert.equal(currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage.references[0].kind, 'platform_fragment');
  assert.equal(currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage.references[0].senderVerified,false);

  const controlStore = new ConversationStore(join(f.config.dataDir, 'pa.sqlite'));
  try { controlStore.recordInbound(f.conversationId(f.route), 'memory control only', { eventId: 'memory-control-only', senderId: 'b',
    modelInputText: 'memory control only', messageKind: 'memory' }); }
  finally { controlStore.close(); }
  assert.equal(await harness.handle(f.message('b-history-after-control', '普通历史边界', 'b')), 'sent');

  const store = new ConversationStore(join(f.config.dataDir, 'pa.sqlite'));
  try {
    const conversation = f.conversationId(f.route);
    const current = store.db.prepare("SELECT id FROM messages WHERE conversation_id=? AND role='user' AND text='普通历史边界' ORDER BY ingest_seq DESC LIMIT 1").get(conversation).id;
    const history = store.readHistory(conversation, current, { scope: 'room', query:'甲刚才说的是什么', limit: 10 });
    const quotedHistory=history.messages.find(item => item.text.includes('甲刚才说的是什么'));
    assert.equal(quotedHistory.contextReferences[0].messageId,
      deliveredBotReply.sourceMessageId);
    const indexedTargets=store.db.prepare('SELECT message_id FROM message_quote_map WHERE conversation_id=? AND reference_index=?')
      .all(conversation,'idx-bot-reply').map(row=>row.message_id);
    assert.ok(indexedTargets.includes(deliveredBotReply.sourceMessageId));
    assert.equal(indexedTargets.length,2,'verified index reuse persists an ambiguity marker');
    assert.equal(store.db.prepare('SELECT count(*) AS count FROM message_quote_map WHERE conversation_id=? AND reference_index IN (?,?,?)')
      .get(conversation,'idx-bot-author-conflict','idx-top','idx-inline').count,0,'conflicted quotes do not poison index resolution');
    const sourceHistory=store.readHistory(conversation,current,{scope:'room',query:'八个小时',limit:10});
    assert.equal(sourceHistory.messages.find(item => item.text.includes('八个小时')).speakerLabel, labelA);
    const controlHistory=store.readHistory(conversation,current,{scope:'room',query:'memory control only',limit:10});
    assert.equal(controlHistory.messages.some(item => item.text === 'memory control only'),false);
    assert.equal(Object.hasOwn(sourceHistory.messages.find(item => item.text.includes('八个小时')), 'replyToLabel'), false);
    assert.equal(sourceHistory.messages.find(item => item.role === 'assistant').replyToLabel, labelA);
    store.autoMemory.reserveMaterialsIfDue(conversation,Date.now(),{minMessages:1});
    assert.ok(store.autoMemory.reserveMaterialsIfDue(conversation,Date.now()+600001,{minMessages:1}));
    const job=store.autoMemory.claimNext(conversation,{owner:'quote-snapshot',leaseMs:60000,pipeline:'materials'});
    const snapshot=store.autoMemory.taskInput(job).messages.find(message=>message.id===quotedHistory.id);
    assert.equal(snapshot.contextReferences[0].messageId,deliveredBotReply.sourceMessageId);
  } finally { store.close(); }
  assert.equal(f.requests.length, 13, 'ordinary turns and quote handling each use one request');
});

test('父投递未完成时仍可引用自身已确认送达的分段', async t => {
  const f = await fixture(t), harness = f.open();
  assert.equal(await harness.handle(f.message('partial-source', '原回复父消息包含多个分段', 'a')), 'sent');
  const store = new ConversationStore(join(f.config.dataDir, 'pa.sqlite'));
  try {
    const conversation = f.conversationId(f.route);
    const parts = ['已确认送达的第一段', '未确认送达的后续段'];
    const run = store.beginRun(conversation, '请分段发给我', 'test', 'fixture', [], {
      eventId:'partial-question', senderId:'a', modelInputText:'请分段发给我',
    });
    const {deliveryId} = store.completeRun(run.id, parts.join(''));
    store.prepareDeliveryParts(conversation, deliveryId, parts);
    store.beginDeliveryPart(conversation, deliveryId, 0, 'active');
    store.ackDeliveryPart(conversation, deliveryId, 0, 'sent', 'partial-out-0', 'partial-index');
    store.beginDeliveryPart(conversation, deliveryId, 1, 'active');
    store.ackDeliveryPart(conversation, deliveryId, 1, 'uncertain');
    const part = store.quotedMessage(conversation,'partial-out-0');
    assert.equal(part.text,'已确认送达的第一段');
    assert.equal(part.segmentIndex,0);
    assert.equal(store.quotedMessage(conversation,'partial-index',true).text,'已确认送达的第一段');
    const visibleParts = ['第一条讨论数据库','第二条讨论备份'];
    const visibleRun=store.beginRun(conversation,'现在发两条结论','test','fixture',[],{
      eventId:'visible-question', senderId:'a', modelInputText:'现在发两条结论',
    });
    const answer=store.completeRun(visibleRun.id,visibleParts.join(''));
    store.prepareDeliveryParts(conversation,answer.deliveryId,visibleParts);
    for (const index of [0,1]) {
      store.beginDeliveryPart(conversation,answer.deliveryId,index,'active');
      store.ackDeliveryPart(conversation,answer.deliveryId,index,'sent','visible-out-'+index);
    }
  } finally { store.close(); }
  assert.equal(await harness.handle(f.message('partial-quote', '只引用已送达片段', 'b', { quote: {
    messageId:'partial-out-0',referenceIndex:'partial-index',
    inlineMessages:[{text:'已确认送达的第一段',senderId:'unknown-platform-bot-author'}],
  }})),'sent');
  const reference=currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage.references[0];
  assert.equal(reference.kind,'message');
  assert.equal(reference.segmentIndex,0);
  assert.equal(reference.text,'已确认送达的第一段');
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)),/未确认送达的后续段/);
  const quotePayload=JSON.stringify(currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage);
  assert.equal(quotePayload.includes('A说B以前用的免费插件，花了八个小时才写了几行代码。'),false);
  assert.equal(quotePayload.includes('未确认送达的后续段'),false);
  assert.equal(await harness.handle(f.message('quote-visible','转述刚才引用的那一段','b',{
    quote:{messageId:'visible-out-1'},
  })),'sent');
  const inWindow=currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage.references[0];
  assert.equal(inWindow.segmentIndex,1);
  assert.equal(inWindow.text,'第二条讨论备份');
});

test('压缩后明确引用只补一份有界原文，重复目标保留单一分段定位', async t => {
  const f=await fixture(t),harness=f.open();
  const sourceText='旧对话里的目标原话：先保留小步迁移，避免把不确定任务重排。';
  assert.equal(await harness.handle(f.message('old-quote-source',sourceText,'a')),'sent');
  const store=new ConversationStore(join(f.config.dataDir,'pa.sqlite'));
  const room=f.conversationId(f.route);
  try {
    const now=Date.now();
    store.autoMemory.reserveMaterialsIfDue(room,now,{minMessages:1});
    assert.ok(store.autoMemory.reserveMaterialsIfDue(room,now+600001,{minMessages:1}));
    const materials=store.autoMemory.claimNext(room,{owner:'quote-window-materials',leaseMs:60000,pipeline:'materials'});
    store.autoMemory.commit(materials.id,materials.leaseToken,emptyExtraction(store.autoMemory.taskInput(materials)));
    store.autoMemory.reserveCompressionBatch(room);
    const compression=store.autoMemory.claimNext(room,{owner:'quote-window-compression',leaseMs:60000,pipeline:'compression'});
    store.autoMemory.commit(compression.id,compression.leaseToken,emptyExtraction(store.autoMemory.taskInput(compression),'已压缩到检查点。'));
    const source=store.externalMessage(room,'old-quote-source');
    assert.ok(source);
    assert.ok(!store.autoMemory.conversationContext(room).messages.some(message => message.id === source.id));
  } finally { store.close(); }
  assert.equal(await harness.handle(f.message('old-quote-followup','刚才那条迁移建议具体是什么？','b',{quote:{
    messageId:'old-quote-source',referenceIndex:'old-quote-index',inlineMessages:[
      {text:sourceText,senderId:'a',referenceIndex:'old-quote-index'},
      {text:sourceText,senderId:'a',referenceIndex:'old-quote-index'},
    ],
  }})),'sent');
  const payload=JSON.stringify(f.requests.at(-1).messages);
  const quote=currentTurnInput(f.requests.at(-1)).currentMessage.quotedMessage;
  assert.equal(quote.references.length,1);
  assert.equal(quote.references[0].kind,'message');
  assert.equal(quote.references[0].segmentIndex,undefined);
  assert.equal(quote.references[0].text,sourceText);
  assert.equal(payload.split(sourceText).length-1,1,'the off-window source body is sent once');
});

test('Pi续问与旧Bot话题同时出现时，真实请求保留最近对象并明确检索仅作辅助', async t => {
  const f = await fixture(t);
  f.config.memory = { enabled: true, maxCalls: 1, timeoutMs: 1000 };
  f.route.roomType = 'private';
  const harness = f.open();
  assert.equal(await harness.handle(f.message('old-topic', 'DeepSeek-Bot身份隔离的旧讨论', 'a')), 'sent');
  // Use the real material commit and FTS index; do not manufacture a profile or
  // replace the Pi session bound by the normal channel entry point.
  const store = new ConversationStore(join(f.config.dataDir, 'pa.sqlite'));
  try {
    const room = { id: f.conversationId(f.route) };
    const now = Date.now();
    store.autoMemory.reserveMaterialsIfDue(room.id, now, { minMessages: 1 });
    const reserved = store.autoMemory.reserveMaterialsIfDue(room.id, now + 600001, { minMessages: 1 });
    assert.ok(reserved);
    legacyMaterialReservation(store, reserved);
    const job = store.autoMemory.claimNext(room.id, { owner: 'topic-reference', leaseMs: 60000, pipeline: 'materials' });
    const input = store.autoMemory.taskInput(job);
    const output = emptyExtraction(input);
    store.autoMemory.commit(job.id, job.leaseToken, { ...output,
      topics: [{ summary: 'DeepSeek-Bot身份隔离：初号机按群友区分身份', messageIds: [], sourceRange: output.processedRanges[0] }] });
    store.autoMemory.reserveCompressionBatch(room.id);
    const compressed = store.autoMemory.claimNext(room.id, { owner: 'topic-compress', leaseMs: 60000, pipeline: 'compression' });
    const compressedInput = store.autoMemory.taskInput(compressed);
    store.autoMemory.commit(compressed.id, compressed.leaseToken, emptyExtraction(compressedInput, '已讨论Bot身份隔离'));
  } finally { store.close(); }
  assert.equal(await harness.handle(f.message('pi-link', 'https://earendil.com/posts/pi-durable/ 这个呢', 'a')), 'sent');
  const prefix = conversationContext(f.requests.at(-1)).historyRaw;
  assert.equal(await harness.handle(f.message('pi-followup', '仔细讲讲身份隔离的部分吧', 'a')), 'sent');
  const request = f.requests.at(-1), serialized = JSON.stringify(request.messages);
  assert.ok(conversationContext(request).historyRaw.startsWith(prefix));
  assert.ok(conversationContext(request).historyRaw.includes('pi-durable'));
  assert.ok(serialized.includes('DeepSeek-Bot身份隔离：初号机按群友区分身份'), 'automatic retrieval remains available');
  assert.ok(serialized.includes('检索Topic是历史讨论的辅助参考'));
  assert.ok(serialized.includes('当前问题与紧邻问答决定本轮对象'));
  assert.equal(currentTurnInput(request).currentMessage.text, '仔细讲讲身份隔离的部分吧');
  assert.equal(f.requests.length, 3, 'reference handling adds no classifier call to the three normal turns');
});

test('旧画像报错保留为历史，回答阶段仍携带现行契约且不重启写入', async t => {
  const question = '给我看一下你现在的画像';
  const oldError = '当时画像没有保存，因为系统要求连续摘录原话；50多条画像合并成8组的提案仍待授权。';
  const f = await fixture(t, body => currentTurnInput(body).currentMessage.text === question
    ? '我当前的设定是用中文交流的长期伙伴。' : oldError);
  f.config.memory = { enabled: true, maxCalls: 1, timeoutMs: 1000 };
  f.route.roomType = 'private';
  const harness = f.open();
  const sourceText = '回顾以前的画像归纳保存失败。';
  assert.equal(await harness.handle(f.message('old-topic-seed', '以前讨论过画像保存规范。', 'a')), 'sent');
  const store = new ConversationStore(join(f.config.dataDir, 'pa.sqlite'));
  let frozenJob, topic, oldMessages;
  try {
    const conversationId = f.conversationId(f.route), now = Date.now();
    store.autoMemory.reserveMaterialsIfDue(conversationId, now, { minMessages: 1 });
    const reserved = store.autoMemory.reserveMaterialsIfDue(conversationId, now + 600001, { minMessages: 1 });
    legacyMaterialReservation(store, reserved);
    const job = store.autoMemory.claimNext(conversationId, { owner: 'historical-rules', leaseMs: 60000, pipeline: 'materials' });
    assert.equal(job.id, reserved.id);
    const input = store.autoMemory.taskInput(job), output = emptyExtraction(input);
    store.autoMemory.commit(job.id, job.leaseToken, { ...output,
      topics: [{ summary: '画像保存曾要求连续摘录原话，50多条合并成8组的旧提案仍待授权。',
        messageIds: [], sourceRange: output.processedRanges[0] }] });
    store.autoMemory.reserveCompressionBatch(conversationId);
    const compressed = store.autoMemory.claimNext(conversationId, { owner: 'historical-compress', leaseMs: 60000, pipeline: 'compression' });
    const compressedInput = store.autoMemory.taskInput(compressed);
    store.autoMemory.commit(compressed.id, compressed.leaseToken, emptyExtraction(compressedInput, '已归档历史画像规则说明'));
    store.autoMemory.selfProfile.review(0, '', '我是用中文交流的长期伙伴。');
    frozenJob = store.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(job.id);
    topic = store.db.prepare('SELECT * FROM memory_topics WHERE job_id=?').get(job.id);
  } finally { store.close(); }
  assert.equal(await harness.handle(f.message('old-profile-error', sourceText, 'a')), 'sent');
  const snapshotStore = new ConversationStore(join(f.config.dataDir, 'pa.sqlite'));
  try {
    oldMessages = snapshotStore.db.prepare('SELECT * FROM messages ORDER BY rowid').all();
  } finally { snapshotStore.close(); }

  const prefix = conversationContext(f.requests.at(-1)).historyRaw;
  const callsBefore = f.requests.length;
  assert.equal(await harness.handle(f.message('current-profile', question, 'a')), 'sent');
  const [response] = f.requests.slice(callsBefore);
  assert.equal(f.requests.length, callsBefore + 1, 'plain query completes in 1 model request');
  const saveTool = response.tools.find(tool => tool.function.name === 'save_memory');
  assert.match(saveTool.function.description, /不必连续摘录currentMessage.text/);
  assert.equal(response.tool_choice, 'auto');
  const lastContent = response.messages.at(-1).content;
  const lastText = typeof lastContent === 'string' ? lastContent : lastContent.map(part => part.text ?? '').join('');
  assert.equal(JSON.parse(lastText.split('\n').slice(1).join('\n')).toolsClosed, false);
  const responseRules = response.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
  assert.match(responseRules, /当前画像内容契约/);
  assert.match(responseRules, /不必连续摘录currentMessage.text/);
  assert.match(responseRules, /当前明确确认紧邻提议时可归纳被确认内容/);
  for (const request of [response]) {
    const system = request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    assert.match(system, /旧限制、旧报错解释或待授权提案只说明当时情况/);
    assert.match(system, /不在本轮未问及时追办旧提案/);
    assert.ok(conversationContext(request).historyRaw.startsWith(prefix), 'stable history remains append-only');
    assert.ok(conversationContext(request).historyRaw.includes(oldError), 'old AI explanation remains historical evidence');
    const serialized = JSON.stringify(request.messages);
    assert.ok(serialized.includes(topic.summary), 'retrieved historical Topic remains available for explicit historical questions');
    assert.ok(serialized.includes('我是用中文交流的长期伙伴。'), 'current profile snapshot remains available');
    assert.equal(currentTurnInput(request).currentMessage.text, question);
  }
  const reopened = new ConversationStore(join(f.config.dataDir, 'pa.sqlite'));
  try {
    assert.deepEqual(reopened.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(frozenJob.id), frozenJob);
    assert.deepEqual(reopened.db.prepare('SELECT * FROM memory_topics WHERE id=?').get(topic.id), topic);
    for (const message of oldMessages)
      assert.deepEqual(reopened.db.prepare('SELECT * FROM messages WHERE id=?').get(message.id), message);
    assert.equal(reopened.autoMemory.selfProfile.snapshot().baseVersion, 1, 'query does not save or rewrite the profile');
    assert.equal(reopened.db.prepare('SELECT COUNT(*) n FROM self_profile_revisions').get().n, 2, 'old and current versions remain');
    assert.equal(reopened.db.prepare('SELECT COUNT(*) n FROM person_profile_pending').get().n, 0);
  } finally { reopened.close(); }
});
