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

test('TurnState 正确封装状态重置、归属核验门禁、工具关闭条件与未确认保存承诺检测', () => {
  const state = new TurnState();
  state.providerCalls = 2;
  state.toolCalls = 3;
  state.searchCalls = 1;
  state.researchSaved = true;
  state.researchIntent = true;
  state.researchAcknowledgements.push('ack');
  state.reminderAcknowledgements.push('rem');
  state.skippedAfterReminder.add('r1');
  state.unresolvedResearchOperations.add('op1');
  state.skippedAfterResearch.add('s1');
  state.enteredTools.add('t1');
  state.recoverableTools.add('t2');
  state.prepared = true;
  state.saveClaimCorrection = true;
  state.attributionReviewActive = true;
  state.fatal = new Error('persistent failure');

  state.resetForPrompt();
  assert.equal(state.providerCalls, 0);
  assert.equal(state.toolCalls, 0);
  assert.equal(state.searchCalls, 0);
  assert.equal(state.researchSaved, false);
  assert.equal(state.researchIntent, false);
  assert.deepEqual(state.researchAcknowledgements, []);
  assert.deepEqual(state.reminderAcknowledgements, []);
  assert.equal(state.skippedAfterReminder.size, 0);
  assert.equal(state.unresolvedResearchOperations.size, 0);
  assert.equal(state.skippedAfterResearch.size, 0);
  assert.equal(state.enteredTools.size, 0);
  assert.equal(state.recoverableTools.size, 0);
  assert.equal(state.prepared, false);
  assert.equal(state.saveClaimCorrection, false);
  assert.equal(state.attributionReviewActive, false);
  assert.ok(state.fatal instanceof Error, 'resetForPrompt must preserve fatal persistence error');

  const loop = { maxModelCalls: 6, maxToolCalls: 8 };
  assert.equal(state.needsAttributionReview(), false);
  state.answerGrounding = {
    freshness: 'none',
    crossPersonExperience: true,
    references: [],
  };
  assert.equal(state.needsAttributionReview(), true);
  assert.equal(state.toolsClosed(5, loop, false, false), true, 'reserves final call for attribution review');
  assert.equal(state.toolsClosed(4, loop, false, false), false);
  state.researchIntent = true;
  assert.equal(state.needsAttributionReview(), false);
  assert.equal(state.toolsClosed(5, loop, false, false), false);

  state.saveClaimCorrection = true;
  assert.equal(state.toolsClosed(1, loop, false, false), true);
  state.saveClaimCorrection = false;
  assert.equal(state.toolsClosed(1, loop, true, false), true);
  state.toolCalls = 8;
  assert.equal(state.toolsClosed(1, loop, false, false), true);
  state.toolCalls = 0;

  assert.equal(state.hasUnconfirmedSaveClaim('我已经帮你记住了。'), true);
  assert.equal(state.hasUnconfirmedSaveClaim('我已帮你设置提醒，明天上午9点通知你。'), true);
  state.preparationReceipt = { saved: [{ id: 'm1', kind: 'fact', content: 'ok' }], error: undefined };
  assert.equal(state.hasUnconfirmedSaveClaim('我已经帮你记住了。'), false);
  assert.equal(state.hasUnconfirmedSaveClaim('我已帮你设置提醒，明天上午9点通知你。'), true);
  state.reminderAcknowledgements.push('已设置提醒');
  assert.equal(state.hasUnconfirmedSaveClaim('我已帮你设置提醒，明天上午9点通知你。'), false);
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
