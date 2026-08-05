import { z } from "zod";

const positiveInteger = z.coerce.number().int().positive();
const MAX_INVOICE_MEDIA_BYTES = 10 * 1024 * 1024;

const temporalEnvironmentSchema = z.object({
  TEMPORAL_ADDRESS: z.string().trim().min(1),
  TEMPORAL_NAMESPACE: z.string().trim().min(1),
  TEMPORAL_API_KEY: z.string().trim().min(1).optional(),
  TEMPORAL_INVOICE_TASK_QUEUE: z.string().trim().min(1).default("invoice-v1"),
  TEMPORAL_RPC_TIMEOUT_MS: positiveInteger.default(10_000),
});

const ingressEnvironmentSchema = temporalEnvironmentSchema.extend({
  TELEGRAM_BOT_TOKEN: z.string().trim().min(1),
  TELEGRAM_ALLOWED_USER_IDS: z.string().trim().min(1),
  GBRAIN_SNAPSHOT_URL: z.url(),
  GBRAIN_SNAPSHOT_INGRESS_CLIENT_ID: z.string().trim().min(1),
  GBRAIN_SNAPSHOT_INGRESS_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_SNAPSHOT_INGRESS_CLIENT_SECRET"),
  MAX_TEXT_CHARACTERS: positiveInteger.max(100_000).default(20_000),
  MAX_MEDIA_BYTES: positiveInteger
    .max(MAX_INVOICE_MEDIA_BYTES)
    .default(MAX_INVOICE_MEDIA_BYTES),
  SNAPSHOT_TIMEOUT_MS: positiveInteger.default(30_000),
  INVOICE_IDLE_TIMEOUT_MS: positiveInteger.default(30 * 24 * 60 * 60 * 1_000),
});

const workerEnvironmentSchema = temporalEnvironmentSchema.extend({
  TELEGRAM_BOT_TOKEN: z.string().trim().min(1),
  GBRAIN_SNAPSHOT_URL: z.url(),
  GBRAIN_SNAPSHOT_WORKER_CLIENT_ID: z.string().trim().min(1),
  GBRAIN_SNAPSHOT_WORKER_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_SNAPSHOT_WORKER_CLIENT_SECRET"),
  GBRAIN_MODEL_BASE_URL: z.url(),
  GBRAIN_MODEL_NAME: z.string().trim().min(1).default("codex"),
  GBRAIN_MODEL_AUTH_TOKEN_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_MODEL_AUTH_TOKEN"),
  GBRAIN_MCP_URL: z.url(),
  INVOICE_MCP_URL: z.url(),
  GBRAIN_MCP_CLIENT_ID: z.string().trim().min(1),
  GBRAIN_MCP_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("GBRAIN_MCP_CLIENT_SECRET"),
  INVOICE_MCP_CLIENT_ID: z.string().trim().min(1),
  INVOICE_MCP_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("INVOICE_MCP_CLIENT_SECRET"),
  REVOLUT_DRAFT_MCP_URL: z.url(),
  REVOLUT_DRAFT_MCP_CLIENT_ID: z.string().trim().min(1),
  REVOLUT_DRAFT_MCP_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("REVOLUT_DRAFT_MCP_CLIENT_SECRET"),
  MAX_MODEL_TURNS: positiveInteger.default(8),
  MCP_TIMEOUT_MS: positiveInteger.default(30_000),
  RUN_TIMEOUT_MS: positiveInteger.default(180_000),
  SNAPSHOT_TIMEOUT_MS: positiveInteger.default(30_000),
  MAX_CONCURRENT_ACTIVITIES: positiveInteger.default(2),
  INVOICE_WORKER_HEALTH_FILE: z.string().trim().min(1).optional(),
});

const telegramUserIdSchema = z.coerce.number().int().positive();

export interface TemporalConfiguration {
  address: string;
  namespace: string;
  apiKey?: string;
  invoiceTaskQueue: string;
  rpcTimeoutMs: number;
}

export interface SnapshotClientConfiguration {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  scope: "durable_runs_ingress" | "durable_runs_worker";
  timeoutMs: number;
}

export interface InvoiceIngressConfiguration {
  telegramBotToken: string;
  allowedTelegramUserIds: ReadonlySet<number>;
  temporal: TemporalConfiguration;
  snapshot: SnapshotClientConfiguration;
  limits: {
    maxTextCharacters: number;
    maxMediaBytes: number;
    workflowIdleTimeoutMs: number;
  };
}

export interface InvoiceWorkerConfiguration {
  telegramBotToken: string;
  temporal: TemporalConfiguration;
  snapshot: SnapshotClientConfiguration;
  gbrainModelBaseUrl: string;
  gbrainModelName: string;
  gbrainModelAuthToken: string;
  gbrainMcpUrl: string;
  invoiceMcpUrl: string;
  gbrainMcpClientId: string;
  gbrainMcpClientSecret: string;
  invoiceMcpClientId: string;
  invoiceMcpClientSecret: string;
  revolutDraftMcpUrl: string;
  revolutDraftMcpClientId: string;
  revolutDraftMcpClientSecret: string;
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
      snapshot: {
        baseUrl: parsed.GBRAIN_SNAPSHOT_URL,
        clientId: parsed.GBRAIN_SNAPSHOT_INGRESS_CLIENT_ID,
        clientSecret: readSecretReference(
          environment,
          parsed.GBRAIN_SNAPSHOT_INGRESS_CLIENT_SECRET_ENV,
        ),
        scope: "durable_runs_ingress",
        timeoutMs: parsed.SNAPSHOT_TIMEOUT_MS,
      },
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
      snapshot: {
        baseUrl: parsed.GBRAIN_SNAPSHOT_URL,
        clientId: parsed.GBRAIN_SNAPSHOT_WORKER_CLIENT_ID,
        clientSecret: readSecretReference(
          environment,
          parsed.GBRAIN_SNAPSHOT_WORKER_CLIENT_SECRET_ENV,
        ),
        scope: "durable_runs_worker",
        timeoutMs: parsed.SNAPSHOT_TIMEOUT_MS,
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
      revolutDraftMcpUrl: parsed.REVOLUT_DRAFT_MCP_URL,
      revolutDraftMcpClientId: parsed.REVOLUT_DRAFT_MCP_CLIENT_ID,
      revolutDraftMcpClientSecret: readSecretReference(
        environment,
        parsed.REVOLUT_DRAFT_MCP_CLIENT_SECRET_ENV,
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
