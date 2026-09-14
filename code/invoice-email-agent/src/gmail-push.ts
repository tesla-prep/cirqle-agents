import type { IncomingMessage } from "node:http";

import { OAuth2Client } from "google-auth-library";
import { z } from "zod";

import type { GmailConfiguration } from "./config.js";

const MAX_PUSH_BYTES = 64 * 1024;
const envelopeSchema = z
  .object({
    message: z
      .object({
        data: z.string().min(1).max(16 * 1024),
        messageId: z.string().min(1).max(500),
        publishTime: z.string().datetime({ offset: true }),
      })
      .passthrough(),
    subscription: z.string().min(1).max(1_000),
  })
  .passthrough();
const notificationSchema = z
  .object({
    emailAddress: z.email(),
    historyId: z.string().regex(/^\d+$/),
  })
  .strict();

export interface GmailPushNotification {
  providerEventId: string;
  historyId: string;
  publishedAt: string;
}

class GmailPushError extends Error {
  constructor() {
    super("Gmail push notification is invalid.");
    this.name = "GmailPushError";
  }
}

export class GmailPushVerifier {
  private readonly oauth = new OAuth2Client();

  constructor(private readonly configuration: GmailConfiguration) {}

  async verify(request: IncomingMessage): Promise<GmailPushNotification> {
    try {
      const intake = this.configuration.intake;
      if (intake.mode !== "push") throw new GmailPushError();
      const authorization = request.headers.authorization;
      if (!authorization?.startsWith("Bearer ")) throw new GmailPushError();
      const token = authorization.slice("Bearer ".length).trim();
      const ticket = await this.oauth.verifyIdToken({
        idToken: token,
        audience: intake.audience,
      });
      const payload = ticket.getPayload();
      if (
        payload?.email_verified !== true
        || payload.email?.toLowerCase() !== intake.serviceAccountEmail
      ) throw new GmailPushError();

      const envelope = envelopeSchema.parse(await this.readJson(request));
      const decoded = Buffer.from(envelope.message.data, "base64").toString("utf8");
      const notification = notificationSchema.parse(JSON.parse(decoded));
      if (notification.emailAddress.toLowerCase() !== this.configuration.mailboxAddress) {
        throw new GmailPushError();
      }
      return {
        providerEventId: envelope.message.messageId,
        historyId: notification.historyId,
        publishedAt: envelope.message.publishTime,
      };
    } catch (error) {
      if (error instanceof GmailPushError) throw error;
      throw new GmailPushError();
    }
  }

  private async readJson(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const bytes = chunk as Buffer;
      size += bytes.length;
      if (size > MAX_PUSH_BYTES) throw new GmailPushError();
      chunks.push(bytes);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
}
