import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface CodexTask {
  id: string;
  requestId: string;
  owner: string;
  revision: number;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';
  mode: 'read' | 'fix';
  prompt: string;
  createdAt: string;
  updatedAt: string;
  threadId?: string;
  baseCommit?: string;
  source?: string;
  model: string;
  reasoning: string;
  summary?: string;
  evidence?: string;
  diff?: string;
  memoryPeakBytes?: number;
  archivedAt?: string;
  reclaimedAt?: string;
}
export class CodexWorkerStore {
  private readonly tasks: CodexTask[];

  constructor(directory: string) {
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error('Invalid Codex state directory.');
    const file = join(directory, 'tasks.json');
    const ledger = lstatSync(file, { throwIfNoEntry: false });
    if (!ledger) { this.tasks = []; return; }
    if (!ledger.isFile()) throw new Error('Invalid Codex ledger.');
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data?.version !== 1 || !Array.isArray(data.tasks)) throw new Error('Invalid Codex ledger.');
    this.tasks = data.tasks;
  }

  list(owner: string, requestId?: string): CodexTask[] {
    if (requestId) return this.tasks.filter(task => task.owner === owner && task.requestId === requestId);
    const latest = new Map<string, CodexTask>();
    for (const task of this.tasks) if (task.owner === owner) latest.set(task.id, task);
    return [...latest.values()].toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  get(id: string, owner: string, revision?: number): CodexTask | undefined {
    return this.tasks.findLast(task => task.id === id && task.owner === owner && (revision === undefined || task.revision === revision));
  }
}
