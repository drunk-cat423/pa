import type { ImageProjection } from './image-context.js';
import type { CompanionToolContext } from './runtime.js';
import type { TurnReceipt } from './turn-plan.js';
import type { WebFetchReader } from './web-fetch-reader.js';

export interface TurnLoopBudget {
  maxModelCalls: number;
  maxToolCalls: number;
}

/** Mutable per-turn state for a single active prompt on a ConversationRuntime. */
export class TurnState {
  providerCalls = 0;
  toolCalls = 0;
  searchCalls = 0;
  researchAcknowledgements: string[] = [];
  reminderAcknowledgements: string[] = [];
  taskAcknowledgement: string | undefined;
  collectionBudgetEnded = false;
  collectionToolFailed = false;
  preparationReceipt: TurnReceipt | undefined;
  readonly enteredTools = new Set<string>();
  readonly recoverableTools = new Set<string>();
  progressAttempted = false;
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
    this.researchAcknowledgements = [];
    this.reminderAcknowledgements = [];
    this.taskAcknowledgement = undefined;
    this.collectionBudgetEnded = false;
    this.collectionToolFailed = false;
    this.preparationReceipt = undefined;
    this.enteredTools.clear();
    this.recoverableTools.clear();
    this.progressAttempted = false;
    this.referenceUrls = [];
    this.searchQuery = undefined;
    this.fetchUrl = undefined;
    this.fetchReader = undefined;
    this.companionTools = undefined;
    this.imageProjections = [];
    this.latestInputTokens = 0;
    this.requestTimedOut = false;
  }

  toolsClosed(
    nextCall: number,
    loop: TurnLoopBudget,
    researchSingleCall: boolean,
    researchCollects: boolean,
  ): boolean {
    return researchSingleCall
      || this.toolCalls >= loop.maxToolCalls
      || (!researchCollects && nextCall >= loop.maxModelCalls);
  }
}
