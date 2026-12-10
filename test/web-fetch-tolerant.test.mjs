import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import test from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { DiagnosticLog } from '../dist/diagnostics.js';
import { fetchWebPage, WebFetchError } from '../dist/web-fetch.js';
import { WebFetchReader } from '../dist/web-fetch-reader.js';
import { searchDeepSeek } from '../dist/web-search.js';

const baseConfig = {
  enabled: true,
  timeoutMs: 5000,
  maxResponseBytes: 4 * 1024 * 1024,
  maxTextChars: 8000,
};

function makeResponse(statusCode, headers, bodyBytes = Buffer.alloc(0)) {
  return {
    statusCode,
    headers,
    body: Readable.from(bodyBytes.length ? [bodyBytes] : []),
    destroy() {},
  };
}

test('安全支持 301/302/307/308 重定向并拦截跳转至内网/回环/元数据/非HTTP目标及超限循环', async () => {
  const contacted = [];
  const lookupMap = new Map([
    ['public.example', [{ address: '93.184.216.34', family: 4 }]],
    ['cdn.example', [{ address: '93.184.216.35', family: 4 }]],
    ['local.example', [{ address: '127.0.0.1', family: 4 }]],
  ]);
  const deps = {
    lookup: async host => lookupMap.get(host) ?? [{ address: '93.184.216.34', family: 4 }],
    transport: async ({ url, address }) => {
      contacted.push({ url: url.href, address });
      if (url.href === 'https://public.example/start') {
        return makeResponse(301, { location: '/step1' });
      }
      if (url.href === 'https://public.example/step1') {
        return makeResponse(302, { location: 'https://cdn.example/step2' });
      }
      if (url.href === 'https://cdn.example/step2') {
        return makeResponse(307, { location: '/final' });
      }
      if (url.href === 'https://cdn.example/final') {
        return makeResponse(200, { 'content-type': 'text/html; charset=utf-8' }, Buffer.from('<title>Final Page</title><p>Redirect OK</p>'));
      }
      if (url.href === 'https://public.example/to-loopback') {
        return makeResponse(302, { location: 'http://127.0.0.1:8080/secret' });
      }
      if (url.href === 'https://public.example/to-metadata') {
        return makeResponse(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      }
      if (url.href === 'https://public.example/to-ipv6-loopback') {
        return makeResponse(308, { location: 'http://[::1]/admin' });
      }
      if (url.href === 'https://public.example/to-dns-rebinding') {
        return makeResponse(302, { location: 'https://local.example/private' });
      }
      if (url.href === 'https://public.example/to-file') {
        return makeResponse(302, { location: 'file:///etc/passwd' });
      }
      if (url.href === 'https://public.example/loop-a') {
        return makeResponse(302, { location: 'https://public.example/loop-b' });
      }
      if (url.href === 'https://public.example/loop-b') {
        return makeResponse(302, { location: 'https://public.example/loop-a' });
      }
      if (url.pathname.startsWith('/hop/')) {
        const hop = Number(url.pathname.slice(5));
        return makeResponse(302, { location: `/hop/${hop + 1}` });
      }
      return makeResponse(404, { 'content-type': 'text/plain' });
    },
  };

  const page = await fetchWebPage('https://public.example/start', baseConfig, undefined, deps);
  assert.equal(page.url, 'https://cdn.example/final');
  assert.equal(page.title, 'Final Page');
  assert.equal(page.text, 'Redirect OK');

  const ssrfTargets = [
    'https://public.example/to-loopback',
    'https://public.example/to-metadata',
    'https://public.example/to-ipv6-loopback',
    'https://public.example/to-dns-rebinding',
  ];
  const beforeSsrf = contacted.length;
  for (const target of ssrfTargets) {
    await assert.rejects(
      fetchWebPage(target, baseConfig, undefined, deps),
      err => err instanceof WebFetchError && err.code === 'address',
    );
  }
  const ssrfContacted = contacted.slice(beforeSsrf);
  assert.ok(ssrfContacted.every(item => item.address === '93.184.216.34'));

  await assert.rejects(
    fetchWebPage('https://public.example/to-file', baseConfig, undefined, deps),
    err => err instanceof WebFetchError && err.code === 'url',
  );
  await assert.rejects(
    fetchWebPage('https://public.example/loop-a', baseConfig, undefined, deps),
    err => err instanceof WebFetchError && err.code === 'redirect',
  );
  await assert.rejects(
    fetchWebPage('https://public.example/hop/0', baseConfig, undefined, deps),
    err => err instanceof WebFetchError && err.code === 'redirect',
  );
});

test('宽容解析含 textarea/div自闭合/重复属性/70+层嵌套/交错标签/GBK/gzip/br/deflate 页面并剥离隐藏注入且截断超长正文', async () => {
  // Hand-encoded GBK bytes for Chinese phrases so the test verifies real GBK decoding without extra libraries.
  const gbkTitle = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0xb1, 0xea, 0xcc, 0xe2]); // 测试标题
  const gbkBody = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xd5, 0xfd, 0xce, 0xc4]); // 中文正文
  const deepOpen = '<div>'.repeat(80);
  const deepClose = '</div>'.repeat(80);
  const htmlHead = Buffer.from(
    '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN">'
    + '<html><head><meta charset="gbk">'
    + '<meta property="article:published_time" content="2026-11-15">'
    + '<title>',
    'ascii',
  );
  const htmlMid = Buffer.from(
    '</title></head><body>'
    + '<script>const secret = "SECRET_SCRIPT_TEXT";</script>'
    + '<style>.x { content: "SECRET_STYLE_TEXT"; }</style>'
    + '<noscript>SECRET_NOSCRIPT_TEXT</noscript>'
    + '<template><p>SECRET_TEMPLATE_TEXT</p></template>'
    + '<!-- SECRET_COMMENT_TEXT -->'
    + '<div hidden>SECRET_HIDDEN_ATTR</div>'
    + '<div aria-hidden="true">SECRET_ARIA_HIDDEN</div>'
    + '<span style="color:red; display: none !important">SECRET_DISPLAY_NONE</span>'
    + '<span style="visibility: hidden">SECRET_VISIBILITY_HIDDEN</span>'
    + '<textarea style="display:none">SECRET_HIDDEN_TEXTAREA</textarea>'
    + '<div class="icon"/><span/>'
    + '<p class="a" class="b" data-id="1" data-id="2"><b><i>',
    'ascii',
  );
  const htmlTail = Buffer.from(
    '</b></i></p>'
    + '<textarea>Form &lt;ok&gt;</textarea>'
    + `${deepOpen}<p>Deep70+</p>${deepClose}`
    + '<p>Unclosed paragraph',
    'ascii',
  );
  const gbkPayload = Buffer.concat([htmlHead, gbkTitle, htmlMid, gbkBody, htmlTail]);
  const compressedGzip = gzipSync(gbkPayload);

  const depsFor = (encoding, bodyBytes, contentType = 'text/html') => ({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => makeResponse(200, {
      'content-type': contentType,
      ...(encoding ? { 'content-encoding': encoding } : {}),
    }, bodyBytes),
  });

  const page = await fetchWebPage('https://public.example/gbk', baseConfig, undefined, depsFor('gzip', compressedGzip));
  assert.equal(page.title, '测试标题');
  assert.equal(page.truncated, false);
  assert.deepEqual(page.dateEvidence, [{ kind: 'published', value: '2026-11-15', source: 'meta:article:published_time' }]);
  assert.match(page.text, /中文正文/);
  assert.match(page.text, /Form <ok>/);
  assert.match(page.text, /Deep70\+/);
  assert.match(page.text, /Unclosed paragraph/);
  assert.doesNotMatch(page.text, /SECRET_/);

  // Verify br & deflate + Content-Type charset=gb18030
  const utfHtml = Buffer.from('<title>Compress Check</title><p>Hello br/deflate</p>', 'utf8');
  const brPage = await fetchWebPage('https://public.example/br', baseConfig, undefined,
    depsFor('br', brotliCompressSync(utfHtml), 'text/html; charset=utf-8'));
  assert.equal(brPage.text, 'Hello br/deflate');
  const deflatePage = await fetchWebPage('https://public.example/deflate', baseConfig, undefined,
    depsFor('deflate', deflateSync(utfHtml), 'text/html; charset=utf-8'));
  assert.equal(deflatePage.text, 'Hello br/deflate');

  // Zip bomb guard: small compressed body expanding > 8 MiB must fail with size error.
  const bomb = gzipSync(Buffer.alloc(9 * 1024 * 1024, 'A'));
  assert.ok(bomb.byteLength < 64 * 1024);
  await assert.rejects(
    fetchWebPage('https://public.example/bomb', baseConfig, undefined, depsFor('gzip', bomb, 'text/html; charset=utf-8')),
    err => err instanceof WebFetchError && err.code === 'size',
  );

  // Super long content is safely truncated rather than throwing html failure.
  const hugeHtml = Buffer.from(`<p>${'x'.repeat(300_000)}</p>`, 'utf8');
  const longPage = await fetchWebPage('https://public.example/long', baseConfig, undefined,
    depsFor(undefined, hugeHtml, 'text/html; charset=utf-8'));
  assert.equal(longPage.truncated, true);
  assert.ok(longPage.text.length > 0 && longPage.text.length <= 256_000);

  // WebFetchReader preserves truncated=true when underlying fetchWebPage truncated.
  const reader = new WebFetchReader({ ...baseConfig, maxTextChars: 8000 },
    { maxResultBytes: 64 * 1024, maxReads: 2, maxTotalBytes: 128 * 1024 },
    async () => ({ url: 'https://public.example/long', statusCode: 200, title: 'Long', text: 'abc', truncated: true,
      fetchedAt: new Date().toISOString(), dateEvidence: [] }));
  const readOut = await reader.read({ url: 'https://public.example/long' });
  assert.equal(JSON.parse(readOut.text).truncated, true);
});

test('代理与 publicDns 模式下 A 成功而 AAAA 失败或超时时回退 IPv4，多地址传输失败也回退 IPv4', async t => {
  // Part A: real local HTTP CONNECT proxy + mocked tls.connect for DoH 1.1.1.1:443 tunnel
  const sockets = new Set();
  const seenConnects = [];
  let aaaaMode = 'fail';
  const proxy = createServer();
  proxy.on('connect', (request, clientSocket, head) => {
    sockets.add(clientSocket);
    clientSocket.once('close', () => sockets.delete(clientSocket));
    seenConnects.push(request.url);
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) clientSocket.unshift(head);

    let buffer = '';
    const onData = chunk => {
      buffer += chunk.toString('latin1');
      if (!buffer.includes('\r\n\r\n')) return;
      clientSocket.off('data', onData);
      const firstLine = buffer.split('\r\n')[0] ?? '';
      const targetPath = firstLine.split(' ')[1] ?? '/';
      if (request.url === '1.1.1.1:443') {
        const type = new URL(targetPath, 'https://cloudflare-dns.com').searchParams.get('type');
        if (type === 'AAAA') {
          if (aaaaMode === 'hang') return; // intentionally hang until sub-timeout
          clientSocket.end('HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          return;
        }
        const json = JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] });
        clientSocket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/dns-json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
        return;
      }
      assert.equal(request.url, '93.184.216.34:80');
      const html = '<title>Proxy IPv4 Fallback</title><p>Fetched via IPv4</p>';
      clientSocket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(html)}\r\nConnection: close\r\n\r\n${html}`);
    };
    clientSocket.on('data', onData);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise(resolve => proxy.close(resolve));
  });

  t.mock.method(tls, 'connect', options => {
    const socket = options.socket;
    queueMicrotask(() => socket.emit('secureConnect'));
    return socket;
  });

  const proxyConfig = {
    ...baseConfig,
    timeoutMs: 1200,
    publicDns: true,
    proxyUrl: `http://127.0.0.1:${proxy.address().port}`,
  };

  aaaaMode = 'fail';
  const pageOnFail = await fetchWebPage('http://example.com/v4-fallback', proxyConfig);
  assert.equal(pageOnFail.title, 'Proxy IPv4 Fallback');
  assert.equal(pageOnFail.text, 'Fetched via IPv4');

  aaaaMode = 'hang';
  const pageOnHang = await fetchWebPage('http://example.com/v4-fallback-timeout', proxyConfig);
  assert.equal(pageOnHang.text, 'Fetched via IPv4');
  assert.ok(seenConnects.includes('93.184.216.34:80'));

  // Part B: transport fallback from unreachable public IPv6 to public IPv4
  const triedFamilies = [];
  const multiAddrPage = await fetchWebPage('https://dualstack.example/page', baseConfig, undefined, {
    lookup: async () => [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ],
    transport: async ({ family }) => {
      triedFamilies.push(family);
      if (family === 6) throw Object.assign(new Error('ENETUNREACH'), { code: 'ENETUNREACH' });
      return makeResponse(200, { 'content-type': 'text/plain; charset=utf-8' }, Buffer.from('IPv4 transport fallback ok'));
    },
  });
  assert.deepEqual(triedFamilies, [6, 4]);
  assert.equal(multiAddrPage.text, 'IPv4 transport fallback ok');
});

test('maxRequests=0 且 maxUses=0 时搜索跳过目录轮询锁与账本写入，保留 DiagnosticLog 与错误语义', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pa-lean-search-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const config = {
    dataDir,
    provider: 'deepseek',
    apiKey: 'offline-secret-key',
    search: {
      enabled: true,
      budgetId: 'lean',
      model: 'deepseek-flash',
      maxRequests: 0,
      maxUses: 0,
      maxTokens: 1024,
      timeoutMs: 3000,
      maxResults: 5,
    },
  };

  const ok = await searchDeepSeek(config, 'lean search query', undefined, async () =>
    new Response(JSON.stringify({
      content: [
        { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://example.com/1', title: 'One' }] },
        { type: 'text', text: 'Lean summary' },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    })));
  assert.equal(ok.summary, 'Lean summary');
  assert.equal(ok.sources.length, 1);

  await assert.rejects(
    searchDeepSeek(config, 'error search', undefined, async () => new Response('{"error":"bad"}', { status: 500 })),
    err => err instanceof WebFetchError === false && /HTTP 500/.test(err.message),
  );

  // Only diagnostics directory should exist; zero budget hash directories, locks, sqlite or jsonl files.
  const entries = await readdir(dataDir);
  assert.deepEqual(entries, ['diagnostics']);
  assert.equal(existsSync(join(dataDir, 'diagnostics', 'index.sqlite')), true);

  const calls = new DiagnosticLog(dataDir).calls({});
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.kind === 'search'));
  assert.deepEqual(calls.map(call => call.status).sort(), ['completed', 'failed']);
});
