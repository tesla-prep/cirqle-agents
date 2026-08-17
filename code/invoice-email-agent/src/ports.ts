interface EmailAttachmentDescriptor {
  attachmentId: string;
  fileName: string;
  mediaType: string;
  size: number;
}

export interface EmailMessage {
  messageId: string;
  threadId: string;
  historyId: string;
  sender: string;
  replyTo?: string;
  subject: string;
  sentAt: string;
  plainText: string;
  attachments: readonly EmailAttachmentDescriptor[];
}

export interface EmailReply {
  threadId: string;
  inReplyToMessageId: string;
  recipient: string;
  subject: string;
  plainText: string;
}

export interface EmailProvider {
  preflight(): Promise<void>;
  loadMessage(messageId: string): Promise<EmailMessage>;
  loadAttachment(messageId: string, attachmentId: string): Promise<Buffer>;
  sendReply(reply: EmailReply): Promise<{ providerMessageId: string }>;
  close(): Promise<void>;
}

export interface TelegramProvider {
  preflight(): Promise<void>;
  sendMessage(chatId: number, text: string): Promise<{ providerMessageId: string }>;
  close(): Promise<void>;
}
