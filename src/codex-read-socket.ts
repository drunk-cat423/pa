import { chmodSync, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { connect, type Server } from 'node:net';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

function listen(server: Server, path: string): Promise<void> {
  return new Promise((accept, reject) => {
    const listening = () => { server.off('error', error); accept(); };
    const error = (cause: Error) => { server.off('listening', listening); reject(cause); };
    server.once('error', error);
    server.once('listening', listening);
    server.listen(path);
  });
}

function identity(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat?.isSocket()) return [stat.dev, stat.ino, stat.ctimeNs].join(':');
  return undefined;
}

async function refused(path: string): Promise<boolean> {
  return new Promise(done => {
    const probe = connect(path);
    const finish = (confirmed: boolean) => { probe.destroy(); done(confirmed); };
    probe.once('connect', () => finish(false));
    probe.once('error', error => finish((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'));
    probe.setTimeout(1000, () => finish(false));
  });
}

/** Caller holds this worker database's exclusive instance lock during bind and recovery. */
export async function listenWorkerSocket(server: Server, path: string, db: DatabaseSync): Promise<void> {
  if (process.platform === 'win32') return listen(server, path);
  db.exec('CREATE TABLE IF NOT EXISTS bound_socket (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL) STRICT');
  try {
    await listen(server, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    const dir = dirname(path);
    const stat = lstatSync(dir);
    const previous = db.prepare('SELECT identity FROM bound_socket WHERE id=1').get()?.identity;
    if (!previous || !stat.isDirectory() || stat.uid !== process.geteuid?.() || (stat.mode & 0o022)
      || realpathSync(dir) !== resolve(dir) || identity(path) !== previous || !await refused(path)
      || identity(path) !== previous) throw error;
    unlinkSync(path);
    await listen(server, path);
  }
  chmodSync(path, 0o660);
  const bound = identity(path);
  if (!bound) throw new Error('Cannot identify bound Codex socket.');
  db.prepare('INSERT INTO bound_socket VALUES(1,?) ON CONFLICT(id) DO UPDATE SET identity=excluded.identity').run(bound);
}
