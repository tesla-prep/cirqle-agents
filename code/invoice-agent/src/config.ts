import { createHash } from "node:crypto";

import type { TemporalConnectionConfiguration } from "@cirqle/orchestration";
import { z } from "zod";

const positiveInteger = z.coerce.number().int().positive();
const MAX_INVOICE_MEDIA_BYTES = 10 * 1024 * 1024;
// An MCP caller has to inline an attachment as base64 inside a tool argument,
// which lands in the calling model's context. 256 KB of PDF is already ~90k
// tokens there, so the ceiling is a context budget, not a transport limit.
const MAX_MCP_ATTACHMENT_BYTES = 256 * 1024;
const MIN_MCP_ACTOR_TOKEN_CHARACTERS = 32;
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
const featureFlag = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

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
  GBRAIN_MODEL_BASE_URL: serviceUrl,
  GBRAIN_MODEL_NAME: z.string().trim().min(1).default("codex"),
  GBRAIN_MODEL_AUTH_TOKEN_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_MODEL_AUTH_TOKEN"),
  CONVERSATION_MAX_TURNS: positiveInteger.max(8).default(2),
  CONVERSATION_TIMEOUT_MS: positiveInteger.max(60_000).default(20_000),
  MAX_TEXT_CHARACTERS: positiveInteger.max(100_000).default(20_000),
  MAX_MEDIA_BYTES: positiveInteger
    .max(MAX_INVOICE_MEDIA_BYTES)
    .default(MAX_INVOICE_MEDIA_BYTES),
  GBRAIN_TIMEOUT_MS: positiveInteger.default(30_000),
  INVOICE_IDLE_TIMEOUT_MS: positiveInteger.default(30 * 24 * 60 * 60 * 1_000),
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
  MAX_MODEL_TURNS: positiveInteger.default(8),
  MCP_TIMEOUT_MS: positiveInteger.default(120_000),
  RUN_TIMEOUT_MS: positiveInteger.default(180_000),
  GBRAIN_TIMEOUT_MS: positiveInteger.default(30_000),
  MAX_CONCURRENT_ACTIVITIES: positiveInteger.default(2),
  INVOICE_WORKER_HEALTH_FILE: z.string().trim().min(1).optional(),
});

const mcpActorIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

const mcpIngressEnvironmentSchema = temporalEnvironmentSchema.extend({
  GBRAIN_URL: serviceUrl,
  GBRAIN_MCP_INGRESS_CLIENT_ID: gbrainClientId,
  GBRAIN_MCP_INGRESS_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_MCP_INGRESS_CLIENT_SECRET"),
  MCP_INGRESS_HOST: z.string().trim().min(1).default("127.0.0.1"),
  MCP_INGRESS_PORT: positiveInteger.max(65_535).default(8790),
  MCP_INGRESS_ACTOR_TOKENS: z.string().trim().min(1),
  MCP_INGRESS_ACCESS_REGISTRY_DATABASE_URL: z.string().trim().min(1).optional(),
  MCP_INGRESS_MAX_ATTACHMENT_BYTES: positiveInteger
    .max(MAX_MCP_ATTACHMENT_BYTES)
    .default(MAX_MCP_ATTACHMENT_BYTES),
  MCP_INGRESS_STATUS_WAIT_MS: positiveInteger.max(25_000).default(25_000),
  MAX_TEXT_CHARACTERS: positiveInteger.max(100_000).default(20_000),
  GBRAIN_TIMEOUT_MS: positiveInteger.default(30_000),
  INVOICE_IDLE_TIMEOUT_MS: positiveInteger.default(30 * 24 * 60 * 60 * 1_000),
  JEFF_API_ENABLED: featureFlag,
  JEFF_OAUTH_CLIENT_IDS: z.string().trim().default(""),
  INVOICE_STATUS_REPORTER_OAUTH_CLIENT_IDS: z.string().trim().default(""),
  JEFF_MAX_ATTACHMENT_BYTES: positiveInteger
    .max(MAX_INVOICE_MEDIA_BYTES)
    .default(MAX_INVOICE_MEDIA_BYTES),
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
  gbrainModelBaseUrl: string;
  gbrainModelName: string;
  gbrainModelAuthToken: string;
  limits: {
    maxTextCharacters: number;
    maxMediaBytes: number;
    workflowIdleTimeoutMs: number;
    conversationMaxTurns: number;
    conversationTimeoutMs: number;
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
  healthFilePath?: string;
  limits: {
    maxModelTurns: number;
    mcpTimeoutMs: number;
    runTimeoutMs: number;
    maxConcurrentActivities: number;
  };
}

export interface InvoiceMcpIngressConfiguration {
  temporal: TemporalConfiguration;
  invoiceApi: InvoiceApiConfiguration;
  http: { host: string; port: number };
  /** Keyed by SHA-256 of the bearer token so no raw token is held in memory. */
  actorIdByTokenHash: ReadonlyMap<string, string>;
  jeff: {
    enabled: boolean;
    clientIds: ReadonlySet<string>;
    statusReporterClientIds: ReadonlySet<string>;
    maxAttachmentBytes: number;
  };
  accessRegistryDatabaseUrl?: string;
  limits: {
    maxTextCharacters: number;
    maxAttachmentBytes: number;
    statusWaitMs: number;
    workflowIdleTimeoutMs: number;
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

function parseMcpActorTokens(value: string): ReadonlyMap<string, string> {
  const actorIdByTokenHash = new Map<string, string>();

  for (const entry of value.split(",")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      throw new InvoiceAgentConfigurationError(
        "MCP_INGRESS_ACTOR_TOKENS must contain comma-separated actorId=token pairs.",
      );
    }
    const actorId = mcpActorIdSchema.parse(entry.slice(0, separator));
    const token = entry.slice(separator + 1).trim();
    if (token.length < MIN_MCP_ACTOR_TOKEN_CHARACTERS) {
      throw new InvoiceAgentConfigurationError(
        `MCP ingress token for ${actorId} is shorter than ${MIN_MCP_ACTOR_TOKEN_CHARACTERS} characters.`,
      );
    }
    const tokenHash = createHash("sha256").update(token).digest("hex");
    if (actorIdByTokenHash.has(tokenHash)) {
      throw new InvoiceAgentConfigurationError(
        "MCP_INGRESS_ACTOR_TOKENS reuses one token for more than one actor.",
      );
    }
    actorIdByTokenHash.set(tokenHash, actorId);
  }

  return actorIdByTokenHash;
}

function parseGbrainClientIds(value: string): ReadonlySet<string> {
  if (value.length === 0) return new Set();
  return new Set(value.split(",").map((item) => gbrainClientId.parse(item.trim())));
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
      gbrainModelBaseUrl: parsed.GBRAIN_MODEL_BASE_URL,
      gbrainModelName: parsed.GBRAIN_MODEL_NAME,
      gbrainModelAuthToken: readSecretReference(
        environment,
        parsed.GBRAIN_MODEL_AUTH_TOKEN_ENV,
      ),
      limits: {
        maxTextCharacters: parsed.MAX_TEXT_CHARACTERS,
        maxMediaBytes: parsed.MAX_MEDIA_BYTES,
        workflowIdleTimeoutMs: parsed.INVOICE_IDLE_TIMEOUT_MS,
        conversationMaxTurns: parsed.CONVERSATION_MAX_TURNS,
        conversationTimeoutMs: parsed.CONVERSATION_TIMEOUT_MS,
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

export function readInvoiceMcpIngressConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): InvoiceMcpIngressConfiguration {
  try {
    const parsed = mcpIngressEnvironmentSchema.parse(environment);

    const jeffClientIds = parseGbrainClientIds(parsed.JEFF_OAUTH_CLIENT_IDS);
    const statusReporterClientIds = parseGbrainClientIds(
      parsed.INVOICE_STATUS_REPORTER_OAUTH_CLIENT_IDS,
    );
    if (parsed.JEFF_API_ENABLED && jeffClientIds.size === 0) {
      throw new InvoiceAgentConfigurationError(
        "JEFF_OAUTH_CLIENT_IDS is required when the Jeff API is enabled.",
      );
    }
    if (parsed.JEFF_API_ENABLED && statusReporterClientIds.size === 0) {
      throw new InvoiceAgentConfigurationError(
        "INVOICE_STATUS_REPORTER_OAUTH_CLIENT_IDS is required when the Jeff API is enabled.",
      );
    }
    if (
      [...jeffClientIds].some(clientId => statusReporterClientIds.has(clientId))
      || jeffClientIds.has(parsed.GBRAIN_MCP_INGRESS_CLIENT_ID)
      || statusReporterClientIds.has(parsed.GBRAIN_MCP_INGRESS_CLIENT_ID)
    ) {
      throw new InvoiceAgentConfigurationError(
        "Jeff, status reporter, and Invoice Agent processor OAuth identities must be distinct.",
      );
    }

    return {
      temporal: temporalConfiguration(parsed),
      invoiceApi: {
        baseUrl: parsed.GBRAIN_URL,
        clientId: parsed.GBRAIN_MCP_INGRESS_CLIENT_ID,
        clientSecret: readSecretReference(
          environment,
          parsed.GBRAIN_MCP_INGRESS_CLIENT_SECRET_ENV,
        ),
        scope: "invoice",
        timeoutMs: parsed.GBRAIN_TIMEOUT_MS,
      },
      http: { host: parsed.MCP_INGRESS_HOST, port: parsed.MCP_INGRESS_PORT },
      actorIdByTokenHash: parseMcpActorTokens(parsed.MCP_INGRESS_ACTOR_TOKENS),
      jeff: {
        enabled: parsed.JEFF_API_ENABLED,
        clientIds: jeffClientIds,
        statusReporterClientIds,
        maxAttachmentBytes: parsed.JEFF_MAX_ATTACHMENT_BYTES,
      },
      ...(parsed.MCP_INGRESS_ACCESS_REGISTRY_DATABASE_URL
        ? { accessRegistryDatabaseUrl: parsed.MCP_INGRESS_ACCESS_REGISTRY_DATABASE_URL }
        : {}),
      limits: {
        maxTextCharacters: parsed.MAX_TEXT_CHARACTERS,
        maxAttachmentBytes: parsed.MCP_INGRESS_MAX_ATTACHMENT_BYTES,
        statusWaitMs: parsed.MCP_INGRESS_STATUS_WAIT_MS,
        workflowIdleTimeoutMs: parsed.INVOICE_IDLE_TIMEOUT_MS,
      },
    };
  } catch (error) {
    if (error instanceof InvoiceAgentConfigurationError) {
      throw error;
    }
    throw new InvoiceAgentConfigurationError(
      "Invoice MCP ingress deployment configuration is invalid.",
    );
  }
}
