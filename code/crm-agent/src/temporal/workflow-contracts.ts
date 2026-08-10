import type { ConversationOutcome, CrmResult } from "../contracts.js";
import type { CrmRunResult } from "../runtime.js";

export const CRM_APPROVED_OUTCOME_WORKFLOW_NAME =
  "crmApprovedOutcomeWorkflow";
export const CRM_TELEGRAM_CONVERSATION_WORKFLOW_NAME =
  "crmTelegramConversationWorkflow";
export const CRM_TELEGRAM_TURN_UPDATE = "processCrmTelegramTurn";
export const CRM_MCP_CONVERSATION_WORKFLOW_NAME = "crmMcpConversationWorkflow";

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
}
