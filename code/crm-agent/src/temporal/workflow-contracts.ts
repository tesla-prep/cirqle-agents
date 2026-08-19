import type { ConversationOutcome, CrmResult } from "../contracts.js";
import type {
  CrmReconciliationBatch,
  CrmReconciliationInput,
  GBrainReconciliationDelta,
} from "../reconciliation.js";
import type {
  CrmProposal,
  CrmProposalBatch,
  ReviewPreference,
} from "../proposals.js";
import type {
  ApprovalReadiness,
  FinalProposalDecision,
} from "../readiness.js";
import type {
  ProposalMessageMapping,
  ReviewConversationTurn,
  ReviewDecisionRecord,
  ReviewInterpreterOutput,
  ReviewUpdateResult,
  TelegramReviewInput,
} from "../review.js";
import type { PublishedProposalBatch } from "../telegram-review.js";
import type {
  ApprovedProposalAuthorization,
  CrmMutationOutcome,
} from "../mutation-gateway.js";
import type { CrmRunResult } from "../runtime.js";

export const CRM_APPROVED_OUTCOME_WORKFLOW_NAME =
  "crmApprovedOutcomeWorkflow";
export const CRM_TELEGRAM_CONVERSATION_WORKFLOW_NAME =
  "crmTelegramConversationWorkflow";
export const CRM_TELEGRAM_TURN_UPDATE = "processCrmTelegramTurn";
export const CRM_MCP_CONVERSATION_WORKFLOW_NAME = "crmMcpConversationWorkflow";
export const CRM_RECONCILIATION_WORKFLOW_NAME = "crmReconciliationWorkflow";
export const CRM_RECONCILIATION_STATE_QUERY = "crmReconciliationState";
export const CRM_REVIEW_MESSAGE_UPDATE = "processCrmReviewMessage";

export type CrmConversationTurn = {
  role: "user" | "assistant";
  text: string;
};

export interface CrmApprovedOutcomeWorkflowInput {
  clientId: string;
  outcome: ConversationOutcome;
}

export interface CrmTelegramConversationWorkflowInput {
  chatId: number;
  idleTimeoutMs: number;
}

export interface CrmTelegramTurnInput {
  chatId: number;
  messageId: number;
  senderUserId: number;
  text: string;
}

interface CrmTelegramTurnActivityInput extends CrmTelegramTurnInput {
  outcomeId: string;
  producer: string;
  conversation: CrmConversationTurn[];
}

export interface CrmMcpConversationWorkflowInput {
  clientId: string;
  requestId: string;
  question: string;
  conversation: CrmConversationTurn[];
}

export interface CrmPendingReconciliationDelta {
  reconciliationBatchId: string;
  checkpoint: string;
  cutoff: string;
  delta: GBrainReconciliationDelta;
}

export interface CrmReconciliationDeltaFailure {
  deltaId: string;
  sourceId: string;
  slug: string;
  versionId: string;
  stage: "proposal_build" | "publication";
  failedAt: string;
}

export interface CrmReconciliationWorkflowInput {
  intervalMs: number;
  telegramChatId: number;
  reconciliationTaskQueue?: string;
  checkpoint?: string;
  sourceFingerprints?: Record<string, string>;
  completedScans?: number;
  failedScans?: number;
  reviewHistory?: ReviewPreference[];
  finalDecisions?: FinalProposalDecision[];
  proposals?: CrmProposal[];
  proposalMessageMappings?: ProposalMessageMapping[];
  reviewDecisions?: ReviewDecisionRecord[];
  reviewConversation?: ReviewConversationTurn[];
  lastProposalBatch?: CrmProposalBatch;
  mutationOutcomes?: CrmMutationOutcome[];
  pendingDeltas?: CrmPendingReconciliationDelta[];
  processedDeltaCount?: number;
  failedDeltaCount?: number;
  recentDeltaFailures?: CrmReconciliationDeltaFailure[];
}

export interface CrmReconciliationWorkflowState {
  checkpoint: string;
  completedScans: number;
  failedScans: number;
  lastBatch?: CrmReconciliationBatch;
  lastProposalBatch?: CrmProposalBatch;
  readiness: ApprovalReadiness;
  proposalCount: number;
  reviewDecisionCount: number;
  mutationOutcomeCount: number;
  recentMutationOutcomes: CrmMutationOutcome[];
  pendingDeltaCount: number;
  processedDeltaCount: number;
  failedDeltaCount: number;
  recentDeltaFailures: CrmReconciliationDeltaFailure[];
}

interface CrmProposalBuildInput {
  reconciliation: CrmReconciliationBatch;
  reviewHistory: ReviewPreference[];
}

interface CrmReviewInterpretationInput {
  message: TelegramReviewInput;
  referencedProposalIds: string[];
  latestBatchProposalIds: string[];
  proposals: CrmProposal[];
  conversation: ReviewConversationTurn[];
}

interface CrmMcpConversationActivityInput
  extends CrmMcpConversationWorkflowInput {
  outcomeId: string;
  producer: string;
}

export interface CrmWorkflowActivities {
  processApprovedOutcome(
    input: CrmApprovedOutcomeWorkflowInput,
  ): Promise<CrmResult>;
  processTelegramTurn(
    input: CrmTelegramTurnActivityInput,
  ): Promise<CrmRunResult>;
  processMcpConversation(
    input: CrmMcpConversationActivityInput,
  ): Promise<CrmRunResult>;
  reconcileGBrain(
    input: CrmReconciliationInput,
  ): Promise<CrmReconciliationBatch>;
  buildProposalBatch(input: CrmProposalBuildInput): Promise<CrmProposalBatch>;
  publishProposalBatch(input: CrmProposalBatch): Promise<PublishedProposalBatch>;
  interpretReviewMessage(
    input: CrmReviewInterpretationInput,
  ): Promise<ReviewInterpreterOutput>;
  applyCrmMutation(
    input: ApprovedProposalAuthorization,
  ): Promise<CrmMutationOutcome>;
}

export type { ReviewUpdateResult, TelegramReviewInput };
