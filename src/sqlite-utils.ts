import { existsSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface OpenWalDatabaseOptions {
  synchronous?: 'FULL' | 'NORMAL';
  busyTimeoutMs?: number;
  foreignKeys?: boolean;
  mkdir?: boolean;
}

export interface OpenReadOnlyDatabaseOptions {
  busyTimeoutMs?: number;
  rejectSymlink?: boolean;
}

function normalizeBusyTimeout(busyTimeoutMs?: number): number {
  if (busyTimeoutMs === undefined) return DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError('busyTimeoutMs 必须是非负有限数字。');
  }
  return Math.trunc(busyTimeoutMs);
}

/** Return true only if `filePath` exists as a regular file and is not a symbolic link. */
export function isRegularNonSymlinkFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const stat = lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Open a SQLite database in WAL mode with busy timeout, synchronous mode, and optional foreign keys.
 * Closes the database handle cleanly if initialization or WAL verification fails.
 */
export function openWalDatabase(filePath: string, options: OpenWalDatabaseOptions = {}): DatabaseSync {
  const synchronous = options.synchronous ?? 'FULL';
  if (synchronous !== 'FULL' && synchronous !== 'NORMAL') {
    throw new RangeError('synchronous 仅支持 FULL 或 NORMAL。');
  }
  const busyTimeoutMs = normalizeBusyTimeout(options.busyTimeoutMs);
  const foreignKeys = options.foreignKeys ?? true;
  const shouldMkdir = options.mkdir ?? true;

  let db: DatabaseSync | undefined;
  try {
    if (shouldMkdir) {
      mkdirSync(dirname(filePath), { recursive: true });
    }
    db = new DatabaseSync(filePath);
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    if (foreignKeys) {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    db.exec(`PRAGMA synchronous = ${synchronous};`);
    const mode = db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode;
    if (mode !== 'wal') {
      throw new Error('无法启用 SQLite WAL 日志模式。');
    }
    return db;
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Preserve the initialization error if closing fails.
    }
    throw error;
  }
}

/**
 * Open an existing SQLite database strictly read-only, or return `undefined` if missing or rejected.
 */
export function openReadOnlyDatabase(
  filePath: string,
  options: OpenReadOnlyDatabaseOptions = {},
): DatabaseSync | undefined {
  const rejectSymlink = options.rejectSymlink ?? true;
  if (rejectSymlink) {
    if (!isRegularNonSymlinkFile(filePath)) return undefined;
  } else {
    try {
      if (!statSync(filePath).isFile()) return undefined;
    } catch {
      return undefined;
    }
  }

  const busyTimeoutMs = normalizeBusyTimeout(options.busyTimeoutMs);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    return db;
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Preserve the original error.
    }
    throw error;
  }
}

/**
 * Open an existing SQLite database strictly read-only, run `operation`, and always close in `finally`.
 * Returns `undefined` when the database file does not exist or is rejected.
 */
export function withReadOnlyDatabase<T>(
  filePath: string,
  operation: (db: DatabaseSync) => T,
  options: OpenReadOnlyDatabaseOptions = {},
): T | undefined {
  const db = openReadOnlyDatabase(filePath, options);
  if (!db) return undefined;
  try {
    return operation(db);
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors on read-only handles.
    }
  }
}

export function inReadSnapshot<T>(db: DatabaseSync, read: () => T): T {
  if (db.isTransaction) return read();
  db.exec('BEGIN DEFERRED');
  try {
    return read();
  } finally {
    db.exec('ROLLBACK');
  }
}

/** Execute `operation` inside an immediate SQLite transaction with safe rollback on error. */
export function inImmediateTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original failure when rollback fails.
      }
    }
    throw error;
  }
}

/** Return true if `tableName` is a safe SQL identifier and exists as a table in `db`. */
export function tableExists(db: DatabaseSync, tableName: string): boolean {
  if (!SAFE_SQL_IDENT_RE.test(tableName)) return false;
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(tableName);
  return Boolean(row);
}

export function safeCount(db: DatabaseSync, tableName: string): number {
  if (!tableExists(db, tableName)) return 0;
  return Number(db.prepare(`SELECT COUNT(*) AS count FROM ${tableName}`).get()?.count ?? 0);
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Return the set of column names for `tableName`, or an empty set if the table does not exist. */
export function tableColumns(db: DatabaseSync, tableName: string): Set<string> {
  if (!tableExists(db, tableName)) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>;
  return new Set(rows.map(row => String(row.name ?? '')));
}

/** Return true if `error` represents a transient SQLite busy or lock contention condition. */
export function isTransientSqliteBusy(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    const err = current as { errcode?: unknown; errstr?: unknown; message?: unknown; cause?: unknown };
    if (typeof err.errcode === 'number') {
      const primary = err.errcode & 0xff;
      if (primary === 5 || primary === 6) return true;
    }
    const text = `${typeof err.errstr === 'string' ? err.errstr : ''} ${typeof err.message === 'string' ? err.message : ''}`;
    if (/\b(?:SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked)\b/i.test(text)) {
      return true;
    }
    current = err.cause;
  }
  return false;
}

/** Retry `operation` synchronously up to `maxAttempts` times on transient SQLite busy/locked errors. */
export function withSqliteBusyRetry<T>(operation: () => T, maxAttempts = 5): T {
  const attempts = Number.isSafeInteger(maxAttempts) && maxAttempts >= 1 ? maxAttempts : 1;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return operation();
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isTransientSqliteBusy(error)) {
        throw error;
      }
    }
  }
  throw lastError;
}
