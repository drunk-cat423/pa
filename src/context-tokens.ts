import { createHash } from 'node:crypto';
import { imageTokenPayload, IMAGE_TOKENS, MAX_REQUEST_IMAGES } from './image-context.js';

// Keep the scope key stable so existing successful measurements remain discoverable.
const KEY_VERSION = 1;
const VERSION = 2;
const CHUNK_BYTES = 8192;
const LEGACY_MAX_BLOCKS = 2048;
const MAX_BLOCKS = 32768;
const MAX_PARTS = 131072;
const LINE_PER_CHUNK_THRESHOLD = 4096;
const MIN_LINE_CHUNK_CHARS = 512;
const MAX_LINE_CHUNK_CHARS = 2048;
const SPLIT_STRING_MIN_CHARS = 256;
const MAX_SPLIT_DEPTH = 4;
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_BYTES = 16 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const LARGE_STRING_MIN_CHARS = 4096;
const LARGE_STRING_CACHE_MAX = 8;
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export interface ContextFootprint {
  bytes: number;
  blocks: { hash: string; bytes: number; count: number }[];
  imageIds?: string[];
}
type ChunkEntry = { hash: string; bytes: number };
/** Owned by one admission estimate, never retained across prompts or sample updates. */
export type ContextFootprintCache = Map<string, ChunkEntry[]>;

const STATIC_CHUNKS = new Map<string, ChunkEntry[]>(
  ['{', '}', '[', ']', ',', '"', 'null', ':'].map(token => {
    const data = Buffer.from(token, 'utf8');
    return [token, [{ hash: hash(data), bytes: data.length }]];
  }),
);
// Keyed only by length + SHA-256 digest so no raw prompt text is retained across calls.
const largeLineChunks = new Map<string, ChunkEntry[]>();
const footprintByCache = new WeakMap<ContextFootprintCache, WeakMap<object, Map<1 | 2, ContextFootprint | undefined>>>();

function cloneFootprint(footprint: ContextFootprint): ContextFootprint {
  return {
    bytes: footprint.bytes,
    blocks: footprint.blocks.map(block => ({ ...block })),
    ...(footprint.imageIds ? { imageIds: [...footprint.imageIds] } : {}),
  };
}
export interface ContextCalibration {
  version: 1 | 2;
  key: string;
  footprint: ContextFootprint;
}
export interface CalibratedInput {
  inputTokens: number;
  calibration: { sampleInputTokens: number; retainedBytes: number; newBytes: number };
}

/** No endpoint, credentials, scope identifiers or message text are persisted. */
export function contextCalibrationKey(provider: string, model: string, api: string, baseUrl: string, scope: string): string {
  return hash(JSON.stringify([KEY_VERSION, provider, model, api, baseUrl, scope]));
}

/** Fingerprint an exact partition of the serialized wire bytes, never normalized text. */
export function contextFootprint(payload: unknown, version: 1 | 2 = VERSION,
  cache?: ContextFootprintCache): ContextFootprint | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  let versionCache: Map<1 | 2, ContextFootprint | undefined> | undefined;
  if (cache) {
    let byPayload = footprintByCache.get(cache);
    if (!byPayload) { byPayload = new WeakMap(); footprintByCache.set(cache, byPayload); }
    versionCache = byPayload.get(payload);
    if (!versionCache) { versionCache = new Map(); byPayload.set(payload, versionCache); }
    if (versionCache.has(version)) {
      const cached = versionCache.get(version);
      return cached ? cloneFootprint(cached) : undefined;
    }
  }
  const visual = imageTokenPayload(payload);
  if (visual.imageIds.length > MAX_REQUEST_IMAGES) {
    versionCache?.set(version, undefined);
    return undefined;
  }
  const textObj = visual.text as Record<string, unknown>;
  const { messages, ...envelope } = textObj;
  if (!Array.isArray(messages)) {
    versionCache?.set(version, undefined);
    return undefined;
  }
  const blocks = new Map<string, { hash: string; bytes: number; count: number }>();
  const activeCache: ContextFootprintCache = cache ?? new Map();
  let bytes = 0, count = 0, invalid = false;
  const addBlock = (digest: string, size: number) => {
    bytes += size;
    if (bytes > MAX_BYTES) { invalid = true; return; }
    if (++count > (version === 1 ? LEGACY_MAX_BLOCKS : MAX_PARTS)) { invalid = true; return; }
    const key = `${digest}:${size}`;
    const previous = blocks.get(key);
    if (previous) previous.count++;
    else blocks.set(key, { hash: digest, bytes: size, count: 1 });
    if (blocks.size > (version === 1 ? LEGACY_MAX_BLOCKS : MAX_BLOCKS)) invalid = true;
  };
  const chunkString = (value: string): ChunkEntry[] => {
    const staticHit = STATIC_CHUNKS.get(value);
    if (staticHit) return staticHit;
    const cached = activeCache.get(value);
    if (cached) return cached;
    const data = Buffer.from(value, 'utf8');
    const chunks: ChunkEntry[] = [];
    for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
      const chunk = data.subarray(offset, offset + CHUNK_BYTES);
      chunks.push({ hash: hash(chunk), bytes: chunk.length });
    }
    activeCache.set(value, chunks);
    return chunks;
  };
  const add = (value: string) => {
    if (!value || invalid) return;
    const chunks = chunkString(value);
    for (const chunk of chunks) {
      if (invalid) break;
      addBlock(chunk.hash, chunk.bytes);
    }
  };
  const splitCache = new WeakMap<object, boolean>();
  const hasSplitString = (value: unknown, depth: number): boolean => {
    if (typeof value === 'string') return value.length > SPLIT_STRING_MIN_CHARS && value.includes('\n');
    if (depth >= MAX_SPLIT_DEPTH || value === null || typeof value !== 'object') return false;
    const cached = splitCache.get(value);
    if (cached !== undefined) return cached;
    let found = false;
    if (Array.isArray(value)) found = value.some(item => hasSplitString(item, depth + 1));
    else if (typeof (value as { toJSON?: unknown }).toJSON !== 'function') {
      for (const child of Object.values(value as Record<string, unknown>)) {
        if (hasSplitString(child, depth + 1)) { found = true; break; }
      }
    }
    splitCache.set(value, found);
    return found;
  };
  const lineBoundaryHash = (text: string, start: number, end: number): number => {
    let h = 2166136261;
    const step = Math.max(1, (end - start) >> 4);
    for (let i = start; i < end; i += step) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  };
  const emitStringLines = (value: string) => {
    const cacheKey = value.length >= LARGE_STRING_MIN_CHARS ? `${value.length}:${hash(value)}` : undefined;
    if (cacheKey) {
      const cached = largeLineChunks.get(cacheKey);
      if (cached) {
        largeLineChunks.delete(cacheKey);
        largeLineChunks.set(cacheKey, cached);
        add('"');
        for (const chunk of cached) {
          if (invalid) break;
          addBlock(chunk.hash, chunk.bytes);
        }
        add('"');
        return;
      }
    }
    add('"');
    const lineByLine = value.length <= LINE_PER_CHUNK_THRESHOLD;
    const recorded: ChunkEntry[] | undefined = cacheKey ? [] : undefined;
    let chunkStart = 0;
    let start = 0;
    while (start < value.length && !invalid) {
      const newline = value.indexOf('\n', start);
      const end = newline < 0 ? value.length : newline + 1;
      const chunkLen = end - chunkStart;
      if (lineByLine || end === value.length || chunkLen >= MAX_LINE_CHUNK_CHARS
        || (chunkLen >= MIN_LINE_CHUNK_CHARS && (lineBoundaryHash(value, start, end) & 3) === 0)) {
        // Splitting on '\n' (U+000A) never splits a UTF-16 surrogate pair, so escaping per
        // line-aligned chunk yields the exact same wire bytes as JSON.stringify(value).
        const escaped = JSON.stringify(value.slice(chunkStart, end)).slice(1, -1);
        if (escaped) {
          const chunks = chunkString(escaped);
          for (const chunk of chunks) {
            if (invalid) break;
            addBlock(chunk.hash, chunk.bytes);
            recorded?.push(chunk);
          }
        }
        chunkStart = end;
      }
      start = end;
    }
    add('"');
    if (cacheKey && recorded && !invalid) {
      if (largeLineChunks.size >= LARGE_STRING_CACHE_MAX) {
        const oldest = largeLineChunks.keys().next().value;
        if (oldest !== undefined) largeLineChunks.delete(oldest);
      }
      largeLineChunks.set(cacheKey, recorded);
    }
  };
  const resolveJson = (value: unknown): unknown =>
    value && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function'
      ? (value as { toJSON: () => unknown }).toJSON()
      : value;
  const emitValue = (value: unknown, depth: number) => {
    if (invalid) return;
    const resolved = resolveJson(value);
    if (resolved === undefined || typeof resolved === 'function' || typeof resolved === 'symbol') {
      add('null');
      return;
    }
    if (typeof resolved === 'string') {
      if (resolved.length > SPLIT_STRING_MIN_CHARS && resolved.includes('\n')) emitStringLines(resolved);
      else add(JSON.stringify(resolved));
      return;
    }
    if (!hasSplitString(resolved, depth)) {
      const serialized = JSON.stringify(resolved);
      add(serialized === undefined ? 'null' : serialized);
      return;
    }
    if (Array.isArray(resolved)) {
      add('[');
      for (let i = 0; i < resolved.length && !invalid; i++) {
        if (i > 0) add(',');
        emitValue(resolved[i], depth + 1);
      }
      add(']');
      return;
    }
    add('{');
    let first = true;
    for (const [key, rawChild] of Object.entries(resolved as Record<string, unknown>)) {
      if (invalid) break;
      if (rawChild === undefined || typeof rawChild === 'function' || typeof rawChild === 'symbol') continue;
      const child = resolveJson(rawChild);
      if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
      add((first ? '' : ',') + JSON.stringify(key) + ':');
      first = false;
      emitValue(child, depth + 1);
    }
    add('}');
  };
  if (version === 1) {
    for (const part of [envelope, ...messages]) {
      const serialized = JSON.stringify(part);
      if (bytes + Buffer.byteLength(serialized, 'utf8') > MAX_BYTES) return undefined;
      add(serialized);
      if (invalid) return undefined;
    }
  } else {
    let first = true;
    for (const key of Object.keys(textObj)) {
      if (invalid) return undefined;
      if (key === 'messages') {
        add((first ? '{' : ',') + '"messages":[');
        first = false;
        for (let i = 0; i < messages.length && !invalid; i++) {
          if (i > 0) add(',');
          emitValue(messages[i], 0);
        }
        add(']');
      } else {
        const rawVal = textObj[key];
        if (rawVal === undefined || typeof rawVal === 'function' || typeof rawVal === 'symbol') continue;
        const serialized = JSON.stringify(rawVal);
        if (serialized === undefined) continue;
        add((first ? '{' : ',') + JSON.stringify(key) + ':' + serialized);
        first = false;
      }
    }
    add('}');
    if (invalid) return undefined;
  }
  const footprint = { bytes, blocks: [...blocks.values()], ...(visual.imageIds.length ? { imageIds: visual.imageIds.map(hash) } : {}) };
  const result = JSON.stringify(footprint).length <= MAX_METADATA_BYTES - 256 ? footprint : undefined;
  versionCache?.set(version, result ? cloneFootprint(result) : undefined);
  return result;
}

export function validContextCalibration(value: unknown): value is ContextCalibration {
  if (!value || typeof value !== 'object') return false;
  const metadata = value as ContextCalibration;
  if (Object.keys(metadata).some(key => !['version', 'key', 'footprint'].includes(key))) return false;
  if (![1, VERSION].includes(metadata.version) || typeof metadata.key !== 'string' || !HASH.test(metadata.key)) return false;
  const maxBlocks = metadata.version === 1 ? LEGACY_MAX_BLOCKS : MAX_BLOCKS;
  const maxParts = metadata.version === 1 ? LEGACY_MAX_BLOCKS : MAX_PARTS;
  const fp = metadata.footprint;
  if (!fp || !Number.isSafeInteger(fp.bytes) || fp.bytes <= 0 || fp.bytes > MAX_BYTES
    || !Array.isArray(fp.blocks) || !fp.blocks.length || fp.blocks.length > maxBlocks) return false;
  if (Object.keys(fp).some(key => !['bytes', 'blocks', 'imageIds'].includes(key))) return false;
  if (fp.imageIds !== undefined && (!Array.isArray(fp.imageIds) || fp.imageIds.length > MAX_REQUEST_IMAGES
    || fp.imageIds.some(id => typeof id !== 'string' || !HASH.test(id)))) return false;
  let bytes = 0, count = 0;
  const seen = new Set<string>();
  for (const block of fp.blocks) {
    if (!block || typeof block.hash !== 'string' || !HASH.test(block.hash)
      || !Number.isSafeInteger(block.bytes) || block.bytes <= 0 || block.bytes > CHUNK_BYTES
      || !Number.isSafeInteger(block.count) || block.count <= 0 || block.count > maxParts) return false;
    if (Object.keys(block).some(key => !['hash', 'bytes', 'count'].includes(key))) return false;
    const key = `${block.hash}:${block.bytes}`;
    if (seen.has(key)) return false;
    seen.add(key);
    bytes += block.bytes * block.count;
    count += block.count;
  }
  return bytes === fp.bytes && count <= maxParts && JSON.stringify(metadata).length <= MAX_METADATA_BYTES;
}

/** Upgrade only when the complete saved request reproduces its original hashes. */
export function upgradeContextCalibration(metadata: unknown, payload: unknown): ContextCalibration | undefined {
  if (!validContextCalibration(metadata)) return undefined;
  const actual = contextFootprint(payload, metadata.version);
  const expected = metadata.footprint;
  if (!actual || actual.bytes !== expected.bytes || actual.blocks.length !== expected.blocks.length) return undefined;
  const blocks = new Map(actual.blocks.map(block => [`${block.hash}:${block.bytes}`, block.count]));
  if (expected.blocks.some(block => blocks.get(`${block.hash}:${block.bytes}`) !== block.count)) return undefined;
  const images = [...(actual.imageIds ?? [])].sort();
  if (JSON.stringify(images) !== JSON.stringify([...(expected.imageIds ?? [])].sort())) return undefined;
  const footprint = metadata.version === VERSION ? actual : contextFootprint(payload);
  return footprint ? { version: VERSION, key: metadata.key, footprint } : undefined;
}

/** Pi's input excludes cache reads/writes; output (including reasoning) is separate. */
export function normalizedInputTokens(usage: unknown): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const counters = usage as Record<string, unknown>;
  const keys = ['input', 'cacheRead', 'cacheWrite', 'output', 'totalTokens'] as const;
  if (!keys.every(key => Number.isSafeInteger(counters[key]) && (counters[key] as number) >= 0)) return undefined;
  const input = (counters.input as number) + (counters.cacheRead as number) + (counters.cacheWrite as number);
  if (!Number.isSafeInteger(input) || input <= 0 || input + (counters.output as number) !== counters.totalTokens) return undefined;
  return input;
}

export class ContextTokenEstimator {
  private samples: { version: 1 | 2; footprint: ContextFootprint; inputTokens: number }[] = [];
  constructor(readonly key: string) {}

  learn(metadata: unknown, usage: unknown): boolean {
    const inputTokens = normalizedInputTokens(usage);
    if (!validContextCalibration(metadata) || metadata.key !== this.key || inputTokens === undefined) return false;
    this.samples.push({ version: metadata.version, footprint: structuredClone(metadata.footprint), inputTokens });
    this.samples = this.samples.slice(-8);
    return true;
  }

  metadata(payload: unknown): ContextCalibration | undefined {
    const footprint = contextFootprint(payload);
    return footprint ? { version: VERSION, key: this.key, footprint } : undefined;
  }

  estimate(payload: unknown, cache?: ContextFootprintCache): CalibratedInput | undefined {
    if (!this.samples.length) return undefined;
    const footprints = new Map<1 | 2, {
      current: ContextFootprint;
      blocks: Map<string, { hash: string; bytes: number; count: number }>;
      totalParts: number;
    } | undefined>();
    for (let index = this.samples.length - 1; index >= 0; index--) {
      const sample = this.samples[index]!;
      if (!footprints.has(sample.version)) {
        const current = contextFootprint(payload, sample.version, cache);
        footprints.set(sample.version, current ? {
          current,
          blocks: new Map(current.blocks.map(block => [`${block.hash}:${block.bytes}`, block])),
          totalParts: current.blocks.reduce((sum, block) => sum + block.count, 0),
        } : undefined);
      }
      const entry = footprints.get(sample.version);
      if (!entry) continue;
      const { current, blocks, totalParts } = entry;
      const remaining = [...(current.imageIds ?? [])];
      let missingImage = false;
      for (const id of sample.footprint.imageIds ?? []) {
        const found = remaining.indexOf(id);
        if (found < 0) { missingImage = true; break; }
        remaining.splice(found, 1);
      }
      if (missingImage) continue;
      let retainedBytes = 0, retainedParts = 0;
      for (const block of sample.footprint.blocks) {
        const count = Math.min(block.count, blocks.get(`${block.hash}:${block.bytes}`)?.count ?? 0);
        retainedBytes += block.bytes * count;
        retainedParts += count;
      }
      // Shrinking/summary replacement does not justify proportional token discounts.
      if (retainedBytes < sample.footprint.bytes * 0.9) continue;
      const newBytes = current.bytes - retainedBytes;
      // Keep the full observed input even when some old blocks were removed.
      // New bytes receive no learned density discount. Reserve separators and token
      // boundaries even when a large number of tiny messages is appended/reordered.
      const newParts = totalParts - retainedParts;
      const inputTokens = sample.inputTokens + newBytes + remaining.length * IMAGE_TOKENS + 64 + newParts * 2;
      return {
        inputTokens, calibration: { sampleInputTokens: sample.inputTokens, retainedBytes, newBytes },
      };
    }
    return undefined;
  }
}
