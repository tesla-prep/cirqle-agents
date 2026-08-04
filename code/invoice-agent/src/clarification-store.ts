import {
  clarificationContextSchema,
  clarificationRecordSchema,
  type AnalyzeInvoiceResult,
  type ClarificationContext,
  type ClarificationRecord,
} from "./invoice-domain.js";
import type { RemoteInvoiceAttachment } from "./attachment-uploader.js";

type NeedsClarificationResult = Extract<
  AnalyzeInvoiceResult,
  { status: "needs_clarification" }
>;

type ReleaseAttachment = (attachmentId: string) => Promise<void>;

export class ClarificationStore {
  private readonly records = new Map<number, ClarificationRecord>();
  private readonly expiryTimers = new Map<number, NodeJS.Timeout>();
  private readonly ttlMs: number;
  private readonly releaseAttachment: ReleaseAttachment;

  constructor(ttlMs: number, releaseAttachment: ReleaseAttachment) {
    this.ttlMs = ttlMs;
    this.releaseAttachment = releaseAttachment;
  }

  async get(
    chatId: number,
    latestAnswer: string,
    now = Date.now(),
  ): Promise<
    | {
        inputRevisionId: string;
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

    return {
      inputRevisionId: record.inputRevisionId,
      context: clarificationContextSchema.parse({
        ...record.context,
        latestAnswer,
      }),
    };
  }

  async set(options: {
    chatId: number;
    result: NeedsClarificationResult;
    attachment?: RemoteInvoiceAttachment;
    now?: number;
  }): Promise<void> {
    const now = options.now ?? Date.now();
    const attachment = options.attachment;
    const record = clarificationRecordSchema.parse({
      chatId: options.chatId,
      inputRevisionId: options.result.inputRevisionId,
      context: {
        partialInvoice: options.result.partialInvoice,
        missingFields: options.result.missingFields,
        questions: options.result.questions,
        ...(attachment
          ? {
              attachment: {
                attachmentId: attachment.attachmentId,
                mediaType: attachment.mediaType,
                expiresAt: attachment.expiresAt.toISOString(),
              },
            }
          : {}),
      },
      expiresAtEpochMs: attachment
        ? Math.min(now + this.ttlMs, attachment.expiresAt.getTime())
        : now + this.ttlMs,
    });
    const previous = this.records.get(options.chatId);
    const previousAttachmentId = previous?.context.attachment?.attachmentId;
    const nextAttachmentId = record.context.attachment?.attachmentId;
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

    const attachmentId = record?.context.attachment?.attachmentId;
    if (attachmentId) {
      await this.releaseAttachment(attachmentId).catch(() => undefined);
    }
  }

  async clearAll(): Promise<void> {
    await Promise.all([...this.records.keys()].map((chatId) => this.clear(chatId)));
  }
}
