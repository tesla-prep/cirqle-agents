import type { TemporalConnectionConfiguration } from "@cirqle/orchestration";
import { z } from "zod";

const positiveInteger = z.coerce.number().int().positive();
const serviceUrl = z.url().refine(value => {
  const url = new URL(value);
  return url.protocol === "https:" || (
    url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)
  );
});
const temporalName = z.string().trim().min(1).regex(/^[A-Za-z0-9._-]+$/);
const temporalAddress = z.string().trim().regex(/^[A-Za-z0-9.-]+:[0-9]+$/);
const gbrainClientId = z.string().trim().regex(/^gbrain_cl_[a-f0-9]{64}$/);
const opaqueId = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const environmentName = z.string().trim().regex(/^[A-Z][A-Z0-9_]*$/);
const telegramBotToken = z.string().trim().regex(/^[0-9]+:[A-Za-z0-9_-]+$/);
const telegramId = z.coerce.number().int();
const featureFlag = z.enum(["true", "false"]).default("false").transform(value => value === "true");
const gmailTopic = z.string().trim().regex(/^projects\/[A-Za-z0-9._:-]+\/topics\/[A-Za-z0-9._:-]+$/);
const googleServiceAccountEmail = z.email().refine(value => value.endsWith(".gserviceaccount.com"));
const isoDate = z.iso.date();

const environmentSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  INVOICE_EMAIL_HOST: z.string().trim().min(1).default("127.0.0.1"),
  INVOICE_EMAIL_PORT: positiveInteger.max(65_535).default(8791),
  INVOICE_EMAIL_PUBLIC_URL: serviceUrl,

  GMAIL_MAILBOX_ADDRESS: z.email(),
  GMAIL_USER_ID: z.string().trim().min(1).default("me"),
  GMAIL_CLIENT_ID: z.string().trim().min(1).max(500),
  GMAIL_CLIENT_SECRET_ENV: environmentName.default("GMAIL_CLIENT_SECRET"),
  GMAIL_REFRESH_TOKEN_ENV: environmentName.default("GMAIL_REFRESH_TOKEN"),
  GMAIL_PUBSUB_TOPIC: gmailTopic,
  GMAIL_PUBSUB_AUDIENCE: serviceUrl,
  GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL: googleServiceAccountEmail,

  JEFF_TELEGRAM_BOT_TOKEN_ENV: environmentName.default("JEFF_TELEGRAM_BOT_TOKEN"),
  JEFF_TELEGRAM_EMPLOYEE_CHAT_ID: telegramId,
  JEFF_TELEGRAM_FINANCE_CHAT_ID: telegramId,
  JEFF_TELEGRAM_EMPLOYEE_USER_IDS: z.string().trim().min(1),
  JEFF_TELEGRAM_FINANCE_APPROVER_USER_IDS: z.string().trim().min(1),

  GBRAIN_URL: serviceUrl,
  GBRAIN_INVOICE_EMAIL_CLIENT_ID: gbrainClientId,
  GBRAIN_INVOICE_EMAIL_CLIENT_SECRET_ENV: environmentName.default("GBRAIN_INVOICE_EMAIL_CLIENT_SECRET"),

  INVOICE_AGENT_URL: serviceUrl,
  INVOICE_AGENT_CLIENT_ID: opaqueId,
  INVOICE_AGENT_CLIENT_SECRET_ENV: environmentName.default("INVOICE_AGENT_CLIENT_SECRET"),

  JEFF_CALLBACK_PUBLIC_URL: serviceUrl,
  JEFF_CALLBACK_SIGNING_KEY_ENV: environmentName.default("JEFF_CALLBACK_SIGNING_KEY"),

  TEMPORAL_ADDRESS: temporalAddress,
  TEMPORAL_NAMESPACE: temporalName,
  TEMPORAL_API_KEY: z.string().trim().min(1).optional(),
  TEMPORAL_INVOICE_EMAIL_TASK_QUEUE: temporalName.default("invoice-email-v1"),
  TEMPORAL_INVOICE_EMAIL_SCHEDULE_TASK_QUEUE: temporalName.default("invoice-email-schedule-v1"),
  TEMPORAL_RPC_TIMEOUT_MS: positiveInteger.default(10_000),

  JEFF_BUSINESS_TIME_ZONE: z.string().trim().min(1),
  JEFF_BUSINESS_HOLIDAYS: z.string().trim().default(""),

  JEFF_INGRESS_ENABLED: featureFlag,
  JEFF_CALLBACKS_ENABLED: featureFlag,
  JEFF_OUTBOUND_ENABLED: featureFlag,
  JEFF_LINKED_INVOICE_FETCH_ENABLED: featureFlag,

  JEFF_GMAIL_MAX_MESSAGE_BYTES: positiveInteger.max(25 * 1024 * 1024).default(15 * 1024 * 1024),
  JEFF_MAX_ATTACHMENT_BYTES: positiveInteger.max(10 * 1024 * 1024).default(10 * 1024 * 1024),
  JEFF_MAX_ATTACHMENTS_PER_MESSAGE: positiveInteger.max(25).default(10),
  JEFF_MAX_INVOICES_PER_MESSAGE: positiveInteger.max(25).default(10),
  JEFF_HTTP_TIMEOUT_MS: positiveInteger.max(120_000).default(30_000),
  JEFF_MAX_CONCURRENT_ACTIVITIES: positiveInteger.max(100).default(4),
  JEFF_WORKER_HEALTH_FILE: z.string().trim().min(1).optional(),
  JEFF_SCHEDULER_HEALTH_FILE: z.string().trim().min(1).optional(),
});

interface InvoiceEmailTemporalConfiguration extends TemporalConnectionConfiguration {
  taskQueue: string;
  scheduleTaskQueue: string;
}

export interface OAuthServiceConfiguration {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  scope: "invoice";
  timeoutMs: number;
}

export interface GmailConfiguration {
  mailboxAddress: string;
  userId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  pubsubTopic: string;
  pubsubAudience: string;
  pubsubServiceAccountEmail: string;
  timeoutMs: number;
}

export interface TelegramConfiguration {
  botToken: string;
  employeeChatId: number;
  financeChatId: number;
  employeeUserIds: ReadonlySet<number>;
  financeApproverUserIds: ReadonlySet<number>;
  timeoutMs: number;
}

export interface InvoiceEmailConfiguration {
  environment: "development" | "production" | "test";
  http: { host: string; port: number; publicUrl: string };
  gmail: GmailConfiguration;
  telegram: TelegramConfiguration;
  temporal: InvoiceEmailTemporalConfiguration;
  gbrain: OAuthServiceConfiguration;
  invoiceAgent: OAuthServiceConfiguration;
  callback: { publicUrl: string; signingKey: string };
  business: { timeZone: string; holidays: ReadonlySet<string> };
  features: {
    ingress: boolean;
    callbacks: boolean;
    outbound: boolean;
    linkedInvoiceFetch: boolean;
  };
  limits: {
    maxGmailMessageBytes: number;
    maxAttachmentBytes: number;
    maxAttachmentsPerMessage: number;
    maxInvoicesPerMessage: number;
    maxConcurrentActivities: number;
  };
  workerHealthFile?: string;
  schedulerHealthFile?: string;
}

export class InvoiceEmailConfigurationError extends Error {
  constructor() {
    super("Invoice Email Agent deployment configuration is invalid.");
    this.name = "InvoiceEmailConfigurationError";
  }
}

function readSecret(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new InvoiceEmailConfigurationError();
  return value;
}

function parseTelegramIds(value: string): ReadonlySet<number> {
  const values = value.split(",").map(item => telegramId.parse(item.trim()));
  const ids = new Set(values);
  if (ids.size === 0) throw new InvoiceEmailConfigurationError();
  return ids;
}

function parseHolidays(value: string): ReadonlySet<string> {
  if (value.length === 0) return new Set();
  return new Set(value.split(",").map(item => isoDate.parse(item.trim())));
}

function assertTimeZone(value: string): void {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format();
  } catch {
    throw new InvoiceEmailConfigurationError();
  }
}

function assertProductionUrl(value: string): void {
  if (new URL(value).protocol !== "https:") throw new InvoiceEmailConfigurationError();
}

function assertDistinctSecrets(values: readonly string[]): void {
  if (new Set(values).size !== values.length) throw new InvoiceEmailConfigurationError();
}

export function readInvoiceEmailConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): InvoiceEmailConfiguration {
  try {
    const parsed = environmentSchema.parse(environment);
    const gmailClientSecret = readSecret(environment, parsed.GMAIL_CLIENT_SECRET_ENV);
    const gmailRefreshToken = readSecret(environment, parsed.GMAIL_REFRESH_TOKEN_ENV);
    const telegramToken = telegramBotToken.parse(readSecret(environment, parsed.JEFF_TELEGRAM_BOT_TOKEN_ENV));
    const gbrainSecret = readSecret(environment, parsed.GBRAIN_INVOICE_EMAIL_CLIENT_SECRET_ENV);
    const invoiceAgentSecret = readSecret(environment, parsed.INVOICE_AGENT_CLIENT_SECRET_ENV);
    const callbackSigningKey = readSecret(environment, parsed.JEFF_CALLBACK_SIGNING_KEY_ENV);
    if (callbackSigningKey.length < 32) throw new InvoiceEmailConfigurationError();
    assertDistinctSecrets([
      gmailClientSecret,
      gmailRefreshToken,
      telegramToken,
      gbrainSecret,
      invoiceAgentSecret,
      callbackSigningKey,
    ]);
    if (parsed.JEFF_TELEGRAM_EMPLOYEE_CHAT_ID === parsed.JEFF_TELEGRAM_FINANCE_CHAT_ID) {
      throw new InvoiceEmailConfigurationError();
    }
    assertTimeZone(parsed.JEFF_BUSINESS_TIME_ZONE);
    if (parsed.NODE_ENV === "production") {
      for (const url of [
        parsed.INVOICE_EMAIL_PUBLIC_URL,
        parsed.GMAIL_PUBSUB_AUDIENCE,
        parsed.GBRAIN_URL,
        parsed.INVOICE_AGENT_URL,
        parsed.JEFF_CALLBACK_PUBLIC_URL,
      ]) assertProductionUrl(url);
    }
    const timeoutMs = parsed.JEFF_HTTP_TIMEOUT_MS;
    return {
      environment: parsed.NODE_ENV,
      http: {
        host: parsed.INVOICE_EMAIL_HOST,
        port: parsed.INVOICE_EMAIL_PORT,
        publicUrl: parsed.INVOICE_EMAIL_PUBLIC_URL,
      },
      gmail: {
        mailboxAddress: parsed.GMAIL_MAILBOX_ADDRESS.toLowerCase(),
        userId: parsed.GMAIL_USER_ID,
        clientId: parsed.GMAIL_CLIENT_ID,
        clientSecret: gmailClientSecret,
        refreshToken: gmailRefreshToken,
        pubsubTopic: parsed.GMAIL_PUBSUB_TOPIC,
        pubsubAudience: parsed.GMAIL_PUBSUB_AUDIENCE,
        pubsubServiceAccountEmail: parsed.GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL.toLowerCase(),
        timeoutMs,
      },
      telegram: {
        botToken: telegramToken,
        employeeChatId: parsed.JEFF_TELEGRAM_EMPLOYEE_CHAT_ID,
        financeChatId: parsed.JEFF_TELEGRAM_FINANCE_CHAT_ID,
        employeeUserIds: parseTelegramIds(parsed.JEFF_TELEGRAM_EMPLOYEE_USER_IDS),
        financeApproverUserIds: parseTelegramIds(parsed.JEFF_TELEGRAM_FINANCE_APPROVER_USER_IDS),
        timeoutMs,
      },
      temporal: {
        address: parsed.TEMPORAL_ADDRESS,
        namespace: parsed.TEMPORAL_NAMESPACE,
        ...(parsed.TEMPORAL_API_KEY ? { apiKey: parsed.TEMPORAL_API_KEY } : {}),
        rpcTimeoutMs: parsed.TEMPORAL_RPC_TIMEOUT_MS,
        taskQueue: parsed.TEMPORAL_INVOICE_EMAIL_TASK_QUEUE,
        scheduleTaskQueue: parsed.TEMPORAL_INVOICE_EMAIL_SCHEDULE_TASK_QUEUE,
      },
      gbrain: {
        baseUrl: parsed.GBRAIN_URL,
        clientId: parsed.GBRAIN_INVOICE_EMAIL_CLIENT_ID,
        clientSecret: gbrainSecret,
        scope: "invoice",
        timeoutMs,
      },
      invoiceAgent: {
        baseUrl: parsed.INVOICE_AGENT_URL,
        clientId: parsed.INVOICE_AGENT_CLIENT_ID,
        clientSecret: invoiceAgentSecret,
        scope: "invoice",
        timeoutMs,
      },
      callback: {
        publicUrl: parsed.JEFF_CALLBACK_PUBLIC_URL,
        signingKey: callbackSigningKey,
      },
      business: {
        timeZone: parsed.JEFF_BUSINESS_TIME_ZONE,
        holidays: parseHolidays(parsed.JEFF_BUSINESS_HOLIDAYS),
      },
      features: {
        ingress: parsed.JEFF_INGRESS_ENABLED,
        callbacks: parsed.JEFF_CALLBACKS_ENABLED,
        outbound: parsed.JEFF_OUTBOUND_ENABLED,
        linkedInvoiceFetch: parsed.JEFF_LINKED_INVOICE_FETCH_ENABLED,
      },
      limits: {
        maxGmailMessageBytes: parsed.JEFF_GMAIL_MAX_MESSAGE_BYTES,
        maxAttachmentBytes: parsed.JEFF_MAX_ATTACHMENT_BYTES,
        maxAttachmentsPerMessage: parsed.JEFF_MAX_ATTACHMENTS_PER_MESSAGE,
        maxInvoicesPerMessage: parsed.JEFF_MAX_INVOICES_PER_MESSAGE,
        maxConcurrentActivities: parsed.JEFF_MAX_CONCURRENT_ACTIVITIES,
      },
      ...(parsed.JEFF_WORKER_HEALTH_FILE ? { workerHealthFile: parsed.JEFF_WORKER_HEALTH_FILE } : {}),
      ...(parsed.JEFF_SCHEDULER_HEALTH_FILE ? { schedulerHealthFile: parsed.JEFF_SCHEDULER_HEALTH_FILE } : {}),
    };
  } catch (error) {
    if (error instanceof InvoiceEmailConfigurationError) throw error;
    throw new InvoiceEmailConfigurationError();
  }
}
