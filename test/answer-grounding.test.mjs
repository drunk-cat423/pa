import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openConversation } from '../dist/runtime.js';
import { DiagnosticLog } from '../dist/diagnostics.js';
import { personLabel } from '../dist/context-people.js';

const nativeFetch = globalThis.fetch;

async function fixture(t, respond, overrides = {}, native) {
  const directory = await mkdtemp(join(tmpdir(), 'pa-grounding-'));
  const requests = [], errors = [], runtimes = [], nativeRequests = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      requests.push(body);
      const delta = await respond(body, requests.length);
      if (delta.httpStatus) {
        res.writeHead(delta.httpStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'fixture unavailable' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [value, finish] of [[delta, null], [{}, delta.tool_calls ? 'tool_calls' : 'stop']]) {
        res.write(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error);
      res.writeHead(500);
      res.end('fixture failure');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const originalFetch = nativeFetch;
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith(baseUrl)) return originalFetch(url, options);
    assert.equal(String(url), 'https://api.deepseek.com/anthropic/v1/messages');
    assert.ok(native, 'Unexpected external request');
    nativeRequests.push(JSON.parse(options.body));
    return native(nativeRequests.at(-1), nativeRequests.length);
  };
  t.after(async () => {
    await Promise.allSettled(runtimes.map(r => r.close()));
    globalThis.fetch = originalFetch;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const config = {
    cwd: directory, dataDir: join(directory, 'data'), provider: 'fixture', model: 'fixture', apiKey: 'fixture-key',
    baseUrl, contextWindow: 131072, maxOutputTokens: 1024, timeoutMs: 5000, loop: { maxModelCalls: 6, maxToolCalls: 8 },
    ...overrides,
  };
  return {
    requests, nativeRequests, directory,
    async open(name) {
      const r = await openConversation(config, name, { enableSearch: true });
      runtimes.push(r);
      return r;
    },
  };
}

test('普通问答 1 次模型调用完成，群聊跨人引用不触发额外审稿且不抹杀正文', async t => {
  const f = await fixture(t, (body, n) => {
    assert.equal(body.tool_choice, 'auto');
    if (n === 1) return { role: 'assistant', content: '你好！有什么可以帮你的？' };
    assert.equal(n, 2);
    const contextText = JSON.stringify(body.messages);
    assert.ok(contextText.includes(personLabel('person-chocolate')));
    assert.ok(contextText.includes('8个小时才写了几行代码'));
    return { role: 'assistant', content: '巧克力刚才提到的插件确实耗时较长，具体型号可以结合他使用的配置来确认。' };
  });
  const runtime = await f.open('single-stage-and-group');

  const plainAnswer = await runtime.prompt('你好', {
    runId: 'plain-1',
    companionTools: { prepareTurn: p => ({ prepared: true, mode: p.mode, saved: [] }), readHistory: () => [] },
  });
  assert.equal(plainAnswer, '你好！有什么可以帮你的？');
  assert.equal(f.requests.length, 1);

  const historyLine = JSON.stringify({
    id: 'source',
    role: 'user',
    speakerLabel: personLabel('person-chocolate'),
    senderId: 'chocolate',
    personId: 'person-chocolate',
    senderName: '巧克力',
    text: '我之前用的免费插件8个小时才写了几行代码',
  });
  const groupAnswer = await runtime.prompt('他说的插件是什么情况？', {
    runId: 'group-1',
    conversationContext: `稳定会话前缀\n${historyLine}\n`,
    companionTools: { prepareTurn: p => ({ prepared: true, mode: p.mode, saved: [] }), readHistory: () => [] },
  });
  assert.equal(groupAnswer, '巧克力刚才提到的插件确实耗时较长，具体型号可以结合他使用的配置来确认。');
  assert.equal(f.requests.length, 2, 'group cross-person turn completes in 1 model call with no attribution_review');
  assert.doesNotMatch(groupAnswer, /这段经历的归属未能可靠核实/);

  const log = new DiagnosticLog(join(f.directory, 'data'));
  assert.equal(log.events().some(e => e.event === 'answer.attribution_checked'), false);
});

test('按需搜索成功不拼固定免责前缀，失败交回模型支持改词重搜，onProgress 报错不中止整轮', async t => {
  const search = { enabled: true, budgetId: 'current', model: 'deepseek-flash', maxRequests: 3, maxUses: 3, maxTokens: 1024, timeoutMs: 1000, maxResults: 5 };
  const f = await fixture(t, (body, n) => {
    assert.equal(body.tool_choice, 'auto');
    if (n === 1) {
      return {
        role: 'assistant',
        tool_calls: [{ index: 0, id: 's-1', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: '无效词_404' }) } }],
      };
    }
    if (n === 2) {
      const lastTool = body.messages.findLast(m => m.role === 'tool');
      assert.ok(lastTool, 'failed search error must be returned to model');
      return {
        role: 'assistant',
        tool_calls: [{ index: 0, id: 's-2', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'opencode Go 官方型号' }) } }],
      };
    }
    assert.equal(n, 3);
    const toolContent = body.messages.findLast(m => m.role === 'tool').content;
    assert.match(toolContent, /https:\/\/example\.org\/official/);
    assert.match(toolContent, /当前官方信息摘要/);
    return { role: 'assistant', content: '根据检索结果，官方目前提供了新版模型支持。' };
  }, { search }, (_body, count) => {
    if (count === 1) return new Response('upstream error', { status: 500 });
    return new Response(JSON.stringify({
      content: [
        { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://example.org/official', title: '官方说明', page_age: '2026-10-10' }] },
        { type: 'text', text: '当前官方信息摘要。' },
      ],
      usage: { input_tokens: 10, output_tokens: 10 },
    }));
  });

  const runtime = await f.open('search-retry-and-progress');
  const progressCalls = [];
  const answer = await runtime.prompt('现在 opencode 里的是什么型号？', {
    runId: 'search-retry-1',
    companionTools: {
      prepareTurn: p => ({ prepared: true, mode: p.mode, saved: [] }),
      readHistory: () => [],
      onProgress: async text => {
        progressCalls.push(text);
        throw new Error('QQ progress send failed');
      },
    },
  });

  assert.equal(answer, '根据检索结果，官方目前提供了新版模型支持。');
  assert.doesNotMatch(answer, /已搜索相关资料，但来源日期与现况尚未独立核验/);
  assert.doesNotMatch(answer, /本次未能核验当前外部信息/);
  assert.equal(f.requests.length, 3);
  assert.equal(f.nativeRequests.length, 2);
  assert.deepEqual(progressCalls, ['我查一下相关资料。']);

  const log = new DiagnosticLog(join(f.directory, 'data'));
  assert.ok(log.events({ traceId: 'search-retry-1' }).some(e => e.event === 'progress.failed'));
});
