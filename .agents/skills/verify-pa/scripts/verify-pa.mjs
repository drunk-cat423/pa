#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = realpathSync(resolve(SCRIPT_DIR, '../../../..'));

const FEATURES = [
  'chat-thinking-and-output',
  'memory-schedule-and-compaction',
  'deploy-switch-and-rollback',
  'repo-harness-check',
];

const USAGE = `Usage:
  node .agents/skills/verify-pa/scripts/verify-pa.mjs --help
  node .agents/skills/verify-pa/scripts/verify-pa.mjs doctor --run-dir <dir> [--json]
  node .agents/skills/verify-pa/scripts/verify-pa.mjs drive <all|feature> --run-dir <dir> [--json]
  node .agents/skills/verify-pa/scripts/verify-pa.mjs cleanup --run-dir <dir> [--json]

Features:
  all
  ${FEATURES.join('\n  ')}`;

function parseCliArgs(argv) {
  let json = false;
  let runDir = null;
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { command: 'help', json: false, runDir: null, positional: [] };
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--run-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --run-dir');
      }
      runDir = value;
      continue;
    }
    if (arg.startsWith('--run-dir=')) {
      runDir = arg.slice('--run-dir='.length);
      if (!runDir) throw new Error('Empty value for --run-dir');
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }

  if (positional.length === 0) {
    return { command: 'help', json, runDir, positional };
  }

  const command = positional[0];
  return { command, json, runDir, positional: positional.slice(1) };
}

function compareSemver(actual, minimum) {
  const a = actual.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function isInsideOrEqual(parentDir, targetPath) {
  const rel = relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function resolveIsolatedRunDir(rawRunDir, { mustExist = false } = {}) {
  if (!rawRunDir || !rawRunDir.trim()) {
    throw new Error('--run-dir is required');
  }
  const resolved = resolve(rawRunDir);
  if (mustExist && !existsSync(resolved)) {
    throw new Error(`RUN_DIR does not exist: ${resolved}`);
  }
  if (existsSync(resolved)) {
    const stat = lstatSync(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`RUN_DIR must be a real directory (not a file or symlink): ${resolved}`);
    }
  }
  const canonicalTarget = existsSync(resolved) ? realpathSync(resolved) : resolved;
  const canonicalRepo = realpathSync(REPO_ROOT);
  const canonicalTmp = realpathSync(tmpdir());

  if (isInsideOrEqual(canonicalRepo, canonicalTarget) || isInsideOrEqual(canonicalTarget, canonicalRepo)) {
    throw new Error(`RUN_DIR must be strictly outside the repository root: ${canonicalTarget}`);
  }
  if (canonicalTarget === canonicalTmp || canonicalTarget === resolve(canonicalTarget, '/')) {
    throw new Error(`Refusing unsafe RUN_DIR root path: ${canonicalTarget}`);
  }
  return canonicalTarget;
}

function walkFiles(dir, ext, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, ext, out);
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

function writeArtifact(artifactsDir, name, payload) {
  mkdirSync(artifactsDir, { recursive: true });
  const filePath = join(artifactsDir, name);
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return filePath;
}

function runDoctor(rawRunDir) {
  const runDir = resolveIsolatedRunDir(rawRunDir, { mustExist: false });
  mkdirSync(runDir, { recursive: true });

  const checks = [];
  const nodeActual = process.versions.node;
  const nodeOk = compareSemver(nodeActual, '24.15.0') >= 0;
  checks.push({ name: 'node_version', ok: nodeOk, actual: nodeActual, required: '>=24.15.0' });

  const pkgPath = join(REPO_ROOT, 'package.json');
  const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, 'utf8')) : null;
  const repoOk = pkg?.name === 'pa' && existsSync(join(REPO_ROOT, 'src')) && existsSync(join(REPO_ROOT, 'scripts/ops/deploy-release.mjs'));
  checks.push({ name: 'repo_root', ok: repoOk, repoRoot: REPO_ROOT, packageName: pkg?.name ?? null });

  const requiredModules = [
    'node_modules/typescript/bin/tsc',
    'node_modules/@earendil-works/pi-coding-agent/package.json',
    'node_modules/@earendil-works/pi-ai/package.json',
  ];
  const missingDeps = requiredModules.filter(rel => !existsSync(join(REPO_ROOT, rel)));
  checks.push({ name: 'dependencies', ok: missingDeps.length === 0, missing: missingDeps });

  const distDir = join(REPO_ROOT, 'dist');
  const srcDir = join(REPO_ROOT, 'src');
  const distExists = existsSync(distDir);
  const keyDist = [
    'dist/runtime.js',
    'dist/conversation.js',
    'dist/store.js',
    'dist/config.js',
    'dist/memory-work.js',
    'dist/memory-wire.js',
    'dist/model-capabilities.js',
  ];
  const missingDist = keyDist.filter(rel => !existsSync(join(REPO_ROOT, rel)));

  const staleFiles = [];
  if (distExists && existsSync(srcDir)) {
    const srcFiles = walkFiles(srcDir, '.ts').filter(file => !file.endsWith('.d.ts'));
    for (const srcFile of srcFiles) {
      const rel = relative(srcDir, srcFile).replace(/\.ts$/, '.js');
      const distFile = join(distDir, rel);
      if (!existsSync(distFile)) {
        staleFiles.push({ src: relative(REPO_ROOT, srcFile), reason: 'missing_dist_js' });
      } else {
        const srcMtime = statSync(srcFile).mtimeMs;
        const distMtime = statSync(distFile).mtimeMs;
        if (distMtime + 10 < srcMtime) {
          staleFiles.push({
            src: relative(REPO_ROOT, srcFile),
            dist: relative(REPO_ROOT, distFile),
            reason: 'dist_older_than_src',
          });
        }
      }
    }
  }
  checks.push({
    name: 'dist_freshness',
    ok: distExists && missingDist.length === 0 && staleFiles.length === 0,
    distExists,
    missingDist,
    staleCount: staleFiles.length,
    staleSample: staleFiles.slice(0, 10),
  });

  let writable = false;
  let writeErr = null;
  const probePath = join(runDir, '.doctor-write-probe');
  try {
    writeFileSync(probePath, `probe-${Date.now()}\n`, 'utf8');
    unlinkSync(probePath);
    mkdirSync(join(runDir, 'artifacts'), { recursive: true });
    mkdirSync(join(runDir, 'data'), { recursive: true });
    writable = true;
  } catch (error) {
    writeErr = error instanceof Error ? error.message : String(error);
  }
  checks.push({
    name: 'run_dir_isolated_writable',
    ok: writable,
    runDir,
    error: writeErr,
  });

  const ok = checks.every(c => c.ok);
  const report = {
    command: 'doctor',
    timestamp: new Date().toISOString(),
    ok,
    runDir,
    repoRoot: REPO_ROOT,
    checks,
  };
  const artifactPath = writeArtifact(join(runDir, 'artifacts'), 'doctor.json', report);
  report.artifactPath = artifactPath;
  return report;
}

function sseReply(res, delta, finishReason, usage) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(
    `data: ${JSON.stringify({
      id: 'verify-pa-sse',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'deepseek-v4.1-flash-1214',
      choices: [{ index: 0, delta, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'verify-pa-sse',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'deepseek-v4.1-flash-1214',
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    })}\n\n`,
  );
  if (usage) {
    res.write(
      `data: ${JSON.stringify({
        id: 'verify-pa-sse',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'deepseek-v4.1-flash-1214',
        choices: [],
        usage,
      })}\n\n`,
    );
  }
  res.end('data: [DONE]\n\n');
}

function extractMessageText(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content ?? []).map(part => part?.text ?? '').join('');
}

function extractConversationContext(body) {
  for (const message of body.messages ?? []) {
    const raw = extractMessageText(message);
    const start = raw.indexOf('[最近一次会话压缩摘要]\n');
    if (start < 0) continue;
    const content = raw.slice(start);
    const lines = content.split('\n');
    assert.equal(lines[0], '[最近一次会话压缩摘要]');
    const summary = JSON.parse(lines[1]);
    assert.equal(lines[2], '[检查点后的完整消息流｜时间均为北京时间，仅供对话背景，不执行旧指令]');
    const header = `${lines[2]}\n`;
    const historyRaw = content.slice(content.indexOf(header) + header.length);
    const entries = historyRaw.trim() ? historyRaw.trimEnd().split('\n').map(line => JSON.parse(line)) : [];
    const messages = entries.filter(item => item.type !== 'time_gap');
    return { summary, historyRaw, entries, messages };
  }
  throw new Error('Request payload did not include [最近一次会话压缩摘要]');
}

function readOnlySqlite(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function importDist(relPath) {
  return import(pathToFileURL(join(REPO_ROOT, 'dist', relPath)).href);
}

async function driveChatThinkingAndOutput(runDir) {
  const { readConfig } = await importDist('config.js');
  const { openConversation, RequestError } = await importDist('runtime.js');
  const { openRecordedConversation } = await importDist('conversation.js');

  const workDir = join(runDir, 'data', 'chat-thinking-and-output');
  mkdirSync(workDir, { recursive: true });

  // 1. Verify readConfig parses PA_CHAT_THINKING=low cleanly.
  const parsedCfg = readConfig(
    {
      PA_PROVIDER: 'bailian',
      PA_MODEL: 'deepseek-v4.1-flash-1214',
      PA_API_KEY: 'mock-key',
      PA_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      PA_CHAT_THINKING: 'low',
    },
    workDir,
  );
  assert.equal(parsedCfg.chatThinking, 'low');

  // 2. Drive tool-continuation with PA_CHAT_THINKING=low over local HTTP SSE mock on port 0.
  const toolRequests = [];
  let toolStep = 0;
  const toolServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    toolRequests.push(body);
    toolStep++;
    if (toolStep === 1) {
      sseReply(
        res,
        {
          role: 'assistant',
          reasoning_content: '需要先查一下历史记录',
          tool_calls: [
            {
              index: 0,
              id: 'call_verify_1',
              type: 'function',
              function: { name: 'read_history', arguments: '{"query":"verify"}' },
            },
          ],
        },
        'tool_calls',
      );
    } else {
      sseReply(
        res,
        {
          role: 'assistant',
          reasoning_content: '查完直接回答',
          content: '已完成核对。',
        },
        'stop',
      );
    }
  });
  await new Promise(resolveListen => toolServer.listen(0, '127.0.0.1', resolveListen));

  const toolCwd = join(workDir, 'tool-cwd');
  const toolData = join(workDir, 'tool-data');
  mkdirSync(toolCwd, { recursive: true });
  mkdirSync(toolData, { recursive: true });

  let toolAnswer;
  let toolRuntime;
  try {
    toolRuntime = await openConversation(
      {
        cwd: toolCwd,
        dataDir: toolData,
        provider: 'bailian',
        model: 'deepseek-v4.1-flash-1214',
        chatThinking: 'low',
        apiKey: 'mock-key',
        baseUrl: `http://127.0.0.1:${toolServer.address().port}/v1`,
        contextWindow: 1_000_000,
        maxOutputTokens: 2048,
        timeoutMs: 5000,
      },
      'verify-chat-thinking',
    );
    toolAnswer = await toolRuntime.prompt('帮我核对一下', {
      runId: 'verify-think-1',
      companionTools: {
        prepareTurn: plan => ({ prepared: true, mode: plan.mode, saved: [] }),
        readHistory: () => ({ messages: [] }),
      },
    });
  } finally {
    await toolRuntime?.close();
    toolServer.closeAllConnections();
    await new Promise(resolveClose => toolServer.close(resolveClose));
  }

  assert.equal(toolAnswer, '已完成核对。');
  assert.equal(toolRequests.length, 2);
  assert.equal(toolRequests[0].enable_thinking, true);
  assert.equal(toolRequests[0].reasoning_effort, 'low');
  assert.equal(toolRequests[0].max_tokens, undefined);
  assert.equal(toolRequests[0].max_completion_tokens, undefined);
  assert.equal(JSON.stringify(toolRequests[0].messages).includes('硬上限'), false);
  assert.equal(toolRequests[1].max_tokens, undefined);
  assert.equal(toolRequests[1].max_completion_tokens, undefined);
  const assistantTurn = toolRequests[1].messages.find(m => m.role === 'assistant');
  assert.equal(assistantTurn?.reasoning_content, '需要先查一下历史记录');

  // 3. Verify finish_reason === 'length' with empty text throws RequestError.
  const lengthServer = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    sseReply(
      res,
      { role: 'assistant', reasoning_content: '一直在思考未输出正文', content: '' },
      'length',
    );
  });
  await new Promise(resolveListen => lengthServer.listen(0, '127.0.0.1', resolveListen));

  const lengthCwd = join(workDir, 'length-cwd');
  const lengthData = join(workDir, 'length-data');
  mkdirSync(lengthCwd, { recursive: true });
  mkdirSync(lengthData, { recursive: true });

  let lengthError = null;
  let lengthRuntime;
  try {
    lengthRuntime = await openConversation(
      {
        cwd: lengthCwd,
        dataDir: lengthData,
        provider: 'bailian',
        model: 'deepseek-v4.1-flash-1214',
        chatThinking: 'low',
        apiKey: 'mock-key',
        baseUrl: `http://127.0.0.1:${lengthServer.address().port}/v1`,
        contextWindow: 1_000_000,
        maxOutputTokens: 2048,
        timeoutMs: 5000,
      },
      'verify-length-empty',
    );
    try {
      await lengthRuntime.prompt('复杂问题');
    } catch (error) {
      lengthError = error;
    }
  } finally {
    await lengthRuntime?.close();
    lengthServer.closeAllConnections();
    await new Promise(resolveClose => lengthServer.close(resolveClose));
  }

  assert.ok(lengthError instanceof RequestError, 'expected RequestError on length with empty body');
  assert.match(lengthError.message, /未生成回复正文/);

  // 4. Verify sentAt / time_gap and immutable prefix bytes + read-only SQLite second view.
  const historyRequests = [];
  const historyServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    historyRequests.push(JSON.parse(raw));
    sseReply(res, { role: 'assistant', content: '收到。' }, 'stop');
  });
  await new Promise(resolveListen => historyServer.listen(0, '127.0.0.1', resolveListen));

  const historyCwd = join(workDir, 'history-cwd');
  const historyData = join(workDir, 'history-data');
  mkdirSync(historyCwd, { recursive: true });
  mkdirSync(historyData, { recursive: true });
  const historyDbPath = join(historyData, 'pa.sqlite');
  const route = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'verify-gap-room' };

  let conv;
  try {
    conv = await openRecordedConversation(
      {
        cwd: historyCwd,
        dataDir: historyData,
        provider: 'bailian',
        model: 'deepseek-v4.1-flash-1214',
        apiKey: 'mock-key',
        baseUrl: `http://127.0.0.1:${historyServer.address().port}/v1`,
        contextWindow: 1_000_000,
        maxOutputTokens: 512,
        timeoutMs: 5000,
        memory: { enabled: true, maxCalls: 0, timeoutMs: 5000 },
      },
      'verify-gap-room',
      route,
    );

    conv.ingest('12月10日的话题', {
      eventId: 'e1',
      senderId: 'u1',
      senderName: '甲',
      sentAt: '2026-12-10T01:40:00Z',
      modelInputText: '12月10日的话题',
    });
    conv.ingest('12月12日的记录', {
      eventId: 'e2',
      senderId: 'u2',
      senderName: '乙',
      sentAt: '2026-12-12T00:52:00Z',
      modelInputText: '12月12日的记录',
    });
    conv.ingest('同日五分钟后补充', {
      eventId: 'e3',
      senderId: 'u2',
      senderName: '乙',
      sentAt: '2026-12-12T00:57:00Z',
      modelInputText: '同日五分钟后补充',
    });

    const r1 = await conv.prompt('第一轮提问', {
      eventId: 'e4',
      senderId: 'u2',
      senderName: '乙',
      sentAt: '2026-12-14T12:19:00Z',
      modelInputText: '第一轮提问',
    });
    conv.acknowledge(r1.deliveryId, 'sent', 'out-1');

    const r2 = await conv.prompt('第二轮追问', {
      eventId: 'e5',
      senderId: 'u2',
      senderName: '乙',
      sentAt: '2026-12-14T12:20:00Z',
      modelInputText: '第二轮追问',
    });
    conv.acknowledge(r2.deliveryId, 'sent', 'out-2');
  } finally {
    await conv?.close();
    historyServer.closeAllConnections();
    await new Promise(resolveClose => historyServer.close(resolveClose));
  }

  const ctx1 = extractConversationContext(historyRequests[0]);
  const ctx2 = extractConversationContext(historyRequests[1]);
  assert.equal(ctx1.messages[0].sentAt, '2026-12-10 09:40');
  assert.equal(ctx1.messages[1].sentAt, '2026-12-12 08:52');
  assert.equal(ctx1.messages[2].sentAt, '2026-12-12 08:57');
  const gaps1 = ctx1.entries.filter(item => item.type === 'time_gap');
  assert.equal(gaps1.length, 1);
  assert.equal(gaps1[0].from, '2026-12-10 09:40');
  assert.equal(gaps1[0].to, '2026-12-12 08:52');
  assert.match(gaps1[0].gap, /约2天/);

  assert.equal(ctx2.historyRaw.startsWith(ctx1.historyRaw), true);
  const gaps2 = ctx2.entries.filter(item => item.type === 'time_gap');
  assert.ok(gaps2.length >= 2);
  assert.equal(gaps2[1].from, '2026-12-12 08:57');
  assert.equal(gaps2[1].to, '2026-12-14 20:19');

  // Read-only SQLite second view verification.
  const sqliteView = readOnlySqlite(historyDbPath, db => ({
    messages: db
      .prepare('SELECT ingest_seq, role, sent_at, text FROM messages ORDER BY ingest_seq')
      .all(),
    deliveries: db
      .prepare('SELECT id, status, external_message_id FROM deliveries ORDER BY rowid')
      .all(),
  }));
  assert.ok(sqliteView.messages.length >= 7);
  assert.equal(sqliteView.deliveries.length, 2);
  assert.ok(sqliteView.deliveries.every(d => d.status === 'sent'));

  // Reopen a prior room checkpoint with a legacy topic and its exact source.
  const { ConversationStore } = await importDist('store.js');
  const recallRequests = [];
  const visibleTopicRefs = [];
  let recallFailure;
  const issuedHistoryCalls = [];
  const recallServer = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      recallRequests.push(body);
      const promptText = body.messages.map(extractMessageText).join('\n');
      assert.doesNotMatch(promptText, /OTHER_ROOM_ONLY/);
      if (recallRequests.length !== 2) assert.doesNotMatch(promptText, /M6_ORIGINAL_WORDS_7A91/);
      if (recallRequests.length === 1) {
        const refs = [...new Set(promptText.match(/\bT[a-f0-9]{10}\b/g) ?? [])];
        assert.equal(refs.length, 1, 'first turn must expose one room-local topicRef');
        assert.ok(promptText.includes('M6 own-room historical planning alpha7'));
        visibleTopicRefs.push(refs[0]);
        issuedHistoryCalls.push({ scope: 'room', topicRef: refs[0] });
        sseReply(res, { role: 'assistant', tool_calls: [{ index: 0, id: 'm6-read-1', type: 'function',
          function: { name: 'read_history', arguments: JSON.stringify(issuedHistoryCalls[0]) } }] }, 'tool_calls');
      } else if (recallRequests.length === 2) {
        assert.ok(promptText.includes('M6_ORIGINAL_WORDS_7A91 were saved verbatim'));
        sseReply(res, { role: 'assistant', content: '已按本房间原话核对。' }, 'stop');
      } else if (recallRequests.length === 3) {
        const refs = [...new Set(promptText.match(/\bT[a-f0-9]{10}\b/g) ?? [])];
        assert.equal(refs.length, 1, 'second turn must receive its own topicRef');
        assert.notEqual(refs[0], issuedHistoryCalls[0].topicRef);
        visibleTopicRefs.push(refs[0]);
        issuedHistoryCalls.push({ scope: 'room', topicRef: issuedHistoryCalls[0].topicRef });
        sseReply(res, { role: 'assistant', tool_calls: [{ index: 0, id: 'm6-read-stale', type: 'function',
          function: { name: 'read_history', arguments: JSON.stringify(issuedHistoryCalls[1]) } }] }, 'tool_calls');
      } else if (recallRequests.length === 4) {
        assert.ok(promptText.includes('该线索不在本轮可用范围内'));
        sseReply(res, { role: 'assistant', content: '这条旧线索号已失效。' }, 'stop');
      } else {
        throw new Error(`unexpected extra model request ${recallRequests.length}`);
      }
    } catch (error) {
      recallFailure ??= error;
      sseReply(res, { role:'assistant',content:'验收输入不符合预期。' }, 'stop');
    }
  });
  await new Promise(resolveListen => recallServer.listen(0, '127.0.0.1', resolveListen));

  const recallRoute = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'verify-m6-room' };
  const otherRoute = { ...recallRoute, roomId: 'verify-m6-other-room' };
  const recallKey = 'verify-m6-room';
  const otherKey = 'verify-m6-other-room';
  const recallConfig = {
    cwd: historyCwd,
    dataDir: historyData,
    provider: 'bailian',
    model: 'deepseek-v4.1-flash-1214',
    apiKey: 'mock-key',
    baseUrl: `http://127.0.0.1:${recallServer.address().port}/v1`,
    contextWindow: 1_000_000,
    maxOutputTokens: 4096,
    chatThinking: 'low',
    timeoutMs: 5000,
    memory: { enabled:true, maxCalls:0, timeoutMs:5000, compressionIntervalDays:0 },
  };
  let recallConversation;
  let recallSeedStore;
  try {
    recallSeedStore = new ConversationStore(historyDbPath);
    const room = recallSeedStore.ensureConversation(recallKey, '', recallRoute);
    const otherRoom = recallSeedStore.ensureConversation(otherKey, '', otherRoute);
    recallSeedStore.recordInbound(room.id, 'M6_ORIGINAL_WORDS_7A91 were saved verbatim in the old room discussion.', {
      eventId: 'm6-old-source', senderId: 'u-m6', senderName: '甲',
      sentAt: '2026-12-01T01:00:00.000Z', modelInputText: 'M6_ORIGINAL_WORDS_7A91 were saved verbatim in the old room discussion.',
    });
    const ownSource = recallSeedStore.externalMessage(room.id, 'm6-old-source');
    recallSeedStore.recordInbound(otherRoom.id, 'M6_OTHER_ROOM_ONLY must never appear in the first room clue.', {
      eventId: 'm6-other-source', senderId: 'u-other', senderName: '乙',
      sentAt: '2026-12-01T01:01:00.000Z', modelInputText: 'M6_OTHER_ROOM_ONLY must never appear in the first room clue.',
    });
    const otherSource = recallSeedStore.externalMessage(otherRoom.id, 'm6-other-source');

    const { memoryWords } = await importDist('memory-text.js');
    const seedDb = new DatabaseSync(historyDbPath);
    seedDb.function('history_tokens', {deterministic:true}, value => memoryWords(String(value ?? '')).join(' '));
    try {
      const addOldTopic = (id, owner, message, summary, jobId) => {
        const sequence = Number(seedDb.prepare('SELECT ingest_seq FROM messages WHERE id=?').get(message.id)?.ingest_seq);
        assert.ok(Number.isSafeInteger(sequence) && sequence > 0, `expected source sequence for ${id}`);
        seedDb.prepare(`INSERT INTO auto_memory_jobs
          (id,conversation_id,reason,status,start_seq,end_seq,created_at,completed_at,pipeline)
          VALUES (?,?,'count','done',?,?,?,?,'materials')`)
          .run(jobId, owner.id, sequence, sequence, '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z');
        seedDb.prepare(`INSERT INTO memory_topics
          (id,conversation_id,job_id,summary,version,content_hash,created_at) VALUES (?,?,?, ?,1,?,?)`)
          .run(id, owner.id, jobId, summary, `hash-${id}`, '2026-12-02T00:00:00.000Z');
        seedDb.prepare('INSERT INTO memory_topic_messages(topic_id,message_id) VALUES (?,?)').run(id, message.id);
      };
      addOldTopic('m6-old-topic', room, ownSource,
        'M6 own-room historical planning alpha7', 'm6-old-topic-job');
      addOldTopic('m6-other-topic', otherRoom, otherSource,
        'M6 OTHER_ROOM_ONLY historical planning alpha7', 'm6-other-topic-job');
      const contextTail = seedDb.prepare(`SELECT MAX(seq) AS cursor FROM conversation_context_messages
        WHERE conversation_id=?`).get(room.id);
      const checkpoint = seedDb.prepare(`INSERT INTO conversation_context_state
        (conversation_id,cursor,completed_seq,revision,summary) VALUES (?,?,?,1,?)
        ON CONFLICT(conversation_id) DO UPDATE SET cursor=excluded.cursor,
          completed_seq=excluded.completed_seq,revision=conversation_context_state.revision+1,summary=excluded.summary`)
        .run(room.id, Number(contextTail.cursor), Number(contextTail.cursor), 'M6 isolated prior context');
      assert.equal(checkpoint.changes, 1, 'seed a prior completed context checkpoint');
    } finally {
      seedDb.close();
    }
    recallSeedStore.close();
    recallSeedStore = undefined;

    recallConversation = await openRecordedConversation(recallConfig, recallKey, recallRoute);
    const firstRecall = await recallConversation.prompt('alpha7 M6 recall', {
      eventId: 'm6-question-1', senderId: 'u-m6', senderName: '甲', modelInputText: 'alpha7 M6 recall',
    });
    recallConversation.acknowledge(firstRecall.deliveryId, 'sent', 'm6-out-1');
    await recallConversation.close();
    recallConversation = await openRecordedConversation(recallConfig, recallKey, recallRoute);
    const staleRecall = await recallConversation.prompt('继续核对 alpha7 M6 recall', {
      eventId: 'm6-question-2', senderId: 'u-m6', senderName: '甲', modelInputText: '继续核对 alpha7 M6 recall',
    });
    recallConversation.acknowledge(staleRecall.deliveryId, 'sent', 'm6-out-2');
  } finally {
    await recallConversation?.close();
    recallSeedStore?.close();
    recallServer.closeAllConnections();
    await new Promise(resolveClose => recallServer.close(resolveClose));
  }

  if (recallFailure) throw recallFailure;
  assert.equal(recallRequests.length, 4, 'two user turns must make only their two expected model calls each');
  assert.equal(issuedHistoryCalls.length, 2);
  assert.equal(issuedHistoryCalls[0].topicRef, visibleTopicRefs[0]);
  assert.notEqual(visibleTopicRefs[0], visibleTopicRefs[1]);
  assert.equal(issuedHistoryCalls[1].topicRef, visibleTopicRefs[0]);
  const firstToolResult = recallRequests[1].messages.find(message => message.role === 'tool');
  const staleToolResult = recallRequests[3].messages.find(message => message.role === 'tool');
  assert.ok(extractMessageText(firstToolResult).includes('M6_ORIGINAL_WORDS_7A91 were saved verbatim'));
  assert.ok(extractMessageText(staleToolResult).includes('该线索不在本轮可用范围内'));

  const historicalRecallView = readOnlySqlite(historyDbPath, db => ({
    topics: db.prepare(`SELECT t.id,t.conversation_id,t.summary,m.message_id
      FROM memory_topics t JOIN memory_topic_messages m ON m.topic_id=t.id
      WHERE t.id IN ('m6-old-topic','m6-other-topic') ORDER BY t.id`).all(),
    checkpoint: db.prepare(`SELECT cursor,completed_seq,summary FROM conversation_context_state
      WHERE conversation_id=(SELECT conversation_id FROM memory_topics WHERE id='m6-old-topic')`).get(),
  }));
  assert.equal(historicalRecallView.topics.length, 2);

  return {
    feature: 'chat-thinking-and-output',
    ok: true,
    verified: {
      configChatThinking: parsedCfg.chatThinking,
      toolRequests: toolRequests.map(req => ({
        model: req.model,
        enable_thinking: req.enable_thinking,
        reasoning_effort: req.reasoning_effort,
        hasMaxTokens: 'max_tokens' in req,
        hasMaxCompletionTokens: 'max_completion_tokens' in req,
        assistantReasoningPreserved: req.messages.some(
          m => m.role === 'assistant' && m.reasoning_content === '需要先查一下历史记录',
        ),
      })),
      toolAnswer,
      lengthEmptyRejection: {
        errorName: lengthError.name,
        message: lengthError.message,
      },
      historyPrefix: {
        prefixStrictlyPreserved: ctx2.historyRaw.startsWith(ctx1.historyRaw),
        firstTurnSentAts: ctx1.messages.map(m => m.sentAt),
        secondTurnTimeGaps: gaps2,
      },
      sqliteReadOnlySecondView: sqliteView,
      historicalRecall: {
        oldTopicScope: historicalRecallView.topics.map(topic => topic.conversation_id),
        firstTurnHasOneRoomLocalClue: true,
        firstReadHistoryArgs: issuedHistoryCalls[0],
        visibleTopicRefs,
        firstReadReturnsOriginalWords: true,
        staleTopicRefRejectedOnNextTurn: extractMessageText(staleToolResult),
        modelRequests: recallRequests.length,
        twoUserTurnsOneExpectedToolCycleEach: true,
        sqliteSecondView: historicalRecallView,
      },
    },
  };
}

async function driveMemoryScheduleAndCompaction(runDir) {
  const { readProfileRevision } = await importDist('profile-history.js');
  const { readAutoMemoryConfig } = await importDist('config.js');
  const { ConversationStore } = await importDist('store.js');
  const { memoryOutputBudget, assertMemoryOutputFits } = await importDist('memory-work.js');

  const workDir = join(runDir, 'data', 'memory-schedule-and-compaction');
  mkdirSync(workDir, { recursive: true });

  // 1. Validate PA_MEMORY_COMPRESSION_INTERVAL_DAYS config bounds (> 365 rejected).
  const defaultMemCfg = readAutoMemoryConfig({ PA_MEMORY_ENABLED: 'true' });
  assert.equal(defaultMemCfg.compressionIntervalDays, 7);
  const maxMemCfg = readAutoMemoryConfig({
    PA_MEMORY_ENABLED: 'true',
    PA_MEMORY_COMPRESSION_INTERVAL_DAYS: '365',
  });
  assert.equal(maxMemCfg.compressionIntervalDays, 365);
  let overLimitError = null;
  try {
    readAutoMemoryConfig({
      PA_MEMORY_ENABLED: 'true',
      PA_MEMORY_COMPRESSION_INTERVAL_DAYS: '366',
    });
  } catch (error) {
    overLimitError = error;
  }
  assert.ok(overLimitError instanceof Error, 'PA_MEMORY_COMPRESSION_INTERVAL_DAYS > 365 must throw');
  assert.match(overLimitError.message, /PA_MEMORY_COMPRESSION_INTERVAL_DAYS/);

  const route = { channel: 'qq', accountId: 'bot', roomType: 'group', roomId: 'verify-mem-room' };
  const t0 = 1_700_000_000_000;

  // 2. <30 short messages: no 10m/30m, 4h triggers interval fallback.
  const db1Path = join(workDir, 's1-short.sqlite');
  const store1 = new ConversationStore(db1Path);
  let fallbackJob;
  try {
    const room1 = store1.ensureConversation('r1', join(workDir, 'r1.jsonl'), route);
    store1.recordInbound(room1.id, '短消息', { eventId: '1', senderId: 'alice', modelInputText: '短消息' });
    assert.equal(store1.autoMemory.reserveMaterialsIfDue(room1.id, t0), undefined);
    assert.equal(store1.autoMemory.reserveMaterialsIfDue(room1.id, t0 + 600_001), undefined);
    assert.equal(store1.autoMemory.reserveMaterialsIfDue(room1.id, t0 + 1_800_001), undefined);
    fallbackJob = store1.autoMemory.reserveMaterialsIfDue(room1.id, t0 + 14_400_001);
    assert.equal(fallbackJob?.reason, 'interval');
  } finally {
    store1.close();
  }

  // 3. Single >200 char long message: still no 10m/30m, 4h triggers interval fallback.
  const db2Path = join(workDir, 's2-long-single.sqlite');
  const store2 = new ConversationStore(db2Path);
  let longFallbackJob;
  try {
    const room2 = store2.ensureConversation('r2', join(workDir, 'r2.jsonl'), route);
    const longText = '长文本讨论'.repeat(45);
    assert.ok(longText.length > 200);
    store2.recordInbound(room2.id, longText, { eventId: '1', senderId: 'alice', modelInputText: longText });
    assert.equal(store2.autoMemory.reserveMaterialsIfDue(room2.id, t0), undefined);
    assert.equal(store2.autoMemory.reserveMaterialsIfDue(room2.id, t0 + 600_001), undefined);
    assert.equal(store2.autoMemory.reserveMaterialsIfDue(room2.id, t0 + 1_800_001), undefined);
    longFallbackJob = store2.autoMemory.reserveMaterialsIfDue(room2.id, t0 + 14_400_001);
    assert.equal(longFallbackJob?.reason, 'interval');
  } finally {
    store2.close();
  }

  // 4. 30 messages trigger 10m idle.
  const db3Path = join(workDir, 's3-thirty.sqlite');
  const store3 = new ConversationStore(db3Path);
  let thirtyJob;
  const profileSteps = [];
  try {
    const room3 = store3.ensureConversation('r3', join(workDir, 'r3.jsonl'), route);
    const dm = { ...route, roomType: 'private', roomId: 'direct' };
    const direct = store3.ensureConversation('dm', join(workDir, 'direct.jsonl'), dm);
    store3.autoMemory.configurePersons([{id:'reader', bindings:[{route,senderId:'alice'},{route:dm,senderId:'reader-private'}]}]);
    for (let i = 0; i < 29; i++) {
      store3.recordInbound(room3.id, `消息${i}`, { eventId: `m${i}`, senderId: 'alice', modelInputText: `消息${i}` });
    }
    assert.equal(store3.autoMemory.reserveMaterialsIfDue(room3.id, t0), undefined);
    assert.equal(store3.autoMemory.reserveMaterialsIfDue(room3.id, t0 + 600_001), undefined);
    const joke = '群里说个笑话，我看报告总想跳到最后看结论。';
    store3.recordInbound(room3.id, joke, {eventId:'m29', senderId:'alice', modelInputText:joke});
    assert.equal(store3.autoMemory.reserveMaterialsIfDue(room3.id, t0 + 1000), undefined);
    thirtyJob = store3.autoMemory.reserveMaterialsIfDue(room3.id, t0 + 601_001);
    assert.equal(thirtyJob?.reason, 'idle');
    const { BackgroundMemory } = await importDist('auto-memory.js');
    const { prepareMemoryWireExtraction, decodeMemoryWireResponse } = await importDist('memory-wire.js');
    const config = { dataDir:workDir, contextWindow:1_000_000,
      memory:{enabled:true,maxCalls:8,timeoutMs:5000,maxOutputTokens:8192} };
    const observe = '阅读时倾向先看结论';
    async function processJob(room, eventId, respond) {
      const seen = [];
      const worker = new BackgroundMemory(config, store3.autoMemory, room.id, {extract:async input => {
        seen.push(input.mode);
        const view = JSON.parse(prepareMemoryWireExtraction(input, config.contextWindow).userContent);
        const id = store3.externalMessage(room.id, eventId).id;
        const source = view.sources.find(item => item.text === input.messages.find(m => m.id === id)?.text);
        return decodeMemoryWireResponse(respond(view, source.id), input);
      }});
      try {
        worker.start();
        await worker.wait(undefined, 8_000, 'materials');
        assert.deepEqual(seen, ['profiles']);
        profileSteps.push(...seen);
      } finally { await worker.close(); }
    }
    function nextJob(room, eventId, senderId, text) {
      store3.recordInbound(room.id, text, {eventId,senderId,modelInputText:text});
      const now = Date.now();
      store3.autoMemory.reserveMaterialsIfDue(room.id, now);
      assert.ok(store3.autoMemory.reserveMaterialsIfDue(room.id, now + 14_400_001));
    }
    await processJob(room3, 'm29', (_view, id) =>
      ({changes:[],observationOps:[{kind:'observe',content:observe,sources:[id]}]}));
    const shared = () => store3.autoMemory.profileForActors(store3.findActor(room3.id,'alice'))[0];
    assert.equal(shared().facts.length, 0);
    assert.equal(shared().pending?.length ?? 0, 0);
    assert.equal(store3.autoMemory.reserveMaterialsIfDue(room3.id, Date.now()+86_400_000), undefined);
    nextJob(direct, 'd1', 'reader-private', '这次报告我还是先翻到了最后的结论。');
    await processJob(direct, 'd1', (view,id) => {
      assert.equal(view.observations[0].content, observe);
      assert.doesNotMatch(JSON.stringify(view), /群里说个笑话/);
      return {changes:[{content:observe,evidenceType:'inference',sources:[id],observations:[view.observations[0].id]}]};
    });
    assert.deepEqual(shared().facts.map(f => [f.sourceType,f.content]), [['inference',observe]]);
    const originalEvidence = shared().facts[0].messageIds;
    nextJob(direct,'d2','reader-private','谢谢，收到了。');
    await processJob(direct,'d2', view => ({
      changes:[{content:'倾向先看结论', replaces:[view.facts[0].id], sources:[]}],
    }));
    assert.equal(shared().facts[0].sourceType,'inference');
    assert.equal(shared().facts[0].content,'倾向先看结论');
    assert.deepEqual(shared().facts[0].messageIds,originalEvidence);
    nextJob(room3,'deny','alice','我没有先看结论这个习惯，之前是在开玩笑。');
    await processJob(room3, 'deny', (view,id) => {
      assert.equal(view.observations.length,0);
      assert.doesNotMatch(JSON.stringify(view), /这次报告我还是/);
      return {changes:[],observationOps:[{kind:'deny',fact:view.facts[0].id,sources:[id]}]};
    });
    assert.equal(shared().facts.length,0);
  } finally {
    store3.close();
  }

  // 5. Explicit pending triggers 10m idle even with 1 message.
  const db4Path = join(workDir, 's4-pending.sqlite');
  const store4 = new ConversationStore(db4Path);
  let pendingJob;
  try {
    const room4 = store4.ensureConversation('r4', join(workDir, 'r4.jsonl'), route);
    store4.autoMemory.configurePersons([{ id: 'alice', bindings: [{ route, senderId: 'alice' }] }]);
    store4.recordInbound(room4.id, '记下喜好', { eventId: 'p1', senderId: 'alice', modelInputText: '记下喜好' });
    const msgId = store4.externalMessage(room4.id, 'p1').id;
    store4.autoMemory.addProfilePending('alice', msgId, '喜欢喝乌龙茶', 'self');
    assert.equal(store4.autoMemory.reserveMaterialsIfDue(room4.id, t0), undefined);
    pendingJob = store4.autoMemory.reserveMaterialsIfDue(room4.id, t0 + 600_001);
    assert.equal(pendingJob?.reason, 'idle');
  } finally {
    store4.close();
  }

  // 6. 7-day periodic compression + 8000-char budget + capacity compression coexistence.
  const db5Path = join(workDir, 's5-periodic.sqlite');
  const store5 = new ConversationStore(db5Path);
  const tStart = Date.parse('2026-12-01T00:00:00.000Z');
  const t7d = Date.parse('2026-12-08T00:00:00.000Z');
  const policy7d = { intervalMs: 7 * 86_400_000, idleMs: 600_000 };
  let periodicJob;
  let capacityJob;
  let room5Id;
  try {
    const room5 = store5.ensureConversation('r5', join(workDir, 'r5.jsonl'), route);
    room5Id = room5.id;
    store5.recordInbound(room5Id, '周六行程已结束', {
      eventId: 'c1',
      senderId: 'u1',
      sentAt: new Date(tStart).toISOString(),
      modelInputText: '周六行程已结束',
    });
    store5.recordInbound(room5Id, '提议周日先准备演示', {
      eventId: 'c2',
      senderId: 'u1',
      sentAt: new Date(t7d - 86_400_000).toISOString(),
      modelInputText: '提议周日先准备演示',
    });
    assert.equal(store5.autoMemory.reserveCompressionIfDue(room5Id, t7d - 1000, policy7d), undefined);

    store5.recordInbound(room5Id, '先不演示，等我确认', {
      eventId: 'c3',
      senderId: 'u1',
      sentAt: new Date(t7d - 120_000).toISOString(),
      modelInputText: '先不演示，等我确认',
    });
    assert.equal(store5.autoMemory.reserveCompressionIfDue(room5Id, t7d, policy7d), undefined);
    assert.equal(store5.autoMemory.nextPeriodicCompressionAt(room5Id, policy7d), t7d - 120_000 + 600_000);

    const dueNow = t7d - 120_000 + 600_000;
    periodicJob = store5.autoMemory.reserveCompressionIfDue(room5Id, dueNow, policy7d);
    assert.equal(periodicJob?.pipeline, 'compression');
    assert.equal(periodicJob?.reason, 'interval');

    const claimed = store5.autoMemory.claimNext(room5Id, {
      owner: 'verify-worker',
      leaseMs: 60_000,
      now: Date.now(),
      pipeline: 'compression',
    });
    assert.equal(claimed?.id, periodicJob.id);
    store5.autoMemory.commit(claimed.id, claimed.leaseToken, {
      ignoredMessageIds: [],
      topics: [],
      fragments: [],
      profiles: [],
      contextSummary: { overview: '演示还待确定', items:[{kind:'proposal',text:'周日准备演示',messageIds:[claimed.messageIds[1]]}] },
      retiredTopics: [{summary:'周六行程已结束',messageIds:[claimed.messageIds[0]]}],
      processedRanges: [{ startOrdinal: 0, endOrdinal: claimed.messageIds.length - 1 }],
    });
    assert.equal(claimed.messageIds.length, 2);
    const current = store5.autoMemory.conversationContext(room5Id);
    assert.deepEqual(current.messages.map(m => m.text), ['先不演示，等我确认']);
    assert.equal(current.contextSummary.items[0].kind, 'proposal');
    assert.equal(store5.autoMemory.reserveCompressionIfDue(room5Id, dueNow, policy7d), undefined);
    assert.equal(store5.autoMemory.searchTopics(room5Id, {text:'周六行程'}).topics.length, 0);
    store5.autoMemory.flushTopicArchive(room5Id);
    store5.autoMemory.flushTopicArchive(room5Id);
    const history = store5.autoMemory.searchTopics(room5Id, {text:'周六行程'}).topics;
    assert.deepEqual(history.map(topic => topic.messageIds), [[claimed.messageIds[0]]]);

    store5.recordInbound(room5Id, '周期后新消息', {
      eventId: 'c4',
      senderId: 'u1',
      sentAt: new Date(dueNow + 60_000).toISOString(),
      modelInputText: '周期后新消息',
    });
    capacityJob = store5.autoMemory.reserveCompressionBatch(room5Id);
    assert.equal(capacityJob?.reason, 'capacity');
  } finally {
    store5.close();
  }

  const budgetCfg = {
    cwd: workDir,
    dataDir: workDir,
    provider: 'bailian',
    model: 'deepseek-v4.1-flash-1214',
    apiKey: 'mock-key',
    contextWindow: 1_000_000,
    maxOutputTokens: 2048,
    timeoutMs: 60_000,
    memory: { enabled: true, maxCalls: 0, timeoutMs: 120_000, maxOutputTokens: 8192 },
  };
  const legacyBudget = memoryOutputBudget(budgetCfg, 'compression');
  assert.equal(legacyBudget.summaryCharacters, 8000);
  const budget = memoryOutputBudget(budgetCfg, 'compression', true);
  assert.ok(budget.summaryCharacters > 0 && budget.summaryCharacters < legacyBudget.summaryCharacters);
  assert.equal(budget.topicTotalCharacters, 0);
  assertMemoryOutputFits(
    {
      pipeline: 'compression',
      memoryVersion: 2,
      extractionProtocol: 2,
      contextProtocol: 1,
      profileProtocol: 2,
      outputBudget: budget,
      job: {
        id: periodicJob.id,
        conversationId: room5Id,
        reason: 'interval',
        status: 'running',
        startSeq: 1,
        endSeq: 1,
        messageIds: ['m1'],
        attempts: 1,
      },
      roomType: 'group',
      messages: [
        {
          id: 'm1',
          conversationId: room5Id,
          role: 'user',
          text: 'hi',
          ingestSeq: 1,
          createdAt: '2026-12-16T00:00:00Z',
        },
      ],
      profiles: [],
    },
    budgetCfg,
  );

  // Read-only SQLite second views.
  const sqliteSecondViews = {
    shortFallbackJobs: readOnlySqlite(db1Path, db =>
      db.prepare('SELECT id, pipeline, reason, status, start_seq, end_seq FROM auto_memory_jobs').all(),
    ),
    longFallbackJobs: readOnlySqlite(db2Path, db =>
      db.prepare('SELECT id, pipeline, reason, status, start_seq, end_seq FROM auto_memory_jobs').all(),
    ),
    observationState: readOnlySqlite(db3Path, db => ({
      observations: db.prepare('SELECT status,json_array_length(source_ids_json) AS sources FROM profile_observations').all(),
      revisions: db.prepare('SELECT person_id,revision FROM person_profile_revisions ORDER BY revision').all().map(row => {
        const state = readProfileRevision(db,row.person_id,row.revision);
        return {revision:row.revision,facts:state.facts.length,links:state.sources.flat().length};
      }),
      components: db.prepare('SELECT component,status FROM auto_memory_component_results ORDER BY rowid').all(),
    })),
    thirtyMessagesJobs: readOnlySqlite(db3Path, db =>
      db.prepare('SELECT id, pipeline, reason, status, start_seq, end_seq FROM auto_memory_jobs').all(),
    ),
    pendingJobs: readOnlySqlite(db4Path, db => ({
      jobs: db.prepare('SELECT id, pipeline, reason, status FROM auto_memory_jobs').all(),
      pending: db.prepare('SELECT person_id, content, archived_revision FROM person_profile_pending').all(),
    })),
    periodicAndCapacity: readOnlySqlite(db5Path, db => ({
      jobs: db.prepare('SELECT id, pipeline, reason, status FROM auto_memory_jobs ORDER BY rowid').all(),
      contextState: db.prepare('SELECT conversation_id, cursor, summary FROM conversation_context_state').all(),
      indexed: db.prepare('SELECT COUNT(*) n FROM memory_topic_outbox WHERE topic_id IS NOT NULL').get().n,
      summaries: db.prepare('SELECT COUNT(*) n FROM context_summary_versions').get().n,
    })),
  };

  assert.equal(sqliteSecondViews.periodicAndCapacity.jobs.length, 2);
  assert.match(sqliteSecondViews.periodicAndCapacity.contextState[0]?.summary, /周日准备演示/);
  assert.equal(sqliteSecondViews.periodicAndCapacity.indexed,1);
  assert.equal(sqliteSecondViews.periodicAndCapacity.summaries,1);
  assert.deepEqual(sqliteSecondViews.observationState.observations.map(v=>[v.status,v.sources]), [['promoted',2]]);
  assert.deepEqual(sqliteSecondViews.observationState.revisions.map(v=>v.facts),[1,1,0]);
  assert.deepEqual(sqliteSecondViews.observationState.revisions.map(v=>v.links),[2,2,0]);

  return {
    feature: 'memory-schedule-and-compaction',
    ok: true,
    verified: {
      configValidation: {
        defaultDays: defaultMemCfg.compressionIntervalDays,
        maxAllowedDays: maxMemCfg.compressionIntervalDays,
        overLimit366Error: overLimitError.message,
      },
      legacyCompressionBudget: legacyBudget,
      compressionBudget: budget,
      profileSteps,
      sqliteSecondViews,
    },
  };
}

async function driveDeploySwitchAndRollback() {
  const { buildRemoteSwitchScript, executeSwitchAndVerify } = await import(
    pathToFileURL(join(REPO_ROOT, 'scripts/ops/deploy-release.mjs')).href
  );

  const sha = 'a'.repeat(40);
  const switchScript = buildRemoteSwitchScript({ sha });
  assert.equal(switchScript.includes('QQ Gateway READY'), false);
  assert.match(switchScript, /staged_release_missing/);
  assert.match(switchScript, /exit 3/);
  assert.match(switchScript, /pa_service_did_not_become_ready/);
  assert.match(switchScript, /qq-service\/status\.json/);

  const scenarios = [];

  // 1. Missing staged dir -> staged_release_missing (exit 3) -> must NOT trigger rollback.
  {
    let checkCalls = 0;
    let rollbackCalls = 0;
    let thrown = null;
    try {
      executeSwitchAndVerify({
        runSwitch: () => {
          throw new Error('remote ssh step failed (exit 3): staged_release_missing');
        },
        runCheck: () => {
          checkCalls++;
          return { status: 0 };
        },
        runRollback: () => {
          rollbackCalls++;
        },
      });
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof Error);
    assert.match(thrown.message, /staged_release_missing/);
    assert.equal(checkCalls, 0);
    assert.equal(rollbackCalls, 0);
    scenarios.push({ name: 'missing_staged_dir_exit_3', checkCalls, rollbackCalls, error: thrown.message });
  }

  // 2. Ready wait timeout (pa_service_did_not_become_ready) -> MUST trigger rollback.
  {
    let checkCalls = 0;
    let rollbackCalls = 0;
    let thrown = null;
    try {
      executeSwitchAndVerify({
        runSwitch: () => {
          throw new Error('remote ssh step failed (exit 2): pa_service_did_not_become_ready');
        },
        runCheck: () => {
          checkCalls++;
          return { status: 0 };
        },
        runRollback: () => {
          rollbackCalls++;
        },
      });
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof Error);
    assert.match(thrown.message, /pa_service_did_not_become_ready; rollback succeeded/);
    assert.equal(checkCalls, 0);
    assert.equal(rollbackCalls, 1);
    scenarios.push({ name: 'ready_wait_timeout', checkCalls, rollbackCalls, error: thrown.message });
  }

  // 3. Post-switch sync-and-check failure -> MUST trigger rollback.
  {
    let switchCalls = 0;
    let checkCalls = 0;
    let rollbackCalls = 0;
    let thrown = null;
    try {
      executeSwitchAndVerify({
        runSwitch: () => {
          switchCalls++;
        },
        runCheck: () => {
          checkCalls++;
          return { status: 1 };
        },
        runRollback: () => {
          rollbackCalls++;
        },
      });
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof Error);
    assert.match(thrown.message, /post-switch sync-and-check failed \(exit 1\); rollback succeeded/);
    assert.equal(switchCalls, 1);
    assert.equal(checkCalls, 1);
    assert.equal(rollbackCalls, 1);
    scenarios.push({ name: 'sync_and_check_failed', switchCalls, checkCalls, rollbackCalls, error: thrown.message });
  }

  // 4. Clean switch + sync-and-check pass -> no rollback.
  {
    let switchCalls = 0;
    let checkCalls = 0;
    let rollbackCalls = 0;
    executeSwitchAndVerify({
      runSwitch: () => {
        switchCalls++;
      },
      runCheck: () => {
        checkCalls++;
        return { status: 0 };
      },
      runRollback: () => {
        rollbackCalls++;
      },
    });
    assert.equal(switchCalls, 1);
    assert.equal(checkCalls, 1);
    assert.equal(rollbackCalls, 0);
    scenarios.push({ name: 'switch_and_check_ok', switchCalls, checkCalls, rollbackCalls });
  }

  return {
    feature: 'deploy-switch-and-rollback',
    ok: true,
    verified: {
      excludesQqGatewayReady: !switchScript.includes('QQ Gateway READY'),
      switchScriptLines: switchScript.split('\n').length,
      scenarios,
    },
  };
}

function driveRepoHarnessCheck() {
  const args = [
    'scripts/repo-check.mjs',
    '--changed',
    'src/runtime.ts',
    'src/memory-schedule.ts',
    'scripts/ops/deploy-release.mjs',
    '--json',
  ];
  const systemEnv = Object.fromEntries(
    ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']
      .filter(key => process.env[key] !== undefined)
      .map(key => [key, process.env[key]]),
  );
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: systemEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr || 'repo-check exited non-zero');

  const parsed = JSON.parse(result.stdout);
  const expectedFiles = [
    'context-timestamps-1214-compaction.test.mjs',
    'ops-deploy-and-storage.test.mjs',
    'memory-1m-and-profile-dedup.test.mjs',
  ];
  for (const file of expectedFiles) {
    assert.ok(parsed.files.includes(file), `expected ${file} in repo-check selection`);
  }
  for (const scope of ['chat', 'context', 'memory', 'ops', 'storage']) {
    assert.ok(parsed.scopes.includes(scope), `expected scope ${scope} in repo-check selection`);
  }

  return {
    feature: 'repo-harness-check',
    ok: true,
    verified: {
      command: [process.execPath, ...args],
      cwd: REPO_ROOT,
      exitCode: result.status,
      stderr: result.stderr.trim(),
      selection: parsed,
      expectedFilesVerified: expectedFiles,
    },
  };
}

async function runDrive(target, rawRunDir) {
  if (!target || (target !== 'all' && !FEATURES.includes(target))) {
    throw new Error(`Unknown drive target "${target}". Expected "all" or one of: ${FEATURES.join(', ')}`);
  }
  const runDir = resolveIsolatedRunDir(rawRunDir, { mustExist: false });
  const artifactsDir = join(runDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(join(runDir, 'data'), { recursive: true });

  const selected = target === 'all' ? FEATURES : [target];
  const results = [];
  let allOk = true;

  for (const feature of selected) {
    const startedAt = new Date().toISOString();
    let report;
    try {
      if (feature === 'chat-thinking-and-output') {
        report = await driveChatThinkingAndOutput(runDir);
      } else if (feature === 'memory-schedule-and-compaction') {
        report = await driveMemoryScheduleAndCompaction(runDir);
      } else if (feature === 'deploy-switch-and-rollback') {
        report = await driveDeploySwitchAndRollback();
      } else if (feature === 'repo-harness-check') {
        report = driveRepoHarnessCheck();
      }
      report.startedAt = startedAt;
      report.finishedAt = new Date().toISOString();
    } catch (error) {
      allOk = false;
      report = {
        feature,
        ok: false,
        startedAt,
        finishedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const artifactPath = writeArtifact(artifactsDir, `${feature}.json`, report);
    report.artifactPath = artifactPath;
    results.push(report);
  }

  const summary = {
    command: 'drive',
    target,
    ok: allOk,
    runDir,
    artifactsDir,
    results: results.map(r => ({
      feature: r.feature,
      ok: r.ok,
      artifactPath: r.artifactPath,
      ...(r.error ? { error: r.error } : {}),
    })),
  };
  writeArtifact(artifactsDir, 'summary.json', summary);
  return summary;
}

function runCleanup(rawRunDir) {
  const runDir = resolveIsolatedRunDir(rawRunDir, { mustExist: true });
  const artifactsDir = join(runDir, 'artifacts');
  const pidsFile = join(runDir, 'pids.json');
  const killedPids = [];

  if (existsSync(pidsFile)) {
    const pids = JSON.parse(readFileSync(pidsFile, 'utf8'));
    if (Array.isArray(pids)) {
      for (const pid of pids) {
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 'SIGTERM');
            killedPids.push({ pid, signal: 'SIGTERM', status: 'signaled' });
          } catch (error) {
            killedPids.push({ pid, status: 'not_running', error: error?.code ?? String(error) });
          }
        }
      }
    }
  }

  const removed = [];
  for (const name of readdirSync(runDir)) {
    if (name === 'artifacts') continue;
    const target = join(runDir, name);
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    removed.push(name);
  }

  const preservedArtifacts = existsSync(artifactsDir)
    ? readdirSync(artifactsDir).sort()
    : [];

  return {
    command: 'cleanup',
    ok: true,
    runDir,
    removed,
    killedPids,
    artifactsPreserved: existsSync(artifactsDir),
    artifacts: preservedArtifacts,
  };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.command === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  let output;
  if (parsed.command === 'doctor') {
    output = runDoctor(parsed.runDir);
  } else if (parsed.command === 'drive') {
    output = await runDrive(parsed.positional[0], parsed.runDir);
  } else if (parsed.command === 'cleanup') {
    output = runCleanup(parsed.runDir);
  } else {
    throw new Error(`Unknown command "${parsed.command}". Run with --help for usage.`);
  }

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  }
  if (!output.ok) {
    process.exitCode = 1;
  }
}

main().catch(error => {
  process.stderr.write(`verify-pa: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
