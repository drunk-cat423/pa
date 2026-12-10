import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { beijingDate, routeKey, safeMentionText, truncateUtf8 } from '../dist/channel-utils.js';
import { TurnState } from '../dist/runtime-turn-state.js';
import { CLI_HELP, parseArgs } from '../dist/cli.js';
import { SCHEMA_VERSION as STORE_SCHEMA_VERSION } from '../dist/store.js';
import { SCHEMA_VERSION as MIGRATIONS_SCHEMA_VERSION } from '../dist/migrations/store-migrations.js';
import * as autoMemoryStore from '../dist/auto-memory-store.js';
import * as autoMemoryMigrations from '../dist/auto-memory-migrations.js';
import { routeKey as trendingRouteKey } from '../dist/trending-store.js';
import { briefingRouteKey } from '../dist/briefing-store.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('channel-utils 统一路由序列化、安全艾特转义、UTF-8 截断与北京时间日期格式化', () => {
  const route = { channel: 'qq', accountId: 'bot1', roomType: 'group', roomId: 'g123' };
  assert.equal(routeKey(route), '["qq","bot1","group","g123"]');
  assert.equal(trendingRouteKey(route), routeKey(route));
  assert.equal(briefingRouteKey(route), routeKey(route));

  assert.equal(
    safeMentionText('hello <@12345> <qqbot-at-user id="1" /> </qqbot-at-user> <ok>'),
    'hello 〈@12345> 〈qqbot-at-user id="1" /> 〈/qqbot-at-user> <ok>',
  );

  assert.equal(truncateUtf8('abc', 10, '...'), 'abc');
  assert.equal(truncateUtf8('你好世界', 6, '…'), '你好…');
  assert.equal(truncateUtf8('你好世界', 5, '…'), '你…');
  assert.equal(truncateUtf8('你好', 0, '[cut]'), '[cut]');
  assert.ok(!truncateUtf8('😀😀😀', 5, '').includes('\ufffd'));

  assert.equal(beijingDate(Date.parse('2026-01-01T15:59:59.000Z')), '2026-01-01');
  assert.equal(beijingDate(Date.parse('2026-01-01T16:00:00.000Z')), '2026-01-02');
});

test('TurnState 正确封装状态重置与工具关闭条件', () => {
  const state = new TurnState();
  state.providerCalls = 2;
  state.toolCalls = 3;
  state.searchCalls = 1;
  state.researchAcknowledgements.push('ack');
  state.reminderAcknowledgements.push('rem');
  state.taskAcknowledgement = 'task-ack';
  state.enteredTools.add('t1');
  state.recoverableTools.add('t2');
  state.progressAttempted = true;
  state.collectionBudgetEnded = true;
  state.collectionToolFailed = true;
  state.preparationReceipt = { prepared: true, mode: 'standard', saved: [] };
  state.fatal = new Error('persistent failure');

  state.resetForPrompt();
  assert.equal(state.providerCalls, 0);
  assert.equal(state.toolCalls, 0);
  assert.equal(state.searchCalls, 0);
  assert.deepEqual(state.researchAcknowledgements, []);
  assert.deepEqual(state.reminderAcknowledgements, []);
  assert.equal(state.taskAcknowledgement, undefined);
  assert.equal(state.enteredTools.size, 0);
  assert.equal(state.recoverableTools.size, 0);
  assert.equal(state.progressAttempted, false);
  assert.equal(state.collectionBudgetEnded, false);
  assert.equal(state.collectionToolFailed, false);
  assert.equal(state.preparationReceipt, undefined);
  assert.ok(state.fatal instanceof Error, 'resetForPrompt must preserve fatal persistence error');

  const loop = { maxModelCalls: 6, maxToolCalls: 8 };
  assert.equal(state.toolsClosed(5, loop, false, false), false);
  assert.equal(state.toolsClosed(6, loop, false, false), true, 'closes tools on final model call');
  assert.equal(state.toolsClosed(6, loop, false, true), false, 'collection keeps tools on final model call');
  assert.equal(state.toolsClosed(1, loop, true, false), true, 'single-call research closes tools');
  state.toolCalls = 8;
  assert.equal(state.toolsClosed(1, loop, false, false), true);
  state.toolCalls = 0;
});

test('CLI 参数解析支持 --help、--search 与子命令，且迁移重导出与 SCHEMA_VERSION 保持兼容', () => {
  assert.equal(STORE_SCHEMA_VERSION, 33);
  assert.equal(MIGRATIONS_SCHEMA_VERSION, 33);
  for (const name of [
    'migrateAutoMemory',
    'migrateMemoryRetrieval',
    'migrateRollingContext',
    'migrateMemoryPipelines',
    'migrateMaterialBackfill',
    'migrateProfileAttribution',
  ]) {
    assert.equal(typeof autoMemoryStore[name], 'function', `missing re-export ${name} on auto-memory-store`);
    assert.equal(autoMemoryStore[name], autoMemoryMigrations[name]);
  }

  assert.deepEqual(parseArgs(['--help']), { command: 'help', conversationId: 'local-owner', limit: 20 });
  assert.deepEqual(parseArgs(['chat', '--help']), { command: 'help', conversationId: 'local-owner', limit: 20 });
  assert.deepEqual(parseArgs(['chat', '--search', '--conversation', 'room-1', '--message', 'hello']), {
    command: 'chat',
    conversationId: 'room-1',
    limit: 20,
    search: true,
    message: 'hello',
  });
  assert.deepEqual(parseArgs(['--search']), {
    command: 'chat',
    conversationId: 'local-owner',
    limit: 20,
    search: true,
  });
  assert.throws(() => parseArgs(['history', '--search']), /未知参数：--search/);

  const helpOut = execFileSync(process.execPath, [join(root, 'dist', 'cli.js'), '--help'], { encoding: 'utf8' });
  for (const token of ['--search', '/status', 'npm run qq', 'npm run trending', 'npm run memory:jobs', 'npm run memory:backfill', 'npm run logs', 'npm run verify:all']) {
    assert.ok(CLI_HELP.includes(token), `CLI_HELP missing ${token}`);
    assert.ok(helpOut.includes(token), `dist/cli.js --help output missing ${token}`);
  }
});
