import {
  renderTelegramRichHtml,
  splitTelegramRichHtml,
} from "@cirqle/telegram";
import { Bot } from "grammy";

import type { CrmProposal, CrmProposalBatch } from "./proposals.js";
import type { ProposalMessageMapping } from "./review.js";

const OBJECT_NAMES = {
  contact: { nominative: "контакт", accusative: "контакт" },
  company: { nominative: "компания", accusative: "компанию" },
  deal: { nominative: "сделка", accusative: "сделку" },
  ticket: { nominative: "тикет", accusative: "тикет" },
} as const;

const FIELD_NAMES: Readonly<Record<string, string>> = {
  firstname: "Имя",
  lastname: "Фамилия",
  email: "Email",
  phone: "Телефон",
  company: "Компания",
  lifecyclestage: "Этап",
  hs_lead_status: "Статус лида",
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

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return plain(value);
  return new Intl.DateTimeFormat("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Europe/Moscow",
  })
    .format(date)
    .replace(" г.", "");
}

function proposalCount(value: number): string {
  const lastTwo = value % 100;
  const last = value % 10;
  if (lastTwo >= 11 && lastTwo <= 14) return `${value} предложений`;
  if (last === 1) return `${value} предложение`;
  if (last >= 2 && last <= 4) return `${value} предложения`;
  return `${value} предложений`;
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
  return FIELD_NAMES[value] ?? value.replaceAll("_", " ");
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
  const objectName = OBJECT_NAMES[proposal.match.objectType].accusative;
  if (proposal.match.status === "ambiguous") {
    return `⚠️ **Выбрать ${objectName} в HubSpot**`;
  }
  if (proposal.match.status === "incomplete") {
    return "⚠️ **Нужны данные для CRM**";
  }
  if (proposal.operation.kind === "create_record") {
    return `➕ **Создать ${objectName} в HubSpot**`;
  }
  if (proposal.operation.kind === "set_property") {
    return `✏️ **Изменить ${objectName} в HubSpot**`;
  }
  if (proposal.operation.kind === "attach_activity") {
    return `📝 **Добавить активность в HubSpot**`;
  }
  return proposal.operation.taskId
    ? "⏰ **Изменить задачу в HubSpot**"
    : "⏰ **Создать задачу в HubSpot**";
}

function renderMatch(proposal: CrmProposal): string[] {
  if (proposal.match.status === "matched") {
    return [
      `**Запись:** ${plain(OBJECT_NAMES[proposal.match.objectType].nominative)} ${plain(
        proposal.match.candidates[0]?.recordId ?? "—",
      )}`,
    ];
  }
  if (proposal.match.status === "ambiguous") {
    return [
      `**Варианты:** ${plain(
        proposal.match.candidates
          .map(candidate => candidate.recordId)
          .join(", "),
      )}`,
    ];
  }
  if (proposal.match.status === "incomplete") {
    return [
      `**Не хватает:** ${plain(proposal.match.missingInformation.join(", "))}`,
    ];
  }
  return [];
}

function renderOperation(proposal: CrmProposal): string[] {
  const operation = proposal.operation;
  if (operation.kind === "set_property") {
    return [
      `**Поле:** ${plain(propertyName(operation.propertyName))}`,
      `**Было:** ${plain(bounded(operation.currentValue ?? "—", 500))}`,
      `**Станет:** ${plain(bounded(operation.proposedValue, 500))}`,
    ];
  }
  if (operation.kind === "attach_activity") {
    return [
      `**Тип:** ${plain(operation.activityType)}`,
      `**Текст:** ${plain(bounded(operation.body, 700))}`,
      ...(operation.occurredAt
        ? [`**Когда:** ${formatDateTime(operation.occurredAt)} МСК`]
        : []),
    ];
  }
  if (operation.kind === "upsert_task") {
    return [
      `**Задача:** ${plain(bounded(operation.subject, 500))}`,
      `**Ответственный:** ${plain(operation.ownerId)}`,
      `**Канал:** ${plain(operation.channel)}`,
      `**Срок:** ${formatDateTime(operation.dueAt)} МСК`,
      `**Статус:** ${plain(operation.status)}`,
      ...(operation.taskId
        ? [
            `**Сейчас:** ${plain(operation.taskId)}`,
            ...renderProperties(operation.currentValues),
          ]
        : []),
    ];
  }
  return renderProperties(operation.properties);
}

function renderProposalBatchSummary(batch: CrmProposalBatch): string {
  return [
    "🔎 **CRM-скан**",
    `Результат: ${proposalCount(batch.proposals.length)}`,
    `Период: ${formatDateTime(batch.checkpoint)} — ${formatDateTime(batch.cutoff)} МСК`,
  ].join("\n");
}

function renderProposalReview(proposal: CrmProposal): string {
  const lines = [
    renderTitle(proposal),
    "",
    ...renderMatch(proposal),
    ...renderOperation(proposal),
    "",
    `**Основание:** ${plain(bounded(proposal.sourceEvidence.excerpt, 420))}`,
    `**Источник:** GBrain · ${plain(proposal.sourceEvidence.sourceId)}`,
  ];
  if (proposal.reviewConflicts.length > 0) {
    lines.push(
      `⚠️ **Конфликт прошлых решений:** ${plain(
        bounded(
          proposal.reviewConflicts
            .flatMap(conflict => conflict.instructions)
            .join(" / "),
          300,
        ),
      )}`,
    );
  }
  lines.push(
    "",
    `ID: \`${shortProposalId(proposal.proposalId)}\``,
    proposal.reviewStatus === "pending"
      ? "Ответьте: **Одобрить**, **Отклонить** или **Исправить: …**"
      : "Ответьте недостающими данными или исправлением.",
  );
  return lines.join("\n");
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
  ): Promise<ProposalMessageMapping[]> {
    const mappings: ProposalMessageMapping[] = [];
    const messages = splitTelegramRichHtml(renderTelegramRichHtml(markdown));
    for (const html of messages) {
      const message = await this.bot.api.sendRichMessage(this.chatId, { html });
      mappings.push({
        telegramMessageId: message.message_id,
        proposalIds,
      });
    }
    return mappings;
  }

  async publish(batch: CrmProposalBatch): Promise<PublishedProposalBatch> {
    const proposalIds = batch.proposals.map(proposal => proposal.proposalId);
    const mappings = await this.publishMessage(
      renderProposalBatchSummary(batch),
      proposalIds,
    );
    for (const proposal of batch.proposals) {
      mappings.push(
        ...(await this.publishMessage(renderProposalReview(proposal), [
          proposal.proposalId,
        ])),
      );
    }
    return { proposalBatchId: batch.proposalBatchId, mappings };
  }
}
