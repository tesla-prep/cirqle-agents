import { connectTemporalClient, type TemporalClientConnection } from "@cirqle/orchestration";

import type { InvoiceEmailConfiguration } from "./config.js";
import { GmailAdapter } from "./gmail-adapter.js";
import { GmailPushVerifier } from "./gmail-push.js";
import { ReadinessState } from "./readiness.js";
import { GBrainInvoiceClient, InvoiceAgentClient } from "./service-clients.js";
import { StatusCallbackVerifier } from "./status-callback.js";
import { TelegramAdapter } from "./telegram-adapter.js";
import { TelegramWebhookApplication } from "./telegram-webhook.js";
import { InvoiceEmailTemporalClient } from "./temporal/client.js";

const READINESS_PROBE_INTERVAL_MS = 30_000;

export class InvoiceEmailRuntime {
  readonly gmail: GmailAdapter;
  readonly telegram: TelegramAdapter;
  readonly gbrain: GBrainInvoiceClient;
  readonly invoiceAgent: InvoiceAgentClient;
  readonly gmailPush: GmailPushVerifier;
  readonly statusCallbacks: StatusCallbackVerifier;
  readonly readiness = new ReadinessState(["temporal", "gbrain", "invoice_agent", "gmail", "telegram"]);
  temporalCommands?: InvoiceEmailTemporalClient;
  telegramWebhook?: TelegramWebhookApplication;
  private temporal?: TemporalClientConnection;
  private readinessTimer?: NodeJS.Timeout;

  constructor(readonly configuration: InvoiceEmailConfiguration) {
    this.gmail = new GmailAdapter(configuration.gmail);
    this.telegram = new TelegramAdapter(configuration.telegram);
    this.gbrain = new GBrainInvoiceClient(configuration.gbrain);
    this.invoiceAgent = new InvoiceAgentClient(configuration.invoiceAgent);
    this.gmailPush = new GmailPushVerifier(configuration.gmail);
    this.statusCallbacks = new StatusCallbackVerifier(configuration);
  }

  async start(): Promise<void> {
    this.temporal = await connectTemporalClient(this.configuration.temporal);
    this.temporalCommands = new InvoiceEmailTemporalClient(
      this.temporal.client,
      this.configuration,
    );
    this.telegramWebhook = new TelegramWebhookApplication(
      this.configuration,
      this.gbrain,
      this.temporalCommands,
    );
    this.readiness.set("temporal", true);
    if (this.configuration.features.ingress && this.configuration.gmail.intake.mode === "push") {
      await this.gmail.ensureWatch();
    }
    await this.probe();
    this.readinessTimer = setInterval(() => void this.probe(), READINESS_PROBE_INTERVAL_MS);
    this.readinessTimer.unref();
  }

  async close(): Promise<void> {
    if (this.readinessTimer) clearInterval(this.readinessTimer);
    this.readiness.set("temporal", false);
    await Promise.allSettled([
      this.gmail.close(),
      this.telegram.close(),
      this.temporal?.close() ?? Promise.resolve(),
    ]);
  }

  private async probe(): Promise<void> {
    await Promise.all([
      this.probeOne("gbrain", () => this.gbrain.preflight()),
      this.probeOne("invoice_agent", () => this.invoiceAgent.preflight()),
      this.probeOne("gmail", () => this.gmail.preflight()),
      this.probeOne("telegram", () => this.telegram.preflight()),
    ]);
  }

  private async probeOne(name: "gbrain" | "invoice_agent" | "gmail" | "telegram", probe: () => Promise<void>): Promise<void> {
    try {
      await probe();
      this.readiness.set(name, true);
    } catch {
      this.readiness.set(name, false);
    }
  }
}
