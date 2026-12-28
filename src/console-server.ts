import { readFileSync } from 'node:fs';
import { ConsoleDevices } from './console-devices.js';
import { getConsolePulse } from './console-pulse.js';
import { getCalendarTokenMetrics } from './console-data-ops.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import {
  getOverview,
  getProfiles,
  getResearchDetail,
  getResearchList,
  getTasksAndReminders,
  getTokenMetrics,
  getTopics,
  isValidResearchId,
} from './console-data.js';

export interface ConsoleServerOptions {
  dataDir: string;
  host?: string;
  port?: number;
  pairing?: { origin: string; stateDir: string };
}

export interface ConsoleServerHandle {
  url: string;
  host: string;
  port: number;
  close(): Promise<void>;
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

function sendResponse(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string | Buffer,
  method: string | undefined,
  extraHeaders: Record<string, string> = {},
): void {
  const buf = typeof body === 'string' ? Buffer.from(body) : body;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...extraHeaders,
    'Content-Type': contentType,
    'Content-Length': String(buf.byteLength),
  });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  res.end(buf);
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  method: string | undefined,
  extraHeaders: Record<string, string> = {},
): void {
  sendResponse(res, status, 'application/json; charset=utf-8', JSON.stringify(payload), method, extraHeaders);
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (raw === null || !raw.trim()) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

function staticAssets() {
  const assets = new Map<string, { type: string; data: Buffer }>();
  for (const [file, type] of [
    ['index.html', 'text/html; charset=utf-8'],
    ['console.css', 'text/css; charset=utf-8'],
    ['console-app.js', 'text/javascript; charset=utf-8'],
    ['sw.js', 'text/javascript; charset=utf-8'],
    ['manifest.webmanifest', 'application/manifest+json'],
    ['companion.svg', 'image/svg+xml'],
    ['icon-192.png', 'image/png'],
    ['icon-512.png', 'image/png'],
  ] as const) {
    const path = file === 'console-app.js' ? './' + file : '../src/console/' + file;
    assets.set(file === 'index.html' ? '/' : '/' + file, { type, data: readFileSync(new URL(path, import.meta.url)) });
  }
  return assets;
}

const cookieName = '__Secure-pa-device';
const cookieOptions = '; Secure; HttpOnly; SameSite=Strict; Path=/pa/';

function deviceToken(req: IncomingMessage): string | undefined {
  return req.headers.cookie?.split(';').map(value => value.trim())
    .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
}

function deviceRequest(req: IncomingMessage, res: ServerResponse, devices: ConsoleDevices, origin: string) {
  const method = req.method;
  const current = devices.lookup(deviceToken(req));
  if (method === 'GET' || method === 'HEAD') {
    return sendJson(res, 200, current ?? { status: 'unpaired' }, method);
  }
  if (method !== 'POST' && method !== 'DELETE') {
    return sendJson(res, 405, { error: '不支持的操作' }, method);
  }
  if (req.headers.origin !== origin || req.headers['x-pa-console'] !== '1') {
    return sendJson(res, 403, { error: '设备操作需要从控制台发起' }, method);
  }
  if (method === 'DELETE') {
    if (current) devices.revoke(current.id);
    return sendJson(res, 200, { status: 'unpaired' }, method, {
      'Set-Cookie': cookieName + '=; Max-Age=0' + cookieOptions,
    });
  }
  if (current) return sendJson(res, 200, current, method);
  const issued = devices.issue();
  if (!issued) return sendJson(res, 429, { error: '待审批设备已满，请稍后再试' }, method);
  return sendJson(res, 201, { status: 'pending', id: issued.id, expiresAt: issued.expiresAt }, method, {
    'Set-Cookie': cookieName + '=' + issued.token + '; Max-Age=2592600' + cookieOptions,
  });
}

export async function startConsoleServer(options: ConsoleServerOptions): Promise<ConsoleServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4321;
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new Error('只读控制台仅允许监听本机回环地址 127.0.0.1 或 ::1。');
  }
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error('监听端口必须是 0 到 65535 之间的整数。');
  }

  const dataDir = resolve(options.dataDir);
  const assets = staticAssets();
  const pairing = options.pairing;
  const origin = pairing && new URL(pairing.origin);
  if (origin && (origin.protocol !== 'https:' || origin.origin !== pairing?.origin)) {
    throw new Error('设备审批需要规范的 HTTPS 站点地址。');
  }
  const devices = pairing && new ConsoleDevices(pairing.stateDir);

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const method = req.method?.toUpperCase();
    const expectedHost = origin?.host ?? (host === '::1' ? '[::1]' : host) + ':' + actualPort;
    if (req.headers.host !== expectedHost && (origin || req.headers.host !== 'localhost:' + actualPort)) {
      return sendJson(res, 403, { error: '访问地址无效' }, method);
    }
    if (origin && req.headers.origin && req.headers.origin !== origin.origin) {
      return sendJson(res, 403, { error: '访问来源无效' }, method);
    }
    if (devices && pairing && req.url === '/device') {
      return deviceRequest(req, res, devices, pairing.origin);
    }
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(
        res,
        405,
        { error: '只读控制台仅支持 GET/HEAD 请求。' },
        method,
        { Allow: 'GET, HEAD' },
      );
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: '请求路径无效。' }, method);
      return;
    }

    const pathname = url.pathname;
    const asset = assets.get(pathname);
    if (asset) return sendResponse(res, 200, asset.type, asset.data, method);
    if (devices && (req.headers['x-pa-console'] !== '1' || devices.lookup(deviceToken(req))?.status !== 'approved')) {
      return sendJson(res, 401, { error: '请先完成设备审批' }, method);
    }
    if (pathname === '/device') return sendJson(res, 200, { status: 'local' }, method);
    if (pathname === '/api/pulse') return sendJson(res, 200, getConsolePulse(dataDir), method);
    if (pathname === '/api/overview') {
      sendJson(res, 200, getOverview(dataDir), method);
      return;
    }
    if (pathname === '/api/profiles') {
      sendJson(res, 200, getProfiles(dataDir), method);
      return;
    }
    if (pathname === '/api/topics') {
      const scope = url.searchParams.get('scope') ?? 'active';
      if (scope !== 'active' && scope !== 'archived' && scope !== 'all') {
        sendJson(res, 400, { error: '话题范围无效。' }, method);
        return;
      }
      const query = url.searchParams.get('query') ?? undefined;
      if (query && query.length > 200) return sendJson(res, 400, { error: '搜索内容过长' }, method);
      const limit = parseOptionalInt(url.searchParams.get('limit'));
      const offset = parseOptionalInt(url.searchParams.get('offset'));
      sendJson(
        res,
        200,
        getTopics(dataDir, {
          scope,
          ...(query !== undefined ? { query } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(offset !== undefined ? { offset } : {}),
        }),
        method,
      );
      return;
    }
    if (pathname === '/api/research') {
      const limit = parseOptionalInt(url.searchParams.get('limit'));
      sendJson(
        res,
        200,
        getResearchList(dataDir, limit !== undefined ? { limit } : {}),
        method,
      );
      return;
    }
    if (pathname.startsWith('/api/research/')) {
      const rawId = pathname.slice('/api/research/'.length);
      let id: string;
      try {
        id = decodeURIComponent(rawId);
      } catch {
        sendJson(res, 400, { error: '研究编号编码无效。' }, method);
        return;
      }
      if (!isValidResearchId(id)) {
        sendJson(res, 400, { error: '研究编号格式无效。' }, method);
        return;
      }
      const detail = getResearchDetail(dataDir, id);
      if (!detail) {
        sendJson(res, 404, { error: '未找到对应的研究报告。' }, method);
        return;
      }
      sendJson(res, 200, detail, method);
      return;
    }
    if (pathname === '/api/tasks') {
      sendJson(res, 200, getTasksAndReminders(dataDir), method);
      return;
    }
    if (pathname === '/api/tokens') {
      const days = parseOptionalInt(url.searchParams.get('days'));
      sendJson(res, 200, url.searchParams.get('period') === 'calendar'
        ? getCalendarTokenMetrics(dataDir, days ?? 7) : getTokenMetrics(dataDir, days), method);
      return;
    }

    sendJson(res, 404, { error: '接口不存在。' }, method);
  };

  const server = createServer((req, res) => {
    try {
      handleRequest(req, res);
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: '读取数据失败。' }, req.method?.toUpperCase());
      } else {
        res.destroy();
      }
    }
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      devices?.close();
      rejectReady(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveReady();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : port;
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  const url = `http://${formattedHost}:${actualPort}`;

  let closing: Promise<void> | undefined;
  return {
    url,
    host,
    port: actualPort,
    close(): Promise<void> {
      if (closing) return closing;
      closing = new Promise<void>((resolveClose, rejectClose) => {
        server.close(error => {
          if (error) rejectClose(error);
          else resolveClose();
        });
        server.closeAllConnections();
      devices?.close();
      });
      return closing;
    },
  };
}
