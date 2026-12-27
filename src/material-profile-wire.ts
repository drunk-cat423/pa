import type { AutoMemoryTaskInput, PersonProfile, ProfileFact, ProfileObservation, ProfileObservationOperation } from './auto-memory-types.js';
import { MemoryProviderError } from './memory-diagnostics.js';
import { accumulateProfileUpdates } from './profile-updates.js';
import { observationSceneCount, sameObservationContent } from './profile-observations.js';
import { PERSON_PROFILE_OBSERVATION_LIMITS } from './profile-limits.js';
import { messagePeople, personLabel, PERSON_LABEL_GUIDANCE } from './context-people.js';
import { PERSON_PROFILE_OBSERVATION_POLICY, PERSON_PROFILE_POLICY } from './profile-policy.js';

const invalid = (): never => { throw new MemoryProviderError('model_contract', '单人物画像提案或来源引用无效。'); };
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : invalid();
const strings = (value: unknown): string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
  && new Set(value).size === value.length ? value : invalid();

/** Only same-room self statements and captured, explicitly authorized third-party pending grant new evidence. */
export function materialProfileSources(input: AutoMemoryTaskInput, baseline: PersonProfile) {
  const pending = baseline.pending ?? [];
  return new Map([...input.messages, ...(input.profileSources ?? []).filter(message => pending.some(item => item.sourceMessageId === message.id)),
    ...(input.recoveryReviewMessages ?? [])]
    .filter(message => message.role === 'user' && !input.excludedProfileSourceIds?.includes(message.id)
      && ((message.personId === baseline.personId && message.conversationId === input.job.conversationId)
        || pending.some(item => item.sourceMessageId === message.id && item.subject)))
    .map(message => [message.id, message]));
}

export function prepareMaterialProfile(input: AutoMemoryTaskInput, refs: Map<string, string>) {
  const baseline = input.profiles[0];
  if (input.mode !== 'profiles' || input.profiles.length !== 1 || !baseline) return invalid();
  const delta = deltaProtocol(input);
  const sources = materialProfileSources(input, baseline);
  const chronology = new Map([...(input.profileSources ?? []), ...(input.recoveryReviewMessages ?? []), ...input.messages].map(message => [message.id, message]));
  return {
    systemPrompt: `整理唯一目标人物的稳定画像。${PERSON_LABEL_GUIDANCE} 目标标签为稳定人物身份；来源的speakerLabel只标记实际发言者，不能据此推断被描述者。只输出JSON ${delta
      ? input.memoryVersion === 2
        ? '{"changes":[{"content":"偏好先给结论","evidenceType":"self","sources":["m0"]}],"observationOps":[],"discardPending":[]}。每个新增或修正都标明 evidenceType（self 本人明示、third_party 授权转述、inference 推断）。'
        : '{"changes":[{"content":"事实正文","sources":["m0"],"replaces":["f0"]}],"discardPending":["q0"]}。只提交新增、纠正或合并。'
      : '{"facts":[{"keep":"f0"} 或 {"content":"事实正文","sources":["m0"],"replaces":["f0"]}],"discardPending":["q0"]}。旧事实用keep原样继承；不得遗漏仍有效旧事实。'}
合并旧事实用content和replaces，sources可为空。新事实/纠正必须引用可用真人来源sources，replaces只列被明确替代或合并的事实，同一事实不能被重复替换。恢复时较早依据不能改写较新的当前事实。
程序绑定目标身份、版本、来源类型和待办，不输出personId、baseVersion、sourceType、updates、evidence或数组下标。sources只引用输入sources的id：mN代表原消息，qN代表一条明确待办。合并待办时必须在该事实sources中引用对应qN；只引用mN不会归档同来源的任何待办。self来源中模型须区分本人、他人、引语、假设及评价；不能把“我女朋友”描述当本人，不能从问句推断偏好。third_party来源只允许该人物已授权pending中明确描述的内容，不能借它扩展其他事实。${PERSON_PROFILE_POLICY}
例如“把何为生命第一因作为你的长期课题”描述AI的关注方向，不是发言者的个人目标；“帮我调研这个链接”是任务；“正在修bot所以错过前瞻”是临时事件；“之前不用某物现在用了”缺少明确含义。以上均不新建个人画像。明确长期要求“技术方案不可行时直接指出，不要迎合我”才是有用的互动偏好。没有合格新事实时changes=[]；不要为每次整理强行补一条。
${input.memoryVersion === 2 ? `候选只在后台使用。observationOps 每项仅引用当前批次本人原话 mN。观察新线索用 {"kind":"observe","content":"线索","sources":["m0"]}。继续观察已有候选用 {"kind":"support","observation":"o0","sources":["m0"]}。本人确认、纠正或否认用 confirm、correct、deny 代替 support。correct 另填 content。确认与纠正同时在 changes 记录本人陈述。否认已经生效的推断用 {"kind":"deny","fact":"f0","sources":["m0"]}。形成推断时 changes 中加 "observations":["o0"] 和本批新依据，标记 inference。不同房间或相隔四小时才可能是独立场景。一个玩笑可提供线索，不能把自嘲当成授权。最多 ${PERSON_PROFILE_OBSERVATION_LIMITS.maxActive} 条活跃候选，满时不新增，照常处理其他更新。${PERSON_PROFILE_OBSERVATION_POLICY}` : ''}
discardPending仅列已确认属于临时或非画像内容的pending；未使用也未丢弃的pending由程序保留。单条正文最多120个Unicode字符，完整画像最多80条和8000 UTF-8字节；合并冗余并保留仍有效旧事实。额外无关字段不参与处理。${delta && input.profileRefinement
      ? '\n本次容量提炼只有一次机会。candidate是已验证归属、尚未保存的候选：其全部事实和待办结果默认继承，未修改的新增事实不能丢失。changes.replaces只能引用candidate的cN，不能混用原始基线facts的fN；fN仅供原基线审计。合并候选用cN，不能把候选当作新增权限或新来源。'
      : ''}`,
  userContent: JSON.stringify({ target: input.memoryVersion === 2 ? personLabel(baseline.personId) : baseline.personId, personLabel: personLabel(baseline.personId),
      ...(delta ? { profileProposalProtocol: 'delta-v1' } : {}),
      facts: baseline.facts.map((fact, index) => {
        const ids = [...fact.messageIds, ...(input.recoveryProfileFactSources ?? []).filter(item => item.personId === baseline.personId
          && JSON.stringify(item.fact) === JSON.stringify(fact)).flatMap(item => item.messageIds)];
        const last = ids.flatMap(id => chronology.has(id) ? [chronology.get(id)!] : [])
          .sort((a,b) => Date.parse(b.createdAt)-Date.parse(a.createdAt)||b.ingestSeq-a.ingestSeq)[0];
        return { id: `f${index}`, content: fact.content, sourceType: fact.sourceType,
          lastConfirmed: last ? { createdAt: last.createdAt, ingestSeq: last.ingestSeq } : null };
      }),
      sources: [...[...sources.values()].map(message => ({ ...messagePeople(message), id: refs.get(message.id), text: message.text,
        kind: message.personId === baseline.personId ? 'self' : 'third_party', createdAt: message.createdAt, ingestSeq: message.ingestSeq,
        ...(message.personId === baseline.personId ? {} : { authorizedStatements: (baseline.pending ?? [])
          .filter(item => item.sourceMessageId === message.id).map(item => item.content) }) })),
        ...(baseline.pending ?? []).flatMap((item, index) => {
          const message=sources.get(item.sourceMessageId);
          return message ? [{ ...messagePeople(message), id: `q${index}`, text: item.content, source: refs.get(message.id),
            kind: message.personId===baseline.personId?'self':'third_party', createdAt: message.createdAt, ingestSeq: message.ingestSeq }] : [];
        })],
      pending: (baseline.pending ?? []).map((item, index) => ({ id: `q${index}`, content: item.content, source: refs.get(item.sourceMessageId) })),
      ...(input.memoryVersion === 2 ? { observations: (input.profileObservations ?? []).filter(item => item.status === 'open').map((item, index) =>
        ({ id: `o${index}`, content: item.content, independentScenes: new Set(item.sceneIds ?? []).size })) } : {}),
      ...(input.profileRefinement ? { candidate: input.profileRefinement.candidate.facts.map((fact, index) => ({ ...(delta ? { id: `c${index}` } : {}), content: fact.content,
        sources: fact.messageIds.map(id => refs.get(id)) })) } : {}),
    }),
  };
}

/** Expand a minimal proposal to the existing audited storage representation. Model indices never cross this boundary. */
export function decodeMaterialProfile(value: unknown, input: AutoMemoryTaskInput, refs: Map<string, string>) {
  if (deltaProtocol(input)) return decodeDeltaProfile(value, input, refs);
  return decodeCompleteProfile(value, input, refs);
}

function deltaProtocol(input: AutoMemoryTaskInput): boolean {
  if (input.profileProposalProtocol !== undefined && (input.profileProposalProtocol !== 'delta-v1' || input.materialsProtocol !== 3)) return invalid();
  return input.profileProposalProtocol === 'delta-v1';
}

/** Expand only explicit changes, then reuse the same source and audited-update construction as complete proposals. */
function decodeDeltaProfile(value: unknown, input: AutoMemoryTaskInput, refs: Map<string, string>) {
  const proposal = object(value), baseline = input.profiles[0], candidate = input.profileRefinement?.candidate;
  if (input.profiles.length !== 1 || !baseline || !Array.isArray(proposal.changes) || proposal.facts !== undefined
    || (candidate && (candidate.personId !== baseline.personId || candidate.baseVersion !== baseline.baseVersion))) return invalid();
  const working = candidate ? { ...candidate, pending: baseline.pending ?? [] } : baseline;
  const prefix = candidate ? 'c' : 'f', consumed = new Set<number>();
  const observationRefs = new Map((input.profileObservations ?? []).filter(item => item.status === 'open').map((item, index) => [`o${index}`, item]));
  const inverse = new Map([...refs].map(([id, ref]) => [ref, id]));
  const observationOps: ProfileObservationOperation[] = input.memoryVersion === 2
    ? parseObservationOps(proposal.observationOps ?? [], observationRefs, inverse) : [];
  if (input.memoryVersion !== 2 && proposal.observationOps !== undefined) return invalid();
  const changes = proposal.changes.map(value => {
    const change = object(value);
    if (change.keep !== undefined) return invalid();
    const replaces = strings(change.replaces ?? []).map(ref => {
      const match = new RegExp(`^${prefix}(0|[1-9]\\d*)$`).exec(ref), index = match ? Number(match[1]) : -1;
      if (!working.facts[index] || consumed.has(index)) return invalid();
      consumed.add(index); return `f${index}`;
    });
    const observationIds = input.memoryVersion === 2
      ? strings(change.observations ?? []).map(ref => observationRefs.get(ref) ?? invalid()) : [];
    if (input.memoryVersion !== 2 && (change.evidenceType !== undefined || change.observations !== undefined)) return invalid();
    const evidenceType = change.evidenceType ?? (input.memoryVersion === 2 && replaces.length && !strings(change.sources ?? []).length
      ? working.facts[Number(replaces[0]!.slice(1))]!.sourceType : undefined);
    if (input.memoryVersion === 2 && !['self', 'third_party', 'inference'].includes(String(evidenceType))) return invalid();
    return { ...change, sources: strings(change.sources ?? []), replaces, observationIds, evidenceType };
  });
  const inherited = working.facts.flatMap((_, index) => consumed.has(index) ? [] : [{ keep: `f${index}` }]);
  for (const change of changes) {
    for (const observation of change.observationIds) {
      const ids = change.sources.map(ref => inverse.get(ref) ?? invalid());
      const operation = observationOps.find(item => 'observationId' in item && item.observationId === observation.id);
      if (!operation) observationOps.push({kind:'support',observationId:observation.id,sourceIds:ids});
      else if (operation.kind !== 'support' || operation.sourceIds.some(id => !ids.includes(id))) return invalid();
    }
  }
  const result: { profiles: PersonProfile[]; profileObservations?: ProfileObservationOperation[] } = decodeCompleteProfile({ facts: [...inherited, ...changes], discardPending: proposal.discardPending },
    { ...input, profiles: [working] }, refs);
  const removed = new Set<number>();
  for (const operation of observationOps) {
    if (operation.kind === 'denyInference') {
      if (candidate || consumed.has(operation.factIndex)) return invalid();
      removed.add(operation.factIndex);
    } else if (operation.kind === 'deny' || operation.kind === 'confirm' || operation.kind === 'correct') {
      const observation = input.profileObservations?.find(item => item.id === operation.observationId);
      if (!observation) return invalid();
      working.facts.forEach((fact, index) => {
        if (fact.sourceType === 'inference' && sameObservationContent(fact.content, observation.content)) removed.add(index);
      });
    }
  }
  if (removed.size) {
    const profile = result.profiles[0]!;
    const kept: number[] = [];
    profile.facts.forEach((_, index) => {
      const original = inherited[index];
      if (!original || !removed.has(Number(original.keep.slice(1)))) kept.push(index);
    });
    const nextIndex = new Map(kept.map((old,index) => [old,index]));
    profile.updates = (profile.updates ?? []).map(update => ({ ...update, factIndex: nextIndex.get(update.factIndex) ?? invalid() }));
    profile.pendingResults = (profile.pendingResults ?? []).map(item => item.status === 'merged'
      ? { ...item, factIndex: nextIndex.get(item.factIndex) ?? invalid() } : item);
    profile.facts = kept.map(index => profile.facts[index]!);
  }
  if (candidate) {
    const profile = result.profiles[0]!;
    // Every candidate fact survives either at its inherited position or at the one explicit replacement.
    const targets = new Map<number, number>();
    inherited.forEach((item, index) => targets.set(Number(item.keep.slice(1)), index));
    changes.forEach((item, index) => item.replaces.forEach(ref => targets.set(Number(ref.slice(1)), inherited.length + index)));
    profile.pendingResults = (profile.pendingResults ?? []).map(outcome => {
      const prior = candidate.pendingResults?.find(item => item.pendingId === outcome.pendingId);
      if (prior?.status === 'merged' && outcome.status === 'not_profile') return invalid();
      if (outcome.status !== 'deferred' || !prior) return outcome;
      return prior.status === 'merged' ? { ...prior, factIndex: targets.get(prior.factIndex) ?? invalid() } : { ...prior };
    });
    accumulateProfileUpdates(profile, candidate, baseline);
  }
  if (observationOps.length) result.profileObservations = observationOps;
  return result;
}

function parseObservationOps(value: unknown, observations: Map<string, ProfileObservation>,
  messages: Map<string, string>): ProfileObservationOperation[] {
  if (!Array.isArray(value) || value.length > PERSON_PROFILE_OBSERVATION_LIMITS.maxActive) return invalid();
  return value.map(raw => {
    const item = object(raw), kind = item.kind;
    const sourceIds = strings(item.sources).map(ref => messages.get(ref) ?? invalid());
    if (!['observe', 'support', 'confirm', 'correct', 'deny'].includes(String(kind)) || !sourceIds.length) return invalid();
    if (kind === 'observe') {
      if (Object.keys(item).some(key => !['kind', 'content', 'sources'].includes(key)) || typeof item.content !== 'string') return invalid();
      return { kind: 'observe', content: item.content, sourceIds };
    }
    if (kind === 'deny' && typeof item.fact === 'string' && /^f(0|[1-9]\d*)$/.test(item.fact)) {
      if (Object.keys(item).some(key => !['kind', 'fact', 'sources'].includes(key))) return invalid();
      return {kind:'denyInference',factIndex:Number(item.fact.slice(1)),sourceIds};
    }
    const observation = typeof item.observation === 'string' ? observations.get(item.observation) : undefined;
    if (!observation || Object.keys(item).some(key => !['kind', 'observation', 'content', 'sources'].includes(key))) return invalid();
    if (kind === 'correct') {
      if (typeof item.content !== 'string') return invalid();
      return { kind: 'correct', observationId: observation.id, content: item.content, sourceIds };
    }
    if (item.content !== undefined) return invalid();
    if (kind === 'support') return { kind, observationId: observation.id, sourceIds };
    if (kind === 'confirm') return { kind, observationId: observation.id, sourceIds };
    if (kind === 'deny') return { kind, observationId: observation.id, sourceIds };
    return invalid();
  });
}

function decodeCompleteProfile(value: unknown, input: AutoMemoryTaskInput, refs: Map<string, string>): { profiles: PersonProfile[] } {
  const proposal = object(value), baseline = input.profiles[0];
  if (input.profiles.length !== 1 || !baseline || !Array.isArray(proposal.facts)) return invalid();
  const sources = materialProfileSources(input, baseline), inverse = new Map([...refs].map(([id, ref]) => [ref, id]));
  const old = (ref: string): number => { const match = /^f(0|[1-9]\d*)$/.exec(ref); const index = match ? Number(match[1]) : -1;
    return baseline.facts[index] ? index : invalid(); };
  const updates: NonNullable<PersonProfile['updates']> = [];
  const retained = new Set<number>();
  const mergedPending = new Map<string, number>();
  const facts: ProfileFact[] = proposal.facts.map((value, factIndex) => {
    const item = object(value);
    if (typeof item.keep === 'string') {
      if (item.content !== undefined || item.sources !== undefined || item.replaces !== undefined) return invalid();
      const index = old(item.keep); retained.add(index);
      return { ...baseline.facts[index]!, messageIds: [...baseline.facts[index]!.messageIds] };
    }
    if (typeof item.content !== 'string' || !item.content.trim()) return invalid();
    const indices = strings(item.replaces ?? []).map(old);
    indices.forEach(index => retained.add(index));
    const sourceReferences = strings(item.sources ?? []).map(ref => {
      const pending=/^q(0|[1-9]\d*)$/.test(ref)?baseline.pending?.[Number(ref.slice(1))]:undefined;
      if(pending) {
        if(!mergedPending.has(ref)) mergedPending.set(ref,factIndex);
        return { id: pending.sourceMessageId, pending };
      }
      return { id: inverse.get(ref) ?? invalid(), pending: undefined };
    });
    const messageIds = [...new Set(sourceReferences.map(source=>source.id))];
    if (messageIds.some(id => !sources.has(id)) || (!indices.length && !messageIds.length)) return invalid();
    const types = new Set([...indices.map(index => baseline.facts[index]!.sourceType), ...messageIds.map(id =>
      sources.get(id)!.personId === baseline.personId ? 'self' as const : 'third_party' as const)]);
    // Explicit new self statements may replace weaker old facts, but old evidence cannot itself be promoted.
    const sourceType = input.memoryVersion === 2 ? item.evidenceType as ProfileFact['sourceType']
      : messageIds.length ? (messageIds.every(id => sources.get(id)!.personId === baseline.personId) ? 'self' : 'third_party')
        : types.size === 1 ? [...types][0]! : invalid();
    const observationIds = Array.isArray(item.observationIds) ? item.observationIds as NonNullable<AutoMemoryTaskInput['profileObservations']> : [];
    const observedSourceIds = observationIds.flatMap(observation => observation.sourceIds);
    const evidenceScenes = observationIds.reduce((count, observation) => Math.max(count,
      observationSceneCount(observation, messageIds, [...input.messages, ...(input.profileSources ?? [])])), 0);
    if (input.memoryVersion === 2) {
      if (!messageIds.length) {
        if (types.size !== 1 || !types.has(sourceType) || observationIds.length) return invalid();
      } else {
        if (sourceType === 'self' && messageIds.some(id => sources.get(id)?.personId !== baseline.personId)) return invalid();
        if (sourceType === 'inference' && (evidenceScenes < 2 || messageIds.some(id => sources.get(id)?.personId !== baseline.personId))) return invalid();
        if (sourceType !== 'inference' && observationIds.length) return invalid();
      }
      if (indices.some(index => baseline.facts[index]!.sourceType === 'self') && sourceType !== 'self') return invalid();
    }
    const inheritedIds = indices.flatMap(index => baseline.facts[index]!.messageIds);
    const ids = [...new Set([...(messageIds.length ? messageIds : inheritedIds), ...(sourceType === 'inference' ? observedSourceIds : [])])];
    const previous = input.memoryVersion === 2 && sourceType === 'inference' && indices.length === 1 && !messageIds.length
      ? baseline.facts[indices[0]!] : undefined;
    const evidence = sourceReferences.map(({id,pending: referencedPending}) => {
      const message = sources.get(id)!;
      if (message.personId === baseline.personId) return { messageId: id, factQuote: message.text, subjectKind: 'self' as const, subjectQuote: '我' };
      const pending = referencedPending ?? baseline.pending?.find(item => item.sourceMessageId === id && item.sourceType === 'third_party' && item.subject);
      return pending?.subject ?? invalid();
    });
    updates.push({ factIndex, baselineFactIndexes: indices,
      evidence: [...new Map(evidence.map(item=>[JSON.stringify(item),item])).values()] });
    return previous?.sourceType === 'inference' ? { ...previous, content:item.content, messageIds:ids }
      : { content:item.content, sourceType, messageIds:ids };
  });
  if (baseline.facts.some((_, index) => !retained.has(index))) return invalid();
  const discarded = new Set(strings(proposal.discardPending ?? []));
  if ([...discarded].some(ref => !/^q(0|[1-9]\d*)$/.test(ref) || !baseline.pending?.[Number(ref.slice(1))])) return invalid();
  if ([...discarded].some(ref => mergedPending.has(ref))) return invalid();
  const pendingResults = (baseline.pending ?? []).map((pending, index) => {
    const factIndex = mergedPending.get(`q${index}`);
    return factIndex !== undefined ? { pendingId: pending.id, status: 'merged' as const, factIndex }
      : discarded.has(`q${index}`) ? { pendingId: pending.id, status: 'not_profile' as const, reason: 'not_personal' as const }
        : { pendingId: pending.id, status: 'deferred' as const };
  });
  return { profiles: [{ personId: baseline.personId, baseVersion: baseline.baseVersion, facts, updates, pendingResults }] };
}
