import { z } from "zod";

const positiveInteger = z.coerce.number().int().positive();
const MAX_INVOICE_MEDIA_BYTES = 10 * 1024 * 1024;

const invoiceAgentEnvironmentSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().trim().min(1),
  TELEGRAM_ALLOWED_USER_IDS: z.string().trim().min(1),
  INVOICE_MCP_URL: z.url(),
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
  ATTACHMENT_UPLOAD_URL: z.url(),
  MAX_TEXT_CHARACTERS: positiveInteger.max(100_000).default(20_000),
  MAX_MEDIA_BYTES: positiveInteger
    .max(MAX_INVOICE_MEDIA_BYTES)
    .default(MAX_INVOICE_MEDIA_BYTES),
  MAX_QUEUE_SIZE: positiveInteger.default(20),
  MAX_CONCURRENT_RUNS: positiveInteger.default(2),
  MCP_TIMEOUT_MS: positiveInteger.default(30_000),
  RUN_TIMEOUT_MS: positiveInteger.default(180_000),
  CLARIFICATION_TTL_MS: positiveInteger.default(30 * 60 * 1000),
});

const telegramUserIdSchema = z.coerce.number().int().positive();

export interface InvoiceAgentConfiguration {
  telegramBotToken: string;
  allowedTelegramUserIds: ReadonlySet<number>;
  invoiceMcpUrl: string;
  invoiceMcpClientId: string;
  invoiceMcpClientSecret: string;
  revolutDraftMcpUrl: string;
  revolutDraftMcpClientId: string;
  revolutDraftMcpClientSecret: string;
  attachmentUploadUrl: string;
  limits: {
    maxTextCharacters: number;
    maxMediaBytes: number;
    maxQueueSize: number;
    maxConcurrentRuns: number;
    mcpTimeoutMs: number;
    runTimeoutMs: number;
    clarificationTtlMs: number;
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

export function readInvoiceAgentConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): InvoiceAgentConfiguration {
  try {
    const parsed = invoiceAgentEnvironmentSchema.parse(environment);

    return {
      telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
      allowedTelegramUserIds: parseTelegramAllowlist(
        parsed.TELEGRAM_ALLOWED_USER_IDS,
      ),
      invoiceMcpUrl: parsed.INVOICE_MCP_URL,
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
      attachmentUploadUrl: parsed.ATTACHMENT_UPLOAD_URL,
      limits: {
        maxTextCharacters: parsed.MAX_TEXT_CHARACTERS,
        maxMediaBytes: parsed.MAX_MEDIA_BYTES,
        maxQueueSize: parsed.MAX_QUEUE_SIZE,
        maxConcurrentRuns: parsed.MAX_CONCURRENT_RUNS,
        mcpTimeoutMs: parsed.MCP_TIMEOUT_MS,
        runTimeoutMs: parsed.RUN_TIMEOUT_MS,
        clarificationTtlMs: parsed.CLARIFICATION_TTL_MS,
      },
    };
  } catch (error) {
    if (error instanceof InvoiceAgentConfigurationError) {
      throw error;
    }

    throw new InvoiceAgentConfigurationError(
      "Invoice Agent deployment configuration is invalid.",
    );
  }
}
