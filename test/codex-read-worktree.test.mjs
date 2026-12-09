import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ChannelHarness } from '../dist/channel-harness.js';
import {
  allowedFile, isSafeBranch, projectRegistry, removeReadonlyTree, resolveProjectCommit,
} from '../dist/codex-read-project.js';
import { startCodexReadService } from '../dist/codex-read-service.js';
import { readConfig } from '../dist/config.js';
import { currentMessage, isPreparationRequest, preparationDelta } from './fixtures/turn-preparation.mjs';

function httpJson(socketPath, method, path, data) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, agent: false }, async res => {
      try {
        const body = JSON.parse(Buffer.concat(await Array.fromAsync(res)).toString('utf8'));
        resolve({ code: res.statusCode, body });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(data === undefined ? undefined : JSON.stringify(data));
  });
}

function modelReply(res, delta, finish) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, reason] of [[delta, null], [{}, finish]]) {
    res.write('data: ' + JSON.stringify({
      id: 'local', object: 'chat.completion.chunk', model: 'local', created: 1,
      choices: [{ index: 0, delta: part, finish_reason: reason }],
    }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
}

async function listFilesRecursive(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...await listFilesRecursive(join(dir, entry.name), rel));
    } else {
      results.push(rel);
    }
  }
  return results.sort();
}

test('worktree registry, branch validation, and PA config ref specs enforce safety rules', () => {
  const commit = 'a'.repeat(40);
  const absRepo = process.platform === 'win32' ? 'C:\\repos\\demo' : '/repos/demo';

  // Legacy pinned entry works seamlessly with mode defaulting to snapshot
  const legacy = projectRegistry([{ name: 'legacy', repository: absRepo, commit, files: ['src/report.ts', 'README.md'] }]);
  assert.equal(legacy.get('legacy')?.mode, 'snapshot');
  assert.equal(legacy.get('legacy')?.commit, commit);

  // Dynamic branch entry defaults to worktree and allows omitting files
  const dynamic = projectRegistry([{
    name: 'dyn',
    repository: absRepo,
    branch: 'feat/v1.0',
    allowedPaths: ['src', 'README.md'],
    maxFiles: 100,
    maxTotalBytes: 65_536,
  }]);
  const dynEntry = dynamic.get('dyn');
  assert.equal(dynEntry?.mode, 'worktree');
  assert.equal(dynEntry?.branch, 'feat/v1.0');
  assert.deepEqual(dynEntry?.allowedPaths, ['src', 'README.md']);
  assert.equal(dynEntry?.maxFiles, 100);
  assert.equal(dynEntry?.maxTotalBytes, 65_536);

  // Invalid / conflicting combos rejected
  assert.throws(() => projectRegistry([{ name: 'both', repository: absRepo, commit, branch: 'main', files: ['README.md'] }]));
  assert.throws(() => projectRegistry([{ name: 'neither', repository: absRepo, files: ['README.md'] }]));
  assert.throws(() => projectRegistry([{ name: 'snap-nofiles', repository: absRepo, branch: 'main', mode: 'snapshot' }]));
  assert.throws(() => projectRegistry([{ name: 'bad-mode', repository: absRepo, branch: 'main', mode: 'live' }]));
  assert.throws(() => projectRegistry([{ name: 'bad-maxf', repository: absRepo, branch: 'main', maxFiles: 513 }]));
  assert.throws(() => projectRegistry([{ name: 'bad-maxb', repository: absRepo, branch: 'main', maxTotalBytes: 512 }]));
  assert.throws(() => projectRegistry([{ name: 'bad-ap', repository: absRepo, branch: 'main', allowedPaths: ['../secret'] }]));

  // Safe branch checks
  assert.equal(isSafeBranch('main'), true);
  assert.equal(isSafeBranch('feat/codex-read_v2.1'), true);
  for (const bad of ['', '-lead', 'a..b', 'a//b', 'a@{0}', 'main.lock', 'feat/', '../main', '.hidden']) {
    assert.equal(isSafeBranch(bad), false, `branch should be rejected: ${bad}`);
  }

  // Sensitive filename checks while keeping normal files allowed
  for (const ok of ['README.md', 'src/report.ts', 'src/auth.ts', 'src/key-utils.ts', 'src/db-helper.ts']) {
    assert.equal(allowedFile(ok), true, `path should be allowed: ${ok}`);
  }
  for (const bad of [
    '.env', '.env.local', '.env.production', 'config/.env.prod',
    'secret.txt', 'my-secret-file.ts', 'secrets/key.txt',
    'credential.json', 'config/aws-credentials.yaml',
    'id_rsa', 'ssh/id_rsa.pub', 'ssh/id_ed25519', 'id_ed25519_work',
    'auth.json', 'config/auth.json',
    'cert.pem', 'private.key', 'store.p12', 'cert.pfx', 'trust.jks',
    'data.sqlite', 'data.sqlite3', 'pa.sqlite-wal', 'legacy.db',
  ]) {
    assert.equal(allowedFile(bad), false, `sensitive path should be excluded: ${bad}`);
  }

  // Config accepts 40-hex, branch:<safe>, and '*' while still rejecting bare 'main'
  const baseEnv = {
    PA_PROVIDER: 'fixture', PA_MODEL: 'fixture', PA_API_KEY: 'local',
    PA_CODEX_READ_SOCKET: '/run/pa-codex-read.sock',
  };
  const parsed = readConfig({
    ...baseEnv,
    PA_CODEX_READ_PROJECTS: JSON.stringify({ fixed: commit, dyn: 'branch:feat/v1.0', wild: '*' }),
  }).codexRead;
  assert.deepEqual(parsed.projects, { fixed: commit, dyn: 'branch:feat/v1.0', wild: '*' });
  assert.throws(() => readConfig({ ...baseEnv, PA_CODEX_READ_PROJECTS: '{"daily":"main"}' }), /提交号/);
  assert.throws(() => readConfig({ ...baseEnv, PA_CODEX_READ_PROJECTS: '{"daily":"branch:a..b"}' }), /提交号/);
});

test('service resolves branch refs, freezes commit across branch updates, excludes sensitive/symlink/binary files, and cleans readonly worktree', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pa-cr-wt-'));
  const repo = join(root, 'repo');
  const directory = join(root, 'state');
  const codexHome = join(root, 'auth');
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\pa-cr-wt-' + randomUUID() : join(root, 'cr.sock');
  let service;
  t.after(async () => {
    try { await service?.close(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  for (const dir of [repo, directory, codexHome]) await mkdir(dir, { mode: 0o700 });

  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(join(repo, 'docs'), { recursive: true });
  await mkdir(join(repo, 'config'), { recursive: true });

  // Clean allowed files
  await writeFile(join(repo, 'README.md'), 'Project V1\n');
  await writeFile(join(repo, 'src', 'app.ts'), 'export const version = 1;\n');
  await writeFile(join(repo, 'src', 'auth.ts'), 'export const helper = true;\n');
  await writeFile(join(repo, 'docs', 'extra.md'), 'Outside allowedPaths\n');
  // Sensitive / binary / oversized files committed into git to verify worktree filtering
  await writeFile(join(repo, '.env'), 'API_KEY=secret\n');
  await writeFile(join(repo, '.env.local'), 'TOKEN=123\n');
  await writeFile(join(repo, 'config', 'auth.json'), '{"token":"x"}\n');
  await writeFile(join(repo, 'my-secret.txt'), 'secret\n');
  await writeFile(join(repo, 'db-credentials.yaml'), 'pw: 123\n');
  await writeFile(join(repo, 'id_rsa'), 'PRIVATE\n');
  await writeFile(join(repo, 'id_ed25519.pub'), 'PUBLIC\n');
  await writeFile(join(repo, 'cert.pem'), 'PEM\n');
  await writeFile(join(repo, 'priv.key'), 'KEY\n');
  await writeFile(join(repo, 'store.p12'), 'P12\n');
  await writeFile(join(repo, 'app.pfx'), 'PFX\n');
  await writeFile(join(repo, 'trust.jks'), 'JKS\n');
  await writeFile(join(repo, 'data.sqlite3'), 'SQLite\n');
  await writeFile(join(repo, 'legacy.db'), 'DB\n');
  await writeFile(join(repo, 'src', 'binary.dat'), Buffer.from([0x41, 0x00, 0x42]));
  await writeFile(join(repo, 'src', 'huge.txt'), 'x'.repeat(262_145));

  git('add', '-A');
  // Inject a 120000 symlink and 160000 submodule entry directly in the Git index
  const symlinkBlob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], {
    input: '/etc/passwd', encoding: 'utf8',
  }).trim();
  git('update-index', '--add', '--cacheinfo', `120000,${symlinkBlob},src/escape-link`);
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'v1');
  const commitV1 = git('rev-parse', 'HEAD');
  // Also add a submodule entry in v1? Let's test submodule exclusion in a second branch/commit or verify on v1.
  git('update-index', '--add', '--cacheinfo', `160000,${commitV1},src/submod`);
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'v1-with-submod');
  const commitV1Submod = git('rev-parse', 'HEAD');

  // Dirty tracked modification and untracked file in working tree MUST NOT appear in materialized worktree
  await writeFile(join(repo, 'src', 'app.ts'), 'export const version = 999; // dirty\n');
  await writeFile(join(repo, 'src', 'untracked.ts'), 'export const dirty = true;\n');

  const capturedRuns = [];
  service = await startCodexReadService({
    socket,
    directory,
    codexHome,
    codexBin: process.execPath,
    projects: [
      {
        name: 'app',
        repository: repo,
        branch: 'main',
        allowedPaths: ['src', 'README.md'],
        maxFiles: 10,
        maxTotalBytes: 65_536,
      },
      {
        name: 'pinned',
        repository: repo,
        commit: commitV1,
        files: ['README.md'],
      },
    ],
  }, async input => {
    const filesOnDisk = input.worktreePath ? await listFilesRecursive(input.worktreePath) : [];
    const hasDotGit = input.worktreePath ? existsSync(join(input.worktreePath, '.git')) : false;
    const appText = input.worktreePath ? await readFile(join(input.worktreePath, 'src', 'app.ts'), 'utf8') : '';
    let posixModes;
    if (process.platform !== 'win32' && input.worktreePath) {
      const fStat = await lstat(join(input.worktreePath, 'src', 'app.ts'));
      const dStat = await lstat(join(input.worktreePath, 'src'));
      posixModes = { file: fStat.mode & 0o777, dir: dStat.mode & 0o777 };
    }
    capturedRuns.push({
      mode: input.mode,
      commit: input.commit,
      worktreePath: input.worktreePath,
      fileList: input.fileList,
      skippedCount: input.skippedCount,
      filesOnDisk,
      hasDotGit,
      appText,
      posixModes,
    });
    return `分析完成 @ ${input.commit}: ${filesOnDisk.join(', ')}`;
  });

  // 1. GET /projects hides repository paths
  const listRes = await httpJson(socket, 'GET', '/projects');
  assert.equal(listRes.code, 200);
  assert.deepEqual(listRes.body, {
    projects: [
      { name: 'app', mode: 'worktree', branch: 'main' },
      { name: 'pinned', mode: 'snapshot', commit: commitV1 },
    ],
  });
  assert.equal(JSON.stringify(listRes.body).includes(repo), false);

  // 2. Wrong branch / wrong commit rejected with 403
  const baseReq = { project: 'app', goal: '检查版本', deadlineAt: Date.now() + 30_000 };
  assert.equal((await httpJson(socket, 'POST', '/attempts', { ...baseReq, attemptKey: randomUUID(), commit: 'branch:dev' })).code, 403);
  assert.equal((await httpJson(socket, 'POST', '/attempts', { ...baseReq, attemptKey: randomUUID(), commit: commitV1 })).code, 403);
  assert.equal((await httpJson(socket, 'POST', '/attempts', { ...baseReq, attemptKey: randomUUID(), commit: 'main' })).code, 403);

  // 3. Branch ref resolves and freezes commitV1Submod on POST /attempts
  const key1 = randomUUID();
  const post1 = await httpJson(socket, 'POST', '/attempts', { ...baseReq, attemptKey: key1, commit: 'branch:main' });
  assert.equal(post1.code, 202);
  assert.equal(post1.body.state, 'running');
  assert.equal(post1.body.resolvedCommit, commitV1Submod);

  let status1;
  for (let i = 0; i < 100; i++) {
    status1 = (await httpJson(socket, 'GET', '/attempts/' + key1)).body;
    if (status1.state !== 'running') break;
    await wait(25);
  }
  assert.equal(status1.state, 'succeeded');
  assert.equal(status1.resolvedCommit, commitV1Submod);
  assert.equal(capturedRuns.length, 1);

  const run1 = capturedRuns[0];
  assert.equal(run1.mode, 'worktree');
  assert.equal(run1.commit, commitV1Submod);
  assert.equal(run1.hasDotGit, false);
  assert.deepEqual(run1.filesOnDisk, ['README.md', 'src/app.ts', 'src/auth.ts']);
  assert.deepEqual(run1.fileList, ['README.md', 'src/app.ts', 'src/auth.ts']);
  assert.equal(run1.appText, 'export const version = 1;\n');
  assert.ok(run1.skippedCount >= 18, `expected sensitive/binary/oversized/symlink/submodule/outside-allowedPaths skipped, got ${run1.skippedCount}`);
  if (run1.posixModes) {
    assert.equal(run1.posixModes.file, 0o400);
    assert.equal(run1.posixModes.dir, 0o500);
  }
  // Temp worktree directory cleaned up after execute finishes
  assert.equal(existsSync(run1.worktreePath), false);

  // 4. Advance main branch tip AFTER key1 finished; replay key1 must still freeze commitV1Submod
  await writeFile(join(repo, 'src', 'app.ts'), 'export const version = 2;\n');
  git('add', 'src/app.ts');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'v2');
  const commitV2 = git('rev-parse', 'HEAD');
  assert.notEqual(commitV2, commitV1Submod);

  const replay1 = await httpJson(socket, 'POST', '/attempts', { ...baseReq, attemptKey: key1, commit: 'branch:main' });
  assert.equal(replay1.code, 200);
  assert.equal(replay1.body.resolvedCommit, commitV1Submod);
  assert.equal(capturedRuns.length, 1);

  // 5. Wildcard '*' picks up new branch tip commitV2, and survives restart in SQLite resolved_commit
  const key2 = randomUUID();
  const post2 = await httpJson(socket, 'POST', '/attempts', { ...baseReq, attemptKey: key2, commit: '*' });
  assert.equal(post2.code, 202);
  assert.equal(post2.body.resolvedCommit, commitV2);
  let status2;
  for (let i = 0; i < 100; i++) {
    status2 = (await httpJson(socket, 'GET', '/attempts/' + key2)).body;
    if (status2.state !== 'running') break;
    await wait(25);
  }
  assert.equal(status2.state, 'succeeded');
  assert.equal(status2.resolvedCommit, commitV2);
  assert.equal(capturedRuns[1].appText, 'export const version = 2;\n');

  await service.close();
  service = await startCodexReadService({
    socket, directory, codexHome, codexBin: process.execPath,
    projects: [{ name: 'app', repository: repo, branch: 'main' }],
  });
  const afterRestart = await httpJson(socket, 'GET', '/attempts/' + key2);
  assert.equal(afterRestart.code, 200);
  assert.equal(afterRestart.body.resolvedCommit, commitV2);
  assert.equal(afterRestart.body.text, status2.text);

  // Verify resolveProjectCommit and removeReadonlyTree helper directly
  const resolvedDirect = await resolveProjectCommit(
    { name: 'app', repository: repo, mode: 'worktree', branch: 'main' },
    '*',
    'git',
    AbortSignal.timeout(5000),
  );
  assert.equal(resolvedDirect, commitV2);
  const scratchTree = join(root, 'manual-clean');
  await mkdir(scratchTree, { recursive: true });
  await removeReadonlyTree(scratchTree);
  assert.equal(existsSync(scratchTree), false);
});

test('end-to-end adapter and QQ ChannelHarness dispatch dynamic branch:main and wildcard * with frozen resolvedCommit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pa-cr-wt-e2e-'));
  const repo = join(root, 'repo');
  const directory = join(root, 'worker');
  const codexHome = join(root, 'worker-home');
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\pa-cr-wte2e-' + randomUUID() : join(root, 'cr.sock');
  const sent = [];
  const uploads = [];
  let harness, service, model;
  t.after(async () => {
    try { await harness?.close(); } finally {
      try { await service?.close(); } finally {
        if (model) {
          model.closeAllConnections();
          await new Promise(resolve => model.close(resolve));
        }
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  for (const dir of [repo, directory, codexHome]) await mkdir(dir, { mode: 0o700 });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'index.ts'), 'export const entry = "ok";\n');
  git('add', 'index.ts');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init');
  const commit1 = git('rev-parse', 'HEAD');

  service = await startCodexReadService({
    socket, directory, codexHome, codexBin: process.execPath,
    projects: [
      { name: 'alpha', repository: repo, branch: 'main' },
      { name: 'beta', repository: repo, branch: 'main' },
    ],
  }, async input => `已检查 ${input.project} (${input.fileList?.join(', ')})。`);

  model = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
    if (isPreparationRequest(body)) return modelReply(res, preparationDelta('prepare'), 'tool_calls');
    const event = currentMessage(body)?.eventId;
    if (event === 'nl-beta' && !body.messages.some(m => m.role === 'tool' && m.name === 'analyze_project')) {
      return modelReply(res, {
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call-beta', type: 'function', function: { name: 'analyze_project', arguments: JSON.stringify({ project: 'beta' }) } }],
      }, 'tool_calls');
    }
    return modelReply(res, { role: 'assistant', content: '已收到。' }, 'stop');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));

  const owner = { channel: 'qq', accountId: 'app', roomType: 'private', roomId: 'owner' };
  const policy = { version: 1, ownerBindings: [{ route: owner, senderId: 'owner' }] };
  const config = {
    cwd: root,
    dataDir: join(root, 'pa'),
    provider: 'fixture',
    apiKey: 'local-test',
    model: 'fixture',
    baseUrl: 'http://127.0.0.1:' + model.address().port,
    contextWindow: 65536,
    maxOutputTokens: 4096,
    timeoutMs: 6000,
    taskCoordinator: { enabled: true },
    codexRead: { socketPath: socket, projects: { alpha: 'branch:main', beta: '*' } },
  };
  harness = new ChannelHarness(config, [owner], {
    send: async msg => {
      sent.push(msg);
      if (msg.file) uploads.push(Buffer.from(msg.file.data).toString('utf8'));
      return { status: 'sent', externalMessageId: 'msg-' + sent.length };
    },
  }, 0, policy);
  await harness.start();

  const inbound = (eventId, text) => harness.handle({
    route: owner, eventId, senderId: 'owner', senderName: 'owner', text, mentioned: true, sentAt: new Date().toISOString(),
  });
  async function until(pred) {
    const deadline = Date.now() + 12_000;
    while (!pred()) {
      if (Date.now() > deadline) assert.fail('timed out waiting for delivery: ' + JSON.stringify(sent.map(m => m.text)));
      await wait(30);
    }
  }

  // 1. Command dispatch with branch:main
  assert.equal(await inbound('cmd-alpha', '/task 分析 alpha 入口文件在哪里？'), 'sent');
  assert.ok(sent.some(m => m.text.includes('alpha') && m.text.includes('branch:main')), 'sent was: ' + JSON.stringify(sent));
  await until(() => uploads.some(u => u.includes('alpha') && u.includes(commit1)));

  // Advance main branch before second task with '*'
  await writeFile(join(repo, 'index.ts'), 'export const entry = "v2";\n');
  git('add', 'index.ts');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'v2');
  const commit2 = git('rev-parse', 'HEAD');

  // 2. Natural-language analyze_project dispatch with '*'
  assert.equal(await inbound('nl-beta', '请让 Codex 分析 beta 项目的入口文件。'), 'sent');
  await until(() => uploads.some(u => u.includes('beta') && u.includes(commit2)));

  // 3. /task 查询 1 shows human-readable ref and frozen commit summary
  assert.equal(await inbound('status-1', '/task 查询 1'), 'sent');
  const statusMsg = sent.at(-1)?.text ?? '';
  assert.ok(statusMsg.includes('引用 branch:main') && statusMsg.includes(commit1), 'statusMsg was: ' + statusMsg);

  // Verify task coordinator SQLite conclusion summary also carries the frozen resolvedCommit SHA
  const db = new DatabaseSync(join(root, 'pa', 'task-coordinator.sqlite'), { readOnly: true });
  try {
    const summaries = db.prepare('SELECT summary FROM task_conclusions ORDER BY rowid ASC').all().map(r => r.summary);
    assert.ok(summaries.some(s => typeof s === 'string' && s.includes(commit1)));
    assert.ok(summaries.some(s => typeof s === 'string' && s.includes(commit2)));
  } finally {
    db.close();
  }
});
