import type { TemporalConnectionConfiguration } from "@cirqle/orchestration";
import { z } from "zod";

import type { PaymentDraftProvider } from "./payment-draft-domain.js";

const positiveInteger = z.coerce.number().int().positive();
const MAX_INVOICE_MEDIA_BYTES = 10 * 1024 * 1024;
const temporalName = z.string().trim().min(1).regex(/^[A-Za-z0-9._-]+$/);
const temporalAddress = z.string().trim().regex(/^[A-Za-z0-9.-]+:[0-9]+$/);
const gbrainClientId = z.string().trim().regex(/^gbrain_cl_[a-f0-9]{64}$/);
const telegramBotToken = z.string().trim().regex(/^[0-9]+:[A-Za-z0-9_-]+$/);
const serviceUrl = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1"))
  );
});
const booleanFlag = z.enum(["true", "false"]).transform((value) => value === "true");
const paymentDraftProviderFlags = {
  PAYMENT_DRAFT_REVOLUT_ENABLED: booleanFlag.default(true),
  PAYMENT_DRAFT_MERCURY_ENABLED: booleanFlag.default(false),
  PAYMENT_DRAFT_WISE_ENABLED: booleanFlag.default(false),
};

const temporalEnvironmentSchema = z.object({
  TEMPORAL_ADDRESS: temporalAddress,
  TEMPORAL_NAMESPACE: temporalName,
  TEMPORAL_API_KEY: z.string().trim().min(1).optional(),
  TEMPORAL_INVOICE_TASK_QUEUE: temporalName.default("invoice-v1"),
  TEMPORAL_RPC_TIMEOUT_MS: positiveInteger.default(10_000),
});

const ingressEnvironmentSchema = temporalEnvironmentSchema.extend({
  TELEGRAM_BOT_TOKEN: telegramBotToken,
  TELEGRAM_ALLOWED_USER_IDS: z.string().trim().min(1),
  GBRAIN_URL: serviceUrl,
  GBRAIN_INGRESS_CLIENT_ID: gbrainClientId,
  GBRAIN_INGRESS_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_INGRESS_CLIENT_SECRET"),
  MAX_TEXT_CHARACTERS: positiveInteger.max(100_000).default(20_000),
  MAX_MEDIA_BYTES: positiveInteger
    .max(MAX_INVOICE_MEDIA_BYTES)
    .default(MAX_INVOICE_MEDIA_BYTES),
  GBRAIN_TIMEOUT_MS: positiveInteger.default(30_000),
  INVOICE_IDLE_TIMEOUT_MS: positiveInteger.default(30 * 24 * 60 * 60 * 1_000),
  ...paymentDraftProviderFlags,
});

const workerEnvironmentSchema = temporalEnvironmentSchema.extend({
  TELEGRAM_BOT_TOKEN: telegramBotToken,
  GBRAIN_URL: serviceUrl,
  GBRAIN_WORKER_CLIENT_ID: gbrainClientId,
  GBRAIN_WORKER_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_WORKER_CLIENT_SECRET"),
  GBRAIN_MODEL_BASE_URL: serviceUrl,
  GBRAIN_MODEL_NAME: z.string().trim().min(1).default("codex"),
  GBRAIN_MODEL_AUTH_TOKEN_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_MODEL_AUTH_TOKEN"),
  GBRAIN_MCP_URL: serviceUrl,
  INVOICE_MCP_URL: serviceUrl,
  GBRAIN_MCP_CLIENT_ID: gbrainClientId,
  GBRAIN_MCP_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_MCP_CLIENT_SECRET"),
  INVOICE_MCP_CLIENT_ID: gbrainClientId,
  INVOICE_MCP_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("INVOICE_MCP_CLIENT_SECRET"),
  PAYMENT_DRAFT_MCP_URL: serviceUrl,
  PAYMENT_DRAFT_MCP_CLIENT_ID: gbrainClientId,
  PAYMENT_DRAFT_MCP_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("PAYMENT_DRAFT_MCP_CLIENT_SECRET"),
  ...paymentDraftProviderFlags,
  MAX_MODEL_TURNS: positiveInteger.default(8),
  MCP_TIMEOUT_MS: positiveInteger.default(30_000),
  RUN_TIMEOUT_MS: positiveInteger.default(180_000),
  GBRAIN_TIMEOUT_MS: positiveInteger.default(30_000),
  MAX_CONCURRENT_ACTIVITIES: positiveInteger.default(2),
  INVOICE_WORKER_HEALTH_FILE: z.string().trim().min(1).optional(),
});

const telegramUserIdSchema = z.coerce.number().int().positive();

export interface TemporalConfiguration extends TemporalConnectionConfiguration {
  invoiceTaskQueue: string;
}

export interface InvoiceApiConfiguration {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  scope: "invoice";
  timeoutMs: number;
}

export interface InvoiceIngressConfiguration {
  telegramBotToken: string;
  allowedTelegramUserIds: ReadonlySet<number>;
  temporal: TemporalConfiguration;
  invoiceApi: InvoiceApiConfiguration;
  enabledPaymentDraftProviders: ReadonlySet<PaymentDraftProvider>;
  limits: {
    maxTextCharacters: number;
    maxMediaBytes: number;
    workflowIdleTimeoutMs: number;
  };
}

export interface InvoiceWorkerConfiguration {
  telegramBotToken: string;
  temporal: TemporalConfiguration;
  invoiceApi: InvoiceApiConfiguration;
  gbrainModelBaseUrl: string;
  gbrainModelName: string;
  gbrainModelAuthToken: string;
  gbrainMcpUrl: string;
  invoiceMcpUrl: string;
  gbrainMcpClientId: string;
  gbrainMcpClientSecret: string;
  invoiceMcpClientId: string;
  invoiceMcpClientSecret: string;
  paymentDraftMcpUrl: string;
  paymentDraftMcpClientId: string;
  paymentDraftMcpClientSecret: string;
  enabledPaymentDraftProviders: ReadonlySet<PaymentDraftProvider>;
  healthFilePath?: string;
  limits: {
    maxModelTurns: number;
    mcpTimeoutMs: number;
    runTimeoutMs: number;
    maxConcurrentActivities: number;
  };
}

export class InvoiceAgentConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvoiceAgentConfigurationError";
  }
}

function readSecretReference(
  environment: NodeJS.ProcessEnv,
  reference: string,
): string {
  const value = environment[reference]?.trim();

  if (!value) {
    throw new InvoiceAgentConfigurationError(
      `Configuration references a missing deployment secret: ${reference}.`,
    );
  }

  return value;
}

function parseTelegramAllowlist(value: string): ReadonlySet<number> {
  const parsed = value.split(",").map((item) =>
    telegramUserIdSchema.parse(item.trim()),
  );
  const allowlist = new Set(parsed);

  if (allowlist.size === 0) {
    throw new InvoiceAgentConfigurationError(
      "TELEGRAM_ALLOWED_USER_IDS must contain at least one Telegram user ID.",
    );
  }

  return allowlist;
}

function temporalConfiguration(parsed: {
  TEMPORAL_ADDRESS: string;
  TEMPORAL_NAMESPACE: string;
  TEMPORAL_API_KEY?: string | undefined;
  TEMPORAL_INVOICE_TASK_QUEUE: string;
  TEMPORAL_RPC_TIMEOUT_MS: number;
}): TemporalConfiguration {
  return {
    address: parsed.TEMPORAL_ADDRESS,
    namespace: parsed.TEMPORAL_NAMESPACE,
    ...(parsed.TEMPORAL_API_KEY ? { apiKey: parsed.TEMPORAL_API_KEY } : {}),
    invoiceTaskQueue: parsed.TEMPORAL_INVOICE_TASK_QUEUE,
    rpcTimeoutMs: parsed.TEMPORAL_RPC_TIMEOUT_MS,
  };
}

function enabledPaymentDraftProviders(parsed: {
  PAYMENT_DRAFT_REVOLUT_ENABLED: boolean;
  PAYMENT_DRAFT_MERCURY_ENABLED: boolean;
  PAYMENT_DRAFT_WISE_ENABLED: boolean;
}): ReadonlySet<PaymentDraftProvider> {
  return new Set([
    ...(parsed.PAYMENT_DRAFT_REVOLUT_ENABLED ? ["revolut" as const] : []),
    ...(parsed.PAYMENT_DRAFT_MERCURY_ENABLED ? ["mercury" as const] : []),
    ...(parsed.PAYMENT_DRAFT_WISE_ENABLED ? ["wise" as const] : []),
  ]);
}

export function readInvoiceIngressConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): InvoiceIngressConfiguration {
  try {
    const parsed = ingressEnvironmentSchema.parse(environment);

    return {
      telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
      allowedTelegramUserIds: parseTelegramAllowlist(
        parsed.TELEGRAM_ALLOWED_USER_IDS,
      ),
      temporal: temporalConfiguration(parsed),
      invoiceApi: {
        baseUrl: parsed.GBRAIN_URL,
        clientId: parsed.GBRAIN_INGRESS_CLIENT_ID,
        clientSecret: readSecretReference(
          environment,
          parsed.GBRAIN_INGRESS_CLIENT_SECRET_ENV,
        ),
        scope: "invoice",
        timeoutMs: parsed.GBRAIN_TIMEOUT_MS,
      },
      enabledPaymentDraftProviders: enabledPaymentDraftProviders(parsed),
      limits: {
        maxTextCharacters: parsed.MAX_TEXT_CHARACTERS,
        maxMediaBytes: parsed.MAX_MEDIA_BYTES,
        workflowIdleTimeoutMs: parsed.INVOICE_IDLE_TIMEOUT_MS,
      },
    };
  } catch (error) {
    if (error instanceof InvoiceAgentConfigurationError) {
      throw error;
    }
    throw new InvoiceAgentConfigurationError(
      "Invoice ingress deployment configuration is invalid.",
    );
  }
}

export function readInvoiceWorkerConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): InvoiceWorkerConfiguration {
  try {
    const parsed = workerEnvironmentSchema.parse(environment);

    return {
      telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
      temporal: temporalConfiguration(parsed),
      invoiceApi: {
        baseUrl: parsed.GBRAIN_URL,
        clientId: parsed.GBRAIN_WORKER_CLIENT_ID,
        clientSecret: readSecretReference(
          environment,
          parsed.GBRAIN_WORKER_CLIENT_SECRET_ENV,
        ),
        scope: "invoice",
        timeoutMs: parsed.GBRAIN_TIMEOUT_MS,
      },
      gbrainModelBaseUrl: parsed.GBRAIN_MODEL_BASE_URL,
      gbrainModelName: parsed.GBRAIN_MODEL_NAME,
      gbrainModelAuthToken: readSecretReference(
        environment,
        parsed.GBRAIN_MODEL_AUTH_TOKEN_ENV,
      ),
      gbrainMcpUrl: parsed.GBRAIN_MCP_URL,
      invoiceMcpUrl: parsed.INVOICE_MCP_URL,
      gbrainMcpClientId: parsed.GBRAIN_MCP_CLIENT_ID,
      gbrainMcpClientSecret: readSecretReference(
        environment,
        parsed.GBRAIN_MCP_CLIENT_SECRET_ENV,
      ),
      invoiceMcpClientId: parsed.INVOICE_MCP_CLIENT_ID,
      invoiceMcpClientSecret: readSecretReference(
        environment,
        parsed.INVOICE_MCP_CLIENT_SECRET_ENV,
      ),
      paymentDraftMcpUrl: parsed.PAYMENT_DRAFT_MCP_URL,
      paymentDraftMcpClientId: parsed.PAYMENT_DRAFT_MCP_CLIENT_ID,
      paymentDraftMcpClientSecret: readSecretReference(
        environment,
        parsed.PAYMENT_DRAFT_MCP_CLIENT_SECRET_ENV,
      ),
      enabledPaymentDraftProviders: enabledPaymentDraftProviders(parsed),
      ...(parsed.INVOICE_WORKER_HEALTH_FILE
        ? { healthFilePath: parsed.INVOICE_WORKER_HEALTH_FILE }
        : {}),
      limits: {
        maxModelTurns: parsed.MAX_MODEL_TURNS,
        mcpTimeoutMs: parsed.MCP_TIMEOUT_MS,
        runTimeoutMs: parsed.RUN_TIMEOUT_MS,
        maxConcurrentActivities: parsed.MAX_CONCURRENT_ACTIVITIES,
      },
    };
  } catch (error) {
    if (error instanceof InvoiceAgentConfigurationError) {
      throw error;
    }
    throw new InvoiceAgentConfigurationError(
      "Invoice Worker deployment configuration is invalid.",
    );
  }
}
