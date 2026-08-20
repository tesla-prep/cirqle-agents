import { isAbsolute } from "node:path";

import type { TemporalConnectionConfiguration } from "@cirqle/orchestration";
import { z } from "zod";

import type { CurrencyExponents } from "./domain.js";

const positiveInteger = z.coerce.number().int().positive();
const environmentName = z.string().trim().regex(/^[A-Z][A-Z0-9_]*$/);
const serviceUrl = z.url().refine(value => {
  const url = new URL(value);
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(url.hostname))
  );
});
const telegramUserId = z.coerce.number().int().positive();
const temporalName = z.string().trim().min(1).regex(/^[A-Za-z0-9._-]+$/);
const temporalAddress = z.string().trim().regex(/^[A-Za-z0-9.-]+:[0-9]+$/);
const absolutePath = z.string().trim().min(1).refine(isAbsolute);
const postgresUrl = z.string().trim().min(1).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === "postgres:" || url.protocol === "postgresql:";
  } catch {
    return false;
  }
});
const stripeMcpUrl = z.url().refine(value => {
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.hostname === "mcp.stripe.com" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === ""
  );
});

const temporalEnvironmentSchema = z.object({
  TEMPORAL_ADDRESS: temporalAddress,
  TEMPORAL_NAMESPACE: temporalName,
  TEMPORAL_API_KEY: z.string().trim().min(1).optional(),
  TEMPORAL_STRIPE_PAYMENT_LINKS_TASK_QUEUE: temporalName.default(
    "stripe-payment-links-v1",
  ),
  TEMPORAL_RPC_TIMEOUT_MS: positiveInteger.default(10_000),
});

const ingressEnvironmentSchema = temporalEnvironmentSchema.extend({
  STRIPE_PAYMENT_LINKS_MODEL_NAME: z.string().trim().min(1).default("codex"),
  STRIPE_PAYMENT_LINKS_TELEGRAM_BOT_TOKEN_ENV: environmentName.default(
    "STRIPE_PAYMENT_LINKS_TELEGRAM_BOT_TOKEN",
  ),
  STRIPE_PAYMENT_LINKS_TELEGRAM_ALLOWED_USER_IDS: z.string().trim().min(1),
  STRIPE_PAYMENT_LINKS_MAX_TEXT_CHARACTERS: positiveInteger
    .max(20_000)
    .default(2_000),
  STRIPE_PAYMENT_LINKS_WORKFLOW_IDLE_TIMEOUT_MS: positiveInteger.default(
    30 * 60 * 1_000,
  ),
  STRIPE_PAYMENT_LINKS_MCP_HOST: z.string().trim().min(1).default("127.0.0.1"),
  STRIPE_PAYMENT_LINKS_MCP_PORT: positiveInteger.max(65_535).default(8798),
  STRIPE_PAYMENT_LINKS_ACCESS_REGISTRY_DATABASE_URL: postgresUrl.optional(),
});

const workerEnvironmentSchema = temporalEnvironmentSchema.extend({
  STRIPE_PAYMENT_LINKS_MODEL_BASE_URL: serviceUrl,
  STRIPE_PAYMENT_LINKS_MODEL_NAME: z.string().trim().min(1).default("codex"),
  STRIPE_PAYMENT_LINKS_MODEL_AUTH_TOKEN_ENV: environmentName.default(
    "STRIPE_PAYMENT_LINKS_MODEL_AUTH_TOKEN",
  ),
  STRIPE_PAYMENT_LINKS_MODEL_TIMEOUT_MS: positiveInteger.default(600_000),
  STRIPE_PAYMENT_LINKS_MAX_MODEL_TURNS: positiveInteger.max(50).default(50),
  STRIPE_PAYMENT_LINKS_STRIPE_KEY_ENV: environmentName.default(
    "STRIPE_PAYMENT_LINKS_STRIPE_KEY",
  ),
  STRIPE_PAYMENT_LINKS_STRIPE_MCP_URL: stripeMcpUrl.default(
    "https://mcp.stripe.com",
  ),
  STRIPE_PAYMENT_LINKS_MCP_TIMEOUT_MS: positiveInteger.default(120_000),
  STRIPE_PAYMENT_LINKS_DATABASE_URL_ENV: environmentName.default(
    "STRIPE_PAYMENT_LINKS_DATABASE_URL",
  ),
  STRIPE_PAYMENT_LINKS_TELEGRAM_BOT_TOKEN_ENV: environmentName.default(
    "STRIPE_PAYMENT_LINKS_TELEGRAM_BOT_TOKEN",
  ),
  STRIPE_PAYMENT_LINKS_STRIPE_TIMEOUT_MS: positiveInteger.default(30_000),
  STRIPE_PAYMENT_LINKS_STRIPE_NETWORK_RETRIES: z.coerce
    .number()
    .int()
    .min(0)
    .max(5)
    .default(2),
  STRIPE_PAYMENT_LINKS_CURRENCIES: z.string().trim().min(1),
  STRIPE_PAYMENT_LINKS_DECIMAL_SEPARATOR: z.enum([".", ","]).default("."),
  STRIPE_PAYMENT_LINKS_WORKER_HEALTH_FILE: absolutePath.optional(),
});

interface StripePaymentLinksTemporalConfiguration
  extends TemporalConnectionConfiguration {
  taskQueue: string;
}

export interface StripePaymentLinksIngressConfiguration {
  temporal: StripePaymentLinksTemporalConfiguration;
  modelName: string;
  telegramBotToken: string;
  allowedTelegramUserIds: ReadonlySet<number>;
  mcp: {
    host: string;
    port: number;
  };
  accessRegistryDatabaseUrl?: string;
  limits: {
    maxTextCharacters: number;
    workflowIdleTimeoutMs: number;
  };
}

export interface StripePaymentLinksWorkerConfiguration {
  temporal: StripePaymentLinksTemporalConfiguration;
  modelBaseUrl: string;
  modelName: string;
  modelAuthToken: string;
  modelTimeoutMs: number;
  maxModelTurns: number;
  databaseUrl: string;
  telegramBotToken: string;
  stripeRestrictedKey: string;
  stripeMcpUrl: string;
  mcpTimeoutMs: number;
  stripeTimeoutMs: number;
  stripeNetworkRetries: number;
  currencies: CurrencyExponents;
  decimalSeparator: "." | ",";
  healthFilePath?: string;
}

export class StripePaymentLinksConfigurationError extends Error {
  constructor() {
    super("Stripe Payment Links Agent deployment configuration is invalid.");
    this.name = "StripePaymentLinksConfigurationError";
  }
}

function readSecret(
  environment: NodeJS.ProcessEnv,
  reference: string,
): string {
  const value = environment[reference]?.trim();
  if (!value) throw new StripePaymentLinksConfigurationError();
  return value;
}

function temporalConfiguration(
  parsed: z.infer<typeof temporalEnvironmentSchema>,
): StripePaymentLinksTemporalConfiguration {
  return {
    address: parsed.TEMPORAL_ADDRESS,
    namespace: parsed.TEMPORAL_NAMESPACE,
    ...(parsed.TEMPORAL_API_KEY ? { apiKey: parsed.TEMPORAL_API_KEY } : {}),
    taskQueue: parsed.TEMPORAL_STRIPE_PAYMENT_LINKS_TASK_QUEUE,
    rpcTimeoutMs: parsed.TEMPORAL_RPC_TIMEOUT_MS,
  };
}

function parseTelegramAllowlist(value: string): ReadonlySet<number> {
  const userIds = value
    .split(",")
    .map(item => telegramUserId.parse(item.trim()));
  const allowlist = new Set(userIds);
  if (allowlist.size === 0) throw new StripePaymentLinksConfigurationError();
  return allowlist;
}

function parseCurrencyExponents(value: string): CurrencyExponents {
  const currencies: Record<string, number> = {};
  for (const item of value.split(",")) {
    const match = /^([A-Za-z]{3}):([0-3])$/.exec(item.trim());
    if (!match) throw new StripePaymentLinksConfigurationError();
    const currency = match[1]?.toUpperCase();
    const exponent = Number(match[2]);
    if (!currency || currencies[currency] !== undefined) {
      throw new StripePaymentLinksConfigurationError();
    }
    currencies[currency] = exponent;
  }
  if (Object.keys(currencies).length === 0) {
    throw new StripePaymentLinksConfigurationError();
  }
  return currencies;
}

export function readStripePaymentLinksIngressConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): StripePaymentLinksIngressConfiguration {
  try {
    const parsed = ingressEnvironmentSchema.parse(environment);
    return {
      temporal: temporalConfiguration(parsed),
      modelName: parsed.STRIPE_PAYMENT_LINKS_MODEL_NAME,
      telegramBotToken: readSecret(
        environment,
        parsed.STRIPE_PAYMENT_LINKS_TELEGRAM_BOT_TOKEN_ENV,
      ),
      allowedTelegramUserIds: parseTelegramAllowlist(
        parsed.STRIPE_PAYMENT_LINKS_TELEGRAM_ALLOWED_USER_IDS,
      ),
      mcp: {
        host: parsed.STRIPE_PAYMENT_LINKS_MCP_HOST,
        port: parsed.STRIPE_PAYMENT_LINKS_MCP_PORT,
      },
      ...(parsed.STRIPE_PAYMENT_LINKS_ACCESS_REGISTRY_DATABASE_URL
        ? {
            accessRegistryDatabaseUrl:
              parsed.STRIPE_PAYMENT_LINKS_ACCESS_REGISTRY_DATABASE_URL,
          }
        : {}),
      limits: {
        maxTextCharacters: parsed.STRIPE_PAYMENT_LINKS_MAX_TEXT_CHARACTERS,
        workflowIdleTimeoutMs:
          parsed.STRIPE_PAYMENT_LINKS_WORKFLOW_IDLE_TIMEOUT_MS,
      },
    };
  } catch (error) {
    if (error instanceof StripePaymentLinksConfigurationError) throw error;
    throw new StripePaymentLinksConfigurationError();
  }
}

export function readStripePaymentLinksWorkerConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): StripePaymentLinksWorkerConfiguration {
  try {
    const parsed = workerEnvironmentSchema.parse(environment);
    const stripeRestrictedKey = readSecret(
      environment,
      parsed.STRIPE_PAYMENT_LINKS_STRIPE_KEY_ENV,
    );
    if (!/^rk_(?:test|live)_/.test(stripeRestrictedKey)) {
      throw new StripePaymentLinksConfigurationError();
    }
    const databaseUrl = postgresUrl.parse(
      readSecret(
        environment,
        parsed.STRIPE_PAYMENT_LINKS_DATABASE_URL_ENV,
      ),
    );
    return {
      temporal: temporalConfiguration(parsed),
      modelBaseUrl: parsed.STRIPE_PAYMENT_LINKS_MODEL_BASE_URL,
      modelName: parsed.STRIPE_PAYMENT_LINKS_MODEL_NAME,
      modelAuthToken: readSecret(
        environment,
        parsed.STRIPE_PAYMENT_LINKS_MODEL_AUTH_TOKEN_ENV,
      ),
      modelTimeoutMs: parsed.STRIPE_PAYMENT_LINKS_MODEL_TIMEOUT_MS,
      maxModelTurns: parsed.STRIPE_PAYMENT_LINKS_MAX_MODEL_TURNS,
      databaseUrl,
      telegramBotToken: readSecret(
        environment,
        parsed.STRIPE_PAYMENT_LINKS_TELEGRAM_BOT_TOKEN_ENV,
      ),
      stripeRestrictedKey,
      stripeMcpUrl: parsed.STRIPE_PAYMENT_LINKS_STRIPE_MCP_URL,
      mcpTimeoutMs: parsed.STRIPE_PAYMENT_LINKS_MCP_TIMEOUT_MS,
      stripeTimeoutMs: parsed.STRIPE_PAYMENT_LINKS_STRIPE_TIMEOUT_MS,
      stripeNetworkRetries:
        parsed.STRIPE_PAYMENT_LINKS_STRIPE_NETWORK_RETRIES,
      currencies: parseCurrencyExponents(
        parsed.STRIPE_PAYMENT_LINKS_CURRENCIES,
      ),
      decimalSeparator: parsed.STRIPE_PAYMENT_LINKS_DECIMAL_SEPARATOR,
      ...(parsed.STRIPE_PAYMENT_LINKS_WORKER_HEALTH_FILE
        ? { healthFilePath: parsed.STRIPE_PAYMENT_LINKS_WORKER_HEALTH_FILE }
        : {}),
    };
  } catch (error) {
    if (error instanceof StripePaymentLinksConfigurationError) throw error;
    throw new StripePaymentLinksConfigurationError();
  }
}
