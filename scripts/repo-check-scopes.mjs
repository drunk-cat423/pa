import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const scopeFiles = {
  briefing: ['briefing-service.test.mjs'],
  'codex-read': ['codex-read-e2e.test.mjs', 'codex-read-route.test.mjs', 'codex-read-adapter.test.mjs', 'codex-read-service.test.mjs', 'codex-read-worktree.test.mjs'],
  console: ['console-server.test.mjs'],
  coordinator: ['task-coordinator-p1.test.mjs', 'task-coordinator-p2.test.mjs', 'task-coordinator-p3.test.mjs', 'task-coordinator-p4.test.mjs', 'task-coordinator-p5.test.mjs', 'task-coordinator-p6.test.mjs', 'task-coordinator-operations.test.mjs', 'task-coordinator-upgrade.test.mjs'],
  delegation: ['delegation-diagnostics.test.mjs', 'publish-inbox.test.mjs', 'publisher-controller.test.mjs'],
  documents: ['document-inbox.test.mjs'],
  efficiency: ['search-concurrency.test.mjs', 'storage-efficiency.test.mjs'],
  trending: ['trending-content.test.mjs', 'trending-service.test.mjs'],
  ops: ['ops-status.test.mjs', 'ops-deploy-and-storage.test.mjs', 'context-timestamps-1214-compaction.test.mjs'],
  cache: ['runtime-cache-prefix.test.mjs', 'ops-status.test.mjs', 'prompt-budget-and-prepare-model.test.mjs'],
  chat: [
    'answer-grounding.test.mjs',
    'briefing-service.test.mjs',
    'channel-utils-and-turn-state.test.mjs',
    'context-people.test.mjs',
    'context-timestamps-1214-compaction.test.mjs',
    'document-inbox.test.mjs',
    'prompt-budget-and-prepare-model.test.mjs',
    'tool-recovery-e2e.test.mjs',
    'channel-async.test.mjs',
    'channel-admission-atomic.test.mjs',
    'channel-web-tools.test.mjs',
    'research-e2e.test.mjs',
    'reminder-runtime.test.mjs',
    'runtime-cache-prefix.test.mjs',
    'session-integrity.test.mjs',
  ],
  memory: [
    'auto-memory.test.mjs',
    'auto-memory-retrieval.test.mjs',
    'context-people.test.mjs',
    'context-timestamps-1214-compaction.test.mjs',
    'material-components-e2e.test.mjs',
    'material-profile-delta.test.mjs',
    'memory-1m-and-profile-dedup.test.mjs',
    'memory-context.test.mjs',
    'memory-recovery-e2e.test.mjs',
    'memory-robustness-e2e.test.mjs',
    'memory-text-stopwords.test.mjs',
    'person-profile-policy.test.mjs',
  ],
  context: [
    'storage-efficiency.test.mjs',
    'answer-grounding.test.mjs',
    'auto-memory.test.mjs',
    'calibrated-compression.test.mjs',
    'context-people.test.mjs',
    'context-timestamps-1214-compaction.test.mjs',
    'image-context.test.mjs',
    'memory-1m-and-profile-dedup.test.mjs',
    'memory-context.test.mjs',
    'memory-recovery-e2e.test.mjs',
    'runtime-search-boundaries.test.mjs',
    'runtime-token-calibration.test.mjs',
    'runtime-cache-prefix.test.mjs',
  ],
  delivery: [
    'briefing-service.test.mjs',
    'channel-admission-atomic.test.mjs',
    'channel-async.test.mjs',
    'channel-task-store.test.mjs',
    'channel-utils-and-turn-state.test.mjs',
    'document-inbox.test.mjs',
    'reminder-recurrence-and-snooze.test.mjs',
    'research-e2e.test.mjs',
    'reminder-service.test.mjs',
  ],
  research: [
    'research-archive.test.mjs',
    'research-cancel.test.mjs',
    'research-commands.test.mjs',
    'research-e2e.test.mjs',
    'research-materials.test.mjs',
    'research-retention-schema.test.mjs',
    'research-target.test.mjs',
    'tool-recovery-e2e.test.mjs',
  ],
  web: [
    'search-concurrency.test.mjs',
    'channel-web-tools.test.mjs',
    'image-context.test.mjs',
    'research-e2e.test.mjs',
    'research-materials.test.mjs',
    'runtime-search.test.mjs',
    'runtime-search-boundaries.test.mjs',
    'web-fetch-tolerant.test.mjs',
  ],
  storage: [
    'memory-v35-migration.test.mjs',
    'storage-efficiency.test.mjs',
    'channel-admission-atomic.test.mjs',
    'channel-task-store.test.mjs',
    'reminder-recurrence-and-snooze.test.mjs',
    'research-archive.test.mjs',
    'research-retention-schema.test.mjs',
    'session-integrity.test.mjs',
    'sqlite-utils.test.mjs',
    'work-ledger-migration.test.mjs',
    'work-ledger-store.test.mjs',
  ],
};

// Reuse the same scopes as local checks. An unknown source module fails closed
// to all existing regressions; changed/new test files are always included.
const sourceScopes = [
  [/^task-coordinator\//, ['coordinator', 'codex-read']],
  [/^runtime\.ts$/, ['chat', 'context', 'cache', 'research', 'web', 'delegation']],
  [/^context-(?:references|builder|compaction)\.ts$/, ['memory', 'context', 'cache', 'delivery']],
  [/^(?:runtime|conversation|turn-plan|context-|config|model|output-length|request-time)/, ['chat', 'context', 'cache', 'research']],
  [/^(?:image-|web-|plain-text|markdown-chunks)/, ['web', 'delivery', 'cache']],
  [/^reply-chunks\.ts$/, ['delivery']],
  [/^(?:auto-memory|memory|material-|person-|profile-|self-profile)/, ['memory', 'context', 'storage']],
  [/^research/, ['research']],
  [/^briefing-/, ['briefing', 'chat', 'delivery']],
  [/^document-assets\.ts$/, ['documents', 'chat', 'delivery']],
  [/^console-/, ['console']],
  [/^(?:sqlite-utils\.ts|migrations\/)/, ['storage', 'memory', 'research', 'briefing', 'documents', 'console', 'ops']],
  [/^publish-inbox\.ts$/, ['delegation', 'delivery']],
  [/^cli\.ts$/, ['chat', 'memory', 'storage']],
  [/^(?:reminder|work-ledger)/, ['chat', 'delivery', 'storage']],
  [/^trending/, ['trending']],
  [/^codex-read-/, ['codex-read']],
  [/^codex/, ['delegation', 'cache']],
  [/^(?:channel-|qq-|harness-policy)/, ['chat', 'delivery', 'storage', 'delegation', 'trending']],
  [/^(?:store|session-integrity|transcript|diagnostics|logs)/, ['storage', 'chat', 'memory', 'research']],
];

export function selectChangedTests(root, paths) {
  const selectedScopes = new Set(), changedTests = new Set();
  for (const name of paths) {
    if (name.startsWith('src/')) {
      const match = sourceScopes.find(([pattern]) => pattern.test(name.slice(4)));
      for (const scope of match?.[1] ?? ['all']) selectedScopes.add(scope);
    } else if (/^scripts\/(?:ops|deployment)\//.test(name)) {
      selectedScopes.add('ops');
    }
    if (name.startsWith('test/')) {
      if (/^test\/[A-Za-z0-9_.-]+\.test\.mjs$/.test(name) && existsSync(join(root, name))) changedTests.add(name.slice(5));
      else selectedScopes.add('all'); // Shared fixtures and removed tests can affect any regression.
    }
  }
  const all = () => readdirSync(join(root, 'test')).filter(name => name.endsWith('.test.mjs'));
  const files = [...new Set([...selectedScopes].flatMap(scope => scope === 'all' ? all() : scopeFiles[scope])
    .concat([...changedTests]))].filter(name => existsSync(join(root, 'test', name))).sort();
  return { scopes: [...selectedScopes].sort(), files };
}
