import { Bot } from "grammy";

import type { CrmProposal, CrmProposalBatch } from "./proposals.js";
import type { ProposalMessageMapping } from "./review.js";

const TELEGRAM_TEXT_LIMIT = 4_096;

function bounded(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 1))}…`;
}

function renderTarget(proposal: CrmProposal): string {
  if (proposal.match.status === "matched") {
    return `${proposal.match.objectType} ${proposal.match.candidates[0]?.recordId ?? "unknown"}`;
  }
  if (proposal.match.status === "create") {
    return `new ${proposal.match.objectType}`;
  }
  if (proposal.match.status === "ambiguous") {
    return `ambiguous ${proposal.match.objectType}: ${proposal.match.candidates
      .map(candidate => candidate.recordId)
      .join(", ")}`;
  }
  return `incomplete ${proposal.match.objectType}: ${proposal.match.missingInformation.join(", ")}`;
}

function renderOperation(proposal: CrmProposal): string[] {
  const operation = proposal.operation;
  if (operation.kind === "set_property") {
    return [
      `Operation: set ${operation.propertyName}`,
      `Current: ${operation.currentValue ?? "(empty)"}`,
      `Proposed: ${operation.proposedValue}`,
    ];
  }
  if (operation.kind === "attach_activity") {
    return [
      `Operation: attach ${operation.activityType} activity`,
      `Proposed: ${operation.body}`,
    ];
  }
  if (operation.kind === "upsert_task") {
    return [
      "Operation: create or update one task",
      `Current: ${operation.taskId ? `${operation.taskId} ${JSON.stringify(operation.currentValues)}` : "(no existing task)"}`,
      `Proposed: ${operation.subject}; owner ${operation.ownerId}; ${operation.channel}; due ${operation.dueAt}; status ${operation.status}`,
    ];
  }
  return [
    `Operation: create ${proposal.match.objectType}`,
    `Proposed: ${JSON.stringify(operation.properties)}`,
  ];
}

function renderProposalBatchSummary(batch: CrmProposalBatch): string {
  return [
    `CRM review batch ${batch.proposalBatchId}`,
    `Window: ${batch.checkpoint} → ${batch.cutoff}`,
    `Outcome: ${batch.outcome}`,
    `Proposals: ${batch.proposals.length}`,
    "Reply to a proposal, or mention its ID, to approve, reject, comment, or correct it.",
  ].join("\n");
}

function renderProposalReview(proposal: CrmProposal): string {
  const lines = [
    `Proposal ${proposal.proposalId}`,
    `Status: ${proposal.match.status}`,
    `Target: ${renderTarget(proposal)}`,
    `Source: ${proposal.sourceEvidence.sourceId}/${proposal.sourceEvidence.slug} revision ${proposal.sourceEvidence.versionId}`,
    `Evidence: ${bounded(proposal.sourceEvidence.excerpt, 900)}`,
    ...renderOperation(proposal).map(line => bounded(line, 900)),
    `Reason: ${bounded(proposal.reason, 900)}`,
  ];
  if (proposal.reviewConflicts.length > 0) {
    lines.push(
      `Review-history conflict: ${bounded(
        proposal.reviewConflicts
          .flatMap(conflict => conflict.instructions)
          .join(" | "),
        700,
      )}`,
    );
  }
  return bounded(lines.join("\n"), TELEGRAM_TEXT_LIMIT);
}

export interface PublishedProposalBatch {
  proposalBatchId: string;
  mappings: ProposalMessageMapping[];
}

export class TelegramReviewPublisher {
  private readonly bot: Bot;

  constructor(
    token: string,
    private readonly chatId: number,
  ) {
    this.bot = new Bot(token);
  }

  async publish(batch: CrmProposalBatch): Promise<PublishedProposalBatch> {
    const mappings: ProposalMessageMapping[] = [];
    const proposalIds = batch.proposals.map(proposal => proposal.proposalId);
    const summary = await this.bot.api.sendMessage(
      this.chatId,
      renderProposalBatchSummary(batch),
    );
    mappings.push({
      telegramMessageId: summary.message_id,
      proposalIds,
    });
    for (const proposal of batch.proposals) {
      const message = await this.bot.api.sendMessage(
        this.chatId,
        renderProposalReview(proposal),
      );
      mappings.push({
        telegramMessageId: message.message_id,
        proposalIds: [proposal.proposalId],
      });
    }
    return { proposalBatchId: batch.proposalBatchId, mappings };
  }
}
