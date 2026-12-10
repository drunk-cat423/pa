import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ConversationStore } from '../dist/store.js';
import { ReminderService } from '../dist/reminder-service.js';
import { openConversation } from '../dist/runtime.js';
import { nextRecurrenceMs, REMINDER_RECEIPT_RETENTION_MS } from '../dist/work-ledger-store.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-reminder-recurrence-'));
  const path = join(dir, 'pa.sqlite');
  const store = new ConversationStore(path);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
  const dmRoute = { channel: 'qq', accountId: 'bot', roomId: 'dm-alice', roomType: 'private' };
  const dmOtherRoute = { channel: 'qq', accountId: 'bot', roomId: 'dm-alice-2', roomType: 'private' };
  const groupRoute = { channel: 'qq', accountId: 'bot', roomId: 'group-1', roomType: 'group' };
  const dmConv = store.ensureConversation('dm-alice', join(dir, 'dm.jsonl'), dmRoute);
  const dmOtherConv = store.ensureConversation('dm-alice-2', join(dir, 'dm2.jsonl'), dmOtherRoute);
  const groupConv = store.ensureConversation('group-1', join(dir, 'group.jsonl'), groupRoute);
  store.recordInbound(dmConv.id, 'dm source', { eventId: 'e1', senderId: 'alice', modelInputText: 'dm source' });
  store.recordInbound(dmOtherConv.id, 'dm2 source', { eventId: 'e2', senderId: 'alice', modelInputText: 'dm2 source' });
  store.recordInbound(groupConv.id, 'group source', { eventId: 'e3', senderId: 'alice', modelInputText: 'group source' });
  store.recordInbound(groupConv.id, 'bob group', { eventId: 'e4', senderId: 'bob', modelInputText: 'bob group' });
  store.configurePersons([
    { id: 'person-alice', bindings: [
      { route: dmRoute, senderId: 'alice' },
      { route: dmOtherRoute, senderId: 'alice' },
      { route: groupRoute, senderId: 'alice' },
    ] },
    { id: 'person-bob', bindings: [{ route: groupRoute, senderId: 'bob' }] },
  ]);
  const dmMsg = store.externalMessage(dmConv.id, 'e1').id;
  const dmOtherMsg = store.externalMessage(dmOtherConv.id, 'e2').id;
  const groupMsg = store.externalMessage(groupConv.id, 'e3').id;
  const bobGroupMsg = store.externalMessage(groupConv.id, 'e4').id;
  const services = [];
  t.after(async () => {
    await Promise.all(services.map(s => s.close()));
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, path, store, db, dmRoute, dmOtherRoute, groupRoute,
    dmConv, dmOtherConv, groupConv, dmMsg, dmOtherMsg, groupMsg, bobGroupMsg,
    service(send, clock = () => Date.now(), allowed = () => [dmRoute, groupRoute]) {
      const s = new ReminderService({ dataDir: dir }, allowed, (_r, op) => op(), send, err => { throw err; }, clock);
      services.push(s);
      return s;
    },
  };
}

test('nextRecurrenceMs 按北京时间精确推进 daily/weekdays/weekly/monthly', () => {
  const ms = iso => Date.parse(iso);
  // daily
  assert.equal(
    nextRecurrenceMs(ms('2026-05-01T09:30:00+08:00'), ms('2026-05-01T09:30:01+08:00'), 'daily'),
    ms('2026-05-02T09:30:00+08:00'),
  );
  // daily catches up past nowMs
  assert.equal(
    nextRecurrenceMs(ms('2026-05-01T09:30:00+08:00'), ms('2026-05-05T10:00:00+08:00'), 'daily'),
    ms('2026-05-06T09:30:00+08:00'),
  );
  // weekdays: 2026-05-01 is Friday -> Monday 2026-05-04
  assert.equal(
    nextRecurrenceMs(ms('2026-05-01T09:00:00+08:00'), ms('2026-05-01T09:00:01+08:00'), 'weekdays'),
    ms('2026-05-04T09:00:00+08:00'),
  );
  // weekdays: Monday -> Tuesday
  assert.equal(
    nextRecurrenceMs(ms('2026-05-04T09:00:00+08:00'), ms('2026-05-04T09:00:00+08:00'), 'weekdays'),
    ms('2026-05-05T09:00:00+08:00'),
  );
  // weekly
  assert.equal(
    nextRecurrenceMs(ms('2026-05-01T09:00:00+08:00'), ms('2026-05-01T09:00:01+08:00'), 'weekly'),
    ms('2026-05-08T09:00:00+08:00'),
  );
  // monthly: Jan 31 -> Feb 28 (non-leap) and Feb 29 (leap)
  assert.equal(
    nextRecurrenceMs(ms('2026-01-31T09:00:00+08:00'), ms('2026-01-31T09:00:01+08:00'), 'monthly'),
    ms('2026-02-28T09:00:00+08:00'),
  );
  assert.equal(
    nextRecurrenceMs(ms('2024-01-31T09:00:00+08:00'), ms('2024-01-31T09:00:01+08:00'), 'monthly'),
    ms('2024-02-29T09:00:00+08:00'),
  );
  // monthly when nowMs already passed Feb 28 -> Mar 31
  assert.equal(
    nextRecurrenceMs(ms('2026-01-31T09:00:00+08:00'), ms('2026-02-28T10:00:00+08:00'), 'monthly'),
    ms('2026-03-31T09:00:00+08:00'),
  );
});

test('周期提醒送达后自动排下一轮、写7天历史、支持最新通知取消及有界清理', t => {
  const f = fixture(t);
  const ledger = f.store.workLedger;
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version, 33);
  assert.equal(f.db.prepare("SELECT version FROM maintenance_contracts WHERE domain='work-ledger'").get().version, 2);

  const dueAt = Date.now() + 3_600_000;
  const dueIso = new Date(dueAt).toISOString();
  const recurring = ledger.createReminder(f.dmConv.id, f.dmMsg, {
    key: 'daily-meds', goal: '吃维生素', remindAt: dueIso, timezone: 'Asia/Shanghai', recurrence: 'daily',
  });
  assert.equal(recurring.recurrence, 'daily');
  // Idempotency checks recurrence mismatch too
  assert.throws(() => ledger.createReminder(f.dmConv.id, f.dmMsg, {
    key: 'daily-meds', goal: '吃维生素', remindAt: dueIso, timezone: 'Asia/Shanghai', recurrence: 'weekly',
  }), /幂等键/);

  // Cycle 1 delivery
  const lease1 = ledger.claimDue(dueAt, [f.dmRoute]);
  assert.ok(lease1);
  const n1 = ledger.completeReminder(lease1, dueAt, [f.dmRoute]);
  ledger.beginNotification(n1.id, dueAt, [f.dmRoute]);
  const sent1 = ledger.ackNotification(n1.id, 'sent', dueAt + 500, 'ext-1');
  assert.equal(sent1.status, 'sent');

  const after1 = ledger.getReminder(f.dmConv.id, f.dmMsg, recurring.id);
  assert.equal(after1.status, 'scheduled');
  assert.equal(after1.version, 2);
  assert.equal(after1.recurrence, 'daily');
  assert.equal(after1.notificationStatus, undefined);
  const expectedNext = nextRecurrenceMs(dueAt, dueAt + 500, 'daily');
  assert.equal(Date.parse(after1.remindAt), expectedNext);
  assert.equal(f.db.prepare('SELECT status FROM work_notifications WHERE id=?').get(n1.id).status, 'sent');
  assert.ok(f.db.prepare("SELECT 1 FROM work_events WHERE work_id=? AND event_type='recurrence_scheduled'").get(recurring.id));
  const hist = f.db.prepare('SELECT * FROM work_reminder_history WHERE notification_id=?').get(n1.id);
  assert.ok(hist);
  assert.equal(hist.recurrence, 'daily');
  assert.equal(hist.expires_at, dueAt + 500 + REMINDER_RECEIPT_RETENTION_MS);

  // Cycle 2: claim & complete creates a second notification cleanly, then cancel while queued picks latest
  const lease2 = ledger.claimDue(expectedNext, [f.dmRoute]);
  assert.ok(lease2);
  const n2 = ledger.completeReminder(lease2, expectedNext, [f.dmRoute]);
  assert.notEqual(n2.id, n1.id);
  const cancelled = ledger.cancelReminder(f.dmConv.id, f.dmMsg, recurring.id, lease2.version);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.notificationStatus, 'rejected');

  // Once reminder also records 7-day history and purges in bounded batches of 100
  const once = ledger.createReminder(f.dmConv.id, f.dmMsg, {
    key: 'once-item', goal: '一次任务', remindAt: new Date(Date.now() + 7_200_000).toISOString(), timezone: 'Asia/Shanghai',
  });
  assert.equal(once.recurrence, 'once');
  const onceLease = ledger.claimDue(Date.now() + 7_200_000, [f.dmRoute]);
  const onceN = ledger.completeReminder(onceLease, Date.now() + 7_200_000, [f.dmRoute]);
  ledger.beginNotification(onceN.id, Date.now() + 7_200_000, [f.dmRoute]);
  ledger.ackNotification(onceN.id, 'sent', Date.now() + 7_200_100, 'ext-once');
  assert.equal(f.db.prepare('SELECT count(*) n FROM work_items WHERE id=?').get(once.id).n, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM work_reminder_history WHERE notification_id=?').get(onceN.id).n, 1);

  const purgeAt = Date.now() + 100_000_000_000;
  const insertHist = f.db.prepare('INSERT INTO work_reminder_history VALUES(?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < 99; i++) {
    insertHist.run(`h-${i}`, `w-${i}`, 'person-alice', 'g', dueAt, JSON.stringify(f.dmRoute), 'once', dueAt, purgeAt - 1);
  }
  // Total expired = 99 + n1 + onceN = 101 history rows (+ 1 once receipt = 102)
  assert.equal(ledger.purgeExpiredReceipts(purgeAt), 101); // 1 receipt + 100 history
  assert.equal(ledger.purgeExpiredReceipts(purgeAt), 1);   // remaining 1 history
});

test('updateReminder 校验与跨房间权限边界，list_reminders 跨室与7天历史过滤', t => {
  const f = fixture(t);
  const ledger = f.store.workLedger;
  const dmWork = ledger.createReminder(f.dmConv.id, f.dmMsg, {
    key: 'dm-1', goal: '私聊提醒', remindAt: new Date(Date.now() + 3_600_000).toISOString(), timezone: 'Asia/Shanghai',
  });
  const groupWork = ledger.createReminder(f.groupConv.id, f.groupMsg, {
    key: 'grp-1', goal: '群提醒', remindAt: new Date(Date.now() + 3_600_000).toISOString(), timezone: 'Asia/Shanghai',
  });

  // Group cannot see/edit DM or update without permission
  assert.throws(() => ledger.updateReminder(f.groupConv.id, f.groupMsg, dmWork.id, dmWork.version, { goal: '改' }), /不存在/);
  assert.throws(() => ledger.updateReminder(f.groupConv.id, f.bobGroupMsg, groupWork.id, groupWork.version, { goal: '改' }), /不存在/);
  // Validation errors
  assert.throws(() => ledger.updateReminder(f.dmConv.id, f.dmMsg, dmWork.id, dmWork.version, {}), /至少提供/);
  assert.throws(() => ledger.updateReminder(f.dmConv.id, f.dmMsg, dmWork.id, dmWork.version, { remindAt: new Date(Date.now() - 1000).toISOString() }), /晚于当前/);
  assert.throws(() => ledger.updateReminder(f.dmConv.id, f.dmMsg, dmWork.id, dmWork.version, { goal: '   ' }), /事项/);
  assert.throws(() => ledger.updateReminder(f.dmConv.id, f.dmMsg, dmWork.id, 999, { goal: '新内容' }), /版本/);

  // DM can update group reminder (without migrating route!)
  const newTime = new Date(Date.now() + 10_800_000).toISOString();
  const updatedGroup = ledger.updateReminder(f.dmConv.id, f.dmMsg, groupWork.id, groupWork.version, {
    remindAt: newTime, goal: '群提醒改期', recurrence: 'weekly',
  });
  assert.equal(updatedGroup.goal, '群提醒改期');
  assert.equal(updatedGroup.recurrence, 'weekly');
  assert.equal(updatedGroup.version, groupWork.version + 1);
  assert.deepEqual(updatedGroup.sourceRoute, f.groupRoute);

  // Send dmSentWork & gSentWork at an earlier due time than dmWork & groupWork so claimDue claims only the sent ones
  const sentDue = Date.now() + 1_800_000;
  const dmSentWork = ledger.createReminder(f.dmConv.id, f.dmMsg, {
    key: 'dm-sent', goal: '私聊已发', remindAt: new Date(sentDue).toISOString(), timezone: 'Asia/Shanghai',
  });
  const gSentWork = ledger.createReminder(f.groupConv.id, f.groupMsg, {
    key: 'grp-sent', goal: '群已发', remindAt: new Date(sentDue + 50).toISOString(), timezone: 'Asia/Shanghai',
  });
  assert.ok(dmSentWork.id && gSentWork.id);
  const l1 = ledger.claimDue(sentDue, [f.dmRoute, f.groupRoute]);
  assert.equal(l1?.workId, dmSentWork.id);
  const n1 = ledger.completeReminder(l1, sentDue, [f.dmRoute]);
  ledger.beginNotification(n1.id, sentDue, [f.dmRoute]);
  ledger.ackNotification(n1.id, 'sent', sentDue + 100, 'ext-dm');
  const l2 = ledger.claimDue(sentDue + 50, [f.dmRoute, f.groupRoute]);
  assert.equal(l2?.workId, gSentWork.id);
  const n2 = ledger.completeReminder(l2, sentDue + 50, [f.groupRoute]);
  ledger.beginNotification(n2.id, sentDue + 50, [f.groupRoute]);
  ledger.ackNotification(n2.id, 'sent', sentDue + 200, 'ext-grp');

  // Insert an expired history item to confirm filtering
  f.db.prepare('INSERT INTO work_reminder_history VALUES(?,?,?,?,?,?,?,?,?)')
    .run('expired-n', 'expired-w', 'person-alice', '已过期', sentDue, JSON.stringify(f.dmRoute), 'once', sentDue - 1000, sentDue + 50);

  const svc = f.service(async () => ({ status: 'rejected' }), () => sentDue + 300);
  const dmDefault = svc.context(f.dmConv.id, f.dmMsg).execute('list_reminders', { includeRecentSent: true });
  assert.deepEqual(dmDefault.items.map(i => i.id), [dmWork.id]);
  assert.deepEqual(dmDefault.recentSent.map(i => i.goal), ['私聊已发']);

  const dmAll = svc.context(f.dmConv.id, f.dmMsg).execute('list_reminders', { scope: 'all', includeRecentSent: true });
  assert.equal(dmAll.items.length, 2);
  assert.ok(dmAll.items.some(i => i.id === groupWork.id && i.roomType === 'group'));
  assert.ok(dmAll.items.some(i => i.id === dmWork.id && i.roomType === 'private'));
  assert.deepEqual(dmAll.recentSent.map(i => i.goal), ['群已发', '私聊已发']);

  // Group strictly stays within current group even with scope='all'
  const grpList = svc.context(f.groupConv.id, f.groupMsg).execute('list_reminders', { scope: 'all', includeRecentSent: true });
  assert.deepEqual(grpList.items.map(i => i.id), [groupWork.id]);
  assert.deepEqual(grpList.recentSent.map(i => i.goal), ['群已发']);
});

test('rejected 有界退避重试最多2次，uncertain 与权限变更永不重试', async t => {
  const f = fixture(t);
  const ledger = f.store.workLedger;
  const t0 = Date.now() + 60_000;
  const t1w = t0 + 1_000_000;
  const w1 = ledger.createReminder(f.dmConv.id, f.dmMsg, {
    key: 'retry-ok', goal: '第3次成功', remindAt: new Date(t1w).toISOString(), timezone: 'Asia/Shanghai',
  });
  const w2 = ledger.createReminder(f.dmConv.id, f.dmMsg, {
    key: 'retry-fail', goal: '第3次仍拒', remindAt: new Date(t0).toISOString(), timezone: 'Asia/Shanghai',
  });
  const w3 = ledger.createReminder(f.dmConv.id, f.dmMsg, {
    key: 'uncertain-no-retry', goal: '未知不重发', remindAt: new Date(t0).toISOString(), timezone: 'Asia/Shanghai',
  });

  const l2 = ledger.claimDue(t0, [f.dmRoute]);
  const n2 = ledger.completeReminder(l2, t0, [f.dmRoute]);
  const l3 = ledger.claimDue(t0, [f.dmRoute]);
  const n3 = ledger.completeReminder(l3, t0, [f.dmRoute]);

  // uncertain: never retried
  ledger.beginNotification(n3.id, t0, [f.dmRoute]);
  const uRes = ledger.ackNotification(n3.id, 'uncertain', t0 + 10);
  assert.equal(uRes.status, 'uncertain');
  assert.equal(f.db.prepare('SELECT count(*) n FROM work_notification_retries WHERE notification_id=?').get(n3.id).n, 0);

  // w2: 3 consecutive rejections -> 1st (+60s), 2nd (+300s), 3rd terminal rejected
  ledger.beginNotification(n2.id, t0, [f.dmRoute]);
  const r1 = ledger.ackNotification(n2.id, 'rejected', t0 + 100);
  assert.equal(r1.status, 'queued');
  assert.equal(f.db.prepare('SELECT retry_count FROM work_notification_retries WHERE notification_id=?').get(n2.id).retry_count, 1);
  // Not due before +60_000
  assert.ok(!ledger.listPendingNotifications(20, t0 + 60_099).some(n => n.id === n2.id));
  // nextWakeDelayMs reflects retry backoff (not 50ms) when only waiting on retry
  assert.ok(ledger.nextWakeDelayMs(t0 + 50_000, true) > 50);

  // Move past 60s -> 2nd rejection
  const t1 = t0 + 60_100;
  assert.ok(ledger.listPendingNotifications(20, t1).some(n => n.id === n2.id));
  ledger.beginNotification(n2.id, t1, [f.dmRoute]);
  const r2 = ledger.ackNotification(n2.id, 'rejected', t1);
  assert.equal(r2.status, 'queued');
  assert.equal(f.db.prepare('SELECT retry_count FROM work_notification_retries WHERE notification_id=?').get(n2.id).retry_count, 2);
  assert.ok(!ledger.listPendingNotifications(20, t1 + 299_999).some(n => n.id === n2.id));

  // Move past 300s -> 3rd rejection is terminal
  const t2 = t1 + 300_000;
  assert.ok(ledger.listPendingNotifications(20, t2).some(n => n.id === n2.id));
  ledger.beginNotification(n2.id, t2, [f.dmRoute]);
  const r3 = ledger.ackNotification(n2.id, 'rejected', t2);
  assert.equal(r3.status, 'rejected');
  assert.ok(!ledger.listPendingNotifications(20, t2 + 1_000_000).some(n => n.id === n2.id));

  // ReminderService fake-clock test for w1: fail twice then succeed on 3rd attempt
  let clock = t1w;
  let attempts = 0;
  const svc = f.service(async () => {
    attempts++;
    return attempts < 3 ? { status: 'rejected' } : { status: 'sent', externalMessageId: 'ok-3' };
  }, () => clock, () => [f.dmRoute]);
  svc.poll();
  await svc.wait();
  assert.equal(attempts, 1);
  clock += 60_000;
  svc.poll();
  await svc.wait();
  assert.equal(attempts, 2);
  clock += 300_000;
  svc.poll();
  await svc.wait();
  assert.equal(attempts, 3);
  assert.equal(f.db.prepare('SELECT count(*) n FROM work_items WHERE id=?').get(w1.id).n, 0);
});

test('runtime 接线 update_reminder 返回更新回执后结束本轮并带确认语', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-update-runtime-'));
  const requests = [], runtimes = [], errors = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      requests.push(body);
      const delta = requests.length === 1
        ? {
          role: 'assistant',
          tool_calls: [{
            index: 0, id: 'call-upd', type: 'function',
            function: { name: 'update_reminder', arguments: JSON.stringify({ id: 'w-1', goal: '改后事项' }) },
          }],
        }
        : {
          role: 'assistant',
          content: JSON.parse(body.messages.findLast(m => m.role === 'tool').content.split('\n').at(-1)).confirmation,
        };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [value, finish] of [[delta, null], [{}, delta.tool_calls ? 'tool_calls' : 'stop']]) {
        res.write(`data: ${JSON.stringify({ id: 'fix', choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    } catch (e) { errors.push(e); res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await Promise.allSettled(runtimes.map(r => r.close()));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const runtime = await openConversation({
    cwd: dir, dataDir: join(dir, 'data'), provider: 'fixture', model: 'fixture', apiKey: 'k',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, contextWindow: 131072, maxOutputTokens: 1024, timeoutMs: 5000,
  }, 'upd-conv', { enableSearch: true });
  runtimes.push(runtime);
  const answer = await runtime.prompt('把提醒改成改后事项', {
    runId: 'upd-run',
    companionTools: {
      prepareTurn: plan => ({ prepared: true, mode: plan.mode, saved: [] }),
      readHistory: () => [],
      reminders: {
        execute(name, params) {
          assert.equal(name, 'update_reminder');
          return {
            id: params.id,
            goal: params.goal,
            remindAt: '2026-12-31T09:00:00+08:00',
            updated: true,
            confirmation: '已更新提醒：北京时间 2026-12-31 09:00:00，在原私聊提醒你「改后事项」。默认提醒一次。',
          };
        },
      },
    },
  });
  assert.match(answer, /已更新提醒.*改后事项/);
  assert.equal(requests.length, 2);
});
