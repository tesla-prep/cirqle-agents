import { OAuth2Client } from "google-auth-library";
import { z } from "zod";

import type { GmailConfiguration } from "./config.js";
import type { EmailMessage, EmailProvider, EmailReply } from "./ports.js";

const gmailProfileSchema = z.object({
  emailAddress: z.email(),
  historyId: z.string().min(1),
}).passthrough();

class GmailAdapterError extends Error {
  constructor() {
    super("Gmail adapter is unavailable.");
    this.name = "GmailAdapterError";
  }
}

export class GmailAdapter implements EmailProvider {
  private readonly oauth: OAuth2Client;

  constructor(private readonly configuration: GmailConfiguration) {
    this.oauth = new OAuth2Client(
      configuration.clientId,
      configuration.clientSecret,
    );
    this.oauth.setCredentials({ refresh_token: configuration.refreshToken });
  }

  async preflight(): Promise<void> {
    try {
      const response = await this.authorizedFetch(
        `/gmail/v1/users/${encodeURIComponent(this.configuration.userId)}/profile`,
      );
      const profile = gmailProfileSchema.parse(await response.json());
      if (profile.emailAddress.toLowerCase() !== this.configuration.mailboxAddress) {
        throw new GmailAdapterError();
      }
    } catch (error) {
      if (error instanceof GmailAdapterError) throw error;
      throw new GmailAdapterError();
    }
  }

  async loadMessage(messageId: string): Promise<EmailMessage> {
    void messageId;
    throw new GmailAdapterError();
  }

  async loadAttachment(messageId: string, attachmentId: string): Promise<Buffer> {
    void messageId;
    void attachmentId;
    throw new GmailAdapterError();
  }

  async sendReply(reply: EmailReply): Promise<{ providerMessageId: string }> {
    void reply;
    throw new GmailAdapterError();
  }

  async close(): Promise<void> {
    // OAuth2Client owns no persistent socket or timer.
  }

  private async authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.oauth.getAccessToken();
    if (!token.token) throw new GmailAdapterError();
    const response = await fetch(new URL(path, "https://gmail.googleapis.com"), {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers).entries()),
        authorization: `Bearer ${token.token}`,
      },
      signal: AbortSignal.timeout(this.configuration.timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GmailAdapterError();
    }
    return response;
  }
}
