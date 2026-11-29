import { createHash } from 'node:crypto';
import { get } from 'node:http';
import type { ChannelRoute } from './channel-types.js';
import type { HarnessPolicy } from './harness-policy.js';
import { MemoryError } from './memory-types.js';

interface CodexTask {
  id: string; revision: number; status: string; summary?: string; diff?: string;
}
type Binding = HarnessPolicy['ownerBindings'][number];
class CodexResponseError extends MemoryError {
  constructor(message: string, readonly statusCode: number) { super(message); }
}
const routeKey = (route: ChannelRoute) => JSON.stringify([route.channel, route.accountId, route.roomType, route.roomId]);
export const codexOwnerKey = (binding: Binding) => createHash('sha256').update(JSON.stringify([
  binding.route.channel, binding.route.accountId, binding.route.roomType, binding.route.roomId, binding.senderId,
])).digest('hex');
export function findTaskPrivateOwner(policy: HarnessPolicy, routes: readonly ChannelRoute[]): Binding | undefined {
  const allowed = new Set(routes.map(routeKey));
  const candidates = policy.ownerBindings.filter(binding => binding.route.channel === 'qq'
    && binding.route.roomType === 'private' && binding.senderId === binding.route.roomId && allowed.has(routeKey(binding.route)));
  return candidates.length === 1 ? candidates[0] : undefined;
}
export function codexPrivateOwner(policy: HarnessPolicy, routes: readonly ChannelRoute[]): Binding {
  const owner = findTaskPrivateOwner(policy, routes);
  if (!owner) throw new Error('后台委派需要唯一已授权且已接入的本人 QQ 私聊绑定。');
  return owner;
}
function validTask(value: unknown): CodexTask {
  if (!value || typeof value !== 'object') throw new MemoryError('Codex任务响应无效。');
  const t = value as CodexTask;
  if (typeof t.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(t.id) || !Number.isSafeInteger(t.revision) || t.revision < 1
    || typeof t.status !== 'string' || !['queued', 'running', 'completed', 'failed', 'interrupted', 'blocked', 'partial'].includes(t.status)
    || ['summary', 'diff'].some(key => t[key as keyof CodexTask] !== undefined && typeof t[key as keyof CodexTask] !== 'string')) {
    throw new MemoryError('Codex任务响应字段无效。');
  }
  return t;
}
const safeText = (text: string) => text.replace(/<(?=\/?(?:qqbot-|@))/gi, '〈');
const textLimit = (text: string, limit: number) => [...safeText(text)].slice(0, limit).join('');
function resultText(task: CodexTask): string {
  // Older workers included fenced command output and patches in their final answer.
  const prose = (task.summary ?? '').replace(/^`{3,}[^\n]*\n[\s\S]*?(?:^`{3,}[^\n]*(?:\n|$)|(?![\s\S]))/gm, '')
    .split(/^(?:diff --git |--- (?:a\/|\/dev\/null)|@@ -)/m, 1)[0]!.trim();
  const state: Record<string, string> = { queued: '排队中，已停止派单', running: '执行中，最终结果未确认',
    completed: '已完成', failed: '未完成', partial: '部分完成', blocked: '遇到阻塞', interrupted: '执行中断' };
  return [`任务 ${task.id} · 第 ${task.revision} 版 · 封存时状态：${state[task.status] ?? task.status}`,
    textLimit(prose || '这次没有可用的文字结论。', 650),
    ...(task.diff?.startsWith('diff --git ') ? ['历史记录中包含代码补丁。'] : []),
  ].join('\n');
}

async function getHistory(socketPath: string, path: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = get({ socketPath, path }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2_000_000) req.destroy(new Error('response too large'));
        else chunks.push(chunk);
      });
      response.on('error', () => reject(new MemoryError('旧任务查询中断。')));
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new CodexResponseError('旧任务查询失败。', response.statusCode ?? 500)); return;
        }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new MemoryError('旧任务响应无效。')); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.on('error', () => reject(new MemoryError('旧任务执行器暂不可用。')));
  });
}

export async function readLegacyCodexHistory(socketPath: string, owner: string, id?: string): Promise<string> {
  if (id !== undefined && !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new MemoryError('旧任务编号无效。');
  try {
    const target = id ? '/tasks/' + encodeURIComponent(id) : '/tasks';
    const value = await getHistory(socketPath, target + '?owner=' + encodeURIComponent(owner));
    if (id) return resultText(validTask(value));
    if (!value || typeof value !== 'object' || !('tasks' in value) || !Array.isArray(value.tasks) || value.tasks.length > 1000) {
      throw new MemoryError('旧任务列表无效。');
    }
    if (!value.tasks.length) return '这条私聊没有可查询的旧 Codex 任务。';
    return '旧 Codex 任务（只读）\n' + value.tasks.slice(0, 10).map(task => resultText(validTask(task)).split('\n', 1)[0]).join('\n');
  } catch (error) {
    if (!(error instanceof MemoryError)) throw error;
    if (error instanceof CodexResponseError && error.statusCode === 404) return '这条私聊下没有找到该旧任务。';
    return '暂时无法查询旧任务。旧记录仍保留。';
  }
}
