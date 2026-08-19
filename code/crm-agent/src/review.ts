import { z } from "zod";

import { crmPropertyNameSchema } from "./proposal-operations.js";
import type { CrmProposal } from "./proposals.js";

const correctionSchema = z
  .object({
    proposalId: z.string().trim().min(1),
    proposedValue: z.string().max(10_000).nullable(),
    targetRecordId: z.string().trim().min(1).max(200).nullable(),
    propertyChanges: z
      .record(crmPropertyNameSchema, z.string().max(10_000).nullable())
      .nullable(),
  })
  .strict();

export const reviewInterpreterOutputSchema = z
  .object({
    intent: z.enum([
      "approve",
      "approve_with_correction",
      "reject",
      "correct",
      "explain",
      "clarify",
      "not_review",
    ]),
    proposalIds: z.array(z.string().trim().min(1)).max(100),
    comment: z.string().max(10_000).nullable(),
    corrections: z.array(correctionSchema).max(20),
    explanation: z.string().trim().min(1).max(10_000).nullable(),
    clarificationQuestion: z.string().trim().min(1).max(2_000).nullable(),
  })
  .strict();

export type ReviewInterpreterOutput = z.infer<
  typeof reviewInterpreterOutputSchema
>;

export const TELEGRAM_REVIEW_CALLBACK_DATA = {
  approve: "crm-review:approve",
  reject: "crm-review:reject",
} as const;

export type TelegramReviewAction =
  | keyof typeof TELEGRAM_REVIEW_CALLBACK_DATA
  | "batch_approve"
  | "batch_reject";

export function telegramReviewActionForCallback(
  callbackData: string,
): TelegramReviewAction | undefined {
  if (callbackData === TELEGRAM_REVIEW_CALLBACK_DATA.approve) return "approve";
  if (callbackData === TELEGRAM_REVIEW_CALLBACK_DATA.reject) return "reject";
  return undefined;
}

const TELEGRAM_BATCH_REVIEW_COMMAND =
  /^\/(approve_all|reject_all)(?:@([a-z0-9_]+))?$/i;

export function telegramReviewActionForCommand(
  text: string,
  botUsername: string | undefined,
): TelegramReviewAction | undefined {
  const match = TELEGRAM_BATCH_REVIEW_COMMAND.exec(text.trim());
  const command = match?.[1]?.toLowerCase();
  const targetUsername = match?.[2]?.toLowerCase();
  if (!command) return undefined;
  if (
    targetUsername !== undefined &&
    targetUsername !== botUsername?.toLowerCase()
  ) {
    return undefined;
  }
  return command === "approve_all" ? "batch_approve" : "batch_reject";
}

export interface TelegramReviewInput {
  chatId: number;
  messageId: number;
  senderUserId: number;
  text: string;
  replyToMessageId?: number;
  action?: TelegramReviewAction;
}

export interface ProposalMessageMapping {
  telegramChatId?: number;
  telegramMessageId: number;
  proposalIds: string[];
}

export interface ReviewConversationTurn {
  role: "user" | "assistant";
  text: string;
}

export interface ReviewDecisionRecord {
  decisionId: string;
  proposalId: string;
  lineageId: string;
  proposalVersion: number;
  reviewerUserId: number;
  telegramChatId: number;
  telegramMessageId: number;
  replyToMessageId?: number;
  decision: "approved" | "rejected" | "corrected" | "commented";
  comment?: string;
  decidedAt: string;
}

export interface ReviewUpdateResult {
  handled: boolean;
  message?: string;
  finalizedTelegramMessageIds?: number[];
}

const PROPOSAL_ID_PATTERN = /(?:crm_proposal_[a-f0-9]{64}|crm_lineage_[a-f0-9]{64}_v\d+)/gi;
const SHORT_PROPOSAL_ID_PATTERN = /\bCRM-([a-f0-9]{12})(?:-v(\d+))?\b/gi;

function proposalHash(proposalId: string): string | undefined {
  return /^(?:crm_proposal_|crm_lineage_)([a-f0-9]{64})/i.exec(proposalId)?.[1];
}

export function referencedProposalIds(input: {
  text: string;
  replyToMessageId?: number;
  mappings: readonly ProposalMessageMapping[];
  proposals: readonly CrmProposal[];
}): string[] {
  const existing = new Set(input.proposals.map(proposal => proposal.proposalId));
  const ids = new Set(
    [...input.text.matchAll(PROPOSAL_ID_PATTERN)]
      .map(match => match[0].toLowerCase())
      .filter(id => existing.has(id)),
  );
  for (const match of input.text.matchAll(SHORT_PROPOSAL_ID_PATTERN)) {
    const prefix = match[1]?.toLowerCase();
    if (!prefix) continue;
    const version = match[2] ? Number(match[2]) : undefined;
    const matches = input.proposals.filter(
      proposal =>
        proposalHash(proposal.proposalId)?.startsWith(prefix) &&
        (version === undefined || proposal.version === version),
    );
    if (matches.length === 1 && matches[0]) ids.add(matches[0].proposalId);
  }
  if (input.replyToMessageId !== undefined) {
    for (const mapping of input.mappings) {
      if (mapping.telegramMessageId !== input.replyToMessageId) continue;
      for (const proposalId of mapping.proposalIds) {
        if (existing.has(proposalId)) ids.add(proposalId);
      }
    }
  }
  return [...ids].sort();
}

export function currentUnresolvedProposalIds(input: {
  proposals: readonly CrmProposal[];
  proposalIdsForChat: ReadonlySet<string>;
  finallyDecidedProposalIds: ReadonlySet<string>;
}): string[] {
  const currentByLineage = new Map<string, CrmProposal>();
  for (const proposal of input.proposals) {
    const current = currentByLineage.get(proposal.lineageId);
    if (!current || proposal.version > current.version) {
      currentByLineage.set(proposal.lineageId, proposal);
    }
  }
  return [...currentByLineage.values()]
    .filter(proposal =>
      input.proposalIdsForChat.has(proposal.proposalId) &&
      !input.finallyDecidedProposalIds.has(proposal.proposalId)
    )
    .map(proposal => proposal.proposalId);
}

export function createCorrectedProposal(
  proposal: CrmProposal,
  correction: z.infer<typeof correctionSchema>,
  createdAt: string,
): CrmProposal {
  let operation = proposal.operation;
  if (correction.proposedValue !== null) {
    if (operation.kind !== "set_property") {
      throw new Error("This proposal type does not support a value correction.");
    }
    operation = { ...operation, proposedValue: correction.proposedValue };
  }
  if (correction.propertyChanges != null) {
    if (operation.kind !== "create_record") {
      throw new Error("Only record creation supports property corrections.");
    }
    const changes = Object.entries(correction.propertyChanges);
    if (changes.length === 0) {
      throw new Error("A property correction cannot be empty.");
    }
    const properties = { ...operation.properties };
    let changed = false;
    for (const [name, value] of changes) {
      if (value === null) {
        changed ||= name in properties;
        delete properties[name];
      } else {
        changed ||= properties[name] !== value;
        properties[name] = value;
      }
    }
    if (!changed) {
      throw new Error("A property correction must change the proposal.");
    }
    if (Object.keys(properties).length === 0) {
      throw new Error("A corrected record must retain at least one property.");
    }
    operation = { ...operation, properties };
  }
  let match = proposal.match;
  if (correction.targetRecordId !== null) {
    match = {
      ...match,
      status: "matched",
      candidates: [
        {
          recordId: correction.targetRecordId,
          matchedBy: "approved_association",
          matchedValue: "reviewer-selected target",
        },
      ],
      missingInformation: [],
    };
  }
  if (
    correction.proposedValue === null &&
    correction.targetRecordId === null &&
    correction.propertyChanges == null
  ) {
    throw new Error("A correction must change a value or choose a target.");
  }
  const version = proposal.version + 1;
  return {
    ...proposal,
    proposalId: `${proposal.lineageId}_v${version}`,
    version,
    createdAt,
    operation,
    match,
    reviewStatus:
      match.status === "matched" || match.status === "create"
        ? "pending"
        : "blocked",
  };
}

export function reviewInterpreterPrompt(input: {
  message: TelegramReviewInput;
  referencedProposalIds: readonly string[];
  latestBatchProposalIds: readonly string[];
  proposals: readonly CrmProposal[];
  conversation: readonly ReviewConversationTurn[];
}): string {
  return JSON.stringify(input);
}
