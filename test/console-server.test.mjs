import assert from 'node:assert/strict';
import { request } from 'node:http';
import { ConsoleDevices } from '../dist/console-devices.js';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseConsoleCliArgs } from '../dist/console-cli.js';
import {
  getOverview,
  getProfiles,
  getResearchDetail,
  getResearchList,
  getTasksAndReminders,
  getTokenMetrics,
  getTopics,
  withReadOnlyDb,
} from '../dist/console-data.js';
import { startConsoleServer } from '../dist/console-server.js';

function makeTempDir(t, prefix = 'pa-console-') {
  const parent = resolve(tmpdir());
  const dir = mkdtempSync(join(parent, prefix));
  t.after(() => {
    const target = resolve(dir);
    assert.ok(target.startsWith(parent + sep));
    rmSync(target, { recursive: true, force: true });
  });
  return dir;
}

function fileHash(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('只读控制台拒绝非回环地址监听并拦截非 GET/HEAD 请求', async t => {
  const dataDir = makeTempDir(t, 'pa-console-guard-');

  await assert.rejects(
    () => startConsoleServer({ dataDir, host: '0.0.0.0', port: 0 }),
    /127\.0\.0\.1|::1/,
  );
  await assert.rejects(
    () => startConsoleServer({ dataDir, host: '192.168.1.10', port: 0 }),
    /127\.0\.0\.1|::1/,
  );

  const server = await startConsoleServer({ dataDir, host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
  });

  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const res = await fetch(`${server.url}/api/overview`, { method });
    assert.equal(res.status, 405, `${method} must return 405`);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
    assert.equal(res.headers.get('x-content-options') ?? res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(res.headers.get('content-security-policy')?.includes("default-src 'self'"));
  }

  const headRes = await fetch(`${server.url}/`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), '');
});

test('空目录或缺失目录返回 200 空数据且不在 dataDir 内创建任何文件，兼容旧版部分表结构', async t => {
  const root = makeTempDir(t, 'pa-console-empty-');
  const missingDir = join(root, 'does-not-exist');
  const emptyDir = join(root, 'empty');
  mkdirSync(emptyDir);

  const serverMissing = await startConsoleServer({ dataDir: missingDir, host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await serverMissing.close();
  });

  for (const endpoint of ['/api/overview', '/api/profiles', '/api/topics', '/api/research', '/api/tasks', '/api/tokens']) {
    const res = await fetch(`${serverMissing.url}${endpoint}`);
    assert.equal(res.status, 200, `${endpoint} on missing dir must return 200`);
    await res.json();
  }
  assert.equal(existsSync(missingDir), false, 'missing dataDir must never be created');

  const serverEmpty = await startConsoleServer({ dataDir: emptyDir, host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await serverEmpty.close();
  });
  const emptyOverview = await (await fetch(`${serverEmpty.url}/api/overview`)).json();
  assert.equal(emptyOverview.schemaVersion, null);
  assert.equal(emptyOverview.counts.messages, 0);
  assert.deepEqual(readdirSync(emptyDir), [], 'empty dataDir must remain untouched with zero files created');

  // Partial / legacy v1 pa.sqlite with only base tables
  const legacyDir = join(root, 'legacy');
  mkdirSync(legacyDir);
  const legacyDb = new DatabaseSync(join(legacyDir, 'pa.sqlite'));
  try {
    legacyDb.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE rooms (id TEXT PRIMARY KEY, channel TEXT NOT NULL, account TEXT NOT NULL, external_chat_id TEXT NOT NULL);
      CREATE TABLE conversations (id TEXT PRIMARY KEY, room_id TEXT NOT NULL, pi_session_file TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO rooms VALUES ('r1', 'cli', 'local', 'main');
      INSERT INTO conversations VALUES ('c1', 'r1', 's.jsonl');
      INSERT INTO messages VALUES ('m1', 'c1', 'user', 'hi', '2026-12-01T00:00:00Z');
    `);
  } finally {
    legacyDb.close();
  }
  assert.equal(withReadOnlyDb(join(legacyDir, 'missing.sqlite'), () => 1), undefined);
  const legacyOverview = getOverview(legacyDir);
  assert.equal(legacyOverview.schemaVersion, 1);
  assert.equal(legacyOverview.counts.rooms, 1);
  assert.equal(legacyOverview.counts.messages, 1);
  assert.equal(legacyOverview.counts.topics, 0);
  assert.equal(getTopics(legacyDir).total, 0);
  assert.equal(getProfiles(legacyDir).personProfiles.length, 0);
  assert.equal(getResearchList(legacyDir).total, 0);
  assert.equal(getTasksAndReminders(legacyDir).reminders.length, 0);
  assert.equal(getTokenMetrics(legacyDir).days.length, 0);
});

test('多库联调验证所有 7 个只读 API、HTML 安全头与 XSS 转义、研究 ID 校验及 64 KiB 截断', async t => {
  const dataDir = makeTempDir(t, 'pa-console-full-');
  const researchId1 = 'R' + 'a'.repeat(32);
  const researchId2 = 'R' + 'b'.repeat(32);
  const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)>';

  // Write a .env in dataDir to confirm console never reads or exposes secrets
  writeFileSync(join(dataDir, '.env'), 'PA_API_KEY=sk-super-secret-do-not-leak\n');

  mkdirSync(join(dataDir, 'diagnostics'), { recursive: true });
  mkdirSync(join(dataDir, 'documents'), { recursive: true });
  mkdirSync(join(dataDir, 'research', researchId1), { recursive: true });
  mkdirSync(join(dataDir, 'research', researchId2), { recursive: true });

  const paPath = join(dataDir, 'pa.sqlite');
  const tcPath = join(dataDir, 'task-coordinator.sqlite');
  const diagPath = join(dataDir, 'diagnostics', 'index.sqlite');
  const trendingPath = join(dataDir, 'trending.sqlite');
  const docsPath = join(dataDir, 'documents', 'documents.sqlite');
  const briefingPath = join(dataDir, 'briefing.sqlite');

  const paDb = new DatabaseSync(paPath);
  const tcDb = new DatabaseSync(tcPath);
  const diagDb = new DatabaseSync(diagPath);
  const trendDb = new DatabaseSync(trendingPath);
  const docsDb = new DatabaseSync(docsPath);
  const briefDb = new DatabaseSync(briefingPath);

  t.after(() => {
    for (const db of [paDb, tcDb, diagDb, trendDb, docsDb, briefDb]) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  });

  const nowMs = Date.now();
  paDb.exec(`
    PRAGMA user_version = 37;
    CREATE TABLE rooms (id TEXT PRIMARY KEY, channel TEXT NOT NULL, account TEXT NOT NULL, external_chat_id TEXT NOT NULL, room_type TEXT NOT NULL);
    CREATE TABLE conversations (id TEXT PRIMARY KEY, room_id TEXT NOT NULL, pi_session_file TEXT NOT NULL);
    CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT NOT NULL, room_id TEXT, external_user_id TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, actor_id TEXT, role TEXT NOT NULL, text TEXT NOT NULL, sender_name TEXT, created_at TEXT NOT NULL);
    CREATE TABLE persons (id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE actor_person_bindings (actor_id TEXT PRIMARY KEY, person_id TEXT NOT NULL);
    CREATE TABLE person_bindings (channel TEXT NOT NULL, account TEXT NOT NULL, room_type TEXT NOT NULL, room_id TEXT NOT NULL, sender_id TEXT NOT NULL, person_id TEXT NOT NULL);
    CREATE TABLE person_profile_revisions (person_id TEXT NOT NULL, revision INTEGER NOT NULL, facts_json TEXT NOT NULL, job_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY(person_id, revision));
    CREATE TABLE person_profile_pending (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, content TEXT NOT NULL, source_message_id TEXT NOT NULL, source_type TEXT NOT NULL, created_at TEXT NOT NULL, archived_revision INTEGER, purpose TEXT NOT NULL DEFAULT 'profile');
    CREATE TABLE self_profile_revisions (revision INTEGER PRIMARY KEY, content TEXT NOT NULL, source_message_ids_json TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE self_profile_pending (id TEXT PRIMARY KEY, content TEXT NOT NULL, source_message_id TEXT NOT NULL, created_at TEXT NOT NULL, archived_revision INTEGER, archived_at TEXT);
    CREATE TABLE self_profile_reclassifications (pending_id TEXT PRIMARY KEY);
    CREATE TABLE memory_topics (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, job_id TEXT NOT NULL, summary TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, content_hash TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE research_tasks (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, source_message_id TEXT NOT NULL, actor_id TEXT NOT NULL, person_id TEXT NOT NULL, item_key TEXT NOT NULL, input_json TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL, urls_json TEXT NOT NULL, requires_original INTEGER NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL, latest_version INTEGER, reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE research_reports (task_id TEXT NOT NULL, version INTEGER NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL, abstract TEXT NOT NULL, keywords_json TEXT NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id, version));
    CREATE TABLE research_task_archives (task_id TEXT PRIMARY KEY);
    CREATE TABLE work_items (id TEXT PRIMARY KEY, owner_person_id TEXT NOT NULL, kind TEXT NOT NULL, idempotency_key TEXT NOT NULL, goal TEXT NOT NULL, origin_message_id TEXT NOT NULL, source_conversation_id TEXT NOT NULL, source_route_json TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, remind_at INTEGER NOT NULL, timezone TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE work_reminder_rules (work_id TEXT PRIMARY KEY, recurrence TEXT NOT NULL);
    CREATE TABLE work_reminder_history (notification_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, owner_person_id TEXT NOT NULL, goal TEXT NOT NULL, remind_at INTEGER NOT NULL, source_route_json TEXT NOT NULL, recurrence TEXT NOT NULL, sent_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
  `);

  paDb.prepare('INSERT INTO rooms VALUES (?,?,?,?,?)').run('room-1', 'qq', 'bot-1', 'group-888', 'group');
  paDb.prepare('INSERT INTO conversations VALUES (?,?,?)').run('conv-1', 'room-1', 'session.jsonl');
  paDb.prepare('INSERT INTO actors VALUES (?,?,?,?)').run('actor-1', 'external-user', 'room-1', 'u-1');
  paDb.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)').run('msg-1', 'conv-1', 'actor-1', 'user', 'hello', '张三', '2026-12-09T01:00:00Z');
  paDb.prepare('INSERT INTO persons VALUES (?,?,?)').run('person-1', 2, '2026-12-01T00:00:00Z');
  paDb.prepare('INSERT INTO persons VALUES (?,?,?)').run('person-2', 0, '2026-12-02T00:00:00Z');
  paDb.prepare('INSERT INTO actor_person_bindings VALUES (?,?)').run('actor-1', 'person-1');
  paDb.prepare('INSERT INTO person_bindings VALUES (?,?,?,?,?,?)').run('qq', 'bot-1', 'group', 'group-888', 'u-1', 'person-1');
  paDb.prepare('INSERT INTO person_profile_revisions VALUES (?,?,?,?,?)').run(
    'person-1',
    2,
    JSON.stringify([{ content: `喜欢美式咖啡 ${xssPayload}`, sourceType: 'self', messageIds: ['msg-1', 'msg-2'] }]),
    'job-1',
    '2026-12-09T02:00:00Z',
  );
  paDb.exec(`INSERT INTO person_profile_revisions
    SELECT person_id,1,facts_json,NULL,created_at FROM person_profile_revisions WHERE revision=2;`);
  paDb.prepare('INSERT INTO person_profile_pending VALUES (?,?,?,?,?,?,?,?)').run(
    'pp-1', 'person-1', '待确认偏好', 'msg-1', 'self', '2026-12-09T03:00:00Z', null, 'profile',
  );
  paDb.prepare('INSERT INTO self_profile_revisions VALUES (?,?,?,?)').run(
    3,
    `我是认真可靠的助手 ${xssPayload}`,
    '["msg-1"]',
    '2026-12-09T02:30:00Z',
  );
  paDb.prepare('INSERT INTO self_profile_pending VALUES (?,?,?,?,?,?)').run(
    'sp-1', '保持简洁回复', 'msg-1', '2026-12-09T03:00:00Z', null, null,
  );
  paDb.prepare('INSERT INTO memory_topics VALUES (?,?,?,?,?,?,?)').run(
    'topic-1', 'conv-1', 'job-1', `关于 SQLite 性能讨论 ${xssPayload}`, 1, 'h1', '2026-12-08T01:00:00Z',
  );
  paDb.prepare('INSERT INTO memory_topics VALUES (?,?,?,?,?,?,?)').run(
    'topic-2', 'conv-1', 'job-1', '前端只读控制台设计', 2, 'h2', '2026-12-09T04:00:00Z',
  );

  paDb.exec(`CREATE TABLE memory_topic_archives (topic_id TEXT PRIMARY KEY, reason TEXT, archived_at TEXT);
    INSERT INTO memory_topic_archives VALUES ('topic-2','reviewed','2026-12-10T00:00:00Z');`);
  paDb.prepare('INSERT INTO research_tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    researchId1, 'conv-1', 'msg-1', 'actor-1', 'person-1', 'k1', '{}',
    `深度调研 ${xssPayload}`, '调研 SQLite 只读模式', '["https://example.com"]', 0, 'completed', 1, 1, null,
    '2026-12-08T10:00:00Z', '2026-12-09T05:00:00Z',
  );
  paDb.prepare('INSERT INTO research_reports VALUES (?,?,?,?,?,?,?,?)').run(
    researchId1, 1, 1, 'completed', '研究摘要正文', '["SQLite","Web"]', 'hash-1', '2026-12-09T05:00:00Z',
  );
  const longMarkdown = `# 标题\n\n` + '中文测试段落。'.repeat(10_000);
  writeFileSync(join(dataDir, 'research', researchId1, '1.md'), longMarkdown, 'utf8');

  paDb.prepare('INSERT INTO research_tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    researchId2, 'conv-1', 'msg-1', 'actor-1', 'person-1', 'k2', '{}',
    '符号链接安全测试', '测试无效报告文件', '[]', 0, 'completed', 1, 1, null,
    '2026-12-07T10:00:00Z', '2026-12-07T11:00:00Z',
  );
  // Create a symlink for researchId2/1.md if OS permits (fallback check handles non-symlink too)
  const targetDummy = join(dataDir, 'outside.md');
  writeFileSync(targetDummy, 'SECRET_OUTSIDE_FILE', 'utf8');
  let symlinkCreated = false;
  try {
    symlinkSync(targetDummy, join(dataDir, 'research', researchId2, '1.md'));
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may disallow file symlinks; still tested via normal file absence.
  }

  paDb.prepare('INSERT INTO work_items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'rem-1', 'person-1', 'reminder', 'ik-1', '喝水休息', 'msg-1', 'conv-1',
    JSON.stringify({ channel: 'qq', accountId: 'bot-1', roomType: 'private', roomId: 'u-1' }),
    'scheduled', 1, nowMs + 3600_000, 'Asia/Shanghai', nowMs, nowMs,
  );
  paDb.prepare('INSERT INTO work_reminder_rules VALUES (?,?)').run('rem-1', 'daily');
  paDb.prepare('INSERT INTO work_reminder_history VALUES (?,?,?,?,?,?,?,?,?)').run(
    'notif-1', 'rem-old', 'person-1', '7天内已发提醒', nowMs - 60_000,
    JSON.stringify({ channel: 'qq', accountId: 'bot-1', roomType: 'group', roomId: 'group-888' }),
    'weekdays', nowMs - 50_000, nowMs + 7 * 86_400_000,
  );
  paDb.prepare('INSERT INTO work_reminder_history VALUES (?,?,?,?,?,?,?,?,?)').run(
    'notif-expired', 'rem-old2', 'person-1', '超过7天的旧提醒', nowMs - 10 * 86_400_000,
    JSON.stringify({ channel: 'qq', accountId: 'bot-1', roomType: 'private', roomId: 'u-1' }),
    'once', nowMs - 8 * 86_400_000, nowMs - 86_400_000,
  );

  tcDb.exec(`
    PRAGMA application_id = 1346458691;
    PRAGMA user_version = 5;
    CREATE TABLE tasks (task_id TEXT PRIMARY KEY, owner TEXT NOT NULL, origin_source_key TEXT NOT NULL, head_revision INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE task_revisions (task_id TEXT NOT NULL, revision INTEGER NOT NULL, goal TEXT NOT NULL, capability TEXT NOT NULL, phase TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(task_id, revision));
    CREATE TABLE task_conclusions (task_id TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(task_id, revision));
    CREATE TABLE task_notifications (notification_id INTEGER PRIMARY KEY, task_id TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL);
  `);
  tcDb.prepare('INSERT INTO tasks VALUES (?,?,?,?,?)').run('task-1', 'owner-1', 'src-1', 2, nowMs - 2000);
  tcDb.prepare('INSERT INTO task_revisions VALUES (?,?,?,?,?,?)').run('task-1', 2, '分析仓库结构并生成总结', 'codex-read', 'closed', nowMs - 1500);
  tcDb.prepare('INSERT INTO task_conclusions VALUES (?,?,?,?,?)').run('task-1', 2, 'succeeded', '已完成分析', nowMs - 500);
  tcDb.prepare('INSERT INTO task_notifications VALUES (?,?,?,?)').run(1, 'task-1', 2, 'sent');

  diagDb.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE calls (call_id TEXT PRIMARY KEY, job_id TEXT, task_id TEXT, trace_id TEXT NOT NULL, record_json TEXT NOT NULL);
  `);
  // 2026-12-08T20:00:00Z is 2026-12-09 04:00:00 in Asia/Shanghai (UTC+8)!
  diagDb.prepare('INSERT INTO calls VALUES (?,?,?,?,?)').run(
    'call-1', null, null, 'trace-1',
    JSON.stringify({
      callId: 'call-1',
      createdAt: '2026-12-08T20:00:00Z',
      updatedAt: '2026-12-08T20:00:05Z',
      usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 150, totalTokens: 1150 },
    }),
  );
  diagDb.prepare('INSERT INTO calls VALUES (?,?,?,?,?)').run(
    'call-2', null, null, 'trace-2',
    JSON.stringify({
      callId: 'call-2',
      createdAt: '2026-12-08T10:00:00Z',
      updatedAt: '2026-12-08T10:00:05Z',
      usage: { input: 500, cacheRead: 500, cacheWrite: 0, output: 100, totalTokens: 1100 },
    }),
  );

  trendDb.exec(`CREATE TABLE editions (id TEXT PRIMARY KEY, date TEXT NOT NULL, manual INTEGER NOT NULL, body TEXT NOT NULL);`);
  trendDb.prepare('INSERT INTO editions VALUES (?,?,?,?)').run(
    '2026-12-09', '2026-12-09', 0, JSON.stringify({ state: 'delivered', updatedAt: nowMs }),
  );

  docsDb.exec(`CREATE TABLE documents (doc_id TEXT PRIMARY KEY, conversation_key TEXT NOT NULL, sender_id TEXT NOT NULL, file_name TEXT NOT NULL, ext TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, total_chars INTEGER NOT NULL, created_at TEXT NOT NULL);`);
  docsDb.prepare('INSERT INTO documents VALUES (?,?,?,?,?,?,?,?,?)').run(
    'doc-1', 'conv-1', 'u-1', 'design.md', '.md', 2048, '0'.repeat(64), 900, '2026-12-09T06:00:00Z',
  );

  briefDb.exec(`CREATE TABLE briefing_editions (id TEXT PRIMARY KEY, date TEXT NOT NULL, route_key TEXT NOT NULL, manual INTEGER NOT NULL, status TEXT NOT NULL, text TEXT NOT NULL, summary_text TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
  briefDb.prepare('INSERT INTO briefing_editions VALUES (?,?,?,?,?,?,?,?,?)').run(
    'brief-1', '2026-12-09', '["qq","bot-1","private","u-1"]', 0, 'sent', '早安', '摘要', nowMs, nowMs,
  );

  // Close write handles before read-only checks & hash snapshot
  for (const db of [paDb, tcDb, diagDb, trendDb, docsDb, briefDb]) db.close();
  const dbPaths = [paPath, tcPath, diagPath, trendingPath, docsPath, briefingPath];
  const beforeHashes = dbPaths.map(fileHash);

  const server = await startConsoleServer({ dataDir, host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
  });

  // 1. GET / HTML & security headers & zero external CDN
  const htmlRes = await fetch(`${server.url}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
  const policy = htmlRes.headers.get('content-security-policy');
  assert.ok(policy.includes("script-src 'self'") && !policy.includes('unsafe-inline'));
  const html = await htmlRes.text();
  assert.ok(html.includes('./console-app.js'));
  const app = await (await fetch(`${server.url}/console-app.js`)).text();
  assert.ok(html.includes('<svg'));
  assert.equal(/https?:\/\//i.test(html), false, 'UI must contain zero external CDN URLs');
  assert.equal(html.includes(xssPayload), false);
  const escapeMatch = /function escapeHtml\(value\)\s*\{[\s\S]*?\n\s*\}/.exec(app);
  assert.ok(escapeMatch, 'escapeHtml helper must be defined in client');
  const escapeFn = new Function(`${escapeMatch[0]}; return escapeHtml;`)();
  const escapedXss = escapeFn(xssPayload);
  assert.equal(escapedXss.includes('<'), false);
  assert.equal(escapedXss.includes('>'), false);
  assert.ok(escapedXss.includes('&lt;script&gt;'));

  const pulse = await (await fetch(`${server.url}/api/pulse`)).json();
  assert.equal(pulse.memory.activeTopics,1);
  assert.equal(pulse.memory.archivedTopics,1);
  assert.equal(pulse.days.length,7);

  // 2. /api/overview
  const overview = await (await fetch(`${server.url}/api/overview`)).json();
  assert.equal(overview.schemaVersion, 37);
  assert.equal(overview.databases.length, 6);
  assert.ok(overview.databases.every(d => d.exists && d.bytes > 0));
  assert.deepEqual(overview.counts, {
    rooms: 1,
    conversations: 1,
    messages: 1,
    persons: 2,
    activePersonProfiles: 1,
    topics: 2,
    researchTasks: 2,
    scheduledReminders: 1,
    reminderHistory: 2,
    coordinatorTasks: 1,
    documents: 1,
    briefings: 1,
  });
  assert.equal(overview.latestTrending.date, '2026-12-09');
  assert.equal(overview.latestTrending.state, 'delivered');
  assert.equal(overview.latestBriefing.date, '2026-12-09');
  assert.equal(overview.latestBriefing.status, 'sent');

  // 3. /api/profiles
  const profiles = await (await fetch(`${server.url}/api/profiles`)).json();
  assert.equal(profiles.selfProfile.version, 3);
  assert.ok(profiles.selfProfile.content.includes('我是认真可靠的助手'));
  assert.equal(profiles.selfProfile.pending.length, 1);
  assert.equal(profiles.personProfiles.length, 2);
  const p1 = profiles.personProfiles.find(p => p.personId === 'person-1');
  assert.equal(p1.revision, 2);
  assert.equal(p1.stateCount, 1);
  assert.equal(p1.sourceCount, 2);
  assert.equal(p1.pendingCount, 1);
  assert.deepEqual(p1.displayNames, ['张三']);

  // 4. /api/topics (sorted newest first + query filter)
  const allTopics = await (await fetch(`${server.url}/api/topics?limit=150`)).json();
  assert.equal(allTopics.activeCount, 1);
  assert.equal(allTopics.archivedCount, 1);
  assert.deepEqual(allTopics.items.map(t=>t.id), ['topic-1']);
  const archived = await (await fetch(`${server.url}/api/topics?scope=archived`)).json();
  assert.equal(archived.total, 1);
  assert.equal(archived.items[0].id, 'topic-2');
  assert.equal(archived.items[0].archived, true);
  assert.equal(allTopics.limit, 100);
  const filteredTopics = await (await fetch(`${server.url}/api/topics?query=${encodeURIComponent('SQLite')}`)).json();
  assert.equal(filteredTopics.total, 1);
  assert.equal(filteredTopics.items[0].id, 'topic-1');
  const roomFiltered = await (await fetch(`${server.url}/api/topics?scope=all&query=group-888`)).json();
  assert.equal(roomFiltered.total, 2);

  // 5. /api/research & /api/research/:id
  const researchList = await (await fetch(`${server.url}/api/research`)).json();
  assert.equal(researchList.total, 2);
  assert.equal(researchList.items[0].id, researchId1);

  const detail1Res = await fetch(`${server.url}/api/research/${researchId1}`);
  assert.equal(detail1Res.status, 200);
  const detail1 = await detail1Res.json();
  assert.equal(detail1.truncated, true);
  assert.ok(Buffer.byteLength(detail1.reportMarkdown, 'utf8') <= 64 * 1024);
  assert.deepEqual(detail1.keywords, ['SQLite', 'Web']);

  if (symlinkCreated) {
    const detail2 = await (await fetch(`${server.url}/api/research/${researchId2}`)).json();
    assert.equal(detail2.reportMarkdown, null, 'symlinked report file must not be read');
  }

  // Invalid research IDs / path traversal / missing ID / unknown route
  const traversalRes = await fetch(`${server.url}/api/research/../etc`);
  assert.ok([400, 404].includes(traversalRes.status));
  const encodedTraversalRes = await fetch(`${server.url}/api/research/%2e%2e%2fetc`);
  assert.equal(encodedTraversalRes.status, 400);
  const invalidIdRes = await fetch(`${server.url}/api/research/bad-id`);
  assert.equal(invalidIdRes.status, 400);
  assert.equal(getResearchDetail(dataDir, '../etc'), undefined);
  const missingResearchRes = await fetch(`${server.url}/api/research/R${'f'.repeat(32)}`);
  assert.equal(missingResearchRes.status, 404);
  const unknownRouteRes = await fetch(`${server.url}/api/does-not-exist`);
  assert.equal(unknownRouteRes.status, 404);

  // 6. /api/tasks
  const tasks = await (await fetch(`${server.url}/api/tasks`)).json();
  assert.equal(tasks.coordinatorTasks.length, 1);
  assert.equal(tasks.coordinatorTasks[0].status, 'closed');
  assert.equal(tasks.coordinatorTasks[0].conclusionStatus, 'succeeded');
  assert.equal(tasks.coordinatorTasks[0].deliveryStatus, 'sent');
  assert.equal(tasks.reminders.length, 1);
  assert.equal(tasks.reminders[0].recurrence, 'daily');
  assert.equal(tasks.reminderHistory.length, 1, 'only 7-day history must be returned');
  assert.equal(tasks.reminderHistory[0].notificationId, 'notif-1');
  assert.equal(tasks.documents.length, 1);
  assert.equal(tasks.documents[0].fileName, 'design.md');

  // 7. /api/tokens (Beijing day grouping)
  const tokens = await (await fetch(`${server.url}/api/tokens?days=14`)).json();
  assert.equal(tokens.days.length, 2);
  assert.deepEqual(tokens.days.map(d => d.date), ['2026-12-08', '2026-12-09']);
  assert.equal(tokens.days[0].inputTokens, 1000);
  assert.equal(tokens.days[0].cacheHitRate, 0.5);
  assert.equal(tokens.days[1].inputTokens, 1000);
  assert.equal(tokens.days[1].cacheHitRate, 0.8);
  assert.equal(tokens.totals.calls, 2);
  assert.equal(tokens.totals.cacheReadTokens, 1300);

  // Verify zero secret leakage & zero DB mutation across all requests
  const allPayloads = JSON.stringify({ overview, profiles, allTopics, researchList, detail1, tasks, tokens });
  assert.equal(allPayloads.includes('sk-super-secret-do-not-leak'), false);
  assert.deepEqual(dbPaths.map(fileHash), beforeHashes, 'read-only console must never mutate SQLite files');
});

test('console-cli 参数解析校验端口与选项', () => {
  const parsed = parseConsoleCliArgs(['--host', '::1', '--port', '4400', '--data-dir', './tmp-data'], {}, '/work');
  assert.equal(parsed.host, '::1');
  assert.equal(parsed.port, 4400);
  assert.equal(parsed.dataDir, resolve('/work', './tmp-data'));
  assert.equal(parsed.help, false);

  assert.equal(parseConsoleCliArgs(['--help']).help, true);
  assert.throws(() => parseConsoleCliArgs(['--port', '70000']), /--port/);
  assert.throws(() => parseConsoleCliArgs(['--unknown']), /未知参数/);
});

test('getTokenMetrics 通过 SQLite json_extract 跳过大 blocks 与损坏行并保持统计一致', t => {
  const dataDir = makeTempDir(t, 'pa-console-json-extract-');
  mkdirSync(join(dataDir, 'diagnostics'), { recursive: true });
  const diagDb = new DatabaseSync(join(dataDir, 'diagnostics', 'index.sqlite'));
  t.after(() => {
    try { diagDb.close(); } catch {}
  });
  diagDb.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE calls (call_id TEXT PRIMARY KEY, job_id TEXT, task_id TEXT, trace_id TEXT NOT NULL, record_json TEXT NOT NULL);
  `);
  const largeBlocks = Array.from({ length: 200 }, (_, i) => ({
    hash: String(i).padStart(64, 'a'),
    bytes: 8192,
    count: 1,
  }));
  diagDb.prepare('INSERT INTO calls VALUES (?,?,?,?,?)').run(
    'call-big', null, null, 'trace-big',
    JSON.stringify({
      callId: 'call-big',
      createdAt: '2026-12-09T02:00:00Z',
      model: 'deepseek-chat',
      phase: 'response',
      billedUsage: null,
      usage: { input: 300, cacheRead: 700, cacheWrite: 0, output: 120, totalTokens: 1120 },
      contextCalibration: { version: 2, key: 'b'.repeat(64), footprint: { bytes: 1638400, blocks: largeBlocks } },
    }),
  );
  // Malformed JSON row and array row must be safely skipped by json_valid/json_type.
  diagDb.prepare('INSERT INTO calls VALUES (?,?,?,?,?)').run('call-bad', null, null, 'trace-bad', '{broken');
  diagDb.prepare('INSERT INTO calls VALUES (?,?,?,?,?)').run('call-arr', null, null, 'trace-arr', '[1,2,3]');
  diagDb.close();

  const metrics = getTokenMetrics(dataDir, 14);
  assert.equal(metrics.days.length, 1);
  assert.equal(metrics.days[0].date, '2026-12-09');
  assert.equal(metrics.days[0].calls, 1);
  assert.equal(metrics.days[0].inputTokens, 1000);
  assert.equal(metrics.days[0].outputTokens, 120);
  assert.equal(metrics.days[0].cacheReadTokens, 700);
  assert.equal(metrics.totals.cacheHitRate, 0.7);
});

test('设备审批在读取数据前生效，编号不能代替凭证，撤销后立即失效', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pa-console-device-'));
  const stateDir = join(root,'devices');
  const dataDir = join(root,'pa');
  const origin = 'https://console.example';
  const server = await startConsoleServer({ dataDir, pairing: { origin, stateDir }, port: 0 });
  const admin = new ConsoleDevices(stateDir);
  t.after(async () => {
    admin.close();
    await server.close();
    assert.equal(resolve(tmpdir()),resolve(root,'..'));
    rmSync(root, { recursive:true });
  });
  const call = (path, method='GET', cookie='', from=origin) => new Promise((resolve,reject) => {
    const req = request(server.url + path, {
      method, headers: { Host:'console.example', Origin:from, Cookie:cookie, 'X-PA-Console':'1' },
    }, res => {
      let body='';
      res.on('data',chunk=>{body+=chunk});
      res.on('end',()=>resolve({status:res.statusCode, body, cookie:res.headers['set-cookie']?.[0]}));
    });
    req.on('error',reject);
    req.end();
  });
  for (const route of ['overview','pulse','topics','research','research/R123','profiles','tasks','tokens']) {
    assert.equal((await call('/api/'+route)).status,401);
  }
  assert.equal((await call('/device','POST','','https://other.example')).status,403);
  const pair = await call('/device','POST');
  assert.equal(pair.status,201);
  assert.ok(['HttpOnly','Secure','SameSite=Strict','Path=/pa/'].every(attr=>pair.cookie.includes(attr)));
  const cookie = pair.cookie.split(';')[0];
  const {id} = JSON.parse(pair.body);
  assert.equal((await call('/api/overview','GET',cookie)).status,401);
  assert.ok(admin.approve(id));
  assert.equal((await call('/api/overview','GET','__Secure-pa-device='+id)).status,401);
  assert.equal((await call('/api/overview','GET',cookie)).status,200);
  assert.equal((await call('/api/overview','POST',cookie)).status,405);
  assert.equal((await call('/device','DELETE',cookie)).status,200);
  assert.equal((await call('/api/overview','GET',cookie)).status,401);
  assert.equal(existsSync(dataDir),false);
});
