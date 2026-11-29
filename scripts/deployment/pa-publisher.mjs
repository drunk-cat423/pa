import { createServer } from 'node:http';
import { constants, chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync,
  openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const statuses = new Set(['prepared', 'queued', 'running', 'succeeded', 'rolled_back', 'failed']);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function regular(path, maximum) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maximum) throw new Error('发布输入文件类型或大小无效。');
    const buffer = Buffer.alloc(stat.size);
    let n=0;
    while(n<buffer.length) {
      const count=readSync(fd,buffer,n,buffer.length-n,null);
      if(!count) throw new Error('发布输入文件在读取中改变。');
      n+=count;
    }
    if(fstatSync(fd).size!==n) throw new Error('发布输入文件在读取中改变。');
    return buffer;
  } finally { closeSync(fd); }
}
function realDirectory(path) {
  if (realpathSync(path) !== resolve(path) || !lstatSync(path).isDirectory()) throw new Error('发布目录被重定向。');
}
export function publisherConfig(env = process.env) {
  const required = name => { const value = env[name]?.trim(); if (!value) throw new Error('缺少发布配置 ' + name); return value; };
  const config = { directory: required('PA_PUBLISH_DIR'), socket: required('PA_PUBLISH_SOCKET'), owner: required('PA_PUBLISH_OWNER') };
  if (![config.directory, config.socket].every(isAbsolute)
    || !/^[a-f0-9]{64}$/.test(config.owner)) throw new Error('发布配置无效。');
  return config;
}

export async function startPublisher(config) {
  if (existsSync(config.directory)) realDirectory(config.directory);
  const ledgerFile = join(config.directory, 'releases.json');
  const ledger = existsSync(ledgerFile) ? JSON.parse(regular(ledgerFile, 16_000_000)) : { version: 1, releases: [] };
  if (ledger.version !== 1 || !Array.isArray(ledger.releases) || ledger.releases.some(job => !uuid.test(job.id) || !statuses.has(job.status))) {
    throw new Error('发布账本无效，等待本机维护。');
  }
  const server = createServer((request, response) => {
    const send = (code, value) => { response.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(value)); };
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (request.method !== 'GET') { send(410, { error: '旧自动发布入口已停用。' }); return; }
      const match = /^\/releases\/([a-f0-9-]{36})$/.exec(url.pathname);
      if (url.searchParams.get('owner') !== config.owner) { send(403, { error: '无权查看发布状态。' }); return; }
      if (url.pathname === '/releases') {
        const requestId = url.searchParams.get('requestId');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('分页参数无效。');
        const matching = ledger.releases.filter(job => job.owner === config.owner && (!requestId || job.requestId === requestId));
        const releases = requestId ? matching : matching.slice(offset, offset + 50);
        send(200, { releases, ...(!requestId && matching.length > offset + 50 ? { nextOffset: offset + 50 } : {}) }); return;
      }
      const job = match && ledger.releases.find(job => job.id === match[1] && job.owner === config.owner);
      send(job ? 200 : 404, job ?? { error: '没有找到发布记录。' });
    } catch (error) { if (!response.headersSent) send(400, { error: error instanceof Error ? error.message : '发布请求失败。' }); }
  });
  server.requestTimeout = 10_000; server.headersTimeout = 10_000;
  if (process.platform !== 'win32') {
    mkdirSync(dirname(config.socket), { recursive: true, mode: 0o750 }); realDirectory(dirname(config.socket));
  }
  await new Promise((accept, reject) => { server.once('error', reject); server.listen(config.socket, accept); });
  if (process.platform !== 'win32') chmodSync(config.socket, 0o660);
  return { async close() { server.closeAllConnections(); await new Promise(accept => server.close(accept)); } };
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  startPublisher(publisherConfig()).then(server => {
    process.once('SIGTERM', () => { void server.close().then(() => process.exit(0)); });
    process.once('SIGINT', () => { void server.close().then(() => process.exit(0)); });
    console.log('PA legacy release history ready.');
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
