import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectStatus } from '../scripts/ops/server-status.mjs';
import { documentsPlan, planStorage, pruneStorage } from '../scripts/deployment/pa-storage.mjs';
import {
  buildRemotePrecheckScript,
  buildRemoteRollbackScript,
  buildRemoteStageScript,
  buildRemoteSwitchScript,
  executeSwitchAndVerify,
  parseDeployArgs,
  planDeployment,
  verifyChecksumLine,
} from '../scripts/ops/deploy-release.mjs';

function createOpsFixture(t, { codexReadRaw = null } = {}) {
  const parent = resolve(tmpdir());
  const dir = mkdtempSync(join(parent, 'pa-ops-b3-'));
  const current = join(dir, 'a'.repeat(40));
  const now = Date.parse('2026-12-09T12:00:00Z');
  const at = new Date(now).toISOString();
  mkdirSync(current);
  mkdirSync(join(dir, 'qq-service'));
  mkdirSync(join(dir, 'diagnostics'));

  const status = {
    state: 'sent',
    pid: 42,
    updatedAt: at,
    reminders: { started: true, failed: false },
    research: { failed: false },
    persistence: [{ room: 'r1', status: 'ready' }],
  };
  writeFileSync(join(dir, 'qq-service/status.json'), JSON.stringify(status));

  const db = new DatabaseSync(join(dir, 'pa.sqlite'));
  db.exec(`PRAGMA user_version=34;
    CREATE TABLE channel_tasks(id,status,created_at,updated_at);
    CREATE TABLE deliveries(status,created_at);
    CREATE TABLE research_tasks(id,status,created_at,updated_at);
    CREATE TABLE research_attempts(status,created_at);
    CREATE TABLE auto_memory_jobs(id,status,pipeline,created_at,lease_until);
    CREATE TABLE auto_memory_recoveries(failed_job_id,attempt,due_at,replacement_job_id);
    CREATE TABLE auto_memory_job_deferrals(job_id);
    CREATE TABLE auto_memory_job_retirements(job_id);
    CREATE TABLE auto_memory_legacy_isolations(job_id);`);

  const diag = new DatabaseSync(join(dir, 'diagnostics/index.sqlite'));
  diag.exec('PRAGMA user_version=1; CREATE TABLE calls(call_id,record_json); CREATE TABLE events(id,call_id,event_json);');

  const openDbs = [db, diag];
  t.after(() => {
    for (const handle of openDbs) {
      try { handle.close(); } catch {}
    }
    const target = resolve(dir);
    assert.ok(target.startsWith(parent + sep));
    rmSync(target, { recursive: true, force: true });
  });

  const system = {
    command: (_command, args) => {
      if (args[1] === 'pa-codex-read.service') return typeof codexReadRaw === 'function' ? codexReadRaw() : codexReadRaw;
      if (args[1]?.endsWith('.timer')) {
        return 'ActiveState=active\nUnitFileState=enabled\nNextElapseUSecRealtime=later\nLastTriggerUSec=earlier';
      }
      if (args.includes('Result') || (args.includes('-p') && args.includes('ExecMainStatus'))) {
        return 'Result=success\nExecMainStatus=0\nActiveState=inactive';
      }
      return 'MainPID=42\nNRestarts=0\nMemoryCurrent=1000000\nMemoryHigh=100000000\nMemoryMax=200000000\nActiveState=active\nSubState=running\nControlGroup=/system.slice/pa.service';
    },
    readText: (p) => (p.endsWith('meminfo')
      ? 'MemAvailable: 1048576 kB'
      : p.endsWith('memory.events')
        ? 'high 0\nmax 0\noom 0\noom_kill 0'
        : 'anon 1000\nfile 2000\ninactive_file 1000'),
    statfs: () => ({ blocks: 40 * 1024, bsize: 1024 * 1024, bavail: 30 * 1024 }),
    journal: () => '',
  };

  return {
    dir,
    current,
    now,
    at,
    status,
    openDbs,
    writeStatus: () => writeFileSync(join(dir, 'qq-service/status.json'), JSON.stringify(status)),
    collect: (overrides = {}) => collectStatus({ dataDir: dir, current, now, system, ...overrides }),
  };
}

test('server-status 向后兼容缺失 Batch 3 组件并准确检测晨报、文档配额与 codexRead 状态', (t) => {
  let codexReadState = null;
  const f = createOpsFixture(t, { codexReadRaw: () => codexReadState });

  // 1. Without any Batch 3 artifacts -> zero findings, backward-compatible defaults.
  const baseline = f.collect();
  assert.equal(baseline.version, 1);
  assert.equal(baseline.complete, true);
  assert.equal(baseline.ok, true);
  assert.deepEqual(baseline.findings, []);
  assert.deepEqual(baseline.briefing, { status: 'not_configured' });
  assert.deepEqual(baseline.documents, { present: false, count: 0, totalBytes: 0, quotaBytes: 536870912 });
  assert.deepEqual(baseline.services.codexRead, { installed: false });

  // 2. Installed but disabled & inactive codexRead emits no finding; enabled & inactive emits codex_read_inactive.
  codexReadState = 'LoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\nSubState=dead\nMainPID=0\nNRestarts=0';
  const disabledReport = f.collect();
  assert.equal(disabledReport.services.codexRead.installed, true);
  assert.equal(disabledReport.ok, true);

  codexReadState = 'LoadState=loaded\nUnitFileState=enabled\nActiveState=inactive\nSubState=dead\nMainPID=0\nNRestarts=2';
  const inactiveReport = f.collect();
  assert.equal(inactiveReport.complete, true);
  assert.equal(inactiveReport.ok, false);
  assert.equal(inactiveReport.findings.find((x) => x.code === 'codex_read_inactive')?.severity, 'attention');

  codexReadState = 'LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nSubState=running\nMainPID=99\nNRestarts=0';

  // 3. Healthy briefing.sqlite (old >24h uncertain ignored) + statusFile.briefing + documents below quota.
  f.status.briefing = {
    enabled: true,
    started: true,
    running: false,
    failed: false,
    time: '08:30',
    latestDate: '2026-12-09',
    latestStatus: 'sent',
  };
  f.writeStatus();

  const briefingDb = new DatabaseSync(join(f.dir, 'briefing.sqlite'));
  f.openDbs.push(briefingDb);
  briefingDb.exec(`CREATE TABLE briefing_editions(
    id TEXT PRIMARY KEY, date TEXT NOT NULL, route_key TEXT NOT NULL, manual INTEGER NOT NULL,
    status TEXT NOT NULL, text TEXT NOT NULL, summary_text TEXT NOT NULL,
    external_message_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );`);
  briefingDb.prepare('INSERT INTO briefing_editions VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('old-u', '2026-12-06', 'qq:private:1', 0, 'uncertain', 't', 's', null, f.now - 72 * 3600000, f.now - 72 * 3600000);
  briefingDb.prepare('INSERT INTO briefing_editions VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('today-s', '2026-12-09', 'qq:private:1', 0, 'sent', 't', 's', 'msg-1', f.now - 1000, f.now - 1000);

  const docsDir = join(f.dir, 'documents');
  mkdirSync(docsDir);
  const docsDb = new DatabaseSync(join(docsDir, 'documents.sqlite'));
  f.openDbs.push(docsDb);
  docsDb.exec('CREATE TABLE documents(doc_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL);');
  const shaA = '1'.repeat(64);
  docsDb.prepare('INSERT INTO documents VALUES (?, ?)').run('doc1', shaA);
  writeFileSync(join(docsDir, `${shaA}.bin`), Buffer.alloc(128, 1));
  // Symlink inside documents dir must not crash or inflate regular-file count.
  try { symlinkSync(join(docsDir, `${shaA}.bin`), join(docsDir, 'ignored-link.bin')); } catch {}

  const healthyBefore = [
    createHash('sha256').update(readFileSync(join(f.dir, 'briefing.sqlite'))).digest('hex'),
    createHash('sha256').update(readFileSync(join(docsDir, 'documents.sqlite'))).digest('hex'),
  ];
  const healthy = f.collect();
  assert.equal(healthy.ok, true);
  assert.equal(healthy.briefing.status, 'ok');
  assert.equal(healthy.briefing.latestDate, '2026-12-09');
  assert.equal(healthy.briefing.latestStatus, 'sent');
  assert.equal(healthy.briefing.uncertain, 0);
  assert.equal(healthy.briefing.rejected, 0);
  assert.equal(healthy.documents.present, true);
  assert.equal(healthy.documents.count, 1);
  assert.ok(healthy.documents.totalBytes >= 128);
  assert.deepEqual(
    [
      createHash('sha256').update(readFileSync(join(f.dir, 'briefing.sqlite'))).digest('hex'),
      createHash('sha256').update(readFileSync(join(docsDir, 'documents.sqlite'))).digest('hex'),
    ],
    healthyBefore,
  );

  // 4. Recent 24h uncertain/rejected briefing + documents quota high trigger attention findings.
  briefingDb.prepare('INSERT INTO briefing_editions VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('recent-u', '2026-12-09', 'qq:private:2', 0, 'uncertain', 't', 's', null, f.now - 500, f.now - 500);
  briefingDb.prepare('INSERT INTO briefing_editions VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('recent-r', '2026-12-09', 'qq:private:3', 0, 'rejected', 't', 's', null, f.now - 400, f.now - 400);

  const alertReport = f.collect({ documentsQuotaBytes: 128 });
  assert.equal(alertReport.complete, true);
  assert.equal(alertReport.ok, false);
  assert.equal(alertReport.briefing.uncertain, 1);
  assert.equal(alertReport.briefing.rejected, 1);
  assert.ok(alertReport.findings.some((x) => x.code === 'briefing_delivery_uncertain' && x.severity === 'attention'));
  assert.ok(alertReport.findings.some((x) => x.code === 'briefing_delivery_rejected' && x.severity === 'attention'));
  assert.ok(alertReport.findings.some((x) => x.code === 'documents_quota_high' && x.severity === 'attention'));

  // 5. Unreadable briefing.sqlite is handled cleanly without throwing or marking incomplete.
  briefingDb.close();
  writeFileSync(join(f.dir, 'briefing.sqlite'), 'not-a-sqlite-file');
  const corruptReport = f.collect();
  assert.equal(corruptReport.complete, true);
  assert.equal(corruptReport.briefing.status, 'unreadable');
});

function createStorageFixture(t) {
  const parent = resolve(tmpdir());
  const dir = mkdtempSync(join(parent, 'pa-storage-docs-'));
  const snapshots = join(dir, 'snapshots');
  const releases = join(dir, 'releases');
  const data = join(dir, 'data');
  const releaseSha = 'b'.repeat(40);
  const currentRelease = join(releases, releaseSha);
  const snapDir = join(snapshots, '20261209T000000000Z-bbbbbbbbbbbb');

  mkdirSync(snapshots);
  mkdirSync(releases);
  mkdirSync(data);
  mkdirSync(currentRelease);
  mkdirSync(snapDir);

  const snapFiles = ['data.tar.gz', 'source.tar.gz', 'pa.env', 'pa.service'];
  const fileHashes = {};
  for (const name of snapFiles) {
    const p = join(snapDir, name);
    writeFileSync(p, `fixture-${name}`);
    fileHashes[name] = createHash('sha256').update(`fixture-${name}`).digest('hex');
  }
  writeFileSync(
    join(snapDir, 'manifest.json'),
    JSON.stringify({
      formatVersion: 1,
      completedAt: '2026-12-09T00:00:00.000Z',
      release: releaseSha,
      schemaVersion: 33,
      checkpoint: null,
      files: fileHashes,
    }),
  );

  const openDbs = [];
  t.after(() => {
    for (const handle of openDbs) {
      try { handle.close(); } catch {}
    }
    const target = resolve(dir);
    assert.ok(target.startsWith(parent + sep));
    rmSync(target, { recursive: true, force: true });
  });

  const paths = {
    snapshots,
    releases,
    current: currentRelease,
    data,
    env: join(dir, 'pa.env'),
    unit: join(dir, 'pa.service'),
    service: 'pa.service',
    proc: join(dir, 'proc'),
  };
  const probe = {
    async health() { return { activeState: 'active', subState: 'running', mainPid: 1234 }; },
    async pidRunning(pid) { return pid === 1234; },
    async cwd() { return currentRelease; },
    async pids() { return [1234]; },
  };
  return { dir, data, paths, probe, openDbs };
}

test('pa-storage 识别并安全清理过期孤立文档资产，保留数据库引用及宽限期内文件且拒绝符号链接', async (t) => {
  const f = createStorageFixture(t);
  const now = Date.parse('2026-12-09T12:00:00Z');

  // 1. Missing <dataDir>/documents returns empty plan and never creates directory.
  const absent = await documentsPlan(f.paths, { now });
  assert.deepEqual(absent, {
    present: false,
    totalBytes: 0,
    quotaBytes: 536870912,
    overQuota: false,
    orphaned: [],
    delete: [],
    keep: [],
  });
  assert.equal(existsSync(join(f.data, 'documents')), false);

  // 2. Populate documents directory with referenced old files, recent orphan, and expired orphan.
  const docsDir = join(f.data, 'documents');
  mkdirSync(docsDir);
  const docsDb = new DatabaseSync(join(docsDir, 'documents.sqlite'));
  f.openDbs.push(docsDb);
  docsDb.exec('CREATE TABLE documents(doc_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL);');

  const activeSha = '1'.repeat(64);
  const recentOrphanSha = '2'.repeat(64);
  const expiredOrphanSha = '3'.repeat(64);
  docsDb.prepare('INSERT INTO documents VALUES (?, ?)').run('doc-active', activeSha);

  const activeBin = join(docsDir, `${activeSha}.bin`);
  const activeTxt = join(docsDir, `${activeSha}.txt`);
  const recentOrphanBin = join(docsDir, `${recentOrphanSha}.bin`);
  const expiredOrphanBin = join(docsDir, `${expiredOrphanSha}.bin`);
  const expiredOrphanTxt = join(docsDir, `${expiredOrphanSha}.txt`);
  const sidecarWal = join(docsDir, 'documents.sqlite-wal');

  writeFileSync(activeBin, 'active-bin');
  writeFileSync(activeTxt, 'active-txt');
  writeFileSync(recentOrphanBin, 'recent-orphan');
  writeFileSync(expiredOrphanBin, 'expired-orphan-bin');
  writeFileSync(expiredOrphanTxt, 'expired-orphan-txt');
  writeFileSync(sidecarWal, 'wal-bytes');

  const twoHoursAgo = new Date(now - 2 * 3_600_000);
  const tenMinutesAgo = new Date(now - 10 * 60_000);
  utimesSync(activeBin, twoHoursAgo, twoHoursAgo);
  utimesSync(activeTxt, twoHoursAgo, twoHoursAgo);
  utimesSync(recentOrphanBin, tenMinutesAgo, tenMinutesAgo);
  utimesSync(expiredOrphanBin, twoHoursAgo, twoHoursAgo);
  utimesSync(expiredOrphanTxt, twoHoursAgo, twoHoursAgo);

  const plan = await planStorage({ paths: f.paths, probe: f.probe, now });
  assert.equal(plan.action, 'plan');
  assert.ok(plan.snapshots && plan.releases && plan.migrationBackups);
  assert.equal(plan.documents.present, true);
  assert.deepEqual(plan.documents.delete, [expiredOrphanBin, expiredOrphanTxt]);
  assert.deepEqual(plan.documents.orphaned, [expiredOrphanBin, expiredOrphanTxt]);
  assert.ok(plan.documents.keep.includes(activeBin));
  assert.ok(plan.documents.keep.includes(activeTxt));
  assert.ok(plan.documents.keep.includes(recentOrphanBin));
  assert.equal(plan.documents.delete.some((p) => p.includes('documents.sqlite')), false);

  const pruned = await pruneStorage({ paths: f.paths, probe: f.probe, apply: true, now });
  assert.equal(pruned.action, 'prune');
  assert.equal(pruned.counts.documents, 2);
  assert.deepEqual(pruned.deleted, [expiredOrphanBin, expiredOrphanTxt]);
  assert.equal(existsSync(expiredOrphanBin), false);
  assert.equal(existsSync(expiredOrphanTxt), false);
  assert.equal(existsSync(activeBin), true);
  assert.equal(existsSync(activeTxt), true);
  assert.equal(existsSync(recentOrphanBin), true);
  assert.equal(existsSync(join(docsDir, 'documents.sqlite')), true);
  assert.equal(existsSync(sidecarWal), true);

  // 3. Symlinked documents directory must be refused (fail closed).
  docsDb.close();
  rmSync(docsDir, { recursive: true, force: true });
  const outsideDir = join(f.dir, 'outside-docs');
  mkdirSync(outsideDir);
  symlinkSync(outsideDir, docsDir, 'junction');
  await assert.rejects(() => documentsPlan(f.paths, { now }), /real directory/);
});

test('deploy-release 解析参数、校验和、脚本生成与 --dry-run 不泄露主机目标', () => {
  const sha = 'c'.repeat(40);
  const prevSha = 'd'.repeat(40);

  const parsed = parseDeployArgs(['--sha', sha.toUpperCase(), '--host', 'ops@server.local', '--run-id', '98765', '--skip-e2e', '--skip-prune', '--dry-run']);
  assert.deepEqual(parsed, {
    sha,
    host: 'ops@server.local',
    runId: '98765',
    skipE2e: true,
    skipPrune: true,
    dryRun: true,
    help: false,
  });

  assert.throws(() => parseDeployArgs(['--sha', 'not-a-sha']), /invalid --sha/);
  assert.throws(() => parseDeployArgs(['--run-id', '12ab']), /invalid --run-id/);
  assert.throws(() => parseDeployArgs(['--unknown']), /unknown option/);
  let hostErr;
  try {
    parseDeployArgs(['--host', 'bad host; rm -rf /']);
  } catch (error) {
    hostErr = error;
  }
  assert.ok(hostErr instanceof Error);
  assert.equal(hostErr.message.includes('bad host'), false);

  const digest = 'e'.repeat(64);
  const sums = `${'f'.repeat(64)}  other.tar.gz\n${digest.toUpperCase()}  ./pa-${sha}.tar.gz\n`;
  assert.deepEqual(verifyChecksumLine(sums, `pa-${sha}.tar.gz`, digest), {
    valid: true,
    filename: `pa-${sha}.tar.gz`,
    sha256: digest,
  });
  assert.throws(() => verifyChecksumLine(sums, `pa-${sha}.tar.gz`, '0'.repeat(64)), /checksum mismatch/);
  assert.throws(() => verifyChecksumLine(sums, 'missing.tar.gz', digest), /checksum entry missing/);

  const precheck = buildRemotePrecheckScript();
  assert.match(precheck, /PA_PUBLISH_GATE_FILE/);
  assert.match(precheck, /PREV_RELEASE/);

  const stageWithE2e = buildRemoteStageScript({ sha, skipE2e: false });
  assert.match(stageWithE2e, /set -euo pipefail/);
  assert.match(stageWithE2e, /STAGE_ALREADY_PRESENT/);
  assert.match(stageWithE2e, /registry\.npmmirror\.com/);
  assert.match(stageWithE2e, /npm run check/);
  assert.match(stageWithE2e, /npm run build/);
  assert.match(stageWithE2e, /node --test --test-concurrency=2 test\/\*\.test\.mjs/);
  assert.match(stageWithE2e, new RegExp(`mv "\\$STAGE_DIR" "\\$RELEASE_DIR"`));

  const stageSkipE2e = buildRemoteStageScript({ sha, skipE2e: true });
  assert.equal(stageSkipE2e.includes('node --test'), false);

  const switchScript = buildRemoteSwitchScript({ sha });
  assert.match(switchScript, /staged_release_missing[\s\S]*exit 3/);
  assert.match(switchScript, /sudo systemctl stop pa\.service/);
  assert.match(switchScript, /MainPID/);
  assert.match(switchScript, /sudo pa-storage backup/);
  assert.match(switchScript, /mv -Tf "\$TMP_LINK" \/opt\/pa\/current/);
  assert.match(switchScript, /sudo systemctl start pa\.service/);
  assert.match(switchScript, /ready_waiting_for_mention/);
  assert.equal(switchScript.includes('QQ Gateway READY'), false);

  let rollbacks = 0;
  assert.throws(() => executeSwitchAndVerify({
    runSwitch: () => { throw new Error('remote ssh step failed (exit 2): pa_service_did_not_become_ready'); },
    runCheck: () => { throw new Error('unexpected'); },
    runRollback: () => { rollbacks++; },
  }), /pa_service_did_not_become_ready; rollback succeeded/);
  assert.equal(rollbacks, 1);
  assert.throws(() => executeSwitchAndVerify({
    runSwitch: () => { throw new Error('remote ssh step failed (exit 3): staged_release_missing'); },
    runCheck: () => { throw new Error('unexpected'); },
    runRollback: () => { rollbacks++; },
  }), /staged_release_missing/);
  assert.equal(rollbacks, 1);
  assert.throws(() => executeSwitchAndVerify({
    runSwitch: () => {},
    runCheck: () => ({ status: 1 }),
    runRollback: () => { rollbacks++; },
  }), /post-switch sync-and-check failed \(exit 1\); rollback succeeded/);
  assert.equal(rollbacks, 2);

  const rollbackScript = buildRemoteRollbackScript({ targetRelease: prevSha });
  assert.match(rollbackScript, new RegExp(`/opt/pa/releases/${prevSha}`));
  assert.match(rollbackScript, /mv -Tf "\$TMP_LINK" \/opt\/pa\/current/);
  assert.throws(() => buildRemoteRollbackScript({ targetRelease: 'invalid' }), /invalid targetRelease/);

  const plan = planDeployment({ sha, host: 'secret.internal.example', skipE2e: true, dryRun: true });
  assert.equal(plan.sha, sha);
  assert.equal(plan.hostConfigured, true);
  assert.equal(JSON.stringify(plan).includes('secret.internal.example'), false);

  const cliDry = spawnSync(
    process.execPath,
    ['scripts/ops/deploy-release.mjs', '--dry-run', '--sha', sha, '--host', 'secret-host.example'],
    { encoding: 'utf8' },
  );
  assert.equal(cliDry.status, 0, cliDry.stderr);
  assert.equal(cliDry.stdout.includes('secret-host.example'), false);
  assert.equal(cliDry.stderr.includes('secret-host.example'), false);
  const parsedPlan = JSON.parse(cliDry.stdout);
  assert.equal(parsedPlan.sha, sha);
  assert.equal(parsedPlan.hostConfigured, true);

  const cliHelp = spawnSync(process.execPath, ['scripts/ops/deploy-release.mjs', '--help'], { encoding: 'utf8' });
  assert.equal(cliHelp.status, 0, cliHelp.stderr);
  assert.match(cliHelp.stdout, /--dry-run/);
});
