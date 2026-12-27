import type { AutoMemoryTaskInput, AutoMemoryMessage, ProfileObservation, ProfileObservationOperation } from './auto-memory-types.js';
import { PERSON_PROFILE_OBSERVATION_LIMITS, PROFILE_OBSERVATION_SCENE_GAP_MS } from './profile-limits.js';
import { isVerifiedOwnProfileSource } from './profile-attribution.js';

const ownSources = (input: AutoMemoryTaskInput): Map<string, AutoMemoryMessage> => new Map(input.messages
  .filter(message => input.profiles[0] && isVerifiedOwnProfileSource(message,input.profiles[0].personId,input.job.conversationId)
    && !input.excludedProfileSourceIds?.includes(message.id))
  .map(message => [message.id, message]));

export function validateProfileObservationOperations(operations: ProfileObservationOperation[], input: AutoMemoryTaskInput): void {
  const baseline = input.profiles[0];
  if (input.memoryVersion !== 2 || input.mode !== 'profiles' || input.profiles.length !== 1 || !baseline
    || !Array.isArray(operations) || !Array.isArray(input.profileObservations)) throw new Error('待观察协议输入无效。');
  const sources = ownSources(input);
  const observations = new Map(input.profileObservations.map(item => [item.id, item]));
  const touched = new Set<string>();
  const newContents = new Set<string>();
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object' || !Array.isArray(operation.sourceIds) || !operation.sourceIds.length
      || new Set(operation.sourceIds).size !== operation.sourceIds.length
      || operation.sourceIds.some(id => !sources.has(id))) throw new Error('待观察来源必须是当前批次已核验的本人原文。');
    if (operation.kind === 'denyInference') {
      const target = 'fact:' + operation.factIndex;
      if (!Number.isSafeInteger(operation.factIndex) || baseline.facts[operation.factIndex]?.sourceType !== 'inference'
        || touched.has(target)) throw new Error('否认推断必须指向已归档的推断。');
      touched.add(target);
      continue;
    }
    if (operation.kind === 'observe') {
      if (Object.keys(operation).some(key => !['kind', 'content', 'sourceIds'].includes(key))
        || typeof operation.content !== 'string' || !operation.content.trim()
        || [...operation.content].length > PERSON_PROFILE_OBSERVATION_LIMITS.maxContentChars
        || newContents.has(operation.content.normalize('NFKC').trim())) {
        throw new Error('待观察内容无效。');
      }
      newContents.add(operation.content.normalize('NFKC').trim());
      continue;
    }
    if (!['support', 'confirm', 'correct', 'deny'].includes(operation.kind)
      || Object.keys(operation).some(key => !['kind', 'observationId', 'content', 'sourceIds'].includes(key))
      || typeof operation.observationId !== 'string' || touched.has(operation.observationId)) throw new Error('待观察操作无效。');
    touched.add(operation.observationId);
    const observation = observations.get(operation.observationId);
    if (!observation || observation.status !== 'open' || observation.personId !== baseline.personId
      || operation.sourceIds.some(id => observation.sourceIds.includes(id))) throw new Error('待观察版本或来源已变化。');
    if (operation.kind === 'correct') {
      if (typeof operation.content !== 'string' || !operation.content.trim()
        || [...operation.content].length > PERSON_PROFILE_OBSERVATION_LIMITS.maxContentChars) {
        throw new Error('画像纠正内容无效。');
      }
    } else if ('content' in operation) throw new Error('待观察操作包含无关内容。');
  }
}

export function observationSceneCount(observation: ProfileObservation, incoming: readonly string[], messages: readonly AutoMemoryMessage[]): number {
  const conversations = new Set(observation.sceneIds ?? []);
  const ordered = incoming.map(id => messages.find(item => item.id === id)).filter((message): message is AutoMemoryMessage => message !== undefined)
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.ingestSeq - right.ingestSeq);
  let lastAt = observation.lastEvidenceAt ? Date.parse(observation.lastEvidenceAt) : Number.NaN;
  let lastConversation = observation.lastSceneConversationId;
  for (const message of ordered) {
    const at = Date.parse(message.createdAt);
    if (!Number.isFinite(lastAt) || message.conversationId !== lastConversation || at - lastAt >= PROFILE_OBSERVATION_SCENE_GAP_MS) {
      conversations.add(`${message.conversationId}:${message.id}`);
    }
    if (!Number.isFinite(lastAt) || at > lastAt) {
      lastAt = at;
      lastConversation = message.conversationId;
    }
  }
  return conversations.size;
}

export function sameObservationContent(left: string, right: string): boolean {
  return normalizeProfileObservationContent(left) === normalizeProfileObservationContent(right);
}

export function normalizeProfileObservationContent(content: string): string {
  return content.normalize('NFKC').trim().replace(/\s+/gu, ' ');
}
