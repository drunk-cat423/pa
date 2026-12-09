const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

export const STOP_WORDS: ReadonlySet<string> = new Set([
  '的', '了', '是', '我', '你', '他', '她', '它', '们', '在', '有', '和', '就', '不', '都',
  '一', '一个', '上', '也', '很', '到', '说', '要', '去', '会', '着', '没有', '看', '好',
  '自己', '这', '那', '啊', '呢', '吗', '吧', '呀', '哦', '嗯', '把', '被', '给', '从',
  '对', '为', '与', '或', '但', '而', '如果', '因为', '所以', '什么', '怎么', '可以', '一下',
  '这个', '那个',
  'the', 'is', 'are', 'was', 'were', 'a', 'an', 'to', 'of', 'in', 'and', 'or', 'for', 'on', 'at', 'it', 'this', 'that',
]);

/** Raw word segmentation before stop-word filtering. */
export function rawMemoryWords(text: string): string[] {
  return [...segmenter.segment(text.normalize('NFKC').toLocaleLowerCase('zh'))]
    .filter(segment => segment.isWordLike).map(segment => segment.segment);
}

/** Shared by raw-history, Topic, and Document FTS indexes. */
export function memoryWords(text: string): string[] {
  const raw = rawMemoryWords(text);
  const filtered = raw.filter(w => !STOP_WORDS.has(w));
  return filtered.length ? filtered : raw;
}
