import {
  clarificationContextSchema,
  clarificationRecordSchema,
  type AnalyzeInvoiceResult,
  type ClarificationContext,
  type ClarificationRecord,
  type InvoiceSource,
} from "./invoice-domain.js";

type NeedsClarificationResult = Extract<
  AnalyzeInvoiceResult,
  { status: "needs_clarification" }
>;

type ReleaseAttachment = (attachmentId: string) => Promise<void>;

function attachmentId(source: InvoiceSource | undefined): string | undefined {
  return source?.type === "attachment" ? source.attachmentId : undefined;
}

export class ClarificationStore {
  private readonly records = new Map<number, ClarificationRecord>();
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
  ): Promise<
    | {
        inputRevisionId: string;
        source: InvoiceSource;
        context: ClarificationContext;
      }
    | undefined
  > {
    const record = this.records.get(chatId);
    if (!record) {
      return undefined;
    }
    if (record.expiresAtEpochMs <= now) {
      await this.clear(chatId);
      return undefined;
    }

    const currentQuestion = record.questions.find((question) =>
      record.missingFields.includes(question.field),
    );
    if (!currentQuestion) {
      throw new Error("Clarification state has no answerable question.");
    }

    return {
      inputRevisionId: record.inputRevisionId,
      source: record.source,
      context: clarificationContextSchema.parse({
        partialInvoice: record.partialInvoice,
        missingFields: record.missingFields,
        answers: [{ field: currentQuestion.field, answer }],
      }),
    };
  }

  async set(options: {
    chatId: number;
    result: NeedsClarificationResult;
    source: InvoiceSource;
    now?: number;
  }): Promise<void> {
    const now = options.now ?? Date.now();
    const sourceExpiry =
      options.source.type === "attachment"
        ? new Date(options.source.expiresAt).getTime()
        : undefined;
    const record = clarificationRecordSchema.parse({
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
    });
    const previous = this.records.get(options.chatId);
    const previousAttachmentId = attachmentId(previous?.source);
    const nextAttachmentId = attachmentId(record.source);
    if (
      previousAttachmentId !== undefined &&
      previousAttachmentId !== nextAttachmentId
    ) {
      await this.releaseAttachment(previousAttachmentId).catch(() => undefined);
    }

    this.records.set(options.chatId, record);
    const existingTimer = this.expiryTimers.get(options.chatId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const expiryTimer = setTimeout(() => {
      void this.clear(options.chatId);
    }, Math.max(0, record.expiresAtEpochMs - now));
    expiryTimer.unref();
    this.expiryTimers.set(options.chatId, expiryTimer);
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
