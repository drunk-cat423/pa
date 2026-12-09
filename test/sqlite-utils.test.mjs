import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import {
  inImmediateTransaction,
  isRegularNonSymlinkFile,
  isTransientSqliteBusy,
  openReadOnlyDatabase,
  openWalDatabase,
  tableColumns,
  tableExists,
  withReadOnlyDatabase,
  withSqliteBusyRetry,
} from '../dist/sqlite-utils.js';
import * as consoleData from '../dist/console-data.js';
import * as consoleDataMemory from '../dist/console-data-memory.js';
import * as consoleDataOps from '../dist/console-data-ops.js';

function makeTempDir(t, prefix = 'pa-sqlite-utils-') {
  const parent = resolve(tmpdir());
  const dir = mkdtempSync(join(parent, prefix));
  const closers = [];
  t.after(() => {
    for (const close of closers.reverse()) {
      try { close(); } catch {}
    }
    const target = resolve(dir);
    assert.ok(target.startsWith(parent + sep));
    rmSync(target, { recursive: true, force: true });
  });
  return {
    dir,
    trackClose(close) {
      closers.push(close);
    },
  };
}

test('openWalDatabase 创建目录、启用 WAL/PRAGMA 并在无效文件失败时清理句柄', t => {
  const { dir, trackClose } = makeTempDir(t, 'pa-wal-');
  const dbPath = join(dir, 'nested', 'ledger.sqlite');

  assert.throws(
    () => openWalDatabase(dbPath, { mkdir: false }),
    /unable to open|ENOENT|cannot open/i,
  );
  assert.equal(existsSync(join(dir, 'nested')), false, 'mkdir: false 不得创建父目录');

  const db = openWalDatabase(dbPath, { synchronous: 'NORMAL', busyTimeoutMs: 3000, foreignKeys: true });
  trackClose(() => db.close());

  assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA synchronous').get()?.synchronous, 1); // NORMAL = 1
  assert.equal(db.prepare('PRAGMA busy_timeout').get()?.timeout, 3000);
  assert.equal(isRegularNonSymlinkFile(dbPath), true);
  assert.equal(isRegularNonSymlinkFile(join(dir, 'nested')), false);

  db.close();

  const corruptPath = join(dir, 'corrupt.sqlite');
  writeFileSync(corruptPath, 'not a sqlite database', 'utf8');
  assert.throws(() => openWalDatabase(corruptPath));
  // Handle must be closed on failure so removing the corrupt file succeeds on Windows.
  rmSync(corruptPath, { force: true });
  assert.equal(existsSync(corruptPath), false);
});

test('withReadOnlyDatabase 与 openReadOnlyDatabase 拒绝缺失文件、目录与符号链接且零创建并在异常时关闭句柄', t => {
  const { dir, trackClose } = makeTempDir(t, 'pa-ro-');
  const emptySubdir = join(dir, 'empty');
  mkdirSync(emptySubdir);
  const missingPath = join(emptySubdir, 'missing.sqlite');

  assert.equal(openReadOnlyDatabase(missingPath), undefined);
  assert.equal(
    withReadOnlyDatabase(missingPath, () => {
      assert.fail('缺失数据库不应进入回调');
    }),
    undefined,
  );
  assert.deepEqual(readdirSync(emptySubdir), [], '只读探测缺失库不得创建任何文件');
  assert.equal(openReadOnlyDatabase(emptySubdir), undefined, '目录非常规文件应被拒绝');

  const dbPath = join(dir, 'real.sqlite');
  const writer = openWalDatabase(dbPath);
  trackClose(() => writer.close());
  writer.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);');
  writer.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run(1, 'alpha');
  writer.close();

  const roDb = openReadOnlyDatabase(dbPath, { busyTimeoutMs: 2500 });
  assert.ok(roDb);
  trackClose(() => roDb.close());
  assert.equal(roDb.prepare('PRAGMA busy_timeout').get()?.timeout, 2500);
  assert.equal(roDb.prepare('SELECT name FROM items WHERE id = 1').get()?.name, 'alpha');
  assert.throws(() => roDb.exec('CREATE TABLE illegal (x INT);'), /read-only|readonly/i);
  roDb.close();

  assert.throws(
    () => withReadOnlyDatabase(dbPath, () => {
      throw new Error('boom-in-reader');
    }),
    /boom-in-reader/,
  );

  const symlinkPath = join(dir, 'link.sqlite');
  let symlinkCreated = false;
  try {
    symlinkSync(dbPath, symlinkPath);
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may disallow file symlinks.
  }
  if (symlinkCreated) {
    assert.equal(isRegularNonSymlinkFile(symlinkPath), false);
    assert.equal(openReadOnlyDatabase(symlinkPath), undefined);
    assert.equal(
      withReadOnlyDatabase(symlinkPath, () => assert.fail('符号链接应被拒绝')),
      undefined,
    );
    const allowedLinkDb = openReadOnlyDatabase(symlinkPath, { rejectSymlink: false });
    assert.ok(allowedLinkDb);
    allowedLinkDb.close();
  }

  // Confirm withReadOnlyDatabase closed handle even after exception so file can be deleted on Windows.
  rmSync(dbPath, { force: true });
  assert.equal(existsSync(dbPath), false);
});

test('inImmediateTransaction 提交与异常回滚保持原子性，tableExists/tableColumns 安全校验表结构', t => {
  const { dir, trackClose } = makeTempDir(t, 'pa-tx-');
  const dbPath = join(dir, 'tx.sqlite');
  const db = openWalDatabase(dbPath);
  trackClose(() => db.close());

  db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, note TEXT NOT NULL);');
  assert.equal(tableExists(db, 'ledger'), true);
  assert.equal(tableExists(db, 'missing_table'), false);
  assert.equal(tableExists(db, 'ledger; DROP TABLE ledger;--'), false);
  assert.deepEqual([...tableColumns(db, 'ledger')].sort(), ['id', 'note']);
  assert.equal(tableColumns(db, 'missing_table').size, 0);
  assert.equal(tableColumns(db, 'bad-name').size, 0);

  const committed = inImmediateTransaction(db, () => {
    db.prepare('INSERT INTO ledger (id, note) VALUES (?, ?)').run(1, 'ok');
    return 'committed';
  });
  assert.equal(committed, 'committed');

  assert.throws(
    () => inImmediateTransaction(db, () => {
      db.prepare('INSERT INTO ledger (id, note) VALUES (?, ?)').run(2, 'should-rollback');
      throw new Error('tx-abort');
    }),
    /tx-abort/,
  );

  const rows = db.prepare('SELECT id, note FROM ledger ORDER BY id').all().map(r => ({ ...r }));
  assert.deepEqual(rows, [{ id: 1, note: 'ok' }]);
});

test('isTransientSqliteBusy 与 withSqliteBusyRetry 识别瞬时锁冲突并重试，非瞬时错误立即失败', () => {
  assert.equal(isTransientSqliteBusy({ errcode: 5, message: 'database is locked' }), true);
  assert.equal(isTransientSqliteBusy({ errcode: 6, message: 'database table is locked' }), true);
  assert.equal(isTransientSqliteBusy({ errcode: 5 | (1 << 8), message: 'busy snapshot' }), true);
  assert.equal(isTransientSqliteBusy(new Error('SQLITE_BUSY: database is locked')), true);
  assert.equal(isTransientSqliteBusy(new Error('wrapper', { cause: { errcode: 5 } })), true);
  assert.equal(isTransientSqliteBusy(new Error('constraint failed')), false);
  assert.equal(isTransientSqliteBusy(null), false);

  let transientAttempts = 0;
  const result = withSqliteBusyRetry(() => {
    transientAttempts += 1;
    if (transientAttempts < 3) {
      throw Object.assign(new Error('database is locked'), { errcode: 5 });
    }
    return 'ok-after-retry';
  }, 5);
  assert.equal(result, 'ok-after-retry');
  assert.equal(transientAttempts, 3);

  let nonTransientAttempts = 0;
  assert.throws(
    () => withSqliteBusyRetry(() => {
      nonTransientAttempts += 1;
      throw new Error('syntax error');
    }, 5),
    /syntax error/,
  );
  assert.equal(nonTransientAttempts, 1);

  let exhaustedAttempts = 0;
  assert.throws(
    () => withSqliteBusyRetry(() => {
      exhaustedAttempts += 1;
      throw new Error('SQLITE_LOCKED');
    }, 3),
    /SQLITE_LOCKED/,
  );
  assert.equal(exhaustedAttempts, 3);
});

test('console-data 门面完整重导出 console-data-memory 与 console-data-ops 公共接口', () => {
  for (const name of ['getProfiles', 'getTopics', 'getResearchList', 'getResearchDetail', 'isValidResearchId', 'RESEARCH_ID_RE']) {
    assert.equal(consoleData[name], consoleDataMemory[name], `missing/mismatch re-export ${name}`);
  }
  for (const name of ['getOverview', 'getTasksAndReminders', 'getTokenMetrics']) {
    assert.equal(consoleData[name], consoleDataOps[name], `missing/mismatch re-export ${name}`);
  }
  assert.equal(typeof consoleData.withReadOnlyDb, 'function');
});
