import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync,
  linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, parse, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import type { PaConfig } from './config.js';
import { memoryWords } from './memory-text.js';

export const DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;
export const DOCUMENT_MAX_CHARS = 200_000;
export const PDF_MAX_INFLATE_BYTES = 4 * 1024 * 1024;

export const ALLOWED_DOCUMENT_EXTENSIONS = new Set([
  '.md', '.txt', '.pdf', '.json', '.yaml', '.yml', '.csv', '.log',
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.py', '.go', '.rs', '.java',
  '.c', '.cpp', '.h', '.sql', '.html', '.xml', '.sh', '.toml', '.ini',
]);

const CONTENT_TYPE_TO_EXT: Record<string, string> = {
  'application/pdf': '.pdf',
  'text/markdown': '.md',
  'text/x-markdown': '.md',
  'text/plain': '.txt',
  'application/json': '.json',
  'text/json': '.json',
  'text/csv': '.csv',
  'application/csv': '.csv',
  'text/yaml': '.yaml',
  'application/yaml': '.yaml',
  'application/x-yaml': '.yaml',
  'text/html': '.html',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'application/sql': '.sql',
  'text/javascript': '.js',
  'application/javascript': '.js',
};

const HOSTS = new Set([
  'gchat.qpic.cn',
  'c2cpicdw.qpic.cn',
  'multimedia.nt.qq.com',
  'multimedia.nt.qq.com.cn',
  'qpic.cn',
]);

const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface DocumentSource {
  url: string;
  filename?: string;
  contentType?: string;
  size?: number;
}

export interface PreparedDocument {
  sha256: string;
  fileName: string;
  ext: string;
  bytes: number;
  totalChars: number;
  text: string;
}

export interface SavedDocument {
  docId: string;
  fileName: string;
  ext: string;
  bytes: number;
  totalChars: number;
  previewText: string;
}

export interface DocumentListItem {
  docId: string;
  fileName: string;
  ext: string;
  bytes: number;
  totalChars: number;
  createdAt: string;
}

export interface DocumentPage {
  docId: string;
  fileName: string;
  ext: string;
  bytes: number;
  totalChars: number;
  page: number;
  totalPages: number;
  text: string;
}

export interface DocumentSearchHit {
  docId: string;
  fileName: string;
  ext: string;
  bytes: number;
  totalChars: number;
  createdAt: string;
  snippet: string;
}

export type DocumentFailure =
  | 'source'
  | 'unsupported_type'
  | 'download'
  | 'too_large'
  | 'format'
  | 'pdf_no_text'
  | 'cancelled'
  | 'persistence';

const messages: Record<DocumentFailure, string> = {
  source: '文档地址不是已验证的 QQ 附件地址。',
  unsupported_type: '暂不支持该文档格式，支持 PDF、Markdown、TXT、JSON、YAML、CSV、代码等文本文件。',
  download: '文档下载失败，请重新发送文档再试。',
  too_large: '文档超过 2 MB 大小限制，请发送较小的文件。',
  format: '文档内容无效或包含二进制数据，无法按文本读取。',
  pdf_no_text: '该 PDF 可能是加密或纯图片扫描件，暂无法直接提取文字。',
  cancelled: '文档处理已取消。',
  persistence: '文档持久化或读取失败，已停止使用不完整的文档记录。',
};

export class DocumentAssetError extends Error {
  constructor(readonly code: DocumentFailure, message?: string) {
    super(message ?? messages[code]);
    this.name = 'DocumentAssetError';
  }
}

function fail(code: DocumentFailure, message?: string): never {
  throw new DocumentAssetError(code, message);
}

function digest(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function inspectPath(path: string): void {
  const absolute = resolve(path);
  let cursor = parse(absolute).root;
  const components = absolute.slice(cursor.length).split(sep).filter(Boolean);
  for (let index = 0; index < components.length; index++) {
    cursor = join(cursor, components[index]!);
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink() || (index < components.length - 1 && !stat.isDirectory())) {
        fail('persistence');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

function readPrivate(path: string, limit: number): Buffer {
  inspectPath(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) fail('persistence');
    const result = readFileSync(fd);
    if (result.length > limit) fail('persistence');
    return result;
  } finally {
    closeSync(fd);
  }
}

function immutableWrite(path: string, data: Buffer): void {
  inspectPath(path);
  const maxCheck = Math.max(4096, DOCUMENT_MAX_BYTES);
  if (existsSync(path)) {
    if (!readPrivate(path, maxCheck).equals(data)) fail('persistence');
    return;
  }
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    try {
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !readPrivate(path, maxCheck).equals(data)) {
        throw error;
      }
    }
  } finally {
    unlinkSync(temp);
  }
}

function sourceUrl(value: string): URL {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u0020\u007f\\]/.test(value)) fail('source');
  let url: URL;
  try {
    url = new URL(value.startsWith('//') ? `https:${value}` : value);
  } catch {
    return fail('source');
  }
  if (!['http:', 'https:'].includes(url.protocol) || !HOSTS.has(url.hostname) || url.username || url.password
    || (url.port && !['80', '443'].includes(url.port)) || url.hash) {
    fail('source');
  }
  return url;
}

async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  const declared = response.headers.get('content-length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    await response.body?.cancel();
    fail('too_large');
  }
  if (!response.body) fail('download');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) fail('too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function sanitizeFileName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\\/g, '/').trim();
  const base = basename(cleaned);
  if (!base || base === '.' || base === '..') return '';
  return base.slice(0, 180);
}

export function resolveDocumentMeta(source: { filename?: string; contentType?: string; url?: string }): { fileName: string; ext: string } | undefined {
  const nameFromField = typeof source.filename === 'string' ? sanitizeFileName(source.filename) : '';
  let nameFromUrl = '';
  if (typeof source.url === 'string' && source.url.length <= 8192) {
    try {
      const parsed = new URL(source.url.startsWith('//') ? `https:${source.url}` : source.url);
      nameFromUrl = sanitizeFileName(decodeURIComponent(parsed.pathname));
    } catch {
      nameFromUrl = '';
    }
  }
  const mime = typeof source.contentType === 'string'
    ? source.contentType.split(';')[0]?.trim().toLowerCase() ?? ''
    : '';
  const fieldExt = nameFromField ? extname(nameFromField).toLowerCase() : '';
  const urlExt = nameFromUrl ? extname(nameFromUrl).toLowerCase() : '';
  const mimeExt = CONTENT_TYPE_TO_EXT[mime] ?? '';

  let ext = '';
  if (fieldExt) {
    if (!ALLOWED_DOCUMENT_EXTENSIONS.has(fieldExt)) return undefined;
    ext = fieldExt;
  } else if (urlExt && ALLOWED_DOCUMENT_EXTENSIONS.has(urlExt)) {
    ext = urlExt;
  } else if (mimeExt && ALLOWED_DOCUMENT_EXTENSIONS.has(mimeExt)) {
    ext = mimeExt;
  } else {
    return undefined;
  }

  const fileName = nameFromField || nameFromUrl || `document${ext}`;
  return { fileName, ext };
}

export function isSupportedDocumentSource(source: { filename?: string; contentType?: string; url?: string }): boolean {
  return resolveDocumentMeta(source) !== undefined;
}

function decodePdfBytes(buf: Buffer): string {
  if (buf.length === 0) return '';
  // UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = buf.subarray(2);
    const evenLen = body.length - (body.length % 2);
    if (evenLen === 0) return '';
    const copy = Buffer.from(body.subarray(0, evenLen));
    copy.swap16();
    return copy.toString('utf16le').replace(/\u0000/g, '');
  }
  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const body = buf.subarray(2);
    const evenLen = body.length - (body.length % 2);
    return evenLen === 0 ? '' : body.subarray(0, evenLen).toString('utf16le').replace(/\u0000/g, '');
  }
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8').replace(/\u0000/g, '');
  }
  // Heuristic UTF-16BE without BOM (e.g. \x00A\x00B)
  if (buf.length >= 4 && buf.length % 2 === 0) {
    let zeroEven = 0;
    let printableOdd = 0;
    const pairs = buf.length / 2;
    for (let i = 0; i < buf.length; i += 2) {
      if (buf[i] === 0) zeroEven++;
      const odd = buf[i + 1]!;
      if ((odd >= 0x20 && odd <= 0x7e) || odd === 0x09 || odd === 0x0a || odd === 0x0d) printableOdd++;
    }
    if (zeroEven >= Math.ceil(pairs * 0.8) && printableOdd >= Math.ceil(pairs * 0.8)) {
      const copy = Buffer.from(buf);
      copy.swap16();
      return copy.toString('utf16le').replace(/\u0000/g, '');
    }
  }
  // Strict UTF-8 fallback (also covers ASCII)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/\u0000/g, '');
  } catch {
    return buf.toString('latin1').replace(/\u0000/g, '');
  }
}

type PdfToken =
  | { type: 'string'; text: string }
  | { type: 'array'; text: string }
  | { type: 'number'; value: number }
  | { type: 'op'; op: string };

function parsePdfLiteralString(content: string, start: number): { text: string; next: number } {
  const bytes: number[] = [];
  let depth = 1;
  let i = start + 1;
  while (i < content.length && depth > 0) {
    const ch = content[i]!;
    if (ch === '\\') {
      i++;
      if (i >= content.length) break;
      const esc = content[i]!;
      if (esc === 'n') { bytes.push(0x0a); i++; }
      else if (esc === 'r') { bytes.push(0x0d); i++; }
      else if (esc === 't') { bytes.push(0x09); i++; }
      else if (esc === 'b') { bytes.push(0x08); i++; }
      else if (esc === 'f') { bytes.push(0x0c); i++; }
      else if (esc === '(' || esc === ')' || esc === '\\') { bytes.push(esc.charCodeAt(0)); i++; }
      else if (esc === '\r') { i++; if (content[i] === '\n') i++; }
      else if (esc === '\n') { i++; }
      else if (esc >= '0' && esc <= '7') {
        let oct = esc;
        if (i + 1 < content.length && content[i + 1]! >= '0' && content[i + 1]! <= '7') {
          oct += content[++i]!;
          if (i + 1 < content.length && content[i + 1]! >= '0' && content[i + 1]! <= '7') {
            oct += content[++i]!;
          }
        }
        bytes.push(parseInt(oct, 8) & 0xff);
        i++;
      } else {
        bytes.push(esc.charCodeAt(0) & 0xff);
        i++;
      }
    } else if (ch === '(') {
      depth++;
      bytes.push(0x28);
      i++;
    } else if (ch === ')') {
      depth--;
      if (depth > 0) bytes.push(0x29);
      i++;
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff);
      i++;
    }
  }
  return { text: decodePdfBytes(Buffer.from(bytes)), next: i };
}

function parsePdfHexString(content: string, start: number): { text: string; next: number } {
  let hex = '';
  let i = start + 1;
  while (i < content.length) {
    const ch = content[i]!;
    i++;
    if (ch === '>') break;
    if (/[0-9A-Fa-f]/.test(ch)) hex += ch;
  }
  if (hex.length % 2 === 1) hex += '0';
  const bytes: number[] = [];
  for (let j = 0; j < hex.length; j += 2) {
    bytes.push(parseInt(hex.slice(j, j + 2), 16));
  }
  return { text: decodePdfBytes(Buffer.from(bytes)), next: i };
}

function tokenizePdfContent(content: string): PdfToken[] {
  const tokens: PdfToken[] = [];
  const arrayStack: { items: Array<{ type: 'string'; text: string } | { type: 'number'; value: number }> }[] = [];
  let i = 0;

  const pushToken = (token: PdfToken) => {
    if (arrayStack.length > 0) {
      if (token.type === 'string' || token.type === 'number') {
        arrayStack[arrayStack.length - 1]!.items.push(token);
      }
    } else {
      tokens.push(token);
    }
  };

  while (i < content.length) {
    const ch = content[i]!;
    if (/[\x00\t\n\f\r ]/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '%') {
      while (i < content.length && content[i] !== '\n' && content[i] !== '\r') i++;
      continue;
    }
    if (ch === '(') {
      const parsed = parsePdfLiteralString(content, i);
      pushToken({ type: 'string', text: parsed.text });
      i = parsed.next;
      continue;
    }
    if (ch === '<') {
      if (content[i + 1] === '<') {
        i += 2;
        continue;
      }
      const parsed = parsePdfHexString(content, i);
      pushToken({ type: 'string', text: parsed.text });
      i = parsed.next;
      continue;
    }
    if (ch === '>') {
      i += content[i + 1] === '>' ? 2 : 1;
      continue;
    }
    if (ch === '[') {
      arrayStack.push({ items: [] });
      i++;
      continue;
    }
    if (ch === ']') {
      const closed = arrayStack.pop();
      if (closed) {
        let acc = '';
        for (const item of closed.items) {
          if (item.type === 'string') {
            acc += item.text;
          } else if (item.value <= -120 && acc.length > 0 && !/\s$/.test(acc)) {
            acc += ' ';
          }
        }
        pushToken({ type: 'array', text: acc });
      }
      i++;
      continue;
    }
    if (ch === '/') {
      i++;
      while (i < content.length && !/[\x00\t\n\f\r ()<>[\]{}/%]/.test(content[i]!)) i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      pushToken({ type: 'op', op: ch });
      i++;
      continue;
    }
    let end = i;
    while (end < content.length && !/[\x00\t\n\f\r ()<>[\]{}/%'"']/.test(content[end]!)) end++;
    const word = content.slice(i, end);
    i = end;
    if (!word) {
      i++;
      continue;
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      pushToken({ type: 'number', value: Number(word) });
    } else {
      pushToken({ type: 'op', op: word });
    }
  }
  return tokens;
}

function extractTextFromContentStream(content: string): string {
  const tokens = tokenizePdfContent(content);
  let inText = false;
  let stack: PdfToken[] = [];
  let output = '';
  let lastTmY: number | undefined;

  const appendNewline = () => {
    if (output.length > 0 && !output.endsWith('\n')) output += '\n';
  };
  const appendSpace = () => {
    if (output.length > 0 && !/\s$/.test(output)) output += ' ';
  };

  for (const token of tokens) {
    if (token.type !== 'op') {
      if (inText) stack.push(token);
      continue;
    }
    const { op } = token;
    if (op === 'BT') {
      inText = true;
      stack = [];
      lastTmY = undefined;
      continue;
    }
    if (op === 'ET') {
      if (inText) appendNewline();
      inText = false;
      stack = [];
      lastTmY = undefined;
      continue;
    }
    if (!inText) continue;

    if (op === 'Tj') {
      const str = [...stack].reverse().find((item): item is Extract<PdfToken, { type: 'string' }> => item.type === 'string');
      if (str) output += str.text;
    } else if (op === 'TJ') {
      const arr = [...stack].reverse().find((item): item is Extract<PdfToken, { type: 'array' }> => item.type === 'array');
      if (arr) output += arr.text;
    } else if (op === "'" || op === '"') {
      const str = [...stack].reverse().find((item): item is Extract<PdfToken, { type: 'string' }> => item.type === 'string');
      appendNewline();
      if (str) output += str.text;
    } else if (op === 'T*') {
      appendNewline();
    } else if (op === 'Td' || op === 'TD') {
      const nums = stack.filter((item): item is Extract<PdfToken, { type: 'number' }> => item.type === 'number');
      if (nums.length >= 2) {
        const tx = nums[nums.length - 2]!.value;
        const ty = nums[nums.length - 1]!.value;
        if (Math.abs(ty) > 0.001) appendNewline();
        else if (Math.abs(tx) > 0.5) appendSpace();
      }
    } else if (op === 'Tm') {
      const nums = stack.filter((item): item is Extract<PdfToken, { type: 'number' }> => item.type === 'number');
      if (nums.length >= 6) {
        const ty = nums[nums.length - 1]!.value;
        if (lastTmY !== undefined && Math.abs(ty - lastTmY) > 0.5) appendNewline();
        else if (lastTmY !== undefined) appendSpace();
        lastTmY = ty;
      }
    }
    stack = [];
  }

  return output;
}

function extractPdfContentStreams(data: Buffer): string[] {
  const raw = data.toString('latin1');
  const contents: string[] = [];
  const streamRegex = /\bstream\r?\n/g;
  let match: RegExpExecArray | null;

  while ((match = streamRegex.exec(raw)) !== null) {
    if (match.index > 0 && /[A-Za-z0-9_/]/.test(raw[match.index - 1]!)) continue;
    const streamStart = match.index + match[0].length;
    const headerWindow = raw.slice(Math.max(0, match.index - 2048), match.index);
    const dictStart = headerWindow.lastIndexOf('<<');
    const dict = dictStart >= 0 ? headerWindow.slice(dictStart) : headerWindow;
    const isFlate = /\/FlateDecode(?![A-Za-z0-9_])/.test(dict);
    const isImage = /\/Subtype\s*\/Image(?![A-Za-z0-9_])/.test(dict);

    let streamEnd = -1;
    const lenMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
    if (lenMatch) {
      const len = Number(lenMatch[1]);
      if (Number.isSafeInteger(len) && len >= 0 && streamStart + len <= data.length) {
        const tail = raw.slice(streamStart + len, streamStart + len + 16);
        if (/^(?:\r?\n)?endstream(?![A-Za-z0-9_])/.test(tail)) {
          streamEnd = streamStart + len;
        }
      }
    }
    if (streamEnd < 0) {
      const endMatch = /\r?\n?endstream(?![A-Za-z0-9_])/.exec(raw.slice(streamStart));
      if (!endMatch) continue;
      streamEnd = streamStart + endMatch.index;
    }

    if (isImage) {
      streamRegex.lastIndex = streamEnd;
      continue;
    }

    const chunk = data.subarray(streamStart, streamEnd);
    if (isFlate) {
      try {
        const inflated = inflateSync(chunk, { maxOutputLength: PDF_MAX_INFLATE_BYTES });
        contents.push(inflated.toString('latin1'));
      } catch {
        // Ignore corrupt stream or zip-bomb exceeding PDF_MAX_INFLATE_BYTES.
      }
    } else {
      contents.push(chunk.toString('latin1'));
    }
    streamRegex.lastIndex = streamEnd;
  }

  if (contents.length === 0) contents.push(raw);
  return contents;
}

function normalizeExtractedText(text: string): string {
  return text
    .replace(/\uFEFF/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, DOCUMENT_MAX_CHARS);
}

export function extractPdfText(data: Buffer): string {
  const head = data.subarray(0, 1024).toString('latin1');
  if (!head.includes('%PDF-')) fail('format');
  const raw = data.toString('latin1');
  if (/\/Encrypt(?![A-Za-z0-9_])/.test(raw)) {
    fail('pdf_no_text');
  }
  const streams = extractPdfContentStreams(data);
  const extracted = streams.map(extractTextFromContentStream).filter(Boolean).join('\n');
  const normalized = normalizeExtractedText(extracted);
  if (!normalized) fail('pdf_no_text');
  return normalized;
}

function extractPlainText(data: Buffer): string {
  if (data.includes(0)) fail('format');
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return fail('format');
  }
  if (decoded.includes('\u0000')) fail('format');
  return decoded.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').slice(0, DOCUMENT_MAX_CHARS);
}

function buildSnippet(text: string, words: readonly string[]): string {
  if (!text) return '';
  const lower = text.toLocaleLowerCase('zh');
  let hitIndex = -1;
  for (const word of words) {
    const idx = lower.indexOf(word);
    if (idx >= 0 && (hitIndex < 0 || idx < hitIndex)) hitIndex = idx;
  }
  const start = hitIndex >= 0 ? Math.max(0, hitIndex - 40) : 0;
  const end = Math.min(text.length, start + 160);
  const excerpt = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${excerpt}${end < text.length ? '…' : ''}`;
}

/** Safe content-addressed DM document inbox backed by isolated WAL SQLite + FTS5. */
export class DocumentAssets {
  private readonly root: string;
  private readonly dbPath: string;
  private readonly fetchImpl: typeof fetch;
  private db: DatabaseSync | undefined;

  constructor(private readonly config: PaConfig, dependencies: { fetch?: typeof fetch } = {}) {
    this.root = resolve(config.dataDir, 'documents');
    this.dbPath = join(this.root, 'documents.sqlite');
    this.fetchImpl = dependencies.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  private persist<T>(operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      if (error instanceof DocumentAssetError) throw error;
      return fail('persistence');
    }
  }

  private initializeDir(): void {
    this.persist(() => {
      inspectPath(this.root);
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      inspectPath(this.root);
      chmodSync(this.root, 0o700);
    });
  }

  private database(): DatabaseSync {
    if (this.db) return this.db;
    this.initializeDir();
    return this.persist(() => {
      inspectPath(this.dbPath);
      const db = new DatabaseSync(this.dbPath);
      try {
        db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
        const mode = db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode;
        if (mode !== 'wal') fail('persistence');
        db.exec(`
          CREATE TABLE IF NOT EXISTS documents(
            doc_id TEXT PRIMARY KEY,
            conversation_key TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            file_name TEXT NOT NULL,
            ext TEXT NOT NULL,
            bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            total_chars INTEGER NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_documents_conversation_created
            ON documents(conversation_key, created_at DESC);
          CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
            doc_id UNINDEXED,
            conversation_key UNINDEXED,
            file_name,
            tokens,
            tokenize='unicode61'
          );
        `);
        this.db = db;
        return db;
      } catch (error) {
        try { db.close(); } catch {}
        throw error;
      }
    });
  }

  async prepare(source: DocumentSource, signal?: AbortSignal): Promise<PreparedDocument> {
    const url = sourceUrl(source?.url);
    const meta = resolveDocumentMeta(source ?? {});
    if (!meta) fail('unsupported_type');
    if (typeof source.size === 'number' && source.size > DOCUMENT_MAX_BYTES) fail('too_large');
    if (signal?.aborted) fail('cancelled');

    const downloadSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(12_000)])
      : AbortSignal.timeout(12_000);
    let data: Buffer;
    try {
      const response = await this.fetchImpl(url, { redirect: 'error', signal: downloadSignal });
      if (response.status !== 200) {
        await response.body?.cancel();
        fail('download');
      }
      data = await boundedBody(response, DOCUMENT_MAX_BYTES);
    } catch (error) {
      if (signal?.aborted) return fail('cancelled');
      if (error instanceof DocumentAssetError) throw error;
      return fail('download');
    }

    const text = meta.ext === '.pdf' ? extractPdfText(data) : extractPlainText(data);
    const sha256 = digest(data);
    this.initializeDir();
    this.persist(() => {
      immutableWrite(join(this.root, `${sha256}.bin`), data);
      immutableWrite(join(this.root, `${sha256}.txt`), Buffer.from(text, 'utf8'));
    });

    return {
      sha256,
      fileName: meta.fileName,
      ext: meta.ext,
      bytes: data.length,
      totalChars: text.length,
      text,
    };
  }

  saveForConversation(conversationKey: string, senderId: string, prepared: PreparedDocument): SavedDocument {
    if (!conversationKey || !senderId || !SHA256_PATTERN.test(prepared.sha256)) fail('persistence');
    const db = this.database();
    const docId = randomUUID().replace(/-/g, '').slice(0, 12);
    const createdAt = new Date().toISOString();
    const tokens = [...memoryWords(prepared.fileName), ...memoryWords(prepared.text)].join(' ');

    this.persist(() => {
      const txtPath = join(this.root, `${prepared.sha256}.txt`);
      immutableWrite(txtPath, Buffer.from(prepared.text, 'utf8'));
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          INSERT INTO documents(doc_id, conversation_key, sender_id, file_name, ext, bytes, sha256, total_chars, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(docId, conversationKey, senderId, prepared.fileName, prepared.ext, prepared.bytes, prepared.sha256, prepared.totalChars, createdAt);
        db.prepare(`
          INSERT INTO documents_fts(doc_id, conversation_key, file_name, tokens)
          VALUES (?, ?, ?, ?)
        `).run(docId, conversationKey, prepared.fileName, tokens);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    });

    return {
      docId,
      fileName: prepared.fileName,
      ext: prepared.ext,
      bytes: prepared.bytes,
      totalChars: prepared.totalChars,
      previewText: prepared.text.slice(0, 8000),
    };
  }

  list(conversationKey: string, limit = 10): DocumentListItem[] {
    if (!conversationKey || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return [];
    const db = this.database();
    return this.persist(() => db.prepare(`
      SELECT doc_id, file_name, ext, bytes, total_chars, created_at
      FROM documents
      WHERE conversation_key = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(conversationKey, limit).map(row => ({
      docId: String(row.doc_id),
      fileName: String(row.file_name),
      ext: String(row.ext),
      bytes: Number(row.bytes),
      totalChars: Number(row.total_chars),
      createdAt: String(row.created_at),
    })));
  }

  readPage(conversationKey: string, docId: string, page = 1, pageChars = 2000): DocumentPage | undefined {
    if (!conversationKey || !DOC_ID_PATTERN.test(docId)
      || !Number.isSafeInteger(page) || page < 1
      || !Number.isSafeInteger(pageChars) || pageChars < 1 || pageChars > 20_000) {
      return undefined;
    }
    const db = this.database();
    const row = this.persist(() => db.prepare(`
      SELECT doc_id, file_name, ext, bytes, sha256, total_chars
      FROM documents
      WHERE doc_id = ? AND conversation_key = ?
    `).get(docId, conversationKey));
    if (!row) return undefined;

    const sha256 = String(row.sha256);
    if (!SHA256_PATTERN.test(sha256)) fail('persistence');
    const text = this.persist(() => {
      const txtPath = join(this.root, `${sha256}.txt`);
      return readPrivate(txtPath, Math.max(4096, DOCUMENT_MAX_BYTES)).toString('utf8');
    });
    const totalChars = text.length;
    const totalPages = Math.max(1, Math.ceil(totalChars / pageChars));
    const offset = (page - 1) * pageChars;
    return {
      docId: String(row.doc_id),
      fileName: String(row.file_name),
      ext: String(row.ext),
      bytes: Number(row.bytes),
      totalChars,
      page,
      totalPages,
      text: offset < totalChars ? text.slice(offset, offset + pageChars) : '',
    };
  }

  search(conversationKey: string, query: string, limit = 10): DocumentSearchHit[] {
    if (!conversationKey || typeof query !== 'string' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return [];
    }
    const words = [...new Set(memoryWords(query.slice(0, 8000)))].slice(0, 64);
    if (!words.length) return [];
    const match = words.map(word => `"${word.replaceAll('"', '""')}"`).join(' OR ');
    const db = this.database();
    const rows = this.persist(() => db.prepare(`
      SELECT d.doc_id, d.file_name, d.ext, d.bytes, d.sha256, d.total_chars, d.created_at,
             bm25(documents_fts) AS lexical_score
      FROM documents_fts
      JOIN documents d ON d.doc_id = documents_fts.doc_id
      WHERE d.conversation_key = ? AND documents_fts MATCH ?
      ORDER BY lexical_score, d.created_at DESC, d.rowid DESC
      LIMIT ?
    `).all(conversationKey, match, limit));

    return rows.map(row => {
      const sha256 = String(row.sha256);
      let snippet = '';
      if (SHA256_PATTERN.test(sha256)) {
        try {
          const full = readPrivate(join(this.root, `${sha256}.txt`), Math.max(4096, DOCUMENT_MAX_BYTES)).toString('utf8');
          snippet = buildSnippet(full, words);
        } catch {
          snippet = '';
        }
      }
      return {
        docId: String(row.doc_id),
        fileName: String(row.file_name),
        ext: String(row.ext),
        bytes: Number(row.bytes),
        totalChars: Number(row.total_chars),
        createdAt: String(row.created_at),
        snippet,
      };
    });
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } finally {
      this.db = undefined;
    }
  }
}
