import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inImmediateTransaction } from './sqlite-utils.js';
import { DatabaseSync } from 'node:sqlite';

export type ConsoleDeviceStatus = 'pending' | 'approved';

export interface ConsoleDeviceLookup {
  status: ConsoleDeviceStatus;
  id: string;
  expiresAt: number;
}

export interface ConsoleDeviceRecord extends ConsoleDeviceLookup {
  createdAt: number;
}

export interface ConsoleDeviceIssue {
  token: string;
  id: string;
  expiresAt: number;
}

interface DeviceRow {
  id: string;
  token_hash: string;
  status: ConsoleDeviceStatus;
  created_at: number;
  expires_at: number;
}

const PENDING_TTL_MS = 10 * 60 * 1000;
const APPROVED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PENDING = 64;
const DEVICE_ID = /^[0-9A-F]{12}$/;

function parseDeviceRow(value: unknown): DeviceRow | null {
  if (typeof value !== 'object' || value === null) return null;
  const id = Reflect.get(value, 'id');
  const tokenHash = Reflect.get(value, 'token_hash');
  const status = Reflect.get(value, 'status');
  const createdAt = Reflect.get(value, 'created_at');
  const expiresAt = Reflect.get(value, 'expires_at');
  if (typeof id !== 'string' || !DEVICE_ID.test(id)
    || typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(tokenHash)
    || (status !== 'pending' && status !== 'approved')
    || typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt)
    || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return null;
  return {
    id,
    token_hash: tokenHash,
    status,
    created_at: createdAt,
    expires_at: expiresAt,
  };
}

function digest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export class ConsoleDevices {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(stateDir: string) {
    if (!stateDir.trim()) throw new Error('设备状态目录无效。');
    const directory = resolve(stateDir);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'console-devices.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS console_devices (
        id TEXT PRIMARY KEY CHECK(length(id) = 12),
        token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash) = 64),
        status TEXT NOT NULL CHECK(status IN ('pending', 'approved')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS console_devices_expiry ON console_devices(expires_at);
      CREATE INDEX IF NOT EXISTS console_devices_pending ON console_devices(status, expires_at);
    `);
  }

  issue(): ConsoleDeviceIssue | null {
    this.assertOpen();
    return inImmediateTransaction(this.db, () => {
      const now = Date.now();
      this.removeExpired(now);
      const row = this.db.prepare("SELECT COUNT(*) AS count FROM console_devices WHERE status = 'pending'").get();
      if (typeof row?.count !== 'number' || row.count >= MAX_PENDING) return null;

      const token = randomBytes(32).toString('base64url');
      const id = randomBytes(6).toString('hex').toUpperCase();
      const expiresAt = now + PENDING_TTL_MS;
      this.db.prepare(`INSERT INTO console_devices(id, token_hash, status, created_at, expires_at)
        VALUES(?, ?, 'pending', ?, ?)`).run(id, digest(token), now, expiresAt);
      return { token, id, expiresAt };
    });
  }

  lookup(token: string | undefined): ConsoleDeviceLookup | null {
    this.assertOpen();
    if (typeof token !== 'string' || token.length !== 43) return null;
    const row = parseDeviceRow(this.db.prepare(`SELECT id, token_hash, status, created_at, expires_at
      FROM console_devices WHERE token_hash = ? AND expires_at > ?`).get(digest(token), Date.now()));
    return row ? { id: row.id, status: row.status, expiresAt: row.expires_at } : null;
  }

  approve(id: string): boolean {
    this.assertOpen();
    const now = Date.now();
    return this.db.prepare(`UPDATE console_devices SET status = 'approved', expires_at = ?
      WHERE id = ? AND status = 'pending' AND expires_at > ?`).run(now + APPROVED_TTL_MS, id, now).changes === 1;
  }

  revoke(id: string): boolean {
    this.assertOpen();
    return this.db.prepare('DELETE FROM console_devices WHERE id = ? AND expires_at > ?').run(id, Date.now()).changes === 1;
  }

  list(): ConsoleDeviceRecord[] {
    this.assertOpen();
    const rows = this.db.prepare(`SELECT id, token_hash, status, created_at, expires_at FROM console_devices
      WHERE expires_at > ? ORDER BY created_at, id`).all(Date.now());
    return rows.map(parseDeviceRow).filter((row): row is DeviceRow => row !== null).map(row => ({
      id: row.id, status: row.status, createdAt: row.created_at, expiresAt: row.expires_at,
    }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private removeExpired(now: number): void {
    this.db.prepare('DELETE FROM console_devices WHERE expires_at <= ?').run(now);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('设备状态库已关闭。');
  }
}
