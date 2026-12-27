import type { SelfProfileSnapshot, SelfProfileProposal } from './self-profile-store.js';
import type { MessageImage } from './image-context.js';
import type { ProfileSubjectCandidate, ProfileSubjectEvidence } from './profile-attribution.js';
import type { ContextReference } from './context-references.js';
export type { SelfProfileSnapshot, SelfProfileProposal } from './self-profile-store.js';

export type AutoMemoryReason = 'count' | 'capacity' | 'idle' | 'interval' | 'backfill';
export type AutoMemoryPipeline = 'legacy' | 'compression' | 'materials';
export interface MaterialBackfillLimits { maxMessages: number; maxBytes: number; maxPending: number }
export interface MaterialBackfillBatch {
  ordinal: number; messageCount: number; humanCount: number; assistantCount: number;
  pendingCount: number; bytes: number; oversized: boolean;
}
export interface MaterialBackfillPlan {
  conversationId: string; cutoffContextSeq: number; planHash: string; limits: MaterialBackfillLimits;
  messageCount: number; humanCount: number; assistantCount: number; pendingCount: number;
  personPendingCount: number; selfPendingCount: number; bytes: number; batchCount: number; oversizedMessages: number;
  excluded: { legacyDoneMessages: number; materialMessages: number; materialPending: number };
  batches: MaterialBackfillBatch[];
}
export interface MaterialBackfillRun extends MaterialBackfillPlan {
  runId: string; reason: string; createdAt: string; jobIds: string[];
  jobs: (MaterialBackfillBatch & { id: string; status: AutoMemoryJob['status']; attempts: number; error?: string;
    deferred?: boolean; retired?: boolean; isolated?: boolean })[];
  status: { queued: number; running: number; failed: number; completed: number; deferred: number; retired: number; isolated: number };
  remainingMessages: number; remainingPending: number; retainedPending: number;
}
export type EvidenceType = 'self' | 'third_party' | 'inference';
export interface ProfileFact {
  content: string;
  sourceType: EvidenceType;
  messageIds: string[];
  field?: string;
  occurredAt?: string | null;
  expiresAt?: string | null;
}
export interface PersonProfilePending { id: string; content: string; sourceMessageId: string; sourceType: EvidenceType; subject?: ProfileSubjectEvidence }
export interface ProfileFactUpdate { factIndex: number; baselineFactIndexes?: number[]; evidence: ProfileSubjectEvidence[] }
export type ProfileObservationStatus = 'open' | 'promoted' | 'dismissed' | 'expired';
export interface ProfileObservation {
  id: string; personId: string; content: string; sourceIds: string[]; createdAt: string; updatedAt: string;
  expiresAt: string; status: ProfileObservationStatus; revision: number; sceneIds?: string[];
  lastEvidenceAt?: string; lastSceneConversationId?: string;
}
export type ProfileObservationOperation =
  | { kind: 'observe'; content: string; sourceIds: string[] }
  | { kind: 'support'; observationId: string; sourceIds: string[] }
  | { kind: 'confirm'; observationId: string; sourceIds: string[] }
  | { kind: 'correct'; observationId: string; content: string; sourceIds: string[] }
  | { kind: 'deny'; observationId: string; sourceIds: string[] }
  | { kind: 'denyInference'; factIndex: number; sourceIds: string[] };
export type ProfilePendingResult =
  | { pendingId: string; status: 'merged'; factIndex: number }
  | { pendingId: string; status: 'superseded'; replacementMessageId: string }
  | { pendingId: string; status: 'not_profile'; reason: 'temporary' | 'not_personal' | 'insufficient_evidence' }
  | { pendingId: string; status: 'deferred' };
export interface PersonProfile {
  personId: string; baseVersion: number; facts: ProfileFact[];
  pending?: PersonProfilePending[];
  pendingIds?: string[];
  pendingResults?: ProfilePendingResult[];
  updates?: ProfileFactUpdate[];
}
export interface AutoMemoryMessage {
  contextReferences?: ContextReference[];
  images?: MessageImage[];
  imageFailure?: string;
  id: string; conversationId: string; actorId?: string; personId?: string;
  contextSeq?: number; senderId?: string; senderName?: string; replyToSenderId?: string; replyToMessageId?: string; replyToPersonId?: string;
  role: 'user' | 'assistant'; text: string; ingestSeq: number; createdAt: string; sentAt?: string;
  mentionedSenderIds?: string[];
  runStatus?: string; deliveryStatus?: string; turnInputSeq?: number;
}
export interface AutoMemoryJob {
  pipeline?: AutoMemoryPipeline;
  id: string; conversationId: string; reason: AutoMemoryReason; status: 'queued' | 'running' | 'failed' | 'done';
  startSeq: number; endSeq: number; messageIds: string[]; attempts: number;
  leaseToken?: string; leaseOwner?: string; leaseUntil?: number; error?: string;
}
export interface SummaryCorrections {
  hash: string;
  corrections: { memoryId: string; revision: number; content: string; source: AutoMemoryMessage;
    subjectActorIds: string[]; excludedActorIds: string[]; correctedMessages: AutoMemoryMessage[] }[];
}
export interface AutoMemoryTaskInput {
  /** Fixed at reservation, including before the first input snapshot is read. */
  memoryVersion?: 2;
  /** Single-target proposals and independently durable material components. */
  materialsProtocol?: 3;
  /** Absent on frozen complete-list proposals; omitted facts are inherited only with this marker. */
  profileProposalProtocol?: 'delta-v1';
  completedComponents?: string[];
  completedMaterialMessageIds?: string[];
  /** Read-only later evidence for chronological recovery; never grants write attribution. */
  recoveryReviewMessages?: AutoMemoryMessage[];
  /** Frozen supplementary confirmations; facts stay unchanged for revision/CAS validation. */
  recoveryProfileFactSources?: {personId:string;fact:ProfileFact;messageIds:string[]}[];
  /** Program-confirmed correction lineage captured with the immutable compression input. */
  summaryCorrections?: SummaryCorrections;
  /** Absent on preserved combined jobs. New tasks write only their own pipeline's results. */
  pipeline?: Exclude<AutoMemoryPipeline, 'legacy'>;
  /** Absent on preserved frozen inputs; version 2 uses program-owned coverage. */
  extractionProtocol?: 2;
  contextProtocol?: 1;
  /** Persisted v2 summary supplied only to modern compression snapshots. */
  previousContextSummary?: ContextSummary;
  profileProtocol?: 2;
  /** New material tasks use archived profiles as the model's baseline; old evidence stays audit-only. */
  profileBaselineProtocol?: 1;
  profileAttributionProtocol?: 1;
  selfProfileProtocol?: 2;
  profileSubjects?: ProfileSubjectCandidate[];
  mode?: 'messages' | 'profiles' | 'self';
  job: AutoMemoryJob; roomType: 'private' | 'group'; messages: AutoMemoryMessage[];
  previousSummary?: string; profiles: PersonProfile[]; selfProfile?: SelfProfileSnapshot;
  /** Background-only snapshot for one profile component. */
  profileObservations?: ProfileObservation[];
  deferredRanges?: { startSeq: number; endSeq: number }[];
  selfProfileBudgetBytes?: number;
  outputBudget?: { summaryCharacters: number; topicCount: number; topicCharacters: number; topicTotalCharacters: number };
  /** A smaller convergence target for an indivisible profile step's actual output budget. */
  profileOutputTarget?: { maxFacts: number; maxContentBytes: number; maxStructureBytes: number };
  /** Validated for attribution, but NOT an archived baseline or permission to inherit new facts. */
  profileRefinement?: { candidate: PersonProfile };
  profileSources?: AutoMemoryMessage[];
  excludedProfileSourceIds?: string[];
  profileFragments?: { personId: string; content: string; sourceType: EvidenceType; messageIds: string[] }[];
  roomRules?: readonly { key: string; content: string }[];
}
export interface MemorySourceRange { startOrdinal: number; endOrdinal: number }
export type ContextSummaryKind = 'background' | 'proposal' | 'decision' | 'open' | 'shared' | 'correction';
export interface ContextSummaryItem { kind: ContextSummaryKind; text: string; messageIds: string[]; slot?: number }
export interface ContextSummary { overview: string; items: ContextSummaryItem[] }
export interface RetiredTopic { summary: string; messageIds: string[]; slot?: number }
export interface ValidatedExtract {
  componentFailures?: { component: string; error: string }[];
  ignoredMessageIds: string[];
  topics: { summary: string; messageIds: string[]; sourceRange?: MemorySourceRange }[];
  fragments: { personId: string; content: string; sourceType: EvidenceType; messageIds: string[]; topicIndex?: number }[];
  profiles: PersonProfile[];
  profileObservations?: ProfileObservationOperation[];
  continuationSummary?: string;
  /** Structured current-room context, persisted alongside its rendered TEXT. */
  contextSummary?: ContextSummary;
  /** Only the worker records how many retired topics came from each validated step. */
  retiredTopicCounts?: number[];
  retiredTopics?: RetiredTopic[];
  selfProfile?: SelfProfileProposal;
  /** Worker-authored ranges of completed message steps, never model output. */
  processedRanges?: MemorySourceRange[];
}
export interface TopicRecord {
  id: string; conversationId: string; jobId: string; summary: string; version: number; contentHash: string; messageIds: string[];
  createdAt?: string;
  facts?: { personId: string; content: string; sourceType: EvidenceType; messageIds: string[] }[];
  sourceRange?: MemorySourceRange;
}
