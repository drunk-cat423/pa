import { createServer } from 'node:http';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CodexWorkerStore, type CodexTask } from './codex-worker-store.js';

interface CodexHistoryConfig {
  directory: string;
  owner: string;
  socket: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}
export function codexWorkerConfig(env: NodeJS.ProcessEnv = process.env): CodexHistoryConfig {
  const directory = required(env, 'PA_CODEX_STATE_DIR');
  const owner = required(env, 'PA_CODEX_OWNER');
  const socket = required(env, 'PA_CODEX_SOCKET');
  if (!isAbsolute(directory) || !isAbsolute(socket)) throw new Error('Codex history paths must be absolute.');
  if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error('Codex owner must be the configured private route identity hash.');
  return { directory, owner, socket };
}

export async function startCodexWorker(config: CodexHistoryConfig): Promise<{ close(): Promise<void> }> {
  const store = new CodexWorkerStore(config.directory);
  const report = (task: CodexTask): CodexTask => {
    const view = { ...task };
    const result = join(config.directory, 'results', `${task.id}-${task.revision}`);
    for (const [key, filename] of [['summary', 'summary.txt'], ['evidence', 'commands.txt'], ['diff', 'diff.txt']] as const) {
      const file = join(result, filename);
      if (existsSync(file)) {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_100_000) throw new Error('Codex报告文件无效。');
        view[key] = readFileSync(file, 'utf8');
      }
    }
    return view;
  };
  const server = createServer((request, response) => {
    const send = (status: number, value: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(value));
    };
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET');
        send(405, { error: '旧 Codex 执行器已停止接单，仅支持查询历史任务。' }); return;
      }
      if (url.searchParams.get('owner') !== config.owner) {
        send(403, { error: '无权访问该执行器。' }); return;
      }
      if (url.pathname === '/tasks') {
        const requestId = url.searchParams.get('requestId') ?? undefined;
        const tasks = store.list(config.owner, requestId);
        send(200, { tasks: requestId ? tasks.map(report) : tasks.slice(0, 50).map(task => ({ id: task.id, revision: task.revision,
          requestId: task.requestId, status: task.status, archivedAt: task.archivedAt, summary: task.summary?.slice(0, 500) })) }); return;
      }
      const match = /^\/tasks\/([a-f0-9-]{36})$/.exec(url.pathname);
      const revision = url.searchParams.get('revision');
      const task = match ? store.get(match[1]!, config.owner, revision ? Number(revision) : undefined) : undefined;
      send(task ? 200 : 404, task ? report(task) : { error: '没有找到该任务。' });
    } catch { send(400, { error: '旧任务记录暂不可读。' }); }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  if (process.platform !== 'win32') mkdirSync(dirname(config.socket), { recursive: true, mode: 0o750 });
  await new Promise<void>((accept, reject) => { server.once('error', reject); server.listen(config.socket, accept); });
  try {
    if (process.platform !== 'win32') chmodSync(config.socket, 0o660);
  } catch (error) { server.close(); throw error; }
  return { async close() {
    server.closeAllConnections();
    await new Promise<void>(accept => server.close(() => accept()));
  } };
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  startCodexWorker(codexWorkerConfig()).then(worker => {
    process.once('SIGTERM', () => { void worker.close().then(() => process.exit(0)); });
    process.once('SIGINT', () => { void worker.close().then(() => process.exit(0)); });
    console.log('Codex history ready (read-only).');
  }).catch(error => { console.error(error instanceof Error ? error.message : 'Codex worker startup failed.'); process.exitCode = 1; });
}
