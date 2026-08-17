import { Bot } from "grammy";

import type { CrmProposalBatch } from "./proposals.js";
import type { ProposalMessageMapping } from "./review.js";
import {
  renderProposalBatchSummary,
  renderProposalReview,
} from "./telegram-review-renderer.js";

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
