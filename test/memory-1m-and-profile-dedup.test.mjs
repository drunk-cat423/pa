import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BackgroundMemory } from '../dist/auto-memory.js';
import { openRecordedConversation, memoryInjectionBudget } from '../dist/conversation.js';
import { contextCalibrationKey, contextFootprint, ContextTokenEstimator } from '../dist/context-tokens.js';
import { prepareMemoryExtraction, parseMemoryResponse } from '../dist/memory-provider.js';
import { prepareMemoryWireExtraction } from '../dist/memory-wire.js';
import { ConversationStore } from '../dist/store.js';
import { emptyExtraction, legacyMaterialReservation } from './fixtures/memory-output.mjs';

function makeStoreFixture(t, roomType = 'group') {
  const dir = mkdtempSync(join(tmpdir(), 'pa-pr3-memory-'));
  const path = join(dir, 'pa.sqlite');
  const store = new ConversationStore(path);
  const route = { channel: 'qq', accountId: 'bot', roomType, roomId: 'room-1' };
  const room = store.ensureConversation('room-1', join(dir, 'room.jsonl'), route);
  let seq = 0;
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    path,
    store,
    route,
    room,
    add(senderId, text) {
      const eventId = String(++seq);
      store.recordInbound(room.id, text, { eventId, senderId, modelInputText: text });
      return store.externalMessage(room.id, eventId).id;
    },
    inspect(fn) {
      const db = new DatabaseSync(path, { readOnly: true });
      try { return fn(db); } finally { db.close(); }
    },
  };
}

test('writeProfile 零变更跳过：materialsProtocol=3 无实质变更且无归档/丢弃 pending 时不新增版本或来源行', async t => {
  const f = makeStoreFixture(t);
  const people = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  f.store.autoMemory.configurePersons(people.map(id => ({ id, bindings: [{ route: f.route, senderId: id }] })));

  // Seed initial facts for p1..p3 and a deferred pending for p4.
  const seedMessages = people.map(id => f.add(id, `我是${id}，我喜欢编程`));
  f.store.autoMemory.addProfilePending('p4', seedMessages[3], '喜欢看书', 'self');
  const now = 1_700_000_000_000;
  f.store.autoMemory.reserveMaterialsIfDue(f.room.id, now);
  assert.ok(f.store.autoMemory.reserveMaterialsIfDue(f.room.id, now + 600_001));

  const runMaterials = async handler => {
    const worker = new BackgroundMemory(
      { dataDir: f.dir, contextWindow: 1_000_000, memory: { enabled: true, maxCalls: 50, timeoutMs: 3000, maxOutputTokens: 8192 } },
      f.store.autoMemory,
      f.room.id,
      {
        extract: async input => {
          const wire = prepareMemoryWireExtraction(input, 1_000_000);
          const payload = JSON.parse(wire.userContent);
          return parseMemoryResponse({ stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(await handler(input, payload)) }] }, input);
        },
      },
    );
    worker.start();
    try { await worker.wait(undefined, 5000, 'materials'); } finally { await worker.close(); }
  };

  // Round 1: p1..p3 add one initial fact each; p4 defers pending; p5..p6 stay empty.
  await runMaterials(async (input, payload) => {
    if (input.mode === 'messages') return { topics: [], profiles: [] };
    const personId = input.profiles[0].personId;
    if (['p1', 'p2', 'p3'].includes(personId)) {
      return { changes: [{ content: `${personId}喜欢编程`, evidenceType:'self',sources: [payload.sources[0].id] }], discardPending: [] };
    }
    return { changes: [], discardPending: [] };
  });

  const revisionsAfterRound1 = f.inspect(db => db.prepare('SELECT COUNT(*) n FROM person_profile_revisions').get().n);
  const sourcesAfterRound1 = f.inspect(db => db.prepare('SELECT COUNT(*) n FROM person_profile_revision_sources').get().n);
  assert.equal(revisionsAfterRound1, 3);
  assert.equal(sourcesAfterRound1, 3);

  // Rounds 2 & 3: all 6 people speak again with zero profile changes and p4 still deferred.
  for (let round = 0; round < 2; round++) {
    for (const id of people) f.add(id, `第${round}轮闲聊一下`);
    const tRound = now + (round + 1) * 2_000_000;
    f.store.autoMemory.reserveMaterialsIfDue(f.room.id, tRound);
    const job = f.store.autoMemory.reserveMaterialsIfDue(f.room.id, tRound + 600_001);
    assert.ok(job);
    await runMaterials(async input => input.mode === 'messages' ? { topics: [], profiles: [] } : { changes: [], discardPending: [] });
    const components = f.inspect(db => db.prepare("SELECT component,status FROM auto_memory_component_results WHERE job_id=?").all(job.id));
    for (const id of people) assert.equal(components.find(c => c.component === `profile:${id}`)?.status, 'done');
  }

  assert.equal(f.inspect(db => db.prepare('SELECT COUNT(*) n FROM person_profile_revisions').get().n), revisionsAfterRound1,
    'zero-change rounds must not clone person_profile_revisions');
  assert.equal(f.inspect(db => db.prepare('SELECT COUNT(*) n FROM person_profile_revision_sources').get().n), sourcesAfterRound1,
    'zero-change rounds must not clone person_profile_revision_sources');
  for (const id of ['p1', 'p2', 'p3']) assert.equal(f.store.autoMemory.profile(id).baseVersion, 1);
  for (const id of ['p4', 'p5', 'p6']) assert.equal(f.store.autoMemory.profile(id).baseVersion, 0);

  // Round 4: p4 discards its pending (actual pending deletion), p1 stays unchanged.
  f.add('p4', '刚才随口说的');
  f.store.autoMemory.reserveMaterialsIfDue(f.room.id, now + 10_000_000);
  assert.ok(f.store.autoMemory.reserveMaterialsIfDue(f.room.id, now + 10_600_001));
  await runMaterials(async input => {
    if (input.mode === 'messages') return { topics: [], profiles: [] };
    if (input.profiles[0].personId === 'p4') return { changes: [], discardPending: ['q0'] };
    return { changes: [], discardPending: [] };
  });
  assert.equal(f.store.autoMemory.profile('p1').baseVersion, 1);
  assert.equal(f.store.autoMemory.profile('p4').baseVersion, 1);
  assert.equal(f.store.autoMemory.profile('p4').pending.length, 0);
});

test('后台资料整理门槛：不足30条消息（含单条长消息）不触发10m/30m批处理，达30条/pending/4h兜底或自定义策略才触发', t => {
  const f = makeStoreFixture(t);
  const t0 = 1_700_000_000_000;
  f.add('alice', '哈哈');

  assert.equal(f.store.autoMemory.reserveMaterialsIfDue(f.room.id, t0), undefined);
  assert.equal(f.store.autoMemory.reserveMaterialsIfDue(f.room.id, t0 + 600_001), undefined, '10m idle must not trigger for 1 short message');
  assert.equal(f.store.autoMemory.reserveMaterialsIfDue(f.room.id, t0 + 1_800_001), undefined, '30m maxWait must not trigger for 1 short message');

  // Verify idle polling between 10m and 4h performs zero write transactions.
  let writes = 0;
  const origExec = f.store.db.exec.bind(f.store.db);
  f.store.db.exec = (sql, ...rest) => { if (/BEGIN\s+IMMEDIATE/i.test(sql)) writes++; return origExec(sql, ...rest); };
  assert.equal(f.store.autoMemory.reserveMaterialsIfDue(f.room.id, t0 + 1_200_000), undefined);
  assert.equal(writes, 0, 'low-content idle polling must skip write transactions');
  f.store.db.exec = origExec;

  // Custom schedule override allows immediate testing when injected.
  assert.equal(f.store.autoMemory.nextWakeDelayMs(f.room.id, t0 + 1000), 30_000);
  // 4-hour fallback triggers interval job when content stays below threshold.
  const fallbackJob = f.store.autoMemory.reserveMaterialsIfDue(f.room.id, t0 + 14_400_001);
  assert.ok(fallbackJob);
  assert.equal(fallbackJob.reason, 'interval');

  // 29 messages stays below 30-message threshold; adding the 30th triggers 10m idle.
  const f2 = makeStoreFixture(t);
  for (let i = 0; i < 29; i++) f2.add('alice', `短消息${i}`);
  assert.equal(f2.store.autoMemory.reserveMaterialsIfDue(f2.room.id, t0), undefined);
  assert.equal(f2.store.autoMemory.reserveMaterialsIfDue(f2.room.id, t0 + 600_001), undefined);
  f2.add('alice', '第30条消息');
  assert.equal(f2.store.autoMemory.reserveMaterialsIfDue(f2.room.id, t0 + 1000), undefined);
  const thirtyMsgJob = f2.store.autoMemory.reserveMaterialsIfDue(f2.room.id, t0 + 601_001);
  assert.ok(thirtyMsgJob);
  assert.equal(thirtyMsgJob.reason, 'idle');

  // A single long message (>=200 chars) no longer triggers 10m/30m; 4h fallback still applies.
  const f3 = makeStoreFixture(t);
  f3.add('alice', '长文本讨论'.repeat(45));
  assert.equal(f3.store.autoMemory.reserveMaterialsIfDue(f3.room.id, t0), undefined);
  assert.equal(f3.store.autoMemory.reserveMaterialsIfDue(f3.room.id, t0 + 600_001), undefined);
  assert.equal(f3.store.autoMemory.reserveMaterialsIfDue(f3.room.id, t0 + 1_800_001), undefined);
  const longFallback = f3.store.autoMemory.reserveMaterialsIfDue(f3.room.id, t0 + 14_400_001);
  assert.ok(longFallback);
  assert.equal(longFallback.reason, 'interval');

  // Explicit pending bypasses message threshold and triggers on 10m idle.
  const f4 = makeStoreFixture(t);
  f4.store.autoMemory.configurePersons([{ id: 'alice', bindings: [{ route: f4.route, senderId: 'alice' }] }]);
  const pMsg = f4.add('alice', '记下');
  f4.store.autoMemory.addProfilePending('alice', pMsg, '喜欢喝乌龙茶', 'self');
  assert.equal(f4.store.autoMemory.reserveMaterialsIfDue(f4.room.id, t0), undefined);
  assert.ok(f4.store.autoMemory.reserveMaterialsIfDue(f4.room.id, t0 + 600_001));

  // Custom schedule policy allows small message count + short idleMs.
  const f5 = makeStoreFixture(t);
  f5.add('alice', '测试');
  const custom = { minMessages: 1, idleMs: 5000, maxWaitMs: 10000 };
  assert.equal(f5.store.autoMemory.reserveMaterialsIfDue(f5.room.id, t0, custom), undefined);
  assert.ok(f5.store.autoMemory.reserveMaterialsIfDue(f5.room.id, t0 + 5001, custom));
});

test('AI自我画像调度与提示词一致性：messages模式不附带selfProfile且不诱导闲聊提取updates', () => {
  const baseInput = {
    pipeline: 'materials',
    materialsProtocol: 3,
    profileProposalProtocol: 'delta-v1',
    extractionProtocol: 2,
    profileProtocol: 2,
    profileBaselineProtocol: 1,
    profileAttributionProtocol: 1,
    selfProfileProtocol: 2,
    job: { id: 'job', conversationId: 'room', messageIds: ['m1'] },
    mode: 'messages',
    roomType: 'group',
    messages: [{ id: 'm1', conversationId: 'room', role: 'user', text: '今天天气不错', ingestSeq: 1, createdAt: '2026-01-01T00:00:00Z' }],
    profiles: [],
    selfProfile: { protocol: 2, baseVersion: 1, content: '原有设定', pending: [] },
  };
  const msgWire = prepareMemoryExtraction(baseInput, 1_000_000);
  assert.equal(JSON.parse(msgWire.userContent).selfProfile, undefined);
  assert.doesNotMatch(msgWire.systemPrompt, /存在selfProfile输入时还必须输出selfProfile结果/);

  const selfWire = prepareMemoryExtraction({
    ...baseInput,
    mode: 'self',
    selfProfile: { protocol: 2, baseVersion: 1, content: '原有设定', pending: [{ id: 'sp1', content: '叫我星河', sourceMessageId: 'm1' }] },
  }, 1_000_000);
  assert.match(selfWire.systemPrompt, /updates固定输出\[\]/);
  assert.doesNotMatch(selfWire.systemPrompt, /updates仅本次从真人messages提取/);
});

test('1M 64KB记忆注入预算、活跃历史Topic去重与searchTopics噪声收口', async t => {
  // 1. Adaptive budget formula across window sizes.
  assert.equal(memoryInjectionBudget(32_768), 8192);
  assert.equal(memoryInjectionBudget(128_000), 10_240);
  assert.equal(memoryInjectionBudget(500_000), 40_000);
  assert.equal(memoryInjectionBudget(1_000_000), 64_000);

  // 2. End-to-end 1M injection > 10KB, Topic dedup against active uncompressed history, and searchTopics filtering.
  const dir = mkdtempSync(join(tmpdir(), 'pa-1m-dedup-'));
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: '收到' }, null], [{}, 'stop']]) {
      res.write(`data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let conversation;
  t.after(async () => {
    await conversation?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const config = {
    cwd: dir, dataDir: dir, provider: 'deepseek', model: 'fixture', apiKey: 'key',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    contextWindow: 1_000_000, maxOutputTokens: 1024, timeoutMs: 5000,
    memory: { enabled: true, maxCalls: 10, timeoutMs: 5000 },
  };
  const route = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'room-1m' };
  // Add > 12KB of profiles for alice, bob, charlie and seed topics before opening live conversation.
  const convRecord = (() => {
    const store = new ConversationStore(join(dir, 'pa.sqlite'));
    try { return store.ensureConversation('room-1m', '', route); } finally { store.close(); }
  })();
  const store = new ConversationStore(join(dir, 'pa.sqlite'));
  try {
    const convId = convRecord.id;
    const people = ['alice', 'bob', 'charlie'];
    store.configurePersons(people.map(id => ({ id, bindings: [{ route, senderId: id }] })));
    const firstText = '我长期研究分布式共识和量子计算架构细节。';
    store.recordInbound(convId, firstText, { eventId: 'e1', senderId: 'alice', modelInputText: firstText });
    const firstMsgId = store.externalMessage(convId, 'e1').id;
    const baseNow = Date.now();
    for (let idx = 0; idx < people.length; idx++) {
      const person = people[idx];
      const text = person === 'alice' ? firstText : `我长期记录${person}的稳定偏好与背景`;
      const mId = person === 'alice' ? firstMsgId : (() => {
        store.recordInbound(convId, text, { eventId: `seed-${person}`, senderId: person, modelInputText: text });
        return store.externalMessage(convId, `seed-${person}`).id;
      })();
      const t = baseNow + idx * 1_000_000;
      store.autoMemory.reserveMaterialsIfDue(convId, t, { minMessages: 1 });
      const j = store.autoMemory.reserveMaterialsIfDue(convId, t + 600_001, { minMessages: 1 });
      assert.ok(j);
      legacyMaterialReservation(store, j);
      const claimed = store.autoMemory.claimNext(convId, { owner: 'seed', leaseMs: 60000, pipeline: 'materials' });
      const input = store.autoMemory.taskInput(claimed);
      const facts = Array.from({ length: 30 }, (_, i) => ({
        content: `${person}稳定偏好条目${i}：${'内容'.repeat(20)}`,
        sourceType: 'self',
        messageIds: [mId],
      }));
      const updates = facts.map((_, factIndex) => ({
        factIndex,
        baselineFactIndexes: [],
        evidence: [{ messageId: mId, factQuote: text, subjectKind: 'self', subjectQuote: '我' }],
      }));
      const extraTopics = person === 'alice' ? [
        { summary: '活跃未压缩讨论：分布式共识Raft算法', messageIds: [], sourceRange: { startOrdinal: 0, endOrdinal: 0 } },
        { summary: '日常天气闲聊讨论', messageIds: [], sourceRange: { startOrdinal: 0, endOrdinal: 0 } },
        { summary: '周末爬山方案讨论', messageIds: [], sourceRange: { startOrdinal: 0, endOrdinal: 0 } },
        { summary: '午饭食堂菜品讨论', messageIds: [], sourceRange: { startOrdinal: 0, endOrdinal: 0 } },
        { summary: '电影观后感讨论', messageIds: [], sourceRange: { startOrdinal: 0, endOrdinal: 0 } },
      ] : [];
      store.autoMemory.commit(claimed.id, claimed.leaseToken, {
        ...emptyExtraction(input),
        topics: extraTopics,
        profiles: [{ personId: person, baseVersion: 0, facts, pendingResults: [], updates }],
      });
    }

    // searchTopics with stop-words only returns empty.
    assert.deepEqual(store.autoMemory.searchTopics(convId, { text: '的了这个那个怎么可以' }).topics, []);
    // searchTopics with a noisy 7-word sentence matching only 1 generic word ('讨论') in >=4 topics filters out noise.
    assert.deepEqual(store.autoMemory.searchTopics(convId, { text: '今天顺便讨论一下明早出发的具体安排和注意事项' }).topics, []);

    conversation = await openRecordedConversation(config, 'room-1m', route);

    // Prompt mentioning alice, bob, charlie: memory payload exceeds 12KB, AND active uncompressed topic is deduplicated out.
    const ask = await conversation.prompt('请结合分布式共识Raft算法和大家偏好回答', {
      eventId: 'e2', senderId: 'alice', mentionedSenderIds: ['bob', 'charlie'],
      modelInputText: '请结合分布式共识Raft算法和大家偏好回答',
    });
    conversation.acknowledge(ask.deliveryId, 'sent', 'out-2');
    const reqBody = requests.at(-1);
    const memoryMsg = reqBody.messages.find(m => JSON.stringify(m.content).includes('已保存的候选背景数据'));
    assert.ok(memoryMsg);
    const memText = typeof memoryMsg.content === 'string' ? memoryMsg.content : memoryMsg.content.map(p => p.text ?? '').join('');
    assert.ok(Buffer.byteLength(memText, 'utf8') > 12000, `expected >12KB memory injection on 1M window, got ${Buffer.byteLength(memText, 'utf8')}`);
    assert.ok(!memText.includes('活跃未压缩讨论：分布式共识Raft算法'), 'topic inside active uncompressed conversationContext must be excluded');

    // Now compress e1 out of active conversationContext -> the historical Topic MUST now be recalled!
    store.autoMemory.reserveCompressionBatch(convId, store.externalMessage(convId, 'e2').id);
    const compJob = store.autoMemory.claimNext(convId, { owner: 'comp', leaseMs: 60000, pipeline: 'compression' });
    const compInput = store.autoMemory.taskInput(compJob);
    store.autoMemory.commit(compJob.id, compJob.leaseToken, emptyExtraction(compInput, '已压缩早期分布式共识讨论'));

    const ask2 = await conversation.prompt('再聊聊分布式共识Raft算法', {
      eventId: 'e3', senderId: 'alice', modelInputText: '再聊聊分布式共识Raft算法',
    });
    conversation.acknowledge(ask2.deliveryId, 'sent', 'out-3');
    const memMsg2 = requests.at(-1).messages.find(m => JSON.stringify(m.content).includes('已保存的候选背景数据'));
    const memText2 = typeof memMsg2.content === 'string' ? memMsg2.content : memMsg2.content.map(p => p.text ?? '').join('');
    assert.ok(memText2.includes('活跃未压缩讨论：分布式共识Raft算法'), 'compressed historical topic must be recalled');
  } finally { store.close(); }
});

test('contextFootprint 与 ContextTokenEstimator 缓存命中保持字节和分块哈希完全一致', () => {
  const key = contextCalibrationKey('p', 'm', 'a', 'u', 's');
  const lines = Array.from({ length: 400 }, (_, i) => JSON.stringify({ id: `m${i}`, text: `第${i}条多行历史消息文本内容` })).join('\n');
  const payload = { model: 'm', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: [{ type: 'text', text: lines }] }] };
  const uncached = contextFootprint(payload, 2);
  assert.ok(uncached);
  const est = new ContextTokenEstimator(key);
  assert.equal(est.learn({ version: 2, key, footprint: uncached }, { input: 20000, cacheRead: 0, cacheWrite: 0, output: 50, totalTokens: 20050 }), true);

  const cache = new Map();
  const estResult = est.estimate(payload, cache);
  const cached = contextFootprint(payload, 2, cache);
  assert.deepEqual(cached, uncached);
  assert.equal(estResult?.calibration.retainedBytes, uncached.bytes);
  assert.equal(estResult?.calibration.newBytes, 0);
});
