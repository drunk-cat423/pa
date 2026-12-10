import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { brotliDecompress, gunzip, inflate, inflateRaw } from 'node:zlib';
import { parseWebFetchProxyUrl, requestThroughWebFetchProxy } from './web-fetch-proxy.js';

export interface WebFetchConfig {
  enabled: boolean;
  timeoutMs: number;
  maxResponseBytes: number;
  maxTextChars: number;
  publicDns?: boolean;
  proxyUrl?: string;
}

export interface WebFetchResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
  destroy?: () => void;
}

export interface WebFetchDeps {
  lookup?: (hostname: string, signal: AbortSignal) => Promise<{ address: string; family: number }[]>;
  transport?: (request: { url: URL; address: string; family: number; signal: AbortSignal }) => Promise<WebFetchResponse>;
}

export interface WebFetchDateEvidence {
  kind: 'published' | 'modified' | 'http_last_modified';
  value: string;
  source: string;
}

type Failure = 'disabled' | 'config' | 'url' | 'address' | 'redirect' | 'status' | 'type' | 'size' | 'html' | 'encoding' | 'cancelled' | 'timeout' | 'network';
const messages: Record<Failure, string> = {
  disabled: '网页读取未启用。', config: '网页读取配置无效。', url: '网页地址无效或不受支持。',
  address: '网页地址必须指向公开网络。', redirect: '网页重定向次数过多或地址无效。', status: '网页返回了不支持的状态。',
  type: '网页内容类型不受支持。', size: '网页响应超过大小限制。', html: '网页结构无法安全解析。',
  encoding: '网页文本编码不受支持。', cancelled: '网页读取已取消。', timeout: '网页读取超时。', network: '网页读取失败。',
};

export class WebFetchError extends Error {
  constructor(readonly code: Failure, readonly statusCode?: number) { super(messages[code]); this.name = 'WebFetchError'; }
}

function fail(code: Failure): never { throw new WebFetchError(code); }

function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99)))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113));
  }
  if (family !== 6 || address.includes('%') || address.includes('.')) return false;
  const halves = address.toLowerCase().split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const words = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  const first = Number.parseInt(words[0] ?? '0', 16);
  const second = Number.parseInt(words[1] ?? '0', 16);
  // Only global unicast, excluding special-use, documentation and IPv4 transition ranges.
  return first >= 0x2000 && first <= 0x3fff && first !== 0x2002
    && !(first === 0x2001 && (second < 0x0200 || second === 0x0db8))
    && !(first === 0x3fff && second < 0x1000);
}

function parseUrl(value: string): URL {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(value)) fail('url');
  let url: URL;
  try { url = new URL(value); } catch { return fail('url'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname) fail('url');
  url.hash = '';
  return url;
}

export function normalizeWebFetchUrl(value: string): string { return parseUrl(value).href; }

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ACCEPT_HEADERS = { Accept: 'text/html, text/plain, application/xhtml+xml', 'Accept-Encoding': 'gzip, deflate, br' };

function nativeTransport(request: { url: URL; address: string; family: number; signal: AbortSignal }): Promise<WebFetchResponse> {
  return new Promise((resolve, reject) => {
    const client = request.url.protocol === 'https:' ? https : http;
    const req = client.request(request.url, {
      method: 'GET', agent: false, signal: request.signal, rejectUnauthorized: true,
      headers: ACCEPT_HEADERS,
      // Keep URL hostname for Host and TLS verification; never resolve again at connection time.
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [{ address: request.address, family: request.family }]);
        else callback(null, request.address, request.family);
      },
    }, response => resolve({
      statusCode: response.statusCode ?? 0, headers: response.headers, body: response,
      destroy: () => { response.destroy(); req.destroy(); },
    }));
    req.on('error', reject);
    req.end();
  });
}

function cancellable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function queryPublicDnsRecord(hostname: string, type: 'A' | 'AAAA', signal: AbortSignal,
  proxy?: URL): Promise<{ address: string; family: number }[]> {
  if (signal.aborted) throw signal.reason;
  const addresses: { address: string; family: number }[] = [];
  let request: http.ClientRequest | undefined;
  let response: http.IncomingMessage | undefined;
  let proxyResponse: Awaited<ReturnType<typeof requestThroughWebFetchProxy>> | undefined;
  try {
    if (proxy) {
      proxyResponse = await requestThroughWebFetchProxy({
        url: new URL(`https://cloudflare-dns.com/dns-query?${new URLSearchParams({ name: hostname, type })}`),
        address: '1.1.1.1', signal,
        headers: { Host: 'cloudflare-dns.com', Accept: 'application/dns-json', 'Accept-Encoding': 'identity' },
      }, proxy);
      response = proxyResponse.body;
    } else response = await cancellable(new Promise<http.IncomingMessage>((resolve, reject) => {
      request = https.request({
        hostname: '1.1.1.1', port: 443, servername: 'cloudflare-dns.com',
        path: `/dns-query?${new URLSearchParams({ name: hostname, type })}`,
        method: 'GET', agent: false, rejectUnauthorized: true, signal,
        headers: { Host: 'cloudflare-dns.com', Accept: 'application/dns-json', 'Accept-Encoding': 'identity' },
      }, resolve);
      request.on('error', reject);
      request.end();
    }), signal);
    if (response.statusCode !== 200) fail('address');
    const mime = response.headers['content-type'];
    if (typeof mime !== 'string' || !['application/dns-json', 'application/json'].includes(mime.split(';')[0]!.trim().toLowerCase())) fail('address');
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') fail('address');
    const declaredSize = response.headers['content-length'];
    if (declaredSize !== undefined && (typeof declaredSize !== 'string' || !/^\d+$/.test(declaredSize) || Number(declaredSize) > 65_536)) fail('address');
    const chunks: Uint8Array[] = [];
    let size = 0;
    const iterator = response[Symbol.asyncIterator]();
    while (true) {
      const chunk = await cancellable(iterator.next(), signal);
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array)) fail('address');
      size += chunk.value.byteLength;
      if (size > 65_536) fail('address');
      chunks.push(chunk.value);
    }
    let result: unknown;
    try { result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
    catch { return fail('address'); }
    if (!result || typeof result !== 'object' || Array.isArray(result)) fail('address');
    const record = result as { Status?: unknown; Answer?: unknown };
    if (record.Status !== 0 || (record.Answer !== undefined && !Array.isArray(record.Answer))) fail('address');
    for (const answer of record.Answer ?? []) {
      if (!answer || typeof answer !== 'object' || Array.isArray(answer)) fail('address');
      const item = answer as { type?: unknown; data?: unknown };
      if (item.type !== 1 && item.type !== 28) continue;
      const family = item.type === 1 ? 4 : 6;
      if (typeof item.data !== 'string' || isIP(item.data) !== family) fail('address');
      addresses.push({ address: item.data, family });
    }
    return addresses;
  } finally {
    proxyResponse?.destroy();
    response?.destroy();
    request?.destroy();
  }
}

async function publicDnsLookup(hostname: string, signal: AbortSignal, proxy?: URL, deadlineMs?: number): Promise<{ address: string; family: number }[]> {
  if (signal.aborted) throw signal.reason;
  // Explicit deployment option, never a fallback after a system DNS rejection.
  if (proxy) {
    // Keep proxied DoH sequential so a failed A lookup exits early without opening a second CONNECT tunnel.
    const aRecords = await queryPublicDnsRecord(hostname, 'A', signal, proxy);
    if (aRecords.length > 0) {
      // A succeeded: probe AAAA with a bounded budget and fall back to IPv4 if AAAA fails or times out.
      const remainingMs = deadlineMs === undefined ? 1500 : Math.max(100, deadlineMs - Date.now());
      const aaaaBudgetMs = Math.min(1500, Math.max(100, Math.floor(remainingMs / 2)));
      const aaaaController = new AbortController();
      const onAbort = () => aaaaController.abort(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      const aaaaTimer = setTimeout(() => aaaaController.abort(new WebFetchError('timeout')), aaaaBudgetMs);
      try {
        const aaaaRecords = await queryPublicDnsRecord(hostname, 'AAAA', aaaaController.signal, proxy);
        return [...aRecords, ...aaaaRecords];
      } catch {
        if (signal.aborted) throw signal.reason;
        return aRecords;
      } finally {
        clearTimeout(aaaaTimer);
        signal.removeEventListener('abort', onAbort);
      }
    }
    const aaaaRecords = await queryPublicDnsRecord(hostname, 'AAAA', signal, proxy);
    return aaaaRecords;
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const [aResult, aaaaResult] = await Promise.allSettled([
      queryPublicDnsRecord(hostname, 'A', controller.signal),
      queryPublicDnsRecord(hostname, 'AAAA', controller.signal),
    ]);
    if (signal.aborted) throw signal.reason;
    const aRecords = aResult.status === 'fulfilled' ? aResult.value : [];
    const aaaaRecords = aaaaResult.status === 'fulfilled' ? aaaaResult.value : [];
    if (aResult.status === 'rejected' && aaaaResult.status === 'rejected') throw aResult.reason;
    if (aResult.status === 'rejected' && aaaaRecords.length === 0) throw aResult.reason;
    if (aaaaResult.status === 'rejected' && aRecords.length === 0) throw aaaaResult.reason;
    return [...aRecords, ...aaaaRecords];
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ensp: ' ', emsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-zA-Z]{2,12});/gi, (original, key: string) => {
    if (!key.startsWith('#')) return entities[key] ?? original;
    const point = key[1]?.toLowerCase() === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '�';
  });
}

const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const skipTags = new Set('script style head nav footer template noscript svg math iframe object'.split(' '));
const blockTags = new Set('address article aside blockquote div dl dt dd fieldset figcaption figure h1 h2 h3 h4 h5 h6 header hr li main ol p pre section table tbody thead tfoot tr ul'.split(' '));
const RAW_OR_RCDATA_END: Record<string, RegExp> = {
  script: /<\/script\s*>/gi,
  style: /<\/style\s*>/gi,
  title: /<\/title\s*>/gi,
  textarea: /<\/textarea\s*>/gi,
  xmp: /<\/xmp\s*>/gi,
};
const TAG_RE = /^(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*)$/;
const SELF_CLOSING_RE = /\/\s*$/;
const TOLERANT_ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/y;
const HIDDEN_STYLE_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))(?:\s*!important)?\s*(?:;|$)/i;
const WS_SPLIT_RE = /\s+/;
const MAX_HTML_TOKENS = 250_000;
const MAX_HTML_DEPTH = 2048;
const MAX_TITLE_CHARS = 300;
const MAX_EXTRACTED_TEXT_CHARS = 256_000;

function sliceCodePointSafe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  if (end > 0 && /[\ud800-\udbff]/u.test(value[end - 1]!)) end--;
  return value.slice(0, end);
}

function parseAttributes(raw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  let offset = 0;
  while (offset < raw.length) {
    while (offset < raw.length && /\s/.test(raw[offset]!)) offset++;
    if (offset >= raw.length) break;
    TOLERANT_ATTR_RE.lastIndex = offset;
    const item = TOLERANT_ATTR_RE.exec(raw);
    if (!item) { offset++; continue; }
    const name = item[1]!.toLowerCase();
    // HTML5 keeps the first value when an attribute appears more than once.
    if (!attrs.has(name)) {
      attrs.set(name, decodeEntities(item[2] ?? item[3] ?? item[4] ?? ''));
    }
    offset = TOLERANT_ATTR_RE.lastIndex;
  }
  return attrs;
}

function consumeUntilEndTag(html: string, tag: string, start: number): { content: string; nextIndex: number } {
  const endPattern = RAW_OR_RCDATA_END[tag]!;
  endPattern.lastIndex = start;
  const match = endPattern.exec(html);
  return match
    ? { content: html.slice(start, match.index), nextIndex: endPattern.lastIndex }
    : { content: html.slice(start), nextIndex: html.length };
}

function htmlText(html: string, maxChars = MAX_EXTRACTED_TEXT_CHARS): { text: string; title?: string; truncated: boolean; dateEvidence: WebFetchDateEvidence[] } {
  const stack: { tag: string; hidden: boolean; metadataHidden: boolean }[] = [];
  const output: string[] = [];
  const dateCandidates: { kind: WebFetchDateEvidence['kind']; value: string; source: string }[] = [];
  let title = '';
  let index = 0;
  let tokens = 0;
  let outputChars = 0;
  let truncated = false;
  const visible = () => !stack.at(-1)?.hidden;
  const pushText = (chunk: string): boolean => {
    if (!chunk) return true;
    if (outputChars + chunk.length > maxChars) {
      const sliced = sliceCodePointSafe(chunk, maxChars - outputChars);
      if (sliced) { output.push(sliced); outputChars += sliced.length; }
      truncated = true;
      return false;
    }
    output.push(chunk);
    outputChars += chunk.length;
    return true;
  };
  const boundary = (tag: string) => {
    if (visible() && blockTags.has(tag)) pushText('\n');
  };
  while (index < html.length) {
    if (++tokens > MAX_HTML_TOKENS) { truncated = true; break; }
    if (html[index] !== '<') {
      const next = html.indexOf('<', index);
      const end = next === -1 ? html.length : next;
      if (visible() && !pushText(decodeEntities(html.slice(index, end)))) break;
      index = end;
      continue;
    }
    if (html.startsWith('<!--', index)) {
      if (html.startsWith('<!-->', index)) { index += 5; continue; }
      if (html.startsWith('<!--->', index)) { index += 6; continue; }
      const end = html.indexOf('-->', index + 4);
      if (end === -1) { index = html.length; break; }
      index = end + 3;
      continue;
    }
    const nextChar = html[index + 1];
    if (!nextChar || !/[a-zA-Z/?!]/.test(nextChar)) {
      if (visible() && !pushText('<')) break;
      index++;
      continue;
    }
    let end = index + 1;
    let quote = '';
    for (; end < html.length && end - index <= 16_384; end++) {
      const char = html[end]!;
      if (quote) { if (char === quote) quote = ''; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === '>') break;
    }
    if (end >= html.length || quote || html[end] !== '>') {
      let plainEnd = index + 1;
      for (; plainEnd < html.length && plainEnd - index <= 16_384; plainEnd++) {
        if (html[plainEnd] === '>') break;
      }
      if (plainEnd >= html.length) break;
      if (html[plainEnd] !== '>') {
        if (visible() && !pushText('<')) break;
        index++;
        continue;
      }
      end = plainEnd;
    }
    const source = html.slice(index + 1, end);
    index = end + 1;
    if (source.startsWith('!') || source.startsWith('?')) continue;
    const match = TAG_RE.exec(source);
    if (!match) continue;
    const closing = match[1] === '/';
    const tag = match[2]!.toLowerCase();
    let attributes = match[3]!;
    if (closing) {
      if (voidTags.has(tag)) continue;
      const found = stack.findLastIndex(entry => entry.tag === tag);
      if (found === -1) continue;
      boundary(tag);
      stack.length = found;
      continue;
    }
    const top = stack.at(-1)?.tag;
    if (top && ((top === 'p' && blockTags.has(tag)) || (top === tag && ['li', 'dt', 'dd', 'tr', 'td', 'th'].includes(tag))
      || (['td', 'th'].includes(top) && ['td', 'th', 'tr'].includes(tag)))) {
      boundary(top);
      stack.pop();
    }
    const selfClosing = SELF_CLOSING_RE.test(attributes);
    if (selfClosing) attributes = attributes.replace(SELF_CLOSING_RE, '');
    const attrs = parseAttributes(attributes);
    const ownMetadataHidden = attrs.has('hidden') || attrs.has('inert')
      || attrs.get('aria-hidden')?.trim().toLowerCase() === 'true'
      || HIDDEN_STYLE_RE.test(attrs.get('style') ?? '');
    const insideSvgOrMath = stack.some(entry => entry.tag === 'svg' || entry.tag === 'math');
    const ancestorMetadataHidden = stack.some(entry => entry.metadataHidden);
    const metadataHidden = ancestorMetadataHidden || ownMetadataHidden
      || tag === 'title' || (skipTags.has(tag) && tag !== 'head');
    const hidden = !visible() || skipTags.has(tag) || ownMetadataHidden;
    const inHead = stack.some(entry => entry.tag === 'head');
    const inBody = stack.some(entry => entry.tag === 'body');
    const attributeValue = attrs.get('content') ?? attrs.get('datetime');
    if (!metadataHidden && (inHead || !inBody) && tag === 'meta') {
      const property = (attrs.get('property') ?? attrs.get('name') ?? '').trim().toLowerCase();
      if ((property === 'article:published_time' || property === 'article:modified_time') && attributeValue !== undefined) {
        dateCandidates.push({ kind: property.endsWith('published_time') ? 'published' : 'modified', value: attributeValue, source: `meta:${property}` });
      }
    }
    const itemprop = (attrs.get('itemprop') ?? '').trim().toLowerCase().split(WS_SPLIT_RE);
    const property = itemprop.find(value => value === 'datepublished' || value === 'datemodified');
    if (!metadataHidden && (inHead || inBody) && property) {
      const kind: 'published' | 'modified' = property === 'datepublished' ? 'published' : 'modified';
      if (attributeValue !== undefined) dateCandidates.push({ kind, value: attributeValue, source: `itemprop:${property}` });
    }
    if (tag === 'script' || tag === 'style') {
      if (!(selfClosing && insideSvgOrMath)) {
        index = consumeUntilEndTag(html, tag, index).nextIndex;
      }
      continue;
    }
    if (tag === 'title') {
      if (selfClosing && insideSvgOrMath) continue;
      const consumed = consumeUntilEndTag(html, 'title', index);
      index = consumed.nextIndex;
      if (!title && !insideSvgOrMath && !ancestorMetadataHidden && !ownMetadataHidden) {
        title = decodeEntities(consumed.content).replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
      }
      continue;
    }
    if (tag === 'textarea') {
      const consumed = consumeUntilEndTag(html, 'textarea', index);
      index = consumed.nextIndex;
      if (!hidden) {
        const text = decodeEntities(consumed.content);
        if (text.trim() && !pushText(` ${text} `)) break;
      }
      continue;
    }
    if (tag === 'xmp') {
      const consumed = consumeUntilEndTag(html, 'xmp', index);
      index = consumed.nextIndex;
      if (!hidden && !pushText(consumed.content)) break;
      continue;
    }
    if (tag === 'plaintext') {
      if (!hidden) pushText(html.slice(index));
      break;
    }
    if (!hidden) {
      boundary(tag);
      if (tag === 'br' && !pushText('\n')) break;
      if ((tag === 'td' || tag === 'th') && !pushText(' | ')) break;
    }
    // Keep hidden/skip non-void tags open even with a trailing slash so HTML5-hidden blocks cannot leak.
    const selfClosed = selfClosing && (insideSvgOrMath || tag === 'svg' || tag === 'math' || (!ownMetadataHidden && !skipTags.has(tag)));
    if (!voidTags.has(tag) && !selfClosed && stack.length < MAX_HTML_DEPTH) {
      stack.push({ tag, hidden, metadataHidden });
    }
  }
  return {
    text: output.join(''),
    ...(title ? { title } : {}),
    truncated,
    dateEvidence: normalizeDateEvidence(dateCandidates),
  };
}

function normalizeDateEvidence(candidates: { kind: WebFetchDateEvidence['kind']; value: string; source: string }[]): WebFetchDateEvidence[] {
  const result: WebFetchDateEvidence[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const value = candidate.value.trim().replace(/\s+/g, ' ');
    if (value.length > 128 || !(candidate.kind === 'http_last_modified' ? isHttpDate(value) : isDateValue(value))
      || /(?:ignore|instruction|system\s*prompt|assistant|developer|忽略|指令|提示词)/i.test(value)) continue;
    const key = `${candidate.kind}\0${value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ kind: candidate.kind, value, source: candidate.source });
    if (result.length === 8) break;
  }
  return result;
}

function isDateValue(value: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return isCalendarDate(value);
  if (/^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value))
    return isCalendarDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value));
  return false;
}

function isCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isHttpDate(value: string): boolean {
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/i.test(value)) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toUTCString().toLowerCase() === value.toLowerCase();
}

function runZlib(
  fn: (input: Buffer, options: { maxOutputLength: number }, callback: (error: Error | null, output: Buffer) => void) => void,
  input: Buffer,
  maxOutputLength: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    fn(input, { maxOutputLength }, (error, output) => {
      if (error) reject(error);
      else resolve(output);
    });
  });
}

async function decompressBody(bytes: Buffer, contentEncoding: string | string[] | undefined, maxOutputLength: number, signal: AbortSignal): Promise<Buffer> {
  const raw = Array.isArray(contentEncoding) ? contentEncoding.join(',') : contentEncoding;
  if (!raw) return bytes;
  const encodings = raw.split(',').map(part => part.trim().toLowerCase()).filter(part => part && part !== 'identity');
  if (!encodings.length) return bytes;
  if (encodings.length > 2) fail('encoding');
  if (bytes.byteLength === 0) return bytes;
  let current = bytes;
  for (const encoding of encodings.reverse()) {
    try {
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        current = await cancellable(runZlib(gunzip, current, maxOutputLength), signal);
      } else if (encoding === 'deflate') {
        try {
          current = await cancellable(runZlib(inflate, current, maxOutputLength), signal);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'Z_DATA_ERROR') throw error;
          current = await cancellable(runZlib(inflateRaw, current, maxOutputLength), signal);
        }
      } else if (encoding === 'br') {
        current = await cancellable(runZlib(brotliDecompress, current, maxOutputLength), signal);
      } else {
        fail('encoding');
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof WebFetchError) throw error;
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ERR_BUFFER_TOO_LARGE') fail('size');
      fail('encoding');
    }
  }
  return current;
}

function detectCharset(bytes: Uint8Array, contentType: string): string {
  const headerCharset = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(contentType);
  const explicit = headerCharset?.[1] ?? headerCharset?.[2] ?? headerCharset?.[3];
  let detected = explicit?.trim();
  if (!detected) {
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) detected = 'utf-8';
    else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) detected = 'utf-16le';
    else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) detected = 'utf-16be';
  }
  if (!detected) {
    const mime = contentType.split(';')[0]?.trim().toLowerCase();
    if (mime === 'text/html' || mime === 'application/xhtml+xml') {
      const head = Buffer.from(bytes.subarray(0, 4096)).toString('latin1');
      const meta = /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i.exec(head)
        ?? /<\?xml[^>]*?\bencoding\s*=\s*["']([a-zA-Z0-9._-]+)["']/i.exec(head);
      detected = meta?.[1]?.trim();
    }
  }
  const normalized = (detected || 'utf-8').toLowerCase();
  if (normalized === 'utf8' || normalized === 'unicode-1-1-utf-8') return 'utf-8';
  return normalized;
}

function decodeDocument(bytes: Uint8Array, contentType: string): string {
  const charset = detectCharset(bytes, contentType);
  let text: string;
  try { text = new TextDecoder(charset, { fatal: false }).decode(bytes); } catch { return fail('encoding'); }
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) fail('type');
  return text;
}

function textContent(text: string, contentType: string, maxTextChars: number): { text: string; title?: string; truncated: boolean; dateEvidence: WebFetchDateEvidence[] } {
  const pageTextLimit = Math.max(maxTextChars * 16, MAX_EXTRACTED_TEXT_CHARS);
  const parsed = contentType.split(';')[0]?.trim().toLowerCase() !== 'text/plain'
    ? htmlText(text, pageTextLimit)
    : { text, truncated: false, dateEvidence: [] as WebFetchDateEvidence[] };
  let normalized = parsed.text.replace(/[\t \u00a0]+/g, ' ').replace(/ *\r?\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  let truncated = parsed.truncated;
  if (normalized.length > pageTextLimit) {
    normalized = sliceCodePointSafe(normalized, pageTextLimit).trimEnd();
    truncated = true;
  }
  return {
    text: normalized,
    ...(parsed.title ? { title: parsed.title } : {}),
    truncated,
    dateEvidence: parsed.dateEvidence,
  };
}

/** Internal structured readers share the same bounded, public-only download path as web_fetch. */
export async function fetchWebDocument(url: string, config: WebFetchConfig, signal?: AbortSignal, deps: WebFetchDeps = {}): Promise<{ url: string; statusCode: number; body: string; contentType: string; fetchedAt: string; lastModified?: string }> {
  if (!config || config.enabled !== true) fail('disabled');
  if (config.publicDns !== undefined && typeof config.publicDns !== 'boolean') fail('config');
  let proxy: URL | undefined;
  if (config.proxyUrl !== undefined && config.proxyUrl !== '') {
    try { proxy = parseWebFetchProxyUrl(config.proxyUrl); } catch { fail('config'); }
  }
  for (const [value, limit] of [[config.timeoutMs, 120_000], [config.maxResponseBytes, 10 * 1024 * 1024], [config.maxTextChars, 100_000]] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > limit) fail('config');
  }
  let currentUrl = parseUrl(url);
  const visited = new Set<string>([currentUrl.href]);
  const deadline = Date.now() + config.timeoutMs;
  const controller = new AbortController();
  const abort = () => controller.abort(new WebFetchError('cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => controller.abort(new WebFetchError('timeout')), config.timeoutMs);
  let response: WebFetchResponse | undefined;
  try {
    const resolver = deps.lookup ?? (config.publicDns === true
      ? (host: string, sig: AbortSignal) => publicDnsLookup(host, sig, proxy, deadline)
      : (host: string) => lookup(host, { all: true, verbatim: true }));
    const transport = deps.transport ?? (proxy
      ? (request: Parameters<typeof nativeTransport>[0]) => requestThroughWebFetchProxy({ ...request, headers: ACCEPT_HEADERS }, proxy)
      : nativeTransport);
    for (let redirects = 0; ; redirects++) {
      if (controller.signal.aborted) throw controller.signal.reason;
      const hostname = currentUrl.hostname.replace(/^\[|\]$/g, '');
      const literalFamily = isIP(hostname);
      const addresses = literalFamily ? [{ address: hostname, family: literalFamily }]
        : await cancellable(resolver(hostname, controller.signal), controller.signal);
      if (!addresses.length || addresses.some(item => !publicAddress(item.address) || isIP(item.address) !== item.family)) fail('address');
      let lastTransportError: unknown;
      response = undefined;
      for (const address of addresses) {
        try {
          response = await cancellable<WebFetchResponse>(
            transport({ url: currentUrl, address: address.address, family: address.family, signal: controller.signal }),
            controller.signal,
          );
          break;
        } catch (error) {
          if (controller.signal.aborted || error instanceof WebFetchError) throw error;
          lastTransportError = error;
        }
      }
      if (!response) throw lastTransportError ?? new WebFetchError('network');
      if (REDIRECT_STATUSES.has(response.statusCode)) {
        if (redirects >= MAX_REDIRECTS) fail('redirect');
        const rawLocation = response.headers['location'];
        if (typeof rawLocation !== 'string' || !rawLocation.trim()) fail('redirect');
        const trimmedLocation = rawLocation.trim();
        if (/[\u0000-\u001f\u007f\\]/.test(trimmedLocation)) fail('url');
        let resolved: URL;
        try { resolved = new URL(trimmedLocation, currentUrl); } catch { return fail('redirect'); }
        const nextUrl = parseUrl(resolved.href);
        if (visited.has(nextUrl.href)) fail('redirect');
        response.destroy?.();
        response = undefined;
        visited.add(nextUrl.href);
        currentUrl = nextUrl;
        continue;
      }
      if (response.statusCode >= 300 && response.statusCode < 400) fail('redirect');
      if (response.statusCode < 200 || response.statusCode >= 300) throw new WebFetchError('status', response.statusCode);
      break;
    }
    const type = response.headers['content-type'];
    if (typeof type !== 'string' || !['text/html', 'text/plain', 'application/xhtml+xml'].includes(type.split(';')[0]!.trim().toLowerCase())) fail('type');
    const length = response.headers['content-length'];
    if (length !== undefined && (typeof length !== 'string' || !/^\d+$/.test(length) || Number(length) > config.maxResponseBytes)) fail('size');
    const chunks: Uint8Array[] = [];
    let size = 0;
    const iterator = response.body[Symbol.asyncIterator]();
    while (true) {
      const chunk = await cancellable(iterator.next(), controller.signal);
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array)) fail('type');
      size += chunk.value.byteLength;
      if (size > config.maxResponseBytes) fail('size');
      chunks.push(chunk.value);
    }
    const rawBuffer = Buffer.concat(chunks, size);
    const maxDecompressedBytes = Math.max(config.maxResponseBytes, Math.min(8 * 1024 * 1024, Math.max(4 * 1024 * 1024, config.maxResponseBytes * 4)));
    const decompressed = await decompressBody(rawBuffer, response.headers['content-encoding'], maxDecompressedBytes, controller.signal);
    const body = decodeDocument(decompressed, type);
    const lastModified = response.headers['last-modified'];
    if (Date.now() >= deadline) fail('timeout');
    // Structured readers receive complete text within the same response-byte bound.
    return { url: currentUrl.href, statusCode: response.statusCode, body, contentType: type, fetchedAt: new Date().toISOString(),
      ...(typeof lastModified === 'string' ? { lastModified } : {}) };
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (error instanceof WebFetchError) throw error;
    throw new WebFetchError('network');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    response?.destroy?.();
  }
}

export async function fetchWebPage(url: string, config: WebFetchConfig, signal?: AbortSignal, deps: WebFetchDeps = {}): Promise<{ url: string; statusCode: number; title?: string; text: string; truncated: boolean; fetchedAt: string; dateEvidence: WebFetchDateEvidence[] }> {
  const startedAt = Date.now();
  const document = await fetchWebDocument(url, config, signal, deps);
  const content = textContent(document.body, document.contentType, config.maxTextChars);
  const dateEvidence = [...content.dateEvidence];
  if (document.lastModified) dateEvidence.push({ kind: 'http_last_modified', value: document.lastModified, source: 'header:last-modified' });
  if (signal?.aborted) fail('cancelled');
  if (Date.now() - startedAt >= config.timeoutMs) fail('timeout');
  return { url: document.url, statusCode: document.statusCode,
    ...(content.title ? { title: content.title } : {}),
    text: content.text, truncated: content.truncated,
    fetchedAt: document.fetchedAt, dateEvidence: normalizeDateEvidence(dateEvidence) };
}
