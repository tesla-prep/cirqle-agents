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
  internetMessageId: string;
  inReplyToInternetMessageId?: string;
  sender: string;
  replyTo?: string;
  subject: string;
  sentAt: string;
  plainText: string;
  attachments: readonly EmailAttachmentDescriptor[];
}

export interface EmailReply {
  threadId: string;
  inReplyToInternetMessageId: string;
  recipient: string;
  subject: string;
  plainText: string;
}

export interface EmailNewMessage {
  recipient: string;
  subject: string;
  plainText: string;
}

export interface EmailProvider {
  preflight(): Promise<void>;
  ensureWatch(): Promise<{ historyId: string; expiration: string }>;
  listRecentMessageIds(): Promise<readonly string[]>;
  loadMessage(messageId: string): Promise<EmailMessage>;
  loadAttachment(messageId: string, attachmentId: string): Promise<Buffer>;
  sendReply(reply: EmailReply): Promise<{ providerMessageId: string }>;
  sendMessage(message: EmailNewMessage): Promise<{
    providerMessageId: string;
    threadId: string;
  }>;
  close(): Promise<void>;
}

export interface TelegramDocument {
  bytes: Buffer;
  mediaType: string;
  fileName: string;
  caption: string;
}

export interface TelegramProvider {
  preflight(): Promise<void>;
  sendMessage(chatId: number, text: string, replyToMessageId?: number): Promise<{ providerMessageId: string }>;
  sendDocument(chatId: number, document: TelegramDocument): Promise<{ providerMessageId: string }>;
  downloadFile(fileId: string, maxBytes: number): Promise<Buffer>;
  close(): Promise<void>;
}
