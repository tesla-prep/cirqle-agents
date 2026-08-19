import {
  renderTelegramRichHtml,
  splitTelegramRichHtml,
} from "@cirqle/telegram";
import { Bot, InlineKeyboard } from "grammy";

import type { CrmProposal, CrmProposalBatch } from "./proposals.js";
import {
  TELEGRAM_REVIEW_CALLBACK_DATA,
  type ProposalMessageMapping,
} from "./review.js";

const OBJECT_NAMES = {
  contact: "contact",
  company: "company",
  deal: "deal",
  ticket: "ticket",
} as const;

const FIELD_NAMES: Readonly<Record<string, string>> = {
  firstname: "First name",
  lastname: "Last name",
  email: "Email",
  phone: "Phone",
  company: "Company",
  lifecyclestage: "Lifecycle stage",
  hs_lead_status: "Lead status",
};

function bounded(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 1))}…`;
}

function plain(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("`", "\\`")
    .replaceAll("*", "\\*")
    .replaceAll("[", "\\[");
}

function recordLabel(label: string, recordUrl?: string | null): string {
  if (!recordUrl) return plain(label);
  try {
    const url = new URL(recordUrl);
    if (url.protocol !== "https:" || url.hostname !== "app.hubspot.com") {
      return plain(label);
    }
    return `[${plain(label).replaceAll("]", "\\]")}](${url.toString()})`;
  } catch {
    return plain(label);
  }
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return plain(value);
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Europe/Moscow",
  })
    .format(date);
}

function shortProposalId(proposalId: string): string {
  const initial = /^crm_proposal_([a-f0-9]{64})$/i.exec(proposalId);
  if (initial?.[1]) return `CRM-${initial[1].slice(0, 12)}`;
  const corrected = /^crm_lineage_([a-f0-9]{64})_v(\d+)$/i.exec(proposalId);
  return corrected?.[1] && corrected[2]
    ? `CRM-${corrected[1].slice(0, 12)}-v${corrected[2]}`
    : proposalId;
}

function propertyName(value: string): string {
  const readable = value.replaceAll("_", " ");
  return FIELD_NAMES[value] ?? readable.charAt(0).toUpperCase() + readable.slice(1);
}

function renderProperties(
  properties: Readonly<Record<string, string | null>>,
): string[] {
  return Object.entries(properties).map(
    ([name, value]) =>
      `- **${plain(propertyName(name))}:** ${plain(bounded(value ?? "—", 300))}`,
  );
}

function renderTitle(proposal: CrmProposal): string {
  const objectName = OBJECT_NAMES[proposal.match.objectType];
  if (proposal.match.status === "ambiguous") {
    return `⚠️ **Choose the HubSpot ${objectName}**`;
  }
  if (proposal.match.status === "incomplete") {
    return "⚠️ **More information needed**";
  }
  if (proposal.operation.kind === "create_record") {
    return `➕ **Create ${objectName} in HubSpot**`;
  }
  if (proposal.operation.kind === "set_property") {
    return `✏️ **Update ${objectName} in HubSpot**`;
  }
  if (proposal.operation.kind === "attach_activity") {
    return "📝 **Add activity in HubSpot**";
  }
  return proposal.operation.taskId
    ? "⏰ **Update task in HubSpot**"
    : "⏰ **Create task in HubSpot**";
}

function renderMatch(proposal: CrmProposal): string[] {
  if (proposal.match.status === "matched") {
    const candidate = proposal.match.candidates[0];
    if (!candidate) return [];
    return [
      `**${plain(propertyName(OBJECT_NAMES[proposal.match.objectType]))}:** ${recordLabel(
        candidate.displayLabel ?? candidate.matchedValue,
        candidate.recordUrl,
      )}`,
      ...(candidate.displayProperties ?? []).map(
        property =>
          `**${plain(property.label)}:** ${plain(bounded(property.value, 300))}`,
      ),
    ];
  }
  if (proposal.match.status === "ambiguous") {
    return [
      `**Possible ${plain(OBJECT_NAMES[proposal.match.objectType])} matches:**`,
      ...proposal.match.candidates.map(candidate => {
        const details = (candidate.displayProperties ?? [])
          .map(property => `${property.label}: ${property.value}`)
          .join(" · ");
        return `- ${recordLabel(
          candidate.displayLabel ?? candidate.matchedValue,
          candidate.recordUrl,
        )}${
          details ? ` · ${plain(details)}` : ""
        }`;
      }),
    ];
  }
  if (proposal.match.status === "incomplete") {
    return [
      `**Missing:** ${plain(proposal.match.missingInformation.join(", "))}`,
    ];
  }
  return [];
}

function renderOperation(proposal: CrmProposal): string[] {
  const operation = proposal.operation;
  if (operation.kind === "set_property") {
    return [
      `**Field:** ${plain(propertyName(operation.propertyName))}`,
      `**Current:** ${plain(bounded(operation.currentValue ?? "—", 500))}`,
      `**Proposed:** ${plain(bounded(operation.proposedValue, 500))}`,
    ];
  }
  if (operation.kind === "attach_activity") {
    return [
      `**Type:** ${plain(operation.activityType)}`,
      `**Text:** ${plain(bounded(operation.body, 700))}`,
      ...(operation.occurredAt
        ? [`**When:** ${formatDateTime(operation.occurredAt)} MSK`]
        : []),
    ];
  }
  if (operation.kind === "upsert_task") {
    return [
      `**Task:** ${plain(bounded(operation.subject, 500))}`,
      `**Owner:** ${plain(
        proposal.presentation?.ownerName ??
          (/^\d+$/.test(operation.ownerId)
            ? "Assigned HubSpot owner"
            : operation.ownerId),
      )}`,
      `**Channel:** ${plain(operation.channel)}`,
      `**Due:** ${formatDateTime(operation.dueAt)} MSK`,
      `**Status:** ${plain(propertyName(operation.status.toLowerCase()))}`,
      ...(operation.taskId
        ? [
            ...renderProperties(operation.currentValues),
          ]
        : []),
    ];
  }
  return renderProperties(operation.properties);
}

function renderProposalReview(proposal: CrmProposal): string {
  const lines = [
    renderTitle(proposal),
    "",
    ...renderMatch(proposal),
    ...renderOperation(proposal),
    "",
    `**Why:** ${plain(bounded(proposal.reason, 320))}`,
    `**Source:** GBrain · ${plain(proposal.sourceEvidence.slug)}`,
  ];
  if (proposal.reviewConflicts.length > 0) {
    lines.push(
      `⚠️ **Conflicting review guidance:** ${plain(
        bounded(
          proposal.reviewConflicts
            .flatMap(conflict => conflict.instructions)
            .join(" / "),
          300,
        ),
      )}`,
    );
  }
  lines.push("", `ID: \`${shortProposalId(proposal.proposalId)}\``);
  return lines.join("\n");
}

function proposalReviewKeyboard(proposal: CrmProposal): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  if (proposal.reviewStatus === "pending") {
    keyboard.text("✅ Approve", TELEGRAM_REVIEW_CALLBACK_DATA.approve);
  }
  return keyboard.text("❌ Reject", TELEGRAM_REVIEW_CALLBACK_DATA.reject);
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

  private async publishMessage(
    markdown: string,
    proposalIds: string[],
    keyboard?: InlineKeyboard,
  ): Promise<ProposalMessageMapping[]> {
    const mappings: ProposalMessageMapping[] = [];
    const messages = splitTelegramRichHtml(renderTelegramRichHtml(markdown));
    for (const [index, html] of messages.entries()) {
      const message = await this.bot.api.sendRichMessage(
        this.chatId,
        { html },
        keyboard && index === messages.length - 1
          ? { reply_markup: keyboard }
          : undefined,
      );
      mappings.push({
        telegramChatId: this.chatId,
        telegramMessageId: message.message_id,
        proposalIds,
      });
    }
    return mappings;
  }

  async publish(batch: CrmProposalBatch): Promise<PublishedProposalBatch> {
    const mappings: ProposalMessageMapping[] = [];
    for (const proposal of batch.proposals) {
      mappings.push(
        ...(await this.publishMessage(
          renderProposalReview(proposal),
          [proposal.proposalId],
          proposalReviewKeyboard(proposal),
        )),
      );
    }
    return { proposalBatchId: batch.proposalBatchId, mappings };
  }
}
