import assert from 'node:assert/strict';
import test from 'node:test';
import { validateExtract } from '../dist/auto-memory.js';
import { decodeMemoryWireResponse } from '../dist/memory-wire.js';
import { prepareMemoryWireExtraction } from '../dist/memory-wire.js';
import { observationSceneCount } from '../dist/profile-observations.js';
import {profileOmissionIncidents} from './fixtures/production-incidents.mjs';

function inputWithFacts(count = 46) {
  const old = { id: 'old', conversationId: 'room', personId: 'alice', role: 'user', text: '我的稳定偏好',
    ingestSeq: 1, createdAt: '2026-10-01T00:00:00Z' };
  const message = { ...old, id: 'new', text: '我现在喜欢茶，也喜欢阅读', ingestSeq: 2, createdAt: '2026-10-02T00:00:00Z' };
  return { pipeline: 'materials', materialsProtocol: 3, profileProposalProtocol: 'delta-v1', extractionProtocol: 2,
    profileProtocol: 2, profileBaselineProtocol: 1, profileAttributionProtocol: 1, selfProfileProtocol: 2,
    job: { id: 'job', conversationId: 'room', messageIds: ['new'] }, mode: 'profiles', roomType: 'group',
    messages: [message], profileSources: [old], profiles: [{ personId: 'alice', baseVersion: 7,
      facts: Array.from({ length: count }, (_, index) => ({ content: `稳定偏好${index}`, sourceType: 'self', messageIds: ['old'] })),
      pending: [{ id: 'p0', content: '我现在喜欢茶', sourceMessageId: 'new', sourceType: 'self' },
        { id: 'p1', content: '也喜欢阅读', sourceMessageId: 'new', sourceType: 'self' }] }] };
}
const decode = (proposal, input) => decodeMemoryWireResponse(proposal, input);
const checked = (proposal, input) => validateExtract(decode(proposal, input), input);


test('五次历史画像遗漏事故按旧契约拒绝，新任务仅提交真实修改仍继承遗漏条目',()=>{
  for(const incident of profileOmissionIncidents) {
    const input=inputWithFacts(),legacy=structuredClone(input);delete legacy.profileProposalProtocol;
    const covered=new Set(incident.proposal.facts.flatMap(fact=>fact.keep?[fact.keep]:fact.replaces??[]));
    assert.deepEqual(input.profiles[0].facts.flatMap((_,index)=>covered.has(`f${index}`)?[]:[index]),[incident.omitted]);
    assert.throws(()=>decode(incident.proposal,legacy),/单人物画像提案/);
    // Explicitly translate the old proposal into a new-task delta; do not silently upgrade frozen jobs.
    const changes=incident.proposal.facts.filter(fact=>!fact.keep),replaced=new Set(changes.flatMap(fact=>fact.replaces));
    const result=checked({changes},input).profiles[0],inherited=input.profiles[0].facts.filter((_,index)=>!replaced.has(`f${index}`));
    assert.deepEqual(result.facts.slice(0,inherited.length),inherited,incident.id);
    assert.ok(result.facts.some(fact=>fact.content===input.profiles[0].facts[incident.omitted].content));
    assert.equal(result.facts.length,46);
    assert.deepEqual(result.facts.slice(inherited.length).map(fact=>fact.content),changes.map(fact=>fact.content));
  }
});

test('M3 观察操作只接受本批本人原文，双场景推断保持 inference', () => {
  const input = inputWithFacts(0);
  input.memoryVersion = 2;
  input.profileObservations = [{ id: 'obs-1', personId: 'alice', content: '偏好先讲结论', sourceIds: ['old-scene'],
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', expiresAt: '2026-11-01T00:00:00Z',
    status: 'open', revision: 3, sceneIds: ['private-room'] }];
  const proposal = { changes: [{ content: '倾向先讲结论', evidenceType: 'inference', sources: ['m0'], observations: ['o0'] }],
    observationOps: [{ kind: 'support', observation: 'o0', sources: ['m0'] }] };
  const result = checked(proposal, input);
  assert.equal(result.profiles[0].facts[0].sourceType, 'inference');
  assert.deepEqual(new Set(result.profiles[0].facts[0].messageIds), new Set(['old-scene', 'new']));
  assert.deepEqual(result.profileObservations, [{ kind: 'support', observationId: 'obs-1', sourceIds: ['new'] }]);
  const modelInput = JSON.parse(prepareMemoryWireExtraction(input, 32768).userContent);
  assert.deepEqual(modelInput.observations.map(item => item.id), ['o0']);
  assert.deepEqual(Object.keys(modelInput.observations[0]).sort(), ['content', 'id', 'independentScenes']);
  assert.equal(JSON.stringify(modelInput).includes('obs-1'), false, 'database observation ids must stay inside the process');
  assert.equal(JSON.stringify(modelInput).includes('alice'), false, 'database person ids must stay inside the process');
  assert.equal(JSON.stringify(modelInput).includes('我的稳定偏好'), false, 'other-room original text must not cross with observation metadata');
  assert.throws(() => checked({ changes: [{ content: '倾向先讲结论', evidenceType: 'inference', sources: ['m0'] }],
    observationOps: [{ kind: 'observe', content: '另一条观察', sources: ['m9'] }] }, input), /单人物画像提案/);
});

test('M3 本人否认会让匹配的旧推断从正式画像移除', () => {
  const input = inputWithFacts(1);
  input.memoryVersion = 2;
  input.profiles[0].facts[0] = { content: '可能偏好先讲结论', sourceType: 'inference', messageIds: ['old'] };
  input.profileObservations = [{ id: 'obs-1', personId: 'alice', content: '可能偏好先讲结论', sourceIds: ['old'],
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', expiresAt: '2026-11-01T00:00:00Z',
    status: 'open', revision: 1, sceneIds: ['private-room'] }];
  const result = checked({ changes: [], observationOps: [{ kind: 'deny', observation: 'o0', sources: ['m0'] }] }, input);
  assert.deepEqual(result.profiles[0].facts, []);
  assert.deepEqual(result.profileObservations, [{ kind: 'deny', observationId: 'obs-1', sourceIds: ['new'] }]);
});

test('M3 同一房间连续对话只算一景，间隔四小时后才算独立场景', () => {
  const input = inputWithFacts(0);
  const observation = { id: 'obs', personId: 'alice', content: '偏好先讲结论', sourceIds: ['old'],
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', expiresAt: '2026-11-01T00:00:00Z',
    status: 'open', revision: 1, sceneIds: ['room:old'], lastSceneConversationId: 'room', lastEvidenceAt: '2026-10-02T00:00:00Z' };
  const message = input.messages[0];
  assert.equal(observationSceneCount(observation, ['new'], [{ ...message, createdAt: '2026-10-02T03:59:59Z' }]), 1);
  assert.equal(observationSceneCount(observation, ['new'], [{ ...message, createdAt: '2026-10-02T04:00:00Z' }]), 2);
});

test('M3 不允许 inference 覆盖明确自述，旧输入拒绝 observation 操作', () => {
  const input = inputWithFacts(1);
  input.memoryVersion = 2;
  input.profiles[0].facts[0].content = '明确希望先讲结论';
  input.profiles[0].facts[0].sourceType = 'self';
  assert.throws(() => checked({ changes: [{ content: '可能偏好先讲结论', evidenceType: 'inference', sources: ['m0'], replaces: ['f0'] }] }, input),
    /画像提案或来源引用无效/);
  const legacy = inputWithFacts(0);
  assert.throws(() => decode({ changes: [], observationOps: [{ kind: 'observe', content: '候选', sources: ['m0'] }] }, legacy),
    /画像提案或来源引用无效/);
});
