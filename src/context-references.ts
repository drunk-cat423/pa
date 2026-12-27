export type ContextReferenceReason = 'unresolved' | 'ambiguous' | 'conflict' | 'undelivered' | 'not_visible';

export type ContextReference =
  | { kind: 'message'; messageId: string; referenceIndex?: string; segmentIndex?: number; pageId?: string; image?: true;
      origin?: {role:string; sentAt:string; speakerLabel:string; replyToLabel?:string} }
  | { kind: 'platform_fragment'; text: string; referenceIndex?: string; senderId?: string; senderVerified: false; truncated: boolean; image?: true }
  | { kind: 'missing'; reason: ContextReferenceReason; referenceIndex?: string };

const MAX_REFERENCES = 16;
const MAX_ID_LENGTH = 512;
const MAX_FRAGMENT_CHARACTERS = 2000;
const MAX_FRAGMENT_BYTES = 8000;

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseContextReferences(value: unknown): ContextReference[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_REFERENCES) return undefined;
  const references: ContextReference[] = [];
  let fragmentBytes = 0;
  for (const item of value) {
    if (!object(item) || (item.referenceIndex !== undefined && !validId(item.referenceIndex))) return undefined;
    const referenceIndex = item.referenceIndex === undefined ? {} : { referenceIndex: item.referenceIndex };
    switch (item.kind) {
      case 'message':
        if (!validId(item.messageId) || (item.pageId !== undefined && (!validId(item.pageId) || item.segmentIndex !== undefined)) || (item.segmentIndex !== undefined
          && (!Number.isSafeInteger(item.segmentIndex) || Number(item.segmentIndex) < 0))
          || (item.image!==undefined&&item.image!==true)) return undefined;
        references.push({ kind: 'message', messageId: item.messageId, ...referenceIndex,
          ...(item.segmentIndex === undefined ? {} : { segmentIndex: Number(item.segmentIndex) }),
          ...(item.pageId === undefined ? {} : { pageId:item.pageId }),
          ...(item.image===true?{image:true}:{}) });
        break;
      case 'platform_fragment': {
        if (typeof item.text !== 'string' || typeof item.truncated !== 'boolean'
          || (item.senderId!==undefined&&!validId(item.senderId))
          || (item.image !== undefined && item.image !== true)) return undefined;
        let text='', bytes=0, clipped=[...item.text].length>MAX_FRAGMENT_CHARACTERS;
        for(const character of [...item.text].slice(0,MAX_FRAGMENT_CHARACTERS)) {
          const size=Buffer.byteLength(character,'utf8');
          if(fragmentBytes+bytes+size>MAX_FRAGMENT_BYTES){clipped=true;break;}
          text+=character;bytes+=size;
        }
        fragmentBytes+=bytes;
        references.push({ kind: 'platform_fragment', text, ...referenceIndex,
          ...(item.senderId===undefined?{}:{senderId:item.senderId}),senderVerified:false,
          truncated: item.truncated || clipped,
          ...(item.image === true ? { image: true } : {}) });
        break;
      }
      case 'missing':
        switch (item.reason) {
          case 'unresolved': case 'ambiguous': case 'conflict': case 'undelivered': case 'not_visible':
            references.push({ kind: 'missing', reason: item.reason, ...referenceIndex });
            break;
          default: return undefined;
        }
        break;
      default:
        return undefined;
    }
  }
  return references;
}

export function referenceShortId(index: number): string {
  return `q${index}`;
}
