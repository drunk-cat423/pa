import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChannelRoute } from './channel-types.js';

export type BriefingStatus = 'pending' | 'sending' | 'sent' | 'uncertain' | 'rejected' | 'expired';

export interface BriefingEdition {
  id: string;
  date: string;
  routeKey: string;
  manual: boolean;
  status: BriefingStatus;
  text: string;
  summaryText: string;
  externalMessageId?: string;
  createdAt: number;
  updatedAt: number;
}

export class BriefingPersistenceError extends Error {
  constructor(cause: unknown) {
    super('每日晨报本地持久化失败。', { cause });
    this.name = 'BriefingPersistenceError';
  }
}

export const briefingRouteKey = (route: ChannelRoute): string =>
  JSON.stringify([route.channel, route.accountId, route.roomType, route.roomId]);

function mapEdition(row: Record<string, unknown>): BriefingEdition {
  return {
    id: String(row.id),
    date: String(row.date),
    routeKey: String(row.route_key),
    manual: Number(row.manual) === 1,
    status: String(row.status) as BriefingStatus,
    text: String(row.text),
    summaryText: String(row.summary_text),
    ...(row.external_message_id == null ? {} : { externalMessageId: String(row.external_message_id) }),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Isolated ledger for unified morning briefing delivery receipts. */
export class BriefingStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(path: string) {
    let db: DatabaseSync | undefined;
    try {
      mkdirSync(dirname(path), { recursive: true });
      db = new DatabaseSync(path);
      db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
      const mode = db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode;
      if (mode !== 'wal') throw new Error('无法启用 SQLite WAL 日志模式。');
      db.exec(`
        CREATE TABLE IF NOT EXISTS briefing_editions (
          id TEXT PRIMARY KEY,
          date TEXT NOT NULL,
          route_key TEXT NOT NULL,
          manual INTEGER NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending','sending','sent','uncertain','rejected','expired')),
          text TEXT NOT NULL,
          summary_text TEXT NOT NULL,
          external_message_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS briefing_scheduled_once
          ON briefing_editions(date, route_key) WHERE manual = 0;
        CREATE INDEX IF NOT EXISTS briefing_editions_status
          ON briefing_editions(status, date);
      `);
      this.db = db;
    } catch (error) {
      db?.close();
      throw new BriefingPersistenceError(error);
    }
  }

  private safe<T>(operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      throw new BriefingPersistenceError(error);
    }
  }

  private transaction<T>(operation: () => T): T {
    return this.safe(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = operation();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        if (this.db.isTransaction) {
          try { this.db.exec('ROLLBACK'); } catch {}
        }
        throw error;
      }
    });
  }

  /** Fast no-op when no row was left mid-send; interrupted sends become uncertain and never retry. */
  recover(now: number): number {
    if (!this.safe(() => this.db.prepare("SELECT 1 FROM briefing_editions WHERE status='sending' LIMIT 1").get())) {
      return 0;
    }
    return this.transaction(() =>
      Number(this.db.prepare("UPDATE briefing_editions SET status='uncertain', updated_at=? WHERE status='sending'").run(now).changes),
    );
  }

  get(id: string): BriefingEdition | undefined {
    return this.safe(() => {
      const row = this.db.prepare('SELECT * FROM briefing_editions WHERE id=?').get(id);
      return row ? mapEdition(row) : undefined;
    });
  }

  getScheduled(date: string, routeKey: string): BriefingEdition | undefined {
    return this.safe(() => {
      const row = this.db.prepare('SELECT * FROM briefing_editions WHERE date=? AND route_key=? AND manual=0').get(date, routeKey);
      return row ? mapEdition(row) : undefined;
    });
  }

  latestScheduled(): BriefingEdition | undefined {
    return this.safe(() => {
      const row = this.db.prepare('SELECT * FROM briefing_editions WHERE manual=0 ORDER BY date DESC, updated_at DESC LIMIT 1').get();
      return row ? mapEdition(row) : undefined;
    });
  }

  createScheduled(input: {
    id?: string;
    date: string;
    routeKey: string;
    text: string;
    summaryText: string;
    now: number;
  }): BriefingEdition {
    const id = input.id ?? randomUUID();
    return this.transaction(() => {
      this.db.prepare(`INSERT OR IGNORE INTO briefing_editions
        (id, date, route_key, manual, status, text, summary_text, external_message_id, created_at, updated_at)
        VALUES (?, ?, ?, 0, 'pending', ?, ?, NULL, ?, ?)`)
        .run(id, input.date, input.routeKey, input.text, input.summaryText, input.now, input.now);
      return this.getScheduled(input.date, input.routeKey)!;
    });
  }

  beginSend(id: string, now: number): boolean {
    return this.transaction(() =>
      Number(this.db.prepare("UPDATE briefing_editions SET status='sending', updated_at=? WHERE id=? AND status='pending'")
        .run(now, id).changes) === 1,
    );
  }

  ackSend(id: string, status: 'sent' | 'uncertain' | 'rejected', now: number, externalId?: string): BriefingEdition {
    if (!['sent', 'uncertain', 'rejected'].includes(status)) {
      throw new BriefingPersistenceError(new Error('晨报投递状态无效。'));
    }
    return this.transaction(() => {
      const row = this.db.prepare('SELECT status FROM briefing_editions WHERE id=?').get(id);
      if (!row || row.status !== 'sending') {
        throw new Error('晨报投递记录不存在或未处于发送中状态。');
      }
      this.db.prepare("UPDATE briefing_editions SET status=?, external_message_id=?, updated_at=? WHERE id=? AND status='sending'")
        .run(status, status === 'sent' ? (externalId ?? null) : null, now, id);
      return this.get(id)!;
    });
  }

  expireBefore(date: string, now: number): number {
    if (!this.safe(() => this.db.prepare("SELECT 1 FROM briefing_editions WHERE manual=0 AND status='pending' AND date<? LIMIT 1").get(date))) {
      return 0;
    }
    return this.transaction(() =>
      Number(this.db.prepare("UPDATE briefing_editions SET status='expired', updated_at=? WHERE manual=0 AND status='pending' AND date<?")
        .run(now, date).changes),
    );
  }

  recordManual(input: {
    id?: string;
    date: string;
    routeKey: string;
    status: BriefingStatus;
    text: string;
    summaryText: string;
    externalMessageId?: string;
    now: number;
  }): BriefingEdition {
    const id = input.id ?? randomUUID();
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO briefing_editions
        (id, date, route_key, manual, status, text, summary_text, external_message_id, created_at, updated_at)
        VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.date, input.routeKey, input.status, input.text, input.summaryText, input.externalMessageId ?? null, input.now, input.now);
      return this.get(id)!;
    });
  }

  close(): void {
    if (this.closed) return;
    this.safe(() => this.db.close());
    this.closed = true;
  }
}
