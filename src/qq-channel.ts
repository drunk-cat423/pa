import { createHash } from 'node:crypto';
import type { DeliveryResult, InboundDocument, InboundMessage, InboundImage, MessageQuote, OutboundMessage } from './channel-types.js';
import { isSupportedDocumentSource } from './document-assets.js';
import { toPlainText } from './plain-text.js';

const API = 'https://api.bot.qq.com';
const INTENTS = 1 << 25;
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 60_000] as const;
const FATAL_GATEWAY_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const DEFINITE_HTTP_FAILURES = new Set([400, 401, 403, 404, 405, 429]);
const MAX_REPORT_FILE_BYTES = 1024 * 1024;
function qqRequestSignal(parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(10_000);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

type JsonObject = Record<string, unknown>;

interface QQSocket {
  readonly readyState: number;
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: any) => void): void;
  send(data: string): void;
  close(): void;
}

export interface QQChannelConfig {
  appId: string;
  clientSecret: string;
}

export interface QQChannelCallbacks {
  onMessage: (message: InboundMessage) => void;
  onStatus?: (status: string) => void;
}

export interface QQChannelDependencies {
  fetch?: typeof fetch;
  webSocketFactory?: (url: string) => QQSocket;
  now?: () => number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}

interface QQApiFailure extends Error {
  definitelyRejected: boolean;
  httpStatus?: number;
}

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function eventTime(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value).getTime();
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

function hasBotMention(eventData: JsonObject, botId: string): boolean {
  if (Array.isArray(eventData.mentions) && eventData.mentions.some(mention => object(mention)
    && mention.scope !== 'all'
    && (mention.is_you === true || (botId && (mention.id === botId || mention.member_openid === botId))))) return true;
  if (!botId) return false;
  const content = typeof eventData.content === 'string' ? eventData.content : '';
  return content.includes(`<@${botId}>`) || content.includes(`<@!${botId}>`);
}

function mentionedSenders(eventData: JsonObject, botId: string): string[] {
  if (!Array.isArray(eventData.mentions)) return [];
  const senders = new Set<string>();
  for (const mention of eventData.mentions) {
    if (!object(mention) || mention.scope === 'all' || mention.is_you === true) continue;
    // Group sender IDs use member_openid when available, and otherwise author.id.
    const id = mention.member_openid ?? mention.id;
    if (!nonEmptyString(id) || id.trim() !== id || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id)
      || id === botId || mention.bot === true) continue;
    senders.add(id);
  }
  return [...senders];
}

function stripBotPrefix(content: string, botIds: string[]): string {
  const trimmed = content.trimStart();
  for (const prefix of botIds.flatMap(id => [`<@${id}>`, `<@!${id}>`])) {
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length).trimStart();
  }
  return content;
}

function referenceId(value: unknown): string | undefined {
  return nonEmptyString(value) && value.length <= 512 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

function normalizeQuote(data: JsonObject): MessageQuote | undefined {
  const messageId = object(data.message_reference) ? referenceId(data.message_reference.message_id) : undefined;
  const ext = object(data.message_scene) && Array.isArray(data.message_scene.ext) ? data.message_scene.ext : [];
  // ref_msg_idx is an opaque index, never a message.id. Do not copy auth_token or other scene data.
  const referenceIndexes = [...new Set(ext.flatMap(value => typeof value === 'string' && value.startsWith('ref_msg_idx=')
    ? [referenceId(value.slice('ref_msg_idx='.length))].filter((item): item is string => item !== undefined) : []))];
  const referenceIndex = referenceIndexes.length === 1 ? referenceIndexes[0] : undefined;
  const referenceConflict = referenceIndexes.length > 1;
  let seenQuote = data.message_type === 103 || Boolean(referenceIndex);
  let quotedImage = false;
  let visited = 0, bytes = 0, truncated = false;
  const inlineMessages: NonNullable<MessageQuote['inlineMessages']> = [];
  function walk(elements: unknown, depth: number, quoted: boolean): void {
    if (!Array.isArray(elements)) return;
    if (depth > 4) { truncated = true; return; }
    for (const [index,element] of elements.entries()) {
      if (++visited > 32) { truncated = true; return; }
      if (!object(element)) continue;
      const isQuote = quoted || element.message_type === 103
        || Boolean(referenceIndex && String(element.msg_idx) === referenceIndex)
        || (depth === 1 && data.message_type === 103 && index === 0);
      if (isQuote) seenQuote = true;
      if(isQuote&&Array.isArray(element.attachments)&&element.attachments.some(attachment=>object(attachment)
        &&typeof attachment.content_type==='string'&&attachment.content_type.startsWith('image/'))) quotedImage=true;
      if (isQuote && typeof element.content === 'string' && element.content.trim()) {
        if (inlineMessages.length >= 8 || bytes >= 8000) { truncated = true; return; }
        let text = '';
        for (const character of element.content) {
          const size = Buffer.byteLength(character, 'utf8');
          if (bytes + size > 8000) { truncated = true; break; }
          text += character; bytes += size;
        }
        const author = object(element.author) ? element.author : undefined;
        const senderId = referenceId(author?.member_openid ?? author?.user_openid ?? author?.id);
        const inlineReferenceIndex = referenceId(element.msg_idx);
        if (text) inlineMessages.push({ text, ...(senderId ? { senderId } : {}),
          ...(inlineReferenceIndex ? { referenceIndex: inlineReferenceIndex } : {}),
          ...(typeof author?.username === 'string' ? { senderName: author.username.slice(0, 100) } : {}) });
      }
      walk(element.msg_elements, depth + 1, isQuote);
    }
  }
  walk(data.msg_elements, 1, seenQuote);
  if (!seenQuote && !messageId) return undefined;
  return { ...(messageId ? { messageId } : {}), ...(referenceIndex ? { referenceIndex } : {}), ...(referenceConflict ? { referenceConflict: true } : {}),
    ...(inlineMessages.length ? { inlineMessages } : {}), ...(quotedImage?{image:true}:{}), ...(truncated ? { truncated } : {}) };
}

export function normalizeQQMessage(event: unknown, accountId: string, botId: string): InboundMessage | undefined {
  if (!object(event) || event.op !== 0 || !['GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE'].includes(String(event.t))) return undefined;
  const privateMessage = event.t === 'C2C_MESSAGE_CREATE';
  const data = event.d;
  if (!object(data) || !nonEmptyString(data.id) || data.id.length > 512
    || (data.content !== undefined && typeof data.content !== 'string') || !object(data.author)) return undefined;

  const author = data.author;
  if (author.bot === true || author.id === botId || author.member_openid === botId) return undefined;
  // C2C user_openid is a separate identity domain; never infer it from a group member.
  const senderId = privateMessage ? author.user_openid : (nonEmptyString(author.member_openid) ? author.member_openid : author.id);
  if (!nonEmptyString(senderId) || senderId.length > 512) return undefined;
  const roomId = privateMessage ? senderId : data.group_openid;
  if (!nonEmptyString(roomId) || roomId.length > 512) return undefined;
  const sentAt = eventTime(data.timestamp ?? data.created_at);
  if (!sentAt) return undefined;

  const mentioned = !privateMessage && (event.t === 'GROUP_AT_MESSAGE_CREATE' || hasBotMention(data, botId));
  const mentionedSenderIds = privateMessage ? [] : mentionedSenders(data, botId);
  // READY.user.id and group mention OpenIDs are different identity domains.
  // Only the authenticated platform's self marker can supply extra self IDs.
  const selfIds = [botId];
  if (Array.isArray(data.mentions)) for (const mention of data.mentions) {
    if (!object(mention) || mention.is_you !== true || mention.scope === 'all') continue;
    for (const id of [mention.id, mention.member_openid, mention.user_openid]) {
      if (nonEmptyString(id) && id.length <= 512) selfIds.push(id);
    }
  }
  const content = typeof data.content === 'string' ? data.content : '';
  const text = privateMessage ? content : stripBotPrefix(content, selfIds.filter(Boolean));
  const quote = normalizeQuote(data);
  const imageSources: InboundImage[] = [];
  const documentSources: InboundDocument[] = [];
  const groupIgnoredDocuments: InboundDocument[] = [];
  const rootQuoted = data.message_type === 103;
  const referenceHash = quote ? createHash('sha256').update(JSON.stringify([quote.messageId, quote.referenceIndex])).digest('hex') : undefined;
  function collectAttachments(node: JsonObject, quoted: boolean, depth: number): void {
    if (depth > 4) return;
    const author = object(node.author) ? node.author : undefined;
    const sourceSenderId = referenceId(author?.member_openid ?? author?.user_openid ?? author?.id);
    if (Array.isArray(node.attachments)) for (const attachment of node.attachments) {
      if (!object(attachment) || !nonEmptyString(attachment.url)) continue;
      const contentType = typeof attachment.content_type === 'string' ? attachment.content_type : undefined;
      const normalizedUrl = attachment.url.startsWith('//') ? `https:${attachment.url}` : attachment.url;
      if (contentType && contentType.startsWith('image/')) {
        imageSources.push({ url: normalizedUrl,
          contentType,
          ...(typeof attachment.width === 'number' ? { width: attachment.width } : {}),
          ...(typeof attachment.height === 'number' ? { height: attachment.height } : {}),
          ...(typeof attachment.size === 'number' ? { size: attachment.size } : {}),
          ...(quoted ? { quoted: true, ...(referenceHash ? { referenceHash } : {}) } : {}),
          ...(sourceSenderId ? { sourceSenderId } : {}) });
        continue;
      }
      const filename = nonEmptyString(attachment.filename) && attachment.filename.length <= 512
        ? attachment.filename
        : (nonEmptyString(attachment.file_name) && attachment.file_name.length <= 512 ? attachment.file_name : undefined);
      const docCandidate = {
        url: normalizedUrl,
        ...(filename ? { filename } : {}),
        ...(contentType ? { contentType } : {}),
      };
      if (privateMessage && documentSources.length < 3) {
        if (isSupportedDocumentSource(docCandidate)) {
          documentSources.push({
            ...docCandidate,
            ...(typeof attachment.size === 'number' ? { size: attachment.size } : {}),
          });
        }
      } else if (!privateMessage && mentioned && !groupIgnoredDocuments.length) {
        if (isSupportedDocumentSource(docCandidate) || filename || (contentType && !contentType.startsWith('image/'))) {
          groupIgnoredDocuments.push({
            url: 'group-unsupported://ignored',
            ...(filename ? { filename } : {}),
            ...(contentType ? { contentType } : {}),
          });
        }
      }
    }
    if (Array.isArray(node.msg_elements)) for (const [index,element] of node.msg_elements.entries()) {
      if (object(element)) collectAttachments(element, quoted || element.message_type === 103
        || Boolean(quote?.referenceIndex && String(element.msg_idx) === quote.referenceIndex)
        || (depth === 0 && rootQuoted && index === 0), depth + 1);
    }
  }
  collectAttachments(data, false, 0);
  const effectiveDocuments = privateMessage
    ? documentSources
    : (!text.trim() && !imageSources.length && !quote ? groupIgnoredDocuments : []);
  if (!text.trim() && !imageSources.length && !effectiveDocuments.length && !quote) return undefined;
  return {
    route: { channel: 'qq', accountId, roomId, roomType: privateMessage ? 'private' : 'group' },
    eventId: data.id,
    senderId,
    ...(typeof author.username === 'string' ? { senderName: author.username } : {}),
    text,
    sentAt,
    mentioned,
    ...(mentionedSenderIds.length ? { mentionedSenderIds } : {}),
    ...(quote ? { quote } : {}),
    ...(imageSources.length ? { imageSources } : {}),
    ...(effectiveDocuments.length ? { documentSources: effectiveDocuments } : {}),
  };
}

function apiFailure(httpStatus: number, body?: unknown): QQApiFailure {
  const error = new Error('QQ API request failed') as QQApiFailure;
  const codes = object(body) ? [body.code, body.err_code, body.retcode].filter(value => value !== undefined && value !== null) : [];
  const failedBusinessCode = codes.some(value => (typeof value === 'number' || typeof value === 'string')
    && Number.isFinite(Number(value)) && Number(value) !== 0);
  error.httpStatus = httpStatus;
  error.definitelyRejected = DEFINITE_HTTP_FAILURES.has(httpStatus) || (httpStatus === 200 && failedBusinessCode);
  return error;
}

function isFatalAuthError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as Partial<QQApiFailure>;
  return candidate.httpStatus === 401 || candidate.httpStatus === 403;
}

function validateApiBody(httpStatus: number, body: unknown): JsonObject {
  if (!object(body)) throw apiFailure(httpStatus, body);
  const codes = [body.code, body.err_code, body.retcode].filter(value => value !== undefined && value !== null);
  if (httpStatus !== 200 || codes.some(value => !Number.isFinite(Number(value)) || Number(value) !== 0)) {
    throw apiFailure(httpStatus, body);
  }
  return body;
}

function gatewayUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid QQ gateway');
  const url = new URL(value);
  if (url.protocol !== 'wss:' || !['api.bot.qq.com', 'api.sgroup.qq.com'].includes(url.hostname)
    || url.username || url.password || (url.port && url.port !== '443')) throw new Error('Invalid QQ gateway');
  return url.href;
}

function eventData(data: unknown): Promise<string> | string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  if (data && typeof (data as { text?: unknown }).text === 'function') return (data as Blob).text();
  return String(data);
}

export class QQChannel {
  private readonly fetchImpl: typeof fetch;
  private readonly socketFactory: (url: string) => QQSocket;
  private readonly now: () => number;
  private readonly scheduleTimeout: typeof setTimeout;
  private readonly cancelTimeout: typeof clearTimeout;
  private readonly scheduleInterval: typeof setInterval;
  private readonly cancelInterval: typeof clearInterval;
  private token: string | undefined;
  private tokenExpiresAt = 0;
  private tokenPromise: Promise<string> | undefined;
  private socket: QQSocket | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private lastSequence: number | null = null;
  private sessionId: string | undefined;
  private botId: string | undefined;
  private heartbeatPending = false;
  private reconnectCount = 0;
  private resumeFailures = 0;
  private pendingResume = false;
  private reconnecting = false;
  private started = false;
  private closed = false;
  private startPromise: Promise<void> | undefined;
  private resolveStart: (() => void) | undefined;
  private rejectStart: ((error: Error) => void) | undefined;

  constructor(private readonly config: QQChannelConfig, private readonly callbacks: QQChannelCallbacks, dependencies: QQChannelDependencies = {}) {
    this.fetchImpl = dependencies.fetch ?? fetch;
    this.socketFactory = dependencies.webSocketFactory ?? (url => new WebSocket(url));
    this.now = dependencies.now ?? Date.now;
    this.scheduleTimeout = dependencies.setTimeout ?? setTimeout;
    this.cancelTimeout = dependencies.clearTimeout ?? clearTimeout;
    this.scheduleInterval = dependencies.setInterval ?? setInterval;
    this.cancelInterval = dependencies.clearInterval ?? clearInterval;
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('QQ channel is closed'));
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<void>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
    this.startupTimer = this.scheduleTimeout(() => this.stopWithStatus('QQ 启动超时'), 30_000);
    void this.connect().catch(error => {
      if (isFatalAuthError(error)) this.stopWithStatus('connection_failed');
      else this.scheduleReconnect();
    });
    return this.startPromise;
  }

  async send(message: OutboundMessage, signal?: AbortSignal): Promise<DeliveryResult> {
    const deliveryMode = message.deliveryMode ?? 'passive';
    if (signal?.aborted || this.closed || !this.started || message.route.channel !== 'qq' || message.route.accountId !== this.config.appId
      || !['group', 'private'].includes(message.route.roomType)
      || !nonEmptyString(message.route.roomId) || !['passive', 'active'].includes(deliveryMode)) return { status: 'rejected' };
    if (deliveryMode === 'passive' && !referenceId(message.replyToMessageId)) return { status: 'rejected' };
    const partIndex = message.partIndex ?? 0;
    if (!Number.isSafeInteger(partIndex) || partIndex < 0 || (deliveryMode === 'passive' && partIndex >= 5)) return { status: 'rejected' };
    if(message.mentionSenderId!==undefined && (message.route.roomType!=='group'
      || !/^[a-zA-Z0-9_-]{1,128}$/.test(message.mentionSenderId)))return {status:'rejected'};
    const bodyText = message.markdown || message.plainText ? message.text : toPlainText(message.text);
    // QQ official text-chain @ tag. Keep the original group's identity domain.
    const content = message.mentionSenderId===undefined?bodyText
      : `<qqbot-at-user id="${message.mentionSenderId}" /> ${bodyText.replace(/<(?=\/?(?:qqbot-|@))/gi,'〈')}`;
    // Only the harness can supply these in-memory report exports. Do not accept
    // paths/URLs or let a filename escape into a local/remote lookup operation.
    const file = message.file;
    if (file && (typeof file.name !== 'string' || !/\.(txt|md)$/i.test(file.name)
      || file.name.startsWith('.') || /[\u0000-\u001f\u007f<>:"/\\|?*]/u.test(file.name)
      || /[.\s]$/u.test(file.name) || Buffer.byteLength(file.name, 'utf8') > 180
      || !Buffer.isBuffer(file.data) || file.data.length === 0 || file.data.length > MAX_REPORT_FILE_BYTES)) {
      return { status: 'rejected' };
    }
    if (!file && !content.trim()) return { status: 'rejected' };
    // Snapshot the bytes before token/network awaits; callers may release or
    // reuse their Buffer once send has begun.
    const fileName = file?.name;
    const fileData = file?.data.toString('base64');
    let token: string;
    try {
      token = await this.getToken();
    } catch (error) {
      return (error as Partial<QQApiFailure>).definitelyRejected ? { status: 'rejected' } : { status: 'uncertain' };
    }
    if (signal?.aborted || this.closed) return { status: 'rejected' };
    const scope = message.route.roomType === 'private' ? 'users' : 'groups';
    const endpoint = `${API}/v2/${scope}/${encodeURIComponent(message.route.roomId)}`;
    let fileInfo: string | undefined;
    if (file) {
      try {
        const uploaded = await this.request(`${endpoint}/files`, token, {
          file_type: 4, file_name: fileName, file_data: fileData, srv_send_msg: false,
        }, signal);
        if (!nonEmptyString(uploaded.file_info)) return { status: 'rejected' };
        fileInfo = uploaded.file_info;
      } catch (error) {
        // srv_send_msg=false never publishes an attachment. A failed upload
        // does not fall through to a text-only success or an implicit retry.
        return (error as Partial<QQApiFailure>).definitelyRejected ? { status: 'rejected' } : { status: 'uncertain' };
      }
    }
    if (signal?.aborted || this.closed) return { status: 'rejected' };
    let response: Response;
    try {
      const payload = {
        ...(fileInfo ? { msg_type: 7, content, media: { file_info: fileInfo } }
          : message.markdown ? { msg_type: 2, markdown: { content } } : { msg_type: 0, content }),
        ...(deliveryMode === 'passive' ? { msg_id: message.replyToMessageId, msg_seq: partIndex + 1 } : {}),
      };
      response = await this.fetchImpl(`${endpoint}/messages`, {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: `QQBot ${token}` },
        body: JSON.stringify(payload),
        signal: qqRequestSignal(signal),
      });
    } catch {
      return { status: 'uncertain' };
    }
    let body: JsonObject;
    try {
      body = validateApiBody(response.status, await response.json());
    } catch (error) {
      return (error as Partial<QQApiFailure>).definitelyRejected ? { status: 'rejected' } : { status: 'uncertain' };
    }
    const referenceIndex = object(body.ext_info) && nonEmptyString(body.ext_info.ref_idx) ? body.ext_info.ref_idx : undefined;
    return nonEmptyString(body.id) ? { status: 'sent', externalMessageId: body.id,
      ...(referenceIndex ? { referenceIndex } : {}) } : { status: 'uncertain' };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    try { socket?.close(); } catch { /* Closing is best effort. */ }
    this.rejectStart?.(new Error('QQ channel closed'));
    this.rejectStart = undefined;
    this.resolveStart = undefined;
  }

  private async connect(): Promise<void> {
    if (this.closed) return;
    const token = await this.getToken();
    if (this.closed) return;
    const gatewayResponse = await this.request(`${API}/gateway/bot`, token);
    const url = gatewayUrl(gatewayResponse.url);
    if (this.closed) return;
    const socket = this.socketFactory(url);
    this.socket = socket;
    this.handshakeTimer = this.scheduleTimeout(() => {
      if (socket === this.socket) this.scheduleReconnect();
    }, 30_000);
    socket.addEventListener('message', event => {
      void Promise.resolve(eventData(event.data)).then(raw => this.handlePayload(socket, JSON.parse(raw)))
        .catch(error => {
          if (socket !== this.socket) return;
          if (isFatalAuthError(error)) this.stopWithStatus('connection_failed');
          else this.scheduleReconnect();
        });
    });
    socket.addEventListener('error', () => { if (socket === this.socket) this.scheduleReconnect(); });
    socket.addEventListener('close', (event?: { code?: number }) => {
      if (socket !== this.socket) return;
      if (typeof event?.code === 'number' && FATAL_GATEWAY_CLOSE_CODES.has(event.code)) {
        this.stopWithStatus('connection_failed');
        return;
      }
      this.scheduleReconnect();
    });
    socket.addEventListener('open', () => { /* Gateway sends HELLO after the connection opens. */ });
  }

  private async handlePayload(socket: QQSocket, payload: unknown): Promise<void> {
    if (this.closed || socket !== this.socket || !object(payload)) return;
    if (Number.isSafeInteger(payload.s)) this.lastSequence = payload.s as number;
    switch (payload.op) {
      case 10: {
        const interval = object(payload.d) ? Number(payload.d.heartbeat_interval) : NaN;
        if (!Number.isFinite(interval) || interval < 1_000 || interval > 120_000) {
          this.scheduleReconnect();
          return;
        }
        const token = await this.getToken();
        if (this.closed || socket !== this.socket) return;
        if (this.sessionId && this.lastSequence !== null) {
          this.pendingResume = true;
          socket.send(JSON.stringify({ op: 6, d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.lastSequence } }));
        } else {
          this.pendingResume = false;
          socket.send(JSON.stringify({ op: 2, d: { token: `QQBot ${token}`, intents: INTENTS, shard: [0, 1], properties: { $os: process.platform, $browser: 'pa', $device: 'pa' } } }));
        }
        this.cancelInterval(this.heartbeatTimer);
        this.heartbeatTimer = this.scheduleInterval(() => this.sendHeartbeat(socket), interval);
        break;
      }
      case 11:
        this.heartbeatPending = false;
        break;
      case 1:
        this.sendHeartbeat(socket, true);
        break;
      case 7:
        this.scheduleReconnect();
        break;
      case 9: {
        const resumable = payload.d === true;
        if (!resumable) {
          this.sessionId = undefined;
          this.lastSequence = null;
        }
        this.scheduleReconnect(resumable);
        break;
      }
      case 0:
        await this.handleDispatch(payload);
        break;
      default:
        break;
    }
  }

  private async handleDispatch(payload: JsonObject): Promise<void> {
    if (payload.t === 'READY') {
      if (!object(payload.d) || !object(payload.d.user) || !nonEmptyString(payload.d.user.id) || !nonEmptyString(payload.d.session_id)) {
        this.scheduleReconnect();
        return;
      }
      this.botId = payload.d.user.id;
      this.sessionId = payload.d.session_id;
      this.started = true;
      this.reconnectCount = 0;
      this.resumeFailures = 0;
      this.pendingResume = false;
      this.cancelTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      this.cancelTimeout(this.startupTimer);
      this.startupTimer = undefined;
      this.resolveStart?.();
      this.resolveStart = undefined;
      this.rejectStart = undefined;
      this.reportStatus('QQ Gateway READY');
      return;
    }
    if (payload.t === 'RESUMED') {
      this.started = true;
      this.reconnectCount = 0;
      this.resumeFailures = 0;
      this.pendingResume = false;
      this.cancelTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      this.reportStatus('QQ Gateway 已恢复');
      return;
    }
    if (!this.started || !this.botId || !['GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE'].includes(String(payload.t))) return;
    const message = normalizeQQMessage(payload, this.config.appId, this.botId);
    if (!message) return;
    try { this.callbacks.onMessage(message); } catch { /* User callback errors do not expose event contents. */ }
  }

  private sendHeartbeat(socket: QQSocket, immediate = false): void {
    if (this.closed || socket !== this.socket || socket.readyState !== 1) return;
    if (this.heartbeatPending && !immediate) {
      this.scheduleReconnect();
      return;
    }
    this.heartbeatPending = true;
    socket.send(JSON.stringify({ op: 1, d: this.lastSequence }));
  }

  private scheduleReconnect(resume = Boolean(this.sessionId)): void {
    if (this.closed || this.reconnecting) return;
    this.reconnecting = true;
    this.cancelTimeout(this.handshakeTimer);
    this.handshakeTimer = undefined;
    this.cancelInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.heartbeatPending = false;
    const previousSocket = this.socket;
    this.socket = undefined;
    try { previousSocket?.close(); } catch { /* Reconnect will establish a fresh socket. */ }
    if (!resume) {
      this.sessionId = undefined;
      this.lastSequence = null;
      this.resumeFailures = 0;
      this.pendingResume = false;
    } else if (this.pendingResume) {
      this.resumeFailures += 1;
      if (this.resumeFailures >= 2) {
        this.sessionId = undefined;
        this.lastSequence = null;
        this.resumeFailures = 0;
        this.pendingResume = false;
      }
    }
    const baseDelay = RECONNECT_BACKOFF_MS[Math.min(this.reconnectCount, RECONNECT_BACKOFF_MS.length - 1)]!;
    const delay = Math.min(60_000, Math.round(baseDelay * (0.75 + Math.random() * 0.5)));
    this.reconnectCount += 1;
    this.reportStatus('QQ 正在重连');
    this.reconnectTimer = this.scheduleTimeout(() => {
      this.reconnectTimer = undefined;
      this.reconnecting = false;
      const shouldResume = Boolean(this.sessionId) && this.lastSequence !== null;
      this.pendingResume = shouldResume;
      void this.connect().catch(error => {
        if (isFatalAuthError(error)) this.stopWithStatus('connection_failed');
        else this.scheduleReconnect(shouldResume);
      });
    }, delay);
  }

  private stopWithStatus(status: string): void {
    this.reportStatus(status);
    this.close();
  }

  private reportStatus(status: string): void {
    try { this.callbacks.onStatus?.(status); } catch { /* Status observers are optional. */ }
  }

  private clearTimers(): void {
    this.cancelTimeout(this.startupTimer);
    this.cancelTimeout(this.handshakeTimer);
    this.cancelTimeout(this.reconnectTimer);
    this.cancelInterval(this.heartbeatTimer);
    this.startupTimer = undefined;
    this.handshakeTimer = undefined;
    this.reconnectTimer = undefined;
    this.heartbeatTimer = undefined;
  }

  private getToken(): Promise<string> {
    if (this.token && this.tokenExpiresAt - this.now() > 60_000) return Promise.resolve(this.token);
    if (this.tokenPromise) return this.tokenPromise;
    this.tokenPromise = (async () => {
      const result = await this.request(`${API}/app/getAppAccessToken`, undefined, {
        appId: this.config.appId,
        clientSecret: this.config.clientSecret,
      });
      if (!nonEmptyString(result.access_token)) throw new Error('Invalid QQ token');
      const expiresIn = Number(result.expires_in);
      if (!Number.isFinite(expiresIn) || expiresIn < 60) throw new Error('Invalid QQ token expiry');
      this.token = result.access_token;
      this.tokenExpiresAt = this.now() + expiresIn * 1_000;
      return this.token;
    })().finally(() => {
      this.tokenPromise = undefined;
    });
    return this.tokenPromise;
  }

  private async request(url: string, token?: string, body?: JsonObject, signal?: AbortSignal): Promise<JsonObject> {
    const response = await this.fetchImpl(url, {
      method: body ? 'POST' : 'GET', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `QQBot ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: qqRequestSignal(signal),
    });
    let parsed: unknown;
    try { parsed = await response.json(); } catch { throw apiFailure(response.status); }
    return validateApiBody(response.status, parsed);
  }
}
