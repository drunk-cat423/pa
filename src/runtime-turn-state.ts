import type { AnswerGroundingReceipt } from './answer-grounding.js';
import type { ImageProjection } from './image-context.js';
import type { CompanionToolContext } from './runtime.js';
import {
  hasUnbackedReminderClaim,
  hasUnbackedSaveClaim,
  type ReplyMode,
  type TurnReceipt,
} from './turn-plan.js';
import type { WebFetchReader } from './web-fetch-reader.js';

export type SearchGroundingState = 'pending' | 'succeeded' | 'failed' | 'unavailable';

export interface TurnLoopBudget {
  maxModelCalls: number;
  maxToolCalls: number;
}

/** Mutable per-turn state for a single active prompt on a ConversationRuntime. */
export class TurnState {
  providerCalls = 0;
  toolCalls = 0;
  searchCalls = 0;
  researchSaved = false;
  researchIntent = false;
  researchAcknowledgements: string[] = [];
  researchUnconfirmed = false;
  researchAcknowledgementEnded = false;
  researchPartialFailure = false;
  reminderAcknowledgements: string[] = [];
  reminderAcknowledgementEnded = false;
  taskAcknowledgement: string | undefined;
  taskAcknowledgementEnded = false;
  readonly skippedAfterReminder = new Set<string>();
  readonly unresolvedResearchOperations = new Set<string>();
  readonly skippedAfterResearch = new Set<string>();
  collectionBudgetEnded = false;
  collectionToolFailed = false;
  prepared = false;
  preparationError: string | undefined;
  replyMode: ReplyMode = 'standard';
  preparationReceipt: TurnReceipt | undefined;
  saveClaimCorrection = false;
  saveClaimFallback = false;
  answerGrounding: AnswerGroundingReceipt | undefined;
  currentSearch: SearchGroundingState | undefined;
  currentSearchDatesUnverified = false;
  groundingFallback = false;
  attributionReviewActive = false;
  attributionCandidate: string | undefined;
  readonly enteredTools = new Set<string>();
  readonly recoverableTools = new Set<string>();
  progressAttempted = false;
  usedWebSearch = false;
  linkReadAttempted = false;
  referenceUrls: string[] = [];
  searchQuery: string | undefined;
  fetchUrl: string | undefined;
  fetchReader: WebFetchReader | undefined;
  companionTools: CompanionToolContext | undefined;
  imageProjections: ImageProjection[] = [];
  latestInputTokens = 0;
  fatal: Error | undefined;
  requestTimedOut = false;

  resetForPrompt(): void {
    this.providerCalls = 0;
    this.toolCalls = 0;
    this.searchCalls = 0;
    this.researchSaved = false;
    this.researchIntent = false;
    this.researchAcknowledgements = [];
    this.researchUnconfirmed = false;
    this.researchAcknowledgementEnded = false;
    this.researchPartialFailure = false;
    this.reminderAcknowledgements = [];
    this.reminderAcknowledgementEnded = false;
    this.taskAcknowledgement = undefined;
    this.taskAcknowledgementEnded = false;
    this.skippedAfterReminder.clear();
    this.unresolvedResearchOperations.clear();
    this.skippedAfterResearch.clear();
    this.collectionBudgetEnded = false;
    this.collectionToolFailed = false;
    this.prepared = false;
    this.preparationError = undefined;
    this.replyMode = 'standard';
    this.preparationReceipt = undefined;
    this.saveClaimCorrection = false;
    this.saveClaimFallback = false;
    this.answerGrounding = undefined;
    this.currentSearch = undefined;
    this.currentSearchDatesUnverified = false;
    this.groundingFallback = false;
    this.attributionReviewActive = false;
    this.attributionCandidate = undefined;
    this.enteredTools.clear();
    this.recoverableTools.clear();
    this.progressAttempted = false;
    this.usedWebSearch = false;
    this.linkReadAttempted = false;
    this.referenceUrls = [];
    this.searchQuery = undefined;
    this.fetchUrl = undefined;
    this.fetchReader = undefined;
    this.companionTools = undefined;
    this.imageProjections = [];
    this.latestInputTokens = 0;
    this.requestTimedOut = false;
  }

  needsAttributionReview(): boolean {
    return Boolean(this.answerGrounding?.crossPersonExperience && !this.researchIntent);
  }

  toolsClosed(
    nextCall: number,
    loop: TurnLoopBudget,
    researchSingleCall: boolean,
    researchCollects: boolean,
  ): boolean {
    return this.attributionReviewActive
      || this.saveClaimCorrection
      || researchSingleCall
      || this.toolCalls >= loop.maxToolCalls
      || (!researchCollects && nextCall >= loop.maxModelCalls - (this.needsAttributionReview() ? 1 : 0));
  }

  hasUnconfirmedSaveClaim(answer: string): boolean {
    return (!this.reminderAcknowledgements.length && hasUnbackedReminderClaim(answer))
      || (!this.preparationReceipt?.saved.length
        && !this.researchSaved
        && !this.reminderAcknowledgements.length
        && hasUnbackedSaveClaim(answer));
  }
}
