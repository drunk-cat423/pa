export const MARKDOWN_CHUNK_BYTES = 1500;
const FENCE_RESERVE_BYTES = 220;
const URL_PATTERN = /https?:\/\/[^\s<>\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/g;
const SENTENCE_END_PATTERN = /[。\n！？.!?;；]/u;
const WHITESPACE_PATTERN = /\s/u;

function utf8CodePointBytes(code: number): number {
  if (code <= 0x7f) return 1;
  if (code <= 0x7ff) return 2;
  if (code <= 0xffff) return 3;
  return 4;
}

function findLineSplit(
  line: string,
  offset: number,
  room: number,
  urls: readonly { start: number; end: number }[],
): { end: number; bytes: number } {
  let bytes = 0;
  let maxEnd = offset;
  while (maxEnd < line.length) {
    const code = line.codePointAt(maxEnd)!;
    const width = code > 0xffff ? 2 : 1;
    const nextBytes = utf8CodePointBytes(code);
    if (bytes + nextBytes > room) break;
    bytes += nextBytes;
    maxEnd += width;
  }
  if (maxEnd === offset && offset < line.length) {
    const code = line.codePointAt(offset)!;
    maxEnd += code > 0xffff ? 2 : 1;
    bytes = utf8CodePointBytes(code);
  }
  if (maxEnd >= line.length) return { end: line.length, bytes };

  const safe = (pos: number) => !urls.some(url => pos > url.start && pos < url.end);
  for (const predicate of [
    (ch: string) => SENTENCE_END_PATTERN.test(ch),
    (ch: string) => WHITESPACE_PATTERN.test(ch),
  ]) {
    for (let pos = maxEnd; pos > offset; pos--) {
      if (predicate(line[pos - 1]!) && safe(pos)) {
        return { end: pos, bytes: Buffer.byteLength(line.slice(offset, pos)) };
      }
    }
  }
  const crossing = urls.find(url => maxEnd > url.start && maxEnd < url.end);
  if (crossing && crossing.start > offset) {
    return { end: crossing.start, bytes: Buffer.byteLength(line.slice(offset, crossing.start)) };
  }
  return { end: maxEnd, bytes };
}

/** Split Markdown without dropping source text, balancing fenced code blocks at chunk boundaries. */
export function splitMarkdown(text: string): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  let fence: { marker: string; markerBytes: number; opening: string; openingBytes: number } | undefined;
  const finish = () => {
    if (current) chunks.push(current + (fence ? `\n${fence.marker}` : ''));
    current = fence ? `${fence.opening}\n` : '';
    currentBytes = fence ? fence.openingBytes + 1 : 0;
  };
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const lineBytes = Buffer.byteLength(line);
    const match = /^( {0,3})(`{3,}|~{3,})([^\n]*)\n?$/.exec(line);
    const closes = fence && match && match[2]![0] === fence.marker[0]
      && match[2]!.length >= fence.marker.length && !match[3]!.trim();
    const opens = !fence && match && lineBytes < 200;
    if (match && (closes || opens)) {
      if (closes) {
        current += `${fence!.marker}\n`;
        currentBytes += fence!.markerBytes + 1;
        fence = undefined;
        continue;
      }
      if (currentBytes + lineBytes + FENCE_RESERVE_BYTES > MARKDOWN_CHUNK_BYTES && current) finish();
      current += line;
      currentBytes += lineBytes;
      const opening = line.trimEnd();
      fence = { marker: match[2]!, markerBytes: Buffer.byteLength(match[2]!), opening, openingBytes: Buffer.byteLength(opening) };
      continue;
    }
    let offset = 0;
    let remainingBytes = lineBytes;
    let urls: { start: number; end: number }[] | undefined;
    while (offset < line.length) {
      const room = MARKDOWN_CHUNK_BYTES - currentBytes - (fence ? fence.markerBytes + 1 : 0);
      if (remainingBytes <= room) {
        current += offset === 0 ? line : line.slice(offset);
        currentBytes += remainingBytes;
        break;
      }
      if (current && current !== (fence ? `${fence.opening}\n` : '')) { finish(); continue; }
      urls ??= [...line.matchAll(URL_PATTERN)].map(m => ({ start: m.index!, end: m.index! + m[0].length }));
      const split = findLineSplit(line, offset, room, urls);
      current += line.slice(offset, split.end);
      currentBytes += split.bytes;
      offset = split.end;
      remainingBytes -= split.bytes;
      finish();
    }
  }
  if (current && current !== (fence ? `${fence.opening}\n` : '')) finish();
  return chunks;
}
