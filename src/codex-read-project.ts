import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const decode = new TextDecoder('utf-8', { fatal: true });

export interface CodexReadProject {
  readonly name: string;
  readonly repository: string;
  readonly commit: string;
  readonly files: readonly string[];
}

export interface CodexReadInput {
  readonly project: string;
  readonly commit: string;
  readonly goal: string;
  readonly files: readonly { path: string; text: string }[];
}

function allowedFile(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 240) return false;
  return path.split('/').every(component => /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(component)
    && !/^(?:id_(?:rsa|ed25519)|credentials?|secrets?|auth\.json)(?:\.|$)|\.(?:pem|key|p12|pfx|jks|sqlite|db)$/i.test(component));
}

export function projectRegistry(input: unknown): ReadonlyMap<string, CodexReadProject> {
  if (!Array.isArray(input) || !input.length || input.length > 64) throw new Error('Invalid Codex read project registry.');
  const projects = new Map<string, CodexReadProject>();
  for (const value of input) {
    const p = value as Partial<CodexReadProject> | null;
    if (!p || typeof p.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(p.name)
      || Object.hasOwn(Object.prototype, p.name) || p.name === 'prototype' || projects.has(p.name)
      || typeof p.repository !== 'string' || !isAbsolute(p.repository)
      || typeof p.commit !== 'string' || !/^[a-f0-9]{40}$/.test(p.commit)
      || !Array.isArray(p.files) || p.files.length < 1 || p.files.length > 32
      || !p.files.every(allowedFile) || new Set(p.files).size !== p.files.length) {
      throw new Error('Invalid Codex read project registry entry.');
    }
    projects.set(p.name, { name: p.name, commit: p.commit, repository: p.repository, files: [...p.files] });
  }
  return projects;
}

export async function readProject(project: CodexReadProject, goal: string, gitBin: string, signal: AbortSignal): Promise<CodexReadInput> {
  const repository = await realpath(project.repository);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : devNull, GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  };
  const git = async (args: string[], maxBuffer: number) => {
    const { stdout } = await exec(gitBin, ['-c', 'safe.directory=' + repository, '--literal-pathspecs', '-C', repository, ...args],
      { env, signal, timeout: 10_000, maxBuffer, encoding: 'buffer', windowsHide: true });
    return stdout;
  };
  if ((await git(['cat-file','-t',project.commit], 4096)).toString().trim() !== 'commit') throw new Error('Invalid pinned commit.');
  const files: {path:string; text:string}[] = [];
  let bytes = 0;
  for (const path of project.files) {
    const record = decode.decode(await git(['ls-tree','-z',project.commit,'--',path], 4096));
    const entry = /^(100644|100755) blob ([0-9a-f]{40})\t([^\0]+)\0$/.exec(record);
    if (!entry || entry[3] !== path) throw new Error('Expected an approved regular Git blob.');
    const hash = entry[2]!;
    const length = Number((await git(['cat-file','-s',hash],4096)).toString().trim());
    if (!Number.isSafeInteger(length) || length < 0 || length > 65_536 || (bytes += length) > 196_608) throw new Error('Project exceeds snapshot limits.');
    const contents = await git(['cat-file','blob',hash],65_536);
    if (contents.length !== length || contents.includes(0)) throw new Error('Invalid project text.');
    files.push({ path, text: decode.decode(contents) });
  }
  return { project: project.name, commit: project.commit, goal, files };
}
