import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readConfig } from '../dist/config.js';
import { openConversation } from '../dist/runtime.js';
import { DiagnosticLog } from '../dist/diagnostics.js';
import { SAVE_MEMORY_SCHEMA, TURN_PLAN_SCHEMA } from '../dist/turn-plan.js';
import { REMINDER_TOOL_SPECS } from '../dist/reminder-tools.js';
import { RESEARCH_TOOL_SPECS } from '../dist/research-tools.js';
import { COORDINATOR_TOOL_SPECS, CODEX_READ_TOOL } from '../dist/codex-tools.js';
import { saveMemoryDelta } from './fixtures/turn-preparation.mjs';

const sdkUsage = (input = 2500) => ({
  prompt_tokens: input,
  completion_tokens: 20,
  total_tokens: input + 20,
  prompt_tokens_details: { cached_tokens: 300, cache_write_tokens: 200 },
  completion_tokens_details: { reasoning_tokens: 5 },
});

const systems = body => body.messages.filter(message => message.role === 'system' || message.role === 'developer');

async function fixture(t, respond, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pa-prep-model-'));
  const requests = [], runtimes = [], errors = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      const next = respond(body, requests.length);
      if (next.httpStatus) {
        response.writeHead(next.httpStatus, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'fixture error' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = next.delta ?? { role: 'assistant', content: '你好。' };
      for (const [part, reason] of [[delta, null], [{}, delta.tool_calls ? 'tool_calls' : 'stop']]) {
        response.write(`data: ${JSON.stringify({ id: 'fixture', model: body.model, choices: [{ index: 0, delta: part, finish_reason: reason }] })}\n\n`);
      }
      if (!next.omitUsage) {
        response.write(`data: ${JSON.stringify({ id: 'fixture', choices: [], usage: next.usage ?? sdkUsage() })}\n\n`);
      }
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error);
      response.writeHead(500);
      response.end('fixture failed');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = {
    cwd: directory,
    dataDir: join(directory, 'data'),
    provider: 'fixture',
    model: 'main-model',
    apiKey: 'fixture-key',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    contextWindow: 131072,
    maxOutputTokens: 2048,
    timeoutMs: 5000,
    research: { enabled: true, maxModelCalls: 16, maxToolCalls: 24, maxSearchCalls: 6 },
    ...overrides,
  };
  t.after(async () => {
    await Promise.allSettled(runtimes.map(runtime => runtime.close()));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  return {
    config,
    requests,
    log: new DiagnosticLog(config.dataDir),
    async open(name, options = {}, configOverrides = {}) {
      const runtime = await openConversation({ ...config, ...configOverrides }, name, options);
      runtimes.push(runtime);
      return runtime;
    },
  };
}

test('32K default channel prompt slimming fits research:true and lowers baseline ratio while preserving tool schemas', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-budget-32k-'));
  const runtimes = [];
  t.after(async () => {
    await Promise.allSettled(runtimes.map(runtime => runtime.close()));
    await rm(directory, { recursive: true, force: true });
  });

  const base = {
    cwd: directory,
    provider: 'fixture',
    model: 'main-model',
    apiKey: 'fixture-key',
    baseUrl: 'http://127.0.0.1:1/v1',
    contextWindow: 32768,
    maxOutputTokens: 2048,
    timeoutMs: 5000,
  };

  const rNoResNoSearch = await openConversation(
    { ...base, dataDir: join(directory, 'd1'), research: { enabled: false, maxModelCalls: 16, maxToolCalls: 24, maxSearchCalls: 6 } },
    'nores-nosearch',
    { enableSearch: false },
  );
  runtimes.push(rNoResNoSearch);
  const estNoResNoSearch = rNoResNoSearch.estimate('你好', undefined, { channel: true });
  assert.ok(estNoResNoSearch.fits && estNoResNoSearch.ratio <= 0.70, `expected <=0.70, got ${estNoResNoSearch.ratio}`);

  const rNoRes = await openConversation(
    { ...base, dataDir: join(directory, 'd2'), research: { enabled: false, maxModelCalls: 16, maxToolCalls: 24, maxSearchCalls: 6 } },
    'nores',
    { enableSearch: true },
  );
  runtimes.push(rNoRes);
  const estNoRes = rNoRes.estimate('你好', undefined, { channel: true });
  assert.ok(estNoRes.fits && estNoRes.ratio < 0.78, `expected slimmed ratio <0.78 (down from 0.83673), got ${estNoRes.ratio}`);

  const rWithRes = await openConversation(
    { ...base, dataDir: join(directory, 'd3'), research: { enabled: true, maxModelCalls: 16, maxToolCalls: 24, maxSearchCalls: 6 } },
    'withres',
    { enableSearch: true },
  );
  runtimes.push(rWithRes);
  const estWithRes = rWithRes.estimate('你好', undefined, { channel: true });
  assert.ok(estWithRes.fits && estWithRes.ratio < 0.90, `expected research:true to fit (down from 1.0238), got ${estWithRes.ratio}`);

  assert.deepEqual(Object.keys(TURN_PLAN_SCHEMA.properties).sort(), ['intent', 'mode', 'progressText', 'updates']);
  assert.deepEqual(TURN_PLAN_SCHEMA.required, ['intent', 'mode', 'updates']);
  assert.deepEqual(Object.keys(SAVE_MEMORY_SCHEMA.properties), ['updates']);
  assert.deepEqual(SAVE_MEMORY_SCHEMA.required, ['updates']);
  assert.deepEqual(REMINDER_TOOL_SPECS.map(s => s.name), ['create_reminder', 'list_reminders', 'get_reminder', 'update_reminder', 'cancel_reminder']);
  assert.deepEqual(RESEARCH_TOOL_SPECS.map(s => s.name), [
    'create_research', 'list_research', 'read_research', 'send_research_report', 'continue_research', 'archive_research', 'cancel_research',
  ]);
  assert.deepEqual(COORDINATOR_TOOL_SPECS.map(s => s.name), [
    'delegate_task', 'continue_coding_task', 'coding_status', 'send_coding_result', 'list_tasks', 'cancel_task',
  ]);
  assert.equal(CODEX_READ_TOOL.name, 'analyze_project');
});

test('readConfig validates PA_PREPARE_MODEL and omits when unset or matching PA_MODEL', () => {
  const baseEnv = { PA_PROVIDER: 'deepseek', PA_MODEL: 'deepseek-chat', PA_API_KEY: 'sk-test' };

  const unset = readConfig(baseEnv);
  assert.equal('prepareModel' in unset, false);

  const blank = readConfig({ ...baseEnv, PA_PREPARE_MODEL: '   ' });
  assert.equal('prepareModel' in blank, false);

  const same = readConfig({ ...baseEnv, PA_PREPARE_MODEL: ' deepseek-chat ' });
  assert.equal('prepareModel' in same, false);

  const valid = readConfig({ ...baseEnv, PA_PREPARE_MODEL: ' bailian/qwen-flash:v1.0_test-2 ' });
  assert.equal(valid.prepareModel, 'bailian/qwen-flash:v1.0_test-2');

  for (const invalid of ['fast prep', 'bad;model', 'bad$model', 'a'.repeat(121)]) {
    assert.throws(() => readConfig({ ...baseEnv, PA_PREPARE_MODEL: invalid }), /PA_PREPARE_MODEL/);
  }
});

test('PA_PREPARE_MODEL 向后兼容配置但单阶段 ReAct 统一走主模型并保持 KV 前缀与 token 校准', async t => {
  const f = await fixture(t, (_body, number) => (
    number === 1
      ? { delta: { role: 'assistant', content: '好的，直接回答你的问题。' }, usage: sdkUsage(2600) }
      : { delta: { role: 'assistant', content: '继续回答。' }, usage: sdkUsage(2600) }
  ), { prepareModel: 'fast-prep' });

  const sharedContext = '固定完整历史。'.repeat(6000);
  const runtime = await f.open('prep-fast', { enableSearch: true, contextCalibrationScope: 'isolated-scope' }, { contextWindow: 290000 });
  const answer = await runtime.prompt('你好', {
    runId: 'fast-1',
    conversationContext: sharedContext,
    companionTools: {
      prepareTurn: plan => ({ prepared: true, mode: plan.mode, saved: [] }),
      readHistory: () => [],
    },
  });

  assert.equal(answer, '好的，直接回答你的问题。');
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].model, 'main-model');
  assert.equal(f.requests[0].tool_choice, 'auto');

  const calls = [...f.log.calls()].reverse();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'main-model');
  assert.ok(calls[0].contextCalibration);
  assert.equal(runtime.estimate('next', undefined, { channel: true }).method, 'usage-calibrated');

  const reopenedCalibrated = await f.open('prep-fast-reopened', { enableSearch: true, contextCalibrationScope: 'isolated-scope' }, { contextWindow: 290000 });
  assert.equal(reopenedCalibrated.estimate('next', undefined, { channel: true, conversationContext: sharedContext }).method, 'usage-calibrated');
  assert.equal(reopenedCalibrated.estimate('next', undefined, { channel: true, conversationContext: sharedContext }).calibration.sampleInputTokens, 2600);
});

test('单阶段工具循环（save_memory）保持主模型与 system/tools KV 前缀完全一致', async t => {
  const f = await fixture(t, (_body, number) => (
    number === 1
      ? { delta: saveMemoryDelta('save-1', [{ target: 'sender', content: '喜欢极简回复', sourceType: 'self' }]), usage: sdkUsage(2500) }
      : { delta: { role: 'assistant', content: '已记住你喜欢极简回复。' }, usage: sdkUsage(2550) }
  ));
  const runtime = await f.open('save-memory-prefix', { enableSearch: true });
  const answer = await runtime.prompt('记住我喜欢极简回复', {
    runId: 'save-prefix',
    companionTools: {
      prepareTurn: plan => ({ prepared: true, mode: plan.mode, saved: [{ target: 'sender', status: 'saved_pending' }] }),
      readHistory: () => [],
    },
  });
  assert.equal(answer, '已记住你喜欢极简回复。');
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].model, 'main-model');
  assert.equal(f.requests[1].model, 'main-model');
  assert.equal(f.requests[0].tool_choice, 'auto');
  assert.equal(f.requests[1].tool_choice, 'auto');
  assert.deepEqual(systems(f.requests[0]), systems(f.requests[1]));
  assert.deepEqual(f.requests[0].tools, f.requests[1].tools);
});
