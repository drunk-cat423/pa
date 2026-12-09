import type { ChannelRoute } from './channel-types.js';

const BEIJING_OFFSET_MS = 8 * 60 * 60_000;

/** Canonical serialization key for a channel route. */
export function routeKey(route: ChannelRoute): string {
  return JSON.stringify([route.channel, route.accountId, route.roomType, route.roomId]);
}

/** Neutralize embedded QQBot / @ mention tags in untrusted text. */
export function safeMentionText(text: string): string {
  return text.replace(/<(?=\/?(?:qqbot-|@))/gi, '〈');
}

/** Truncate UTF-8 text to at most `maxBytes` (plus optional `suffix` when truncated). */
export function truncateUtf8(text: string, maxBytes: number, suffix = ''): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  if (maxBytes <= 0) return suffix;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\ufffd+$/u, '') + suffix;
}

/** Format a UTC epoch millisecond timestamp as a Beijing (Asia/Shanghai) `YYYY-MM-DD` date string. */
export function beijingDate(atMs = Date.now()): string {
  return new Date(atMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}
