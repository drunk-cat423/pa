import { listenWorkerSocket } from './codex-read-socket.js';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { confirmedStopped, linuxProcessScope, type ProcessFence } from './codex-read-process.js';
import { projectRegistry, readProject, type CodexReadProject } from './codex-read-project.js';
import { CodexReadGroupStopped, cliReadRunner, maxReadResultBytes, type CodexReadRunner } from './codex-read-runner.js';

export type { CodexReadRunner, CodexReadProject };
export interface CodexReadServiceConfig {
  readonly socket: string;
  readonly directory: string;
  readonly projects: readonly CodexReadProject[];
  readonly codexBin: string;
  readonly codexHome: string;
  readonly gitBin?: string;
  readonly model?: string;
}

export function codexReadConfig(env = process.env): CodexReadServiceConfig {
  function path(key: string) {
    const value = env[key]?.trim();
    if (!value || !isAbsolute(value)) throw new Error('Invalid ' + key);
    return value;
  }
  const registryFile = path('PA_CODEX_READ_PROJECTS_FILE');
  const info = lstatSync(registryFile);
  if (!info.isFile() || info.size > 131_072) throw new Error('Invalid project registry.');
  const projects = [...projectRegistry(JSON.parse(readFileSync(registryFile,'utf8'))).values()];
  return {
    projects, socket:path('PA_CODEX_READ_SOCKET'), directory:path('PA_CODEX_READ_STATE_DIR'),
    codexBin:path('PA_CODEX_READ_BIN'), codexHome:path('PA_CODEX_READ_HOME'),
    ...(env.PA_CODEX_READ_GIT_BIN ? { gitBin:path('PA_CODEX_READ_GIT_BIN') } : {}),
    ...(env.PA_CODEX_READ_MODEL ? { model:env.PA_CODEX_READ_MODEL } : {}),
  };
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
interface RequestData {attemptKey:string; project:string; commit:string; goal:string; deadlineAt:number}
interface Stored extends ProcessFence {attempt_key:string; input_hash:string; state:'running'|'succeeded'|'failed'|'unknown'; text:string|null; stopped:number}

class Refusal extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readRequest(req: IncomingMessage): Promise<RequestData> {
  let length = 0;
  const chunks: Buffer[] = [];
  if (Number(req.headers['content-length']) > 32_768) {
    req.resume();
    throw new Refusal(413, 'request_too_large');
  }
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    length += part.length;
    if (length > 32_768) {
      req.resume();
      throw new Refusal(413, 'request_too_large');
    }
    chunks.push(part);
  }
  let value: Partial<RequestData> | null;
  try { value = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
  catch { throw new Refusal(400,'invalid_request'); }
  if (!value || typeof value !== 'object' || Object.keys(value).some(k => !['attemptKey','project','commit','goal','deadlineAt'].includes(k))
    || typeof value.attemptKey !== 'string' || !uuid.test(value.attemptKey) || typeof value.project !== 'string'
    || typeof value.commit !== 'string' || typeof value.goal !== 'string' || !value.goal.trim() || value.goal.length > 4000
    || typeof value.deadlineAt !== 'number' || !Number.isSafeInteger(value.deadlineAt)) throw new Refusal(400,'invalid_request');
  return {attemptKey:value.attemptKey,project:value.project,commit:value.commit,goal:value.goal,deadlineAt:value.deadlineAt};
}

export async function startCodexReadService(config: CodexReadServiceConfig, injectedRunner?: CodexReadRunner) {
  const projects = projectRegistry(config.projects);
  const scope = linuxProcessScope();
  const run = injectedRunner ?? cliReadRunner(config);
  if (![config.socket,config.directory,config.codexBin,config.codexHome].every(isAbsolute)
    || (config.gitBin && !isAbsolute(config.gitBin))) throw new Error('Codex worker paths must be absolute.');
  mkdirSync(config.directory,{recursive:true,mode:0o700});
  if (realpathSync(config.directory) !== resolve(config.directory)) throw new Error('Redirected Codex read state directory.');
  // This lock lives in a separate SQLite file so it can span the service lifetime
  // without blocking attempt commits. The OS releases it on process exit.
  const ownership = new DatabaseSync(join(config.directory,'instance-lock.sqlite'));
  try { ownership.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
  catch (error) { ownership.close(); throw error; }
  let db: DatabaseSync;
  try { db = new DatabaseSync(join(config.directory,'codex-read.sqlite')); }
  catch (error) { ownership.close(); throw error; }
  let work: Promise<void> | undefined;
  let abort: AbortController | undefined;
  let stopping = false;
  let healthy = true;
  function lookup(key:string) {
    const row = db.prepare('SELECT * FROM attempts WHERE attempt_key=?').get(key) as Stored | undefined;
    if (row?.state === 'unknown' && !row.stopped && confirmedStopped(row,scope)) {
      db.prepare("UPDATE attempts SET stopped=1 WHERE attempt_key=? AND state='unknown'").run(key);
      row.stopped = 1;
    }
    return row;
  }
  function view(row:Stored) { return {state:row.state,...(row.text ? {text:row.text} : {}),...(row.state === 'unknown' && row.stopped ? {stopped:true} : {})}; }
  async function execute(input:RequestData, project:CodexReadProject, signal:AbortSignal, deadline:number) {
    let stopped = false;
    let state:Stored['state'] = 'failed';
    let text: string | null = '未能读取登记版本的允许文件，未启动 Codex。';
    try {
      const snapshot = await readProject(project,input.goal,config.gitBin ?? 'git',signal);
      signal.throwIfAborted();
      state = 'unknown'; text = null;
      const result = await run(snapshot,signal,pid => {
        const change = db.prepare("UPDATE attempts SET process_group=? WHERE attempt_key=? AND state='running' AND process_group=0")
          .run(pid,input.attemptKey);
        if (change.changes !== 1) throw new Error('Lost launch ownership.');
      },deadline);
      stopped = true;
      if (!signal.aborted) {
        const valid = typeof result === 'string' && !!result.trim() && !/[\0\p{Surrogate}]/u.test(result)
          && Buffer.byteLength(result) <= maxReadResultBytes;
        state = valid ? 'succeeded' : 'failed';
        text = valid ? result : 'Codex 已结束，但没有返回符合要求的文字结果。';
      }
    } catch (error) { stopped = error instanceof CodexReadGroupStopped; }
    db.prepare("UPDATE attempts SET state=?,text=?,stopped=? WHERE attempt_key=? AND state='running'").run(state,text,Number(stopped),input.attemptKey);
  }
  const server = createServer(async (req,res) => {
    const send = (status:number,value:unknown) => {
      res.writeHead(status,{'content-type':'application/json; charset=utf-8'}); res.end(JSON.stringify(value));
    };
    try {
      if (stopping || !healthy) { send(503,{error:'service_unavailable'}); return; }
      const path = req.url ?? '';
      if (req.method === 'GET' && path.startsWith('/attempts/') && uuid.test(path.slice(10))) {
        const row = lookup(path.slice(10));
        send(200,row ? view(row) : {state:'absent'}); return;
      }
      if (req.method !== 'POST' || path !== '/attempts') throw new Refusal(404,'not_found');
      const input = await readRequest(req);
      if (stopping || !healthy) { send(503,{error:'service_unavailable'}); return; }
      const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const existing = lookup(input.attemptKey);
      if (existing) {
        if (existing.input_hash !== hash) throw new Refusal(409,'attempt_key_conflict');
        send(200,view(existing)); return;
      }
      const project = projects.get(input.project);
      if (!project || project.commit !== input.commit) throw new Refusal(403,'unregistered_project_or_commit');
      const now = Date.now();
      const deadline = Math.min(input.deadlineAt, now+300_000);
      const remaining = deadline-now;
      if (remaining <= 0) throw new Refusal(422,'expired');
      if (work) throw new Refusal(409,'worker_busy');
      for (const {attempt_key} of db.prepare("SELECT attempt_key FROM attempts WHERE state='unknown' AND stopped=0").all()) {
        if (!lookup(String(attempt_key))?.stopped) throw new Refusal(409,'worker_busy');
      }
      const gated = !injectedRunner && scope;
      db.prepare("INSERT INTO attempts(attempt_key,input_hash,state,boot_id,pid_namespace,process_group) VALUES(?,?,'running',?,?,?)")
        .run(input.attemptKey,hash,scope?.bootId ?? null,scope?.namespace ?? null,gated ? 0 : null);
      abort = new AbortController();
      work = execute(input,project,AbortSignal.any([abort.signal,AbortSignal.timeout(remaining)]),deadline)
        .catch(() => { healthy = false; }).finally(() => { work=undefined; abort=undefined; });
      send(202,{state:'running'});
    } catch (error) {
      if (error instanceof Refusal) send(error.status,{error:error.message});
      else send(503,{error:'service_unavailable'});
    }
  });
  server.requestTimeout = 10_000; server.headersTimeout = 10_000;
  try {
    db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS attempts(attempt_key TEXT PRIMARY KEY,input_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed','unknown')),text TEXT,stopped INTEGER NOT NULL DEFAULT 0 CHECK(stopped IN (0,1))) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS codex_read_active ON attempts(state) WHERE state='running';
      CREATE TABLE IF NOT EXISTS service_socket(id INTEGER PRIMARY KEY CHECK(id=1), path TEXT NOT NULL) STRICT;`);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('attempts') WHERE name='boot_id'").get()) {
        db.exec(`ALTER TABLE attempts ADD COLUMN boot_id TEXT;
          ALTER TABLE attempts ADD COLUMN pid_namespace TEXT;
          ALTER TABLE attempts ADD COLUMN process_group INTEGER CHECK(process_group>=0);`);
      }
      db.exec("CREATE INDEX IF NOT EXISTS codex_read_unconfirmed ON attempts(attempt_key) WHERE state='unknown' AND stopped=0");
      if (scope) db.prepare("UPDATE attempts SET boot_id=? WHERE boot_id IS NULL AND state IN ('running','unknown') AND stopped=0")
        .run(scope.bootId);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    db.prepare('INSERT INTO service_socket(id,path) VALUES(1,?) ON CONFLICT DO NOTHING').run(config.socket);
    if (db.prepare('SELECT path FROM service_socket WHERE id=1').get()?.path !== config.socket) throw new Error('State directory belongs to another socket.');
    await listenWorkerSocket(server,config.socket,db);
    db.exec("UPDATE attempts SET state='unknown',text=NULL WHERE state='running'");
  } catch (error) {
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    db.close(); ownership.close(); throw error;
  }
  let closed:Promise<void> | undefined;
  return { close() {
    return closed ??= (async () => {
      stopping = true; abort?.abort();
      const drain = new Promise<void>(done => server.close(() => done()));
      server.closeAllConnections(); await drain; await work; db.close(); ownership.close();
    })();
  }};
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.umask(0o077);
  startCodexReadService(codexReadConfig()).then(service => {
    for (const sig of ['SIGINT','SIGTERM'] as const) process.once(sig,() => { void service.close().catch(() => {process.exitCode=1;}); });
    console.log('PA read-only Codex worker ready.');
  }).catch(() => { console.error('Codex read worker failed to start.'); process.exitCode=1; });
}
