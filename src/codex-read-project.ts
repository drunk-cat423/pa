import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { chmod, lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const decode = new TextDecoder('utf-8', { fatal: true });

export const DEFAULT_WORKTREE_MAX_FILES = 256;
export const MAX_WORKTREE_FILES_LIMIT = 512;
export const DEFAULT_WORKTREE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const MAX_WORKTREE_TOTAL_BYTES_LIMIT = 8_388_608;
export const MIN_WORKTREE_TOTAL_BYTES_LIMIT = 1024;
export const MAX_WORKTREE_FILE_BYTES = 262_144;

export type CodexReadMode = 'snapshot' | 'worktree';

export interface CodexReadProject {
  readonly name: string;
  readonly repository: string;
  readonly mode: CodexReadMode;
  readonly commit?: string;
  readonly branch?: string;
  readonly files?: readonly string[];
  readonly allowedPaths?: readonly string[];
  readonly maxFiles?: number;
  readonly maxTotalBytes?: number;
}

export interface CodexReadProjectInput {
  readonly name: string;
  readonly repository: string;
  readonly mode?: CodexReadMode;
  readonly commit?: string;
  readonly branch?: string;
  readonly files?: readonly string[];
  readonly allowedPaths?: readonly string[];
  readonly maxFiles?: number;
  readonly maxTotalBytes?: number;
}

export interface CodexReadInput {
  readonly project: string;
  readonly commit: string;
  readonly goal: string;
  readonly files: readonly { path: string; text: string }[];
  readonly mode?: CodexReadMode;
  readonly worktreePath?: string;
  readonly fileList?: readonly string[];
  readonly skippedCount?: number;
}

export interface MaterializedWorktree {
  readonly fileList: string[];
  readonly totalBytes: number;
  readonly skippedCount: number;
}

export function isSafeBranch(branch: unknown): branch is string {
  return typeof branch === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(branch)
    && !branch.includes('..')
    && !branch.includes('//')
    && !branch.includes('@{')
    && !branch.endsWith('.lock')
    && !branch.endsWith('/');
}

export function isCodexReadRefSpec(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (/^[0-9a-f]{40}$/.test(value) || value === '*') return true;
  return value.startsWith('branch:') && isSafeBranch(value.slice(7));
}

export function encodeCodexReadMaterialRef(ref: string): string {
  if (ref === '*') return 'ref_wildcard';
  if (ref.startsWith('branch:')) return 'ref_b_' + Buffer.from(ref.slice(7), 'utf8').toString('base64url');
  return ref;
}

export function decodeCodexReadMaterialRef(token: string): string {
  if (token === 'ref_wildcard') return '*';
  if (token.startsWith('ref_b_')) {
    try {
      const decoded = Buffer.from(token.slice(6), 'base64url').toString('utf8');
      if (isSafeBranch(decoded)) return 'branch:' + decoded;
    } catch { /* fall through */ }
  }
  return token;
}

function isSensitiveComponent(component: string): boolean {
  return /^\.env(?:\.|$)/i.test(component)
    || /secret/i.test(component)
    || /credential/i.test(component)
    || /^id_(?:rsa|ed25519)/i.test(component)
    || /^auth\.json$/i.test(component)
    || /\.(?:pem|key|p12|pfx|jks|db)$/i.test(component)
    || /\.sqlite/i.test(component);
}

export function allowedFile(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 240) return false;
  return path.split('/').every(component => /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(component)
    && !isSensitiveComponent(component));
}

function validStringList(value: unknown, maxLen: number): value is readonly string[] {
  return Array.isArray(value)
    && value.length >= 1
    && value.length <= maxLen
    && value.every(allowedFile)
    && new Set(value).size === value.length;
}

function hardenedGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : devNull,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

async function runGit(
  repository: string,
  gitBin: string,
  args: readonly string[],
  maxBuffer: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const { stdout } = await exec(
    gitBin,
    ['-c', 'safe.directory=' + repository, '--literal-pathspecs', '-C', repository, ...args],
    { env: hardenedGitEnv(), signal, timeout: 10_000, maxBuffer, encoding: 'buffer', windowsHide: true },
  );
  return stdout;
}

export function projectRegistry(input: unknown): ReadonlyMap<string, CodexReadProject> {
  if (!Array.isArray(input) || !input.length || input.length > 64) throw new Error('Invalid Codex read project registry.');
  const projects = new Map<string, CodexReadProject>();
  for (const value of input) {
    const p = value as Partial<CodexReadProjectInput> | null;
    if (!p || typeof p !== 'object' || Array.isArray(p)
      || typeof p.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(p.name)
      || Object.hasOwn(Object.prototype, p.name) || p.name === 'prototype' || projects.has(p.name)
      || typeof p.repository !== 'string' || !isAbsolute(p.repository)) {
      throw new Error('Invalid Codex read project registry entry.');
    }

    const hasCommit = p.commit !== undefined;
    const hasBranch = p.branch !== undefined;
    if (hasCommit === hasBranch) {
      throw new Error('Invalid Codex read project registry entry: specify commit or branch.');
    }
    if (hasCommit && (typeof p.commit !== 'string' || !/^[a-f0-9]{40}$/.test(p.commit))) {
      throw new Error('Invalid Codex read project commit.');
    }
    if (hasBranch && !isSafeBranch(p.branch)) {
      throw new Error('Invalid Codex read project branch.');
    }

    const mode: CodexReadMode = p.mode ?? (hasBranch ? 'worktree' : 'snapshot');
    if (mode !== 'snapshot' && mode !== 'worktree') {
      throw new Error('Invalid Codex read project mode.');
    }
    if (mode === 'snapshot' && !validStringList(p.files, 32)) {
      throw new Error('Invalid Codex read snapshot files.');
    }
    if (mode === 'worktree' && p.files !== undefined && !validStringList(p.files, 32)) {
      throw new Error('Invalid Codex read worktree files.');
    }
    if (p.allowedPaths !== undefined && !validStringList(p.allowedPaths, 64)) {
      throw new Error('Invalid Codex read allowedPaths.');
    }
    if (p.maxFiles !== undefined && (typeof p.maxFiles !== 'number' || !Number.isSafeInteger(p.maxFiles)
      || p.maxFiles < 1 || p.maxFiles > MAX_WORKTREE_FILES_LIMIT)) {
      throw new Error('Invalid Codex read maxFiles.');
    }
    if (p.maxTotalBytes !== undefined && (typeof p.maxTotalBytes !== 'number' || !Number.isSafeInteger(p.maxTotalBytes)
      || p.maxTotalBytes < MIN_WORKTREE_TOTAL_BYTES_LIMIT || p.maxTotalBytes > MAX_WORKTREE_TOTAL_BYTES_LIMIT)) {
      throw new Error('Invalid Codex read maxTotalBytes.');
    }

    projects.set(p.name, {
      name: p.name,
      repository: p.repository,
      mode,
      ...(hasCommit ? { commit: p.commit! } : {}),
      ...(hasBranch ? { branch: p.branch! } : {}),
      ...(p.files !== undefined ? { files: [...p.files] } : {}),
      ...(p.allowedPaths !== undefined ? { allowedPaths: [...p.allowedPaths] } : {}),
      ...(p.maxFiles !== undefined ? { maxFiles: p.maxFiles } : mode === 'worktree' ? { maxFiles: DEFAULT_WORKTREE_MAX_FILES } : {}),
      ...(p.maxTotalBytes !== undefined
        ? { maxTotalBytes: p.maxTotalBytes }
        : mode === 'worktree' ? { maxTotalBytes: DEFAULT_WORKTREE_MAX_TOTAL_BYTES } : {}),
    });
  }
  return projects;
}

export async function resolveProjectCommit(
  project: CodexReadProject,
  requestedRef: string,
  gitBin: string,
  signal: AbortSignal,
): Promise<string> {
  if (project.commit) {
    if (requestedRef !== project.commit) {
      throw new Error('Requested commit does not match pinned project commit.');
    }
    return project.commit;
  }
  if (!project.branch) {
    throw new Error('Project has neither commit nor branch.');
  }
  const matchesBranchRef = requestedRef === '*'
    || requestedRef === 'branch:' + project.branch
    || /^[a-f0-9]{40}$/.test(requestedRef);
  if (!matchesBranchRef) {
    throw new Error('Requested ref does not match project branch.');
  }
  const repository = await realpath(project.repository);
  const tip = (await runGit(repository, gitBin, ['rev-parse', '--verify', `refs/heads/${project.branch}^{commit}`], 4096, signal))
    .toString('utf8')
    .trim();
  if (!/^[a-f0-9]{40}$/.test(tip)) {
    throw new Error('Invalid branch tip commit.');
  }
  if (/^[a-f0-9]{40}$/.test(requestedRef) && requestedRef !== tip) {
    throw new Error('Requested commit does not match branch tip.');
  }
  return tip;
}

export async function readProject(
  project: CodexReadProject,
  goal: string,
  gitBin: string,
  signal: AbortSignal,
  commitOverride?: string,
): Promise<CodexReadInput> {
  const targetCommit = commitOverride ?? project.commit;
  if (!targetCommit || !/^[a-f0-9]{40}$/.test(targetCommit)) {
    throw new Error('Invalid pinned commit.');
  }
  if (!project.files?.length) {
    throw new Error('Missing snapshot file list.');
  }
  const repository = await realpath(project.repository);
  if ((await runGit(repository, gitBin, ['cat-file', '-t', targetCommit], 4096, signal)).toString().trim() !== 'commit') {
    throw new Error('Invalid pinned commit.');
  }
  const files: { path: string; text: string }[] = [];
  let bytes = 0;
  for (const path of project.files) {
    const record = decode.decode(await runGit(repository, gitBin, ['ls-tree', '-z', targetCommit, '--', path], 4096, signal));
    const entry = /^(100644|100755) blob ([0-9a-f]{40})\t([^\0]+)\0$/.exec(record);
    if (!entry || entry[3] !== path) throw new Error('Expected an approved regular Git blob.');
    const hash = entry[2]!;
    const length = Number((await runGit(repository, gitBin, ['cat-file', '-s', hash], 4096, signal)).toString().trim());
    if (!Number.isSafeInteger(length) || length < 0 || length > 65_536 || (bytes += length) > 196_608) {
      throw new Error('Project exceeds snapshot limits.');
    }
    const contents = await runGit(repository, gitBin, ['cat-file', 'blob', hash], 65_536, signal);
    if (contents.length !== length || contents.includes(0)) throw new Error('Invalid project text.');
    files.push({ path, text: decode.decode(contents) });
  }
  return { project: project.name, commit: targetCommit, goal, files, mode: 'snapshot' };
}

function splitNullRecords(buf: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  while (start < buf.length) {
    const idx = buf.indexOf(0, start);
    if (idx === -1) {
      if (start < buf.length) parts.push(buf.subarray(start));
      break;
    }
    if (idx > start) parts.push(buf.subarray(start, idx));
    start = idx + 1;
  }
  return parts;
}

function matchesAllowedPaths(filePath: string, allowedPaths: readonly string[] | undefined): boolean {
  if (!allowedPaths?.length) return true;
  return allowedPaths.some(prefix => filePath === prefix || filePath.startsWith(prefix + '/'));
}

export async function materializeReadonlyWorktree(
  project: CodexReadProject,
  resolvedCommit: string,
  targetDir: string,
  gitBin: string,
  signal: AbortSignal,
): Promise<MaterializedWorktree> {
  if (!/^[a-f0-9]{40}$/.test(resolvedCommit)) {
    throw new Error('Invalid resolved commit.');
  }
  const repository = await realpath(project.repository);
  const rootDir = await realpath(targetDir);
  if ((await runGit(repository, gitBin, ['cat-file', '-t', resolvedCommit], 4096, signal)).toString().trim() !== 'commit') {
    throw new Error('Invalid resolved commit.');
  }

  const maxFiles = project.maxFiles ?? DEFAULT_WORKTREE_MAX_FILES;
  const maxTotalBytes = project.maxTotalBytes ?? DEFAULT_WORKTREE_MAX_TOTAL_BYTES;
  const treeBuf = await runGit(repository, gitBin, ['ls-tree', '-r', '-l', '-z', resolvedCommit], 8 * 1024 * 1024, signal);
  const records = splitNullRecords(treeBuf);

  const fileList: string[] = [];
  const writtenFiles: string[] = [];
  const createdDirs = new Set<string>();
  let totalBytes = 0;
  let skippedCount = 0;

  for (const rawRecord of records) {
    signal.throwIfAborted();
    let record: string;
    try {
      record = decode.decode(rawRecord);
    } catch {
      skippedCount++;
      continue;
    }
    const match = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40})(?:\s+(\d+|-))?\t([^\0]+)$/.exec(record);
    if (!match) {
      skippedCount++;
      continue;
    }
    const [, mode, type, hash, rawSize, filePath] = match;
    if ((mode !== '100644' && mode !== '100755') || type !== 'blob') {
      skippedCount++;
      continue;
    }
    if (!allowedFile(filePath) || !matchesAllowedPaths(filePath, project.allowedPaths)) {
      skippedCount++;
      continue;
    }
    if (project.files?.length && !project.files.includes(filePath)) {
      skippedCount++;
      continue;
    }

    const size = rawSize !== undefined && rawSize !== '-'
      ? Number(rawSize)
      : Number((await runGit(repository, gitBin, ['cat-file', '-s', hash!], 4096, signal)).toString().trim());
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_WORKTREE_FILE_BYTES) {
      skippedCount++;
      continue;
    }
    if (fileList.length >= maxFiles || totalBytes + size > maxTotalBytes) {
      skippedCount++;
      continue;
    }

    const contents = await runGit(repository, gitBin, ['cat-file', 'blob', hash!], MAX_WORKTREE_FILE_BYTES + 1024, signal);
    if (contents.length !== size || contents.includes(0)) {
      skippedCount++;
      continue;
    }
    try {
      decode.decode(contents);
    } catch {
      skippedCount++;
      continue;
    }

    const segments = filePath!.split('/');
    const destPath = resolve(rootDir, ...segments);
    if (!destPath.startsWith(rootDir + sep)) {
      skippedCount++;
      continue;
    }

    let currentDir = rootDir;
    for (let i = 0; i < segments.length - 1; i++) {
      currentDir = join(currentDir, segments[i]!);
      if (!createdDirs.has(currentDir)) {
        await mkdir(currentDir, { recursive: true, mode: 0o700 });
        createdDirs.add(currentDir);
      }
    }
    await writeFile(destPath, contents);
    writtenFiles.push(destPath);
    fileList.push(filePath!);
    totalBytes += contents.length;
  }

  if (process.platform !== 'win32') {
    for (const file of writtenFiles) {
      await chmod(file, 0o400);
    }
    const deepestFirst = [...createdDirs].sort((a, b) => b.length - a.length);
    for (const dir of deepestFirst) {
      await chmod(dir, 0o500);
    }
    await chmod(rootDir, 0o500);
  }

  return { fileList, totalBytes, skippedCount };
}

async function restoreWritablePermissions(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (!info.isDirectory()) {
    if (!info.isSymbolicLink()) await chmod(dir, 0o600);
    return;
  }
  await chmod(dir, 0o700);
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const child = join(dir, entry.name);
    if (entry.isDirectory()) {
      await restoreWritablePermissions(child);
    } else if (!entry.isSymbolicLink()) {
      await chmod(child, 0o600);
    }
  }
}

export async function removeReadonlyTree(dir: string): Promise<void> {
  try {
    await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (process.platform !== 'win32') {
    await restoreWritablePermissions(dir);
  }
  await rm(dir, { recursive: true, force: true });
}
