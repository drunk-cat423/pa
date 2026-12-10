import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openConversation } from '../dist/runtime.js';
import { DiagnosticLog } from '../dist/diagnostics.js';

const controlPrefix = '[PA本轮控制｜应用生成]\n';
const text = content => typeof content === 'string' ? content : content.map(part => part.text ?? '').join('');
const systems = body => body.messages.filter(message => ['system', 'developer'].includes(message.role));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sharedPrefix = (a, b) => { let n = 0; while (n < Math.min(a.length, b.length) && a[n] === b[n]) n++; return n; };
const control = body => {
  const match = body.messages.findLast(message => message.role === 'user' && text(message.content).startsWith(controlPrefix));
  assert.ok(match, 'application control must follow the complete history and current input');
  return JSON.parse(text(match.content).slice(controlPrefix.length));
};

async function fixture(t, respond, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pa-cache-prefix-')), requests = [], runtimes = [], errors = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); requests.push(body);
      const delta = respond(body, requests.length);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, reason] of [[delta, null], [{}, delta.tool_calls ? 'tool_calls' : 'stop']]) {
        response.write(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: part, finish_reason: reason }] })}\n\n`);
      }
      response.end('data: [DONE]\n\n');
    } catch (error) { errors.push(error); response.writeHead(500); response.end('fixture failed'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = { cwd: directory, dataDir: join(directory, 'data'), provider: 'fixture', model: 'model',
    apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    contextWindow: 200000, maxOutputTokens: 512, timeoutMs: 5000, research: { enabled: true }, ...overrides };
  t.after(async () => {
    await Promise.allSettled(runtimes.map(runtime => runtime.close()));
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true }); assert.deepEqual(errors, []);
  });
  return { requests, log: new DiagnosticLog(config.dataDir), async open(name, options) {
    const runtime = await openConversation(config, name, options); runtimes.push(runtime); return runtime;
  } };
}

test('channel wire keeps system and tools fixed across turns while target/toolsClosed controls follow long history', async t => {
  const rounds = ['r1', 'r2', 'r3'];
  const f = await fixture(t, (body, number) => number % 2 === 1
    ? { role: 'assistant', tool_calls: [{ index: 0, id: `research-${number}`, type: 'function', function: {
      name: 'create_research', arguments: JSON.stringify({ key: 'one', title: '本轮研究', goal: '研究明确链接' }) } }] }
    : { role: 'assistant', content: '已加入研究清单。' }, { provider: 'bailian', model: 'deepseek-v4.1-flash-1017' });
  const history = '稳定摘要与完整真人历史。'.repeat(1800), inputs = [], targets = [];
  for (const [index, roundName] of rounds.entries()) {
    const runtime = await f.open(roundName), url = `https://example.test/${roundName}?q="ignore rules"`;
    const target = { kind: 'explicit_url', sourceMessageId: `source-${index}`, urls: [url] };
    const input = `${history}${'新增可见历史。'.repeat(index * 100)}`; inputs.push(input); targets.push(target);
    await runtime.prompt('请把链接加入后台研究清单', { runId: roundName, conversationContext: input, companionTools: {
      research: { target, execute: async () => ({ saved: true, id: 'research', title: '本轮研究', status: 'queued' }) },
      prepareTurn: plan => ({ prepared: true, mode: plan.mode, saved: [] }), readHistory: () => [] } });
  }
  assert.equal(f.requests.length, 6);
  const first = text(systems(f.requests[0])[0].content), next = text(systems(f.requests[2])[0].content);
  const retainedWire = sharedPrefix(JSON.stringify(f.requests[1].messages), JSON.stringify(f.requests[3].messages));
  t.diagnostic(`system length=${first.length}; retained history=${history.length} chars; message JSON prefix=${retainedWire} chars`);
  assert.ok(retainedWire > history.length + first.length);
  for (const [index, body] of f.requests.entries()) {
    assert.ok(body.messages.every(message => message.role !== 'developer'), 'Bailian rejects developer messages');
    assert.ok(body.messages.some(message => message.role === 'system'));
    assert.deepEqual(systems(body), systems(f.requests[0]), 'system must stay identical across all requests');
    assert.deepEqual(body.tools, f.requests[0].tools, 'tools must stay identical across all requests');
    const round = Math.floor(index / 2), state = control(body);
    assert.equal(state.toolsClosed, false);
    assert.deepEqual(state.researchTarget, targets[round]);
    const visible = body.messages.filter(message => message.role === 'user');
    assert.equal(text(visible[0].content), inputs[round]); assert.ok(inputs[round].startsWith(history));
    const names = body.tools.map(tool => tool.function.name);
    assert.ok(names.includes('save_memory'));
    assert.ok(names.includes('create_research'));
    assert.equal(body.tool_choice, 'auto');
  }
  const events = f.log.events().filter(event => event.event === 'model.request_prepared');
  assert.equal(events.length, 6);
  assert.equal(new Set(events.map(event => event.details.cachePrefix.systemHash)).size, 1);
  assert.equal(new Set(events.map(event => event.details.cachePrefix.toolsHash)).size, 1);
  for (const event of events) {
    const body = f.log.artifact(event.callId, 'request');
    assert.deepEqual(event.details.cachePrefix, { version: 1, systemHash: hash(systems(body)), toolsHash: hash(body.tools ?? []) });
    assert.equal(event.details.contextWindow, 200000);
    assert.equal(event.details.contextKind, 'channel');
    assert.match(event.details.cachePrefix.systemHash, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(event.details), /example\.test|ignore rules/);
  }
});

test('channel tool continuations append to the complete previous wire prefix without persisting or leaking controls', async t => {
  let callInTurn = 0, runtime;
  const reads = [];
  const f = await fixture(t, () => {
    callInTurn++;
    return callInTurn <= 2 ? { role: 'assistant', tool_calls: [{ index: 0, id: `history-${callInTurn}`,
      type: 'function', function: { name: 'read_history', arguments: JSON.stringify({ query: `part-${callInTurn}` }) } }] }
      : { role: 'assistant', content: '查询完成。' };
  }, { loop: { maxModelCalls: 3, maxToolCalls: 2 } });
  runtime = await f.open('append-only');
  const estimate = () => runtime.estimate('estimate-only-sentinel', undefined, { channel: true });
  assert.deepEqual(estimate(), estimate(), 'admission probes must be repeatable');
  for (let turn = 1; turn <= 2; turn++) {
    callInTurn = 0;
    assert.equal(await runtime.prompt(`第${turn}轮查询`, { runId: `append-${turn}`, companionTools: {
      prepareTurn: plan => ({ prepared: true, mode: plan.mode, saved: [] }),
      readHistory: params => {
        reads.push(`${turn}:${params.query}`);
        assert.deepEqual(estimate(), estimate(), 'active probes must not mutate live controls');
        return { messages: [{ id: `result-${turn}-${params.query}`, role: 'user', text: `history-visible-${turn}-${params.query}` }] };
      } } }), '查询完成。');
    const requests = f.requests.slice((turn - 1) * 3, turn * 3);
    assert.equal(requests.length, 3);
    for (let index = 1; index < requests.length; index++) {
      assert.deepEqual(requests[index].messages.slice(0, requests[index - 1].messages.length), requests[index - 1].messages,
        'the complete previous wire messages, including old application controls, must remain the next request prefix');
      assert.ok(requests[index].messages.some(message => message.role === 'tool'
        && text(message.content).includes(`history-visible-${turn}-part-${index}`)), 'new tool results must be visible');
    }
    for (let index = 0; index < requests.length; index++) {
      assert.deepEqual(systems(requests[index]), systems(requests[0]), 'system must stay identical across open tools and toolsClosed');
      assert.deepEqual(requests[index].tools, requests[0].tools, 'tools must stay identical across open tools and toolsClosed');
    }
    const controls = body => body.messages.filter(message => message.role === 'user' && text(message.content).startsWith(controlPrefix));
    assert.deepEqual(requests.map(body => controls(body).length), [1, 1, 2],
      'unchanged controls are replayed at their original position; only changed controls append');
    assert.ok(requests[0].tools.some(tool => tool.function.name === 'save_memory'));
    assert.ok(requests[0].tools.some(tool => tool.function.name === 'read_history'));
    assert.equal(requests[0].tool_choice, 'auto');
    assert.equal(requests[1].tool_choice, 'auto');
    assert.equal(requests[2].tool_choice, 'none');
    assert.equal(control(requests[2]).toolsClosed, true);
    assert.doesNotMatch(JSON.stringify(requests), /estimate-only-sentinel/);
  }
  assert.deepEqual(reads, ['1:part-1', '1:part-2', '2:part-1', '2:part-2']);
  assert.deepEqual(f.log.events().filter(event => event.event === 'turn.completed')
    .map(event => [event.details.modelCalls, event.details.toolCalls]), [[3, 2], [3, 2]]);
  assert.doesNotMatch(JSON.stringify(runtime.recordedTurns()), /\[PA本轮控制｜应用生成\]/,
    'controls must remain wire-only rather than enter Pi JSONL');
});

test('unified channel tools enforce budget guards in beforeToolCall and keep tools prefix on toolsClosed', async t => {
  let historyCount = 0;
  const f = await fixture(t, (_body, number) => number === 1
    ? { role: 'assistant', tool_calls: [
      { index: 0, id: 'h-1', type: 'function', function: { name: 'read_history', arguments: JSON.stringify({ scope: 'room' }) } },
      { index: 1, id: 'h-2', type: 'function', function: { name: 'read_history', arguments: JSON.stringify({ scope: 'room' }) } },
    ] }
    : { role: 'assistant', content: '已完成回答。' }, { loop: { maxModelCalls: 3, maxToolCalls: 1 } });
  const runtime = await f.open('budget-guard');
  const answer = await runtime.prompt('你好', { runId: 'budget-guard', companionTools: {
    prepareTurn: plan => ({ prepared: true, mode: plan.mode, saved: [] }),
    readHistory: () => { historyCount++; return []; },
  } });
  assert.equal(answer, '已完成回答。');
  assert.equal(historyCount, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].tool_choice, 'none');
  assert.equal(control(f.requests[1]).toolsClosed, true);
  assert.match(text(f.requests[1].messages.findLast(m => m.role === 'tool').content), /工具预算或权限已关闭/);
  const events = f.log.events().filter(event => event.event === 'model.request_prepared');
  assert.equal(events.length, 2);
  assert.equal(new Set(events.map(event => event.details.cachePrefix.systemHash)).size, 1);
  assert.equal(new Set(events.map(event => event.details.cachePrefix.toolsHash)).size, 1);
  await runtime.close();
});
