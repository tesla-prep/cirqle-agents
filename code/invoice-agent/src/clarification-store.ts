import {
  clarificationContextSchema,
  clarificationRecordSchema,
  type AnalyzeInvoiceResult,
  type ClarificationContext,
  type ClarificationRecord,
  type InvoiceData,
  type InvoiceField,
  type InvoiceSource,
} from "./invoice-domain.js";
import type { TransferReasonOption } from "./revolut-draft-domain.js";

type NeedsClarificationResult = Extract<
  AnalyzeInvoiceResult,
  { status: "needs_clarification" }
>;
type ClarificationAnswer = ClarificationContext["answers"][number];

type ReleaseAttachment = (attachmentId: string) => Promise<void>;

type AnalysisClarificationRecord = ClarificationRecord & {
  kind: "analysis";
  answers: ClarificationAnswer[];
};

interface TransferReasonRecord {
  kind: "transfer_reason";
  chatId: number;
  inputRevisionId: string;
  source: InvoiceSource;
  invoice: InvoiceData;
  options: TransferReasonOption[];
  expiresAtEpochMs: number;
}

type ConversationRecord = AnalysisClarificationRecord | TransferReasonRecord;

export type ConversationContinuation =
  | {
      kind: "analysis";
      inputRevisionId: string;
      source: InvoiceSource;
      context: ClarificationContext;
    }
  | {
      kind: "draft";
      inputRevisionId: string;
      source: InvoiceSource;
      invoice: InvoiceData;
      transferReasonCode: string;
    }
  | { kind: "invalid_transfer_reason"; options: TransferReasonOption[] };

function attachmentId(source: InvoiceSource | undefined): string | undefined {
  return source?.type === "attachment" ? source.attachmentId : undefined;
}

function fieldBoundAnswers(
  value: string,
  missingFields: readonly InvoiceField[],
): ClarificationAnswer[] | undefined {
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const answers: ClarificationAnswer[] = [];
  const seen = new Set<InvoiceField>();
  for (const line of lines) {
    const match = /^([A-Za-z][A-Za-z0-9]*)\s*[:=]\s*(.+)$/.exec(line);
    const field = missingFields.find((candidate) => candidate === match?.[1]);
    const answer = match?.[2]?.trim();
    if (!field || !answer || seen.has(field)) return undefined;
    seen.add(field);
    answers.push({ field, answer });
  }
  return answers.length > 0 ? answers : undefined;
}

export class ClarificationStore {
  private readonly records = new Map<number, ConversationRecord>();
  private readonly expiryTimers = new Map<number, NodeJS.Timeout>();
  private readonly ttlMs: number;
  private readonly releaseAttachment: ReleaseAttachment;

  constructor(ttlMs: number, releaseAttachment: ReleaseAttachment) {
    this.ttlMs = ttlMs;
    this.releaseAttachment = releaseAttachment;
  }

  async has(chatId: number, now = Date.now()): Promise<boolean> {
    const record = this.records.get(chatId);
    if (!record) {
      return false;
    }
    if (record.expiresAtEpochMs <= now) {
      await this.clear(chatId);
      return false;
    }
    return true;
  }

  async get(
    chatId: number,
    answer: string,
    now = Date.now(),
  ): Promise<ConversationContinuation | undefined> {
    const record = this.records.get(chatId);
    if (!record) {
      return undefined;
    }
    if (record.expiresAtEpochMs <= now) {
      await this.clear(chatId);
      return undefined;
    }

    if (record.kind === "transfer_reason") {
      const transferReasonCode = answer.trim();
      if (!record.options.some((option) => option.code === transferReasonCode)) {
        return { kind: "invalid_transfer_reason", options: record.options };
      }
      return {
        kind: "draft",
        inputRevisionId: record.inputRevisionId,
        source: record.source,
        invoice: record.invoice,
        transferReasonCode,
      };
    }

    const currentQuestion = record.questions.find((question) =>
      record.missingFields.includes(question.field),
    );
    if (!currentQuestion) {
      throw new Error("Clarification state has no answerable question.");
    }

    const pendingAnswers = fieldBoundAnswers(answer, record.missingFields) ?? [
      { field: currentQuestion.field, answer },
    ];
    const answersByField = new Map(
      record.answers.map((acceptedAnswer) => [
        acceptedAnswer.field,
        acceptedAnswer,
      ]),
    );
    for (const pendingAnswer of pendingAnswers) {
      answersByField.set(pendingAnswer.field, pendingAnswer);
    }
    const answers = [...answersByField.values()];
    record.answers = answers;
    const missingFields = [
      ...new Set([
        ...record.missingFields,
        ...answers.map((acceptedAnswer) => acceptedAnswer.field),
      ]),
    ];
    const partialInvoice = { ...record.partialInvoice };
    for (const acceptedAnswer of answers) {
      partialInvoice[acceptedAnswer.field] = null;
    }

    return {
      kind: "analysis",
      inputRevisionId: record.inputRevisionId,
      source: record.source,
      context: clarificationContextSchema.parse({
        partialInvoice,
        missingFields,
        answers,
      }),
    };
  }

  async set(options: {
    chatId: number;
    result: NeedsClarificationResult;
    source: InvoiceSource;
    retainPreviousAnswers?: boolean;
    now?: number;
  }): Promise<void> {
    const now = options.now ?? Date.now();
    const sourceExpiry =
      options.source.type === "attachment"
        ? new Date(options.source.expiresAt).getTime()
        : undefined;
    const previous = this.records.get(options.chatId);
    const answersByField = new Map<InvoiceField, ClarificationAnswer>();
    if (
      options.retainPreviousAnswers !== false &&
      previous?.kind === "analysis"
    ) {
      for (const answer of previous.answers) {
        if (
          !options.result.missingFields.includes(answer.field) &&
          options.result.partialInvoice[answer.field] !== null
        ) {
          answersByField.set(answer.field, answer);
        }
      }
    }
    const record: AnalysisClarificationRecord = {
      kind: "analysis",
      answers: [...answersByField.values()],
      ...clarificationRecordSchema.parse({
        chatId: options.chatId,
        inputRevisionId: options.result.inputRevisionId,
        source: options.source,
        partialInvoice: options.result.partialInvoice,
        missingFields: options.result.missingFields,
        questions: options.result.questions,
        expiresAtEpochMs:
          sourceExpiry === undefined
            ? now + this.ttlMs
            : Math.min(now + this.ttlMs, sourceExpiry),
      }),
    };
    await this.save(record, now);
  }

  async setBanking(options: {
    chatId: number;
    inputRevisionId: string;
    source: InvoiceSource;
    invoice: InvoiceData;
    fields: InvoiceField[];
    questions: Array<{ field: InvoiceField; question: string }>;
    now?: number;
  }): Promise<void> {
    const partialInvoice = { ...options.invoice };
    for (const field of options.fields) {
      partialInvoice[field] = null;
    }

    await this.set({
      chatId: options.chatId,
      source: options.source,
      retainPreviousAnswers: false,
      ...(options.now === undefined ? {} : { now: options.now }),
      result: {
        schemaVersion: "1",
        inputRevisionId: options.inputRevisionId,
        status: "needs_clarification",
        partialInvoice,
        missingFields: options.fields,
        questions: options.questions,
        fieldAssessments: [],
        blockingAmbiguities: options.fields.map(
          (field) => `Revolut requires a corrected ${field} value.`,
        ),
      },
    });
  }

  async setTransferReason(options: {
    chatId: number;
    inputRevisionId: string;
    source: InvoiceSource;
    invoice: InvoiceData;
    transferReasonOptions: TransferReasonOption[];
    now?: number;
  }): Promise<void> {
    const now = options.now ?? Date.now();
    const sourceExpiry =
      options.source.type === "attachment"
        ? new Date(options.source.expiresAt).getTime()
        : undefined;
    const record: TransferReasonRecord = {
      kind: "transfer_reason",
      chatId: options.chatId,
      inputRevisionId: options.inputRevisionId,
      source: options.source,
      invoice: options.invoice,
      options: options.transferReasonOptions,
      expiresAtEpochMs:
        sourceExpiry === undefined
          ? now + this.ttlMs
          : Math.min(now + this.ttlMs, sourceExpiry),
    };
    await this.save(record, now);
  }

  private async save(record: ConversationRecord, now: number): Promise<void> {
    const previous = this.records.get(record.chatId);
    const previousAttachmentId = attachmentId(previous?.source);
    const nextAttachmentId = attachmentId(record.source);
    if (
      previousAttachmentId !== undefined &&
      previousAttachmentId !== nextAttachmentId
    ) {
      await this.releaseAttachment(previousAttachmentId).catch(() => undefined);
    }

    this.records.set(record.chatId, record);
    const existingTimer = this.expiryTimers.get(record.chatId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const expiryTimer = setTimeout(() => {
      void this.clear(record.chatId);
    }, Math.max(0, record.expiresAtEpochMs - now));
    expiryTimer.unref();
    this.expiryTimers.set(record.chatId, expiryTimer);
  }

  async clear(chatId: number): Promise<void> {
    const record = this.records.get(chatId);
    this.records.delete(chatId);
    const expiryTimer = this.expiryTimers.get(chatId);
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      this.expiryTimers.delete(chatId);
    }

    const storedAttachmentId = attachmentId(record?.source);
    if (storedAttachmentId) {
      await this.releaseAttachment(storedAttachmentId).catch(() => undefined);
    }
  }

  async clearAll(): Promise<void> {
    await Promise.all(
      [...this.records.keys()].map((chatId) => this.clear(chatId)),
    );
  }
}
