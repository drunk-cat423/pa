import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { decodeCodexReadMaterialRef, isCodexReadRefSpec } from '../codex-read-project.js';
import { TaskCoordinatorError } from './store.js';
import {
  MAX_WORKER_REPORT_BYTES, WORKER_PROTOCOL_VERSION,
  type WorkerAdapter, type WorkerAttemptFence, type WorkerEvent, type WorkerStart,
} from './worker-contract.js';
import type { WorkerConnection } from './worker-endpoint.js';

export const PROJECT_READ_CAPABILITY = 'project-read';
export const CODEX_READ_WORKER = 'codex-read';
export const CODEX_READ_POOL = 'codex-read-local';
const maxResultBytes = 32 * 1024;
const artifact = { reference: 'result.md', format: 'text/markdown' };
type Result = Extract<WorkerEvent, { kind: 'result' }>;
type ServiceReply = {
  state: 'running' | 'succeeded' | 'failed' | 'unknown' | 'ended_unknown' | 'absent' | 'refused';
  text?: string;
  resolvedCommit?: string;
};

function readResolvedCommit(value: object): string | undefined {
  return 'resolvedCommit' in value && typeof value.resolvedCommit === 'string' && /^[a-f0-9]{40}$/.test(value.resolvedCommit)
    ? value.resolvedCommit
    : undefined;
}

async function call(socketPath: string, path: string, signal: AbortSignal, body?: string): Promise<ServiceReply> {
  let connected = false;
  try {
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = request({
        socketPath, path, method: body === undefined ? 'GET' : 'POST', agent: false, signal,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, resolve);
      req.once('socket', socket => socket.once('connect', () => { connected = true; }));
      req.once('error', reject);
      req.end(body);
    });
    // JSON escaping can expand a valid Markdown result up to six times.
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > maxResultBytes * 6 + 1024) return { state: 'unknown' };
      chunks.push(chunk);
    }
    if (body !== undefined && [400, 403, 413, 422].includes(response.statusCode ?? 0)) return { state: 'refused' };
    if (body !== undefined && response.statusCode === 409) {
      const conflict = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return { state: conflict?.error === 'worker_busy' ? 'refused' : 'unknown' };
    }
    if (response.statusCode !== 200 && response.statusCode !== 202) return { state: 'unknown' };
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || !('state' in value)) return { state: 'unknown' };
    const resolvedCommit = readResolvedCommit(value);
    if (value.state === 'succeeded' || value.state === 'failed') {
      return {
        state: value.state,
        ...('text' in value && typeof value.text === 'string' ? { text: value.text } : {}),
        ...(resolvedCommit ? { resolvedCommit } : {}),
      };
    }
    if (value.state === 'unknown' && 'stopped' in value && value.stopped === true) {
      return { state: 'ended_unknown', ...(resolvedCommit ? { resolvedCommit } : {}) };
    }
    if (value.state === 'running' || value.state === 'absent') {
      return { state: value.state, ...(resolvedCommit ? { resolvedCommit } : {}) };
    }
  } catch (error) {
    // Refused local connect means no bytes crossed the socket. All later failures must be reconciled by key.
    if (body !== undefined && !connected && error instanceof Error && 'code' in error
      && (error.code === 'ECONNREFUSED' || error.code === 'ENOENT')) return { state: 'refused' };
  }
  return { state: 'unknown' };
}

export function createCodexReadAdapter(socketPath: string, projects: Readonly<Record<string, string>> | undefined,
  connection: () => WorkerConnection, materialsFor: (key: string) => readonly string[] | undefined): WorkerAdapter {
  const resolvedCommits = new Map<string, string>();
  function finish(fence: WorkerAttemptFence, reply: ServiceReply, materials: readonly string[]): void {
    const project = materials[0]!;
    const commit = decodeCodexReadMaterialRef(materials[1]!);
    const resolved = reply.resolvedCommit ?? resolvedCommits.get(fence.attemptKey);
    resolvedCommits.delete(fence.attemptKey);
    const source = resolved && resolved !== commit
      ? `${project} @ ${commit} (${resolved})`
      : `${project} @ ${resolved ?? commit}`;
    let outcome: Result['outcome'] = 'failed';
    let summary = 'Codex 未完成项目分析：' + source;
    const artifacts: { reference: string; format: string }[] = [];
    if (reply.state === 'succeeded') {
      const text = reply.text;
      if (typeof text !== 'string' || !text.trim() || text.includes('\0') || Buffer.byteLength(text) > maxResultBytes
        || /[\p{Surrogate}]/u.test(text)) {
        summary = 'Codex 已结束，但结果文件为空、超长或编码无效：' + source;
      } else {
        const baselineNote = resolved && resolved !== commit
          ? `\n\n---\n分析基线：${project} @ ${resolved}（${commit}）\n`
          : '';
        const finalText = baselineNote && Buffer.byteLength(text + baselineNote) <= maxResultBytes
          ? text + baselineNote
          : text;
        const bytes = Buffer.from(finalText);
        try {
          connection().stageArtifact(fence, { ...artifact, bytes, sha256: createHash('sha256').update(bytes).digest('hex') });
          outcome = 'succeeded';
          artifacts.push(artifact);
          summary = '已完成只读分析：' + source + '，详见 result.md。';
        } catch (error) {
          if (!(error instanceof TaskCoordinatorError) || error.code !== 'invalid_state') throw error;
          summary = 'Codex 已结束；原版本先前已结案，本次文件未加入原结果：' + source;
        }
      }
    }
    const { attemptKey, leaseGeneration, attemptToken } = fence;
    const report = connection().report(Buffer.from(JSON.stringify({
      protocolVersion: WORKER_PROTOCOL_VERSION, attemptKey, leaseGeneration, attemptToken, eventSeq: 1,
      event: { kind: 'result', outcome, summary, evidence: [], artifacts } satisfies Result,
    })));
    if (!['recorded','late','duplicate'].includes(report.disposition)) throw new Error('codex_read_report_rejected');
  }

  return {
    declaration: {
      workerId: CODEX_READ_WORKER, protocolVersion: WORKER_PROTOCOL_VERSION, effects: 'external',
      capabilities: [{ name: PROJECT_READ_CAPABILITY, inputFormats: [], outputFormats: [artifact.format], requiredPermissions: [] }],
      resources: [{ poolId: CODEX_READ_POOL, units: 1 }],
      limits: { maxConcurrent: 1, operationTimeoutMs: 5_000, reportBytes: MAX_WORKER_REPORT_BYTES },
      idempotentStart: true, canInspect: true, canStop: false, canResume: false,
    },
    async start(attempt: WorkerStart, signal: AbortSignal) {
      const [project, rawCommit] = attempt.materials;
      const commit = rawCommit === undefined ? undefined : decodeCodexReadMaterialRef(rawCommit);
      if (attempt.budget < 1 || !project || !commit || attempt.materials.length !== 2 || !projects
        || !Object.hasOwn(projects, project) || projects[project] !== commit || !isCodexReadRefSpec(commit)) {
        return { disposition: 'rejected' };
      }
      const { attemptKey, goal, deadlineAt } = attempt;
      const reply = await call(socketPath, '/attempts', signal, JSON.stringify({ attemptKey, project, commit, goal, deadlineAt }));
      if (reply.resolvedCommit) resolvedCommits.set(attemptKey, reply.resolvedCommit);
      if (reply.state === 'refused') return { disposition: 'rejected' };
      if (reply.state === 'absent' || reply.state === 'unknown' || reply.state === 'ended_unknown') return { disposition: 'unknown' };
      if (reply.state !== 'running') finish(attempt, reply, attempt.materials);
      return { disposition: 'accepted', externalId: attemptKey };
    },
    async inspect(fence, signal) {
      const reply = await call(socketPath, '/attempts/' + encodeURIComponent(fence.attemptKey), signal);
      if (reply.state === 'running') return { disposition: 'running' };
      if (reply.state === 'ended_unknown') {
        resolvedCommits.delete(fence.attemptKey);
        return { disposition: 'finished' };
      }
      if (reply.state !== 'succeeded' && reply.state !== 'failed') return { disposition: 'unknown' };
      const materials = materialsFor(fence.attemptKey);
      if (!materials) return { disposition: 'unknown' };
      finish(fence, reply, materials);
      return { disposition: 'finished' };
    },
  };
}
