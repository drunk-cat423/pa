import { listenWorkerSocket } from './codex-read-socket.js';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { confirmedStopped, linuxProcessScope, type ProcessFence } from './codex-read-process.js';
import {
  materializeReadonlyWorktree, projectRegistry, readProject, removeReadonlyTree, resolveProjectCommit,
  type CodexReadInput, type CodexReadProject, type CodexReadProjectInput,
} from './codex-read-project.js';
import { CodexReadGroupStopped, cliReadRunner, maxReadResultBytes, type CodexReadRunner } from './codex-read-runner.js';

export type { CodexReadRunner, CodexReadProject, CodexReadProjectInput };
export interface CodexReadServiceConfig {
  readonly socket: string;
  readonly directory: string;
  readonly projects: readonly CodexReadProjectInput[];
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
interface Stored extends ProcessFence {
  attempt_key: string;
  input_hash: string;
  state: 'running' | 'succeeded' | 'failed' | 'unknown';
  text: string | null;
  stopped: number;
  resolved_commit: string | null;
}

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
  function view(row:Stored) {
    return {
      state: row.state,
      ...(row.resolved_commit ? { resolvedCommit: row.resolved_commit } : {}),
      ...(row.text ? { text: row.text } : {}),
      ...(row.state === 'unknown' && row.stopped ? { stopped: true } : {}),
    };
  }
  async function execute(input:RequestData, project:CodexReadProject, resolvedCommit:string, signal:AbortSignal, deadline:number) {
    let stopped = false;
    let state:Stored['state'] = 'failed';
    let text: string | null = '未能读取登记版本的允许文件，未启动 Codex。';
    let worktreeDir: string | undefined;
    try {
      let runInput: CodexReadInput;
      if (project.mode === 'worktree') {
        worktreeDir = await mkdtemp(join(config.directory, 'worktree-'));
        const materialized = await materializeReadonlyWorktree(project, resolvedCommit, worktreeDir, config.gitBin ?? 'git', signal);
        runInput = {
          project: project.name,
          commit: resolvedCommit,
          goal: input.goal,
          files: [],
          mode: 'worktree',
          worktreePath: worktreeDir,
          fileList: materialized.fileList,
          skippedCount: materialized.skippedCount,
        };
      } else {
        runInput = await readProject(project, input.goal, config.gitBin ?? 'git', signal, resolvedCommit);
      }
      signal.throwIfAborted();
      state = 'unknown'; text = null;
      const result = await run(runInput,signal,pid => {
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
    finally {
      if (worktreeDir) {
        try { await removeReadonlyTree(worktreeDir); } catch { /* ignore cleanup errors */ }
      }
    }
    db.prepare("UPDATE attempts SET state=?,text=?,stopped=? WHERE attempt_key=? AND state='running'").run(state,text,Number(stopped),input.attemptKey);
  }
  const server = createServer(async (req,res) => {
    const send = (status:number,value:unknown) => {
      res.writeHead(status,{'content-type':'application/json; charset=utf-8'}); res.end(JSON.stringify(value));
    };
    try {
      if (stopping || !healthy) { send(503,{error:'service_unavailable'}); return; }
      const path = req.url ?? '';
      if (req.method === 'GET' && path === '/projects') {
        send(200, {
          projects: [...projects.values()].map(p => ({
            name: p.name,
            mode: p.mode,
            ...(p.commit ? { commit: p.commit } : {}),
            ...(p.branch ? { branch: p.branch } : {}),
          })),
        });
        return;
      }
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
      if (!project) throw new Refusal(403,'unregistered_project_or_commit');
      if (project.commit) {
        if (project.commit !== input.commit) throw new Refusal(403,'unregistered_project_or_commit');
      } else if (project.branch) {
        if (input.commit !== '*' && input.commit !== 'branch:' + project.branch && !/^[a-f0-9]{40}$/.test(input.commit)) {
          throw new Refusal(403,'unregistered_project_or_commit');
        }
      } else {
        throw new Refusal(403,'unregistered_project_or_commit');
      }
      if (Math.min(input.deadlineAt, Date.now()+300_000) - Date.now() <= 0) throw new Refusal(422,'expired');
      let resolvedCommit: string;
      try {
        resolvedCommit = await resolveProjectCommit(project, input.commit, config.gitBin ?? 'git', AbortSignal.timeout(10_000));
      } catch {
        throw new Refusal(403,'unregistered_project_or_commit');
      }
      if (stopping || !healthy) { send(503,{error:'service_unavailable'}); return; }
      const existingAfter = lookup(input.attemptKey);
      if (existingAfter) {
        if (existingAfter.input_hash !== hash) throw new Refusal(409,'attempt_key_conflict');
        send(200,view(existingAfter)); return;
      }
      const now = Date.now();
      const deadline = Math.min(input.deadlineAt, now+300_000);
      const remaining = deadline-now;
      if (remaining <= 0) throw new Refusal(422,'expired');
      if (work) throw new Refusal(409,'worker_busy');
      for (const {attempt_key} of db.prepare("SELECT attempt_key FROM attempts WHERE state='unknown' AND stopped=0").all()) {
        if (!lookup(String(attempt_key))?.stopped) throw new Refusal(409,'worker_busy');
      }
      const gated = !injectedRunner && scope;
      db.prepare("INSERT INTO attempts(attempt_key,input_hash,state,boot_id,pid_namespace,process_group,resolved_commit) VALUES(?,?,'running',?,?,?,?)")
        .run(input.attemptKey,hash,scope?.bootId ?? null,scope?.namespace ?? null,gated ? 0 : null,resolvedCommit);
      abort = new AbortController();
      work = execute(input,project,resolvedCommit,AbortSignal.any([abort.signal,AbortSignal.timeout(remaining)]),deadline)
        .catch(() => { healthy = false; }).finally(() => { work=undefined; abort=undefined; });
      send(202,{state:'running',resolvedCommit});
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
      if (!db.prepare("SELECT 1 FROM pragma_table_info('attempts') WHERE name='resolved_commit'").get()) {
        db.exec('ALTER TABLE attempts ADD COLUMN resolved_commit TEXT;');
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
