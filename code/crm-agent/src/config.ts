import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

import type { TemporalConnectionConfiguration } from "@cirqle/orchestration";
import { z } from "zod";

const positiveInteger = z.coerce.number().int().positive();
const serviceUrl = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(url.hostname))
  );
});
// A path prefix is allowed so the agent can be served beside others on one
// hostname. It is only reachable now that there are no authorization-server
// endpoints left to advertise at a host root.
const publicMcpUrl = serviceUrl.refine((value) => {
  const url = new URL(value);
  return (
    (url.pathname === "/mcp" || url.pathname.endsWith("/mcp")) &&
    url.search === "" &&
    url.hash === ""
  );
});
const officialHubSpotMcpUrl = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.hostname === "mcp.hubspot.com" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === ""
  );
});
const loopbackOAuthRedirectUrl = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === "http:" &&
    url.hostname === "localhost" &&
    url.port !== "" &&
    url.pathname === "/oauth/callback" &&
    url.search === "" &&
    url.hash === ""
  );
});
const absolutePath = z.string().trim().min(1).refine(isAbsolute);
const telegramUserId = z.coerce.number().int().positive();
const telegramChatId = z.coerce
  .number()
  .int()
  .safe()
  .refine(value => value !== 0);
const temporalName = z.string().trim().min(1).regex(/^[A-Za-z0-9._-]+$/);
const temporalAddress = z.string().trim().regex(/^[A-Za-z0-9.-]+:[0-9]+$/);

const officialHubSpotEnvironmentSchema = z.object({
  CRM_AGENT_HUBSPOT_REMOTE_MCP_URL: officialHubSpotMcpUrl,
  CRM_AGENT_HUBSPOT_REMOTE_CLIENT_ID: z.string().trim().min(1).max(200),
  CRM_AGENT_HUBSPOT_REMOTE_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("CRM_AGENT_HUBSPOT_REMOTE_CLIENT_SECRET"),
  CRM_AGENT_HUBSPOT_REMOTE_REDIRECT_URL: loopbackOAuthRedirectUrl,
  CRM_AGENT_HUBSPOT_REMOTE_TOKEN_FILE: absolutePath,
});

const gbrainEnvironmentSchema = z.object({
  CRM_AGENT_GBRAIN_MCP_URL: serviceUrl,
  CRM_AGENT_GBRAIN_MCP_CLIENT_ID: z.string().trim().min(1).max(200),
  CRM_AGENT_GBRAIN_MCP_CLIENT_SECRET_ENV: z
    .string()
    .trim()
    .min(1)
    .default("CRM_AGENT_GBRAIN_MCP_CLIENT_SECRET"),
  CRM_AGENT_RECONCILIATION_INTERVAL_MS: positiveInteger.default(5 * 60 * 1_000),
});

const environmentSchema = z
  .object({
    CRM_AGENT_MODEL_BASE_URL: serviceUrl,
    CRM_AGENT_MODEL_NAME: z.string().trim().min(1).default("codex"),
    CRM_AGENT_MODEL_AUTH_TOKEN_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CRM_AGENT_MODEL_AUTH_TOKEN"),
    CRM_AGENT_HUBSPOT_MCP_URL: publicMcpUrl,
    CRM_AGENT_HUBSPOT_MCP_CLIENT_ID: z.string().trim().min(1).max(200),
    CRM_AGENT_HUBSPOT_MCP_CLIENT_SECRET_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CRM_AGENT_HUBSPOT_MCP_CLIENT_SECRET"),
    CRM_AGENT_TELEGRAM_BOT_TOKEN_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CRM_AGENT_TELEGRAM_BOT_TOKEN"),
    CRM_AGENT_TELEGRAM_ALLOWED_USER_IDS: z.string().trim().min(1),
    CRM_AGENT_TELEGRAM_CHAT_ID: telegramChatId,
    CRM_AGENT_PUBLIC_MCP_URL: publicMcpUrl,
    CRM_AGENT_HOST: z.string().trim().min(1).default("127.0.0.1"),
    CRM_AGENT_PORT: z.coerce.number().int().min(1).max(65_535).default(8789),
    CRM_AGENT_BEARER_CLIENTS: z.string().trim().min(1).optional(),
    CRM_AGENT_ACCESS_REGISTRY_DATABASE_URL: z.string().trim().min(1).optional(),
    CRM_AGENT_MAX_MODEL_TURNS: positiveInteger.max(20).default(6),
    CRM_AGENT_MCP_TIMEOUT_MS: positiveInteger.default(120_000),
    CRM_AGENT_RUN_TIMEOUT_MS: positiveInteger.default(180_000),
    CRM_AGENT_MAX_CONCURRENT_RUNS: positiveInteger.max(100).default(2),
    CRM_AGENT_CLARIFICATION_TTL_MS: positiveInteger.default(30 * 60 * 1_000),
    CRM_AGENT_MAX_TEXT_CHARACTERS: positiveInteger.max(100_000).default(20_000),
    CRM_AGENT_WORKER_HEALTH_FILE: z.string().trim().min(1).optional(),
    TEMPORAL_ADDRESS: temporalAddress,
    TEMPORAL_NAMESPACE: temporalName,
    TEMPORAL_API_KEY: z.string().trim().min(1).optional(),
    TEMPORAL_CRM_TASK_QUEUE: temporalName.default("crm-v1"),
    TEMPORAL_CRM_RECONCILIATION_TASK_QUEUE: temporalName.default(
      "crm-reconciliation-v1",
    ),
    TEMPORAL_RPC_TIMEOUT_MS: positiveInteger.default(10_000),
  })
  .extend(officialHubSpotEnvironmentSchema.shape)
  .extend(gbrainEnvironmentSchema.shape);

/**
 * What an approved client may do. `crm.update` is the narrow machine write that
 * sales and support agents use; `crm.converse` opens the conversational HubSpot
 * surface, which is a much larger grant and is meant for people.
 */
const MINIMUM_BEARER_TOKEN_CHARACTERS = 32;

const CRM_SCOPES = ["crm.update", "crm.converse"] as const;
export type CrmScope = (typeof CRM_SCOPES)[number];

/**
 * A caller and the token it presents. Only the digest is kept, never the token.
 */
export type BearerClient = {
  clientId: string;
  tokenHash: string;
  scopes: readonly CrmScope[];
};

export type OfficialHubSpotConfiguration = {
  mcpUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUrl: string;
  tokenFile: string;
};

type GBrainConfiguration = {
  mcpUrl: string;
  clientId: string;
  clientSecret: string;
};

export interface CrmTemporalConfiguration
  extends TemporalConnectionConfiguration {
  crmTaskQueue: string;
  crmReconciliationTaskQueue: string;
}

export type CrmAgentConfiguration = {
  temporal: CrmTemporalConfiguration;
  modelBaseUrl: string;
  modelName: string;
  modelAuthToken: string;
  hubSpotMcpUrl: string;
  hubSpotMcpClientId: string;
  hubSpotMcpClientSecret: string;
  officialHubSpot: OfficialHubSpotConfiguration;
  gbrain: GBrainConfiguration;
  telegramBotToken: string;
  telegramChatId: number;
  allowedTelegramUserIds: ReadonlySet<number>;
  publicMcpUrl: URL;
  host: string;
  port: number;
  bearerClients: readonly BearerClient[];
  accessRegistryDatabaseUrl?: string;
  healthFilePath?: string;
  limits: {
    maxModelTurns: number;
    mcpTimeoutMs: number;
    runTimeoutMs: number;
    maxConcurrentRuns: number;
    clarificationTtlMs: number;
    maxTextCharacters: number;
    reconciliationIntervalMs: number;
  };
};

export class CrmAgentConfigurationError extends Error {
  constructor() {
    super("CRM Agent deployment configuration is invalid.");
    this.name = "CrmAgentConfigurationError";
  }
}

function readSecret(environment: NodeJS.ProcessEnv, reference: string): string {
  const value = environment[reference]?.trim();
  if (!value) throw new CrmAgentConfigurationError();
  return value;
}

export function readOfficialHubSpotConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): OfficialHubSpotConfiguration {
  try {
    const parsed = officialHubSpotEnvironmentSchema.parse(environment);
    return {
      mcpUrl: parsed.CRM_AGENT_HUBSPOT_REMOTE_MCP_URL,
      clientId: parsed.CRM_AGENT_HUBSPOT_REMOTE_CLIENT_ID,
      clientSecret: readSecret(
        environment,
        parsed.CRM_AGENT_HUBSPOT_REMOTE_CLIENT_SECRET_ENV,
      ),
      redirectUrl: parsed.CRM_AGENT_HUBSPOT_REMOTE_REDIRECT_URL,
      tokenFile: parsed.CRM_AGENT_HUBSPOT_REMOTE_TOKEN_FILE,
    };
  } catch (error) {
    if (error instanceof CrmAgentConfigurationError) throw error;
    throw new CrmAgentConfigurationError();
  }
}

function parseTelegramAllowlist(value: string): ReadonlySet<number> {
  const values = value.split(",").map(item => telegramUserId.parse(item.trim()));
  const allowlist = new Set(values);
  if (allowlist.size === 0) throw new CrmAgentConfigurationError();
  return allowlist;
}

// Scopes are pipe-separated so the comma keeps separating clients. An entry
// without them keeps exactly the capability it had before scopes existed.
function parseClientScopes(value: string | undefined): readonly CrmScope[] {
  if (value === undefined || value.trim().length === 0) return ["crm.update"];
  const requested = value
    .split("|")
    .map(scope => scope.trim())
    .filter(scope => scope.length > 0);
  const scopes = [...new Set(requested)];
  if (
    scopes.length === 0 ||
    !scopes.every((scope): scope is CrmScope =>
      (CRM_SCOPES as readonly string[]).includes(scope),
    )
  ) {
    throw new CrmAgentConfigurationError();
  }
  return scopes;
}

function parseBearerClients(
  value: string | undefined,
  environment: NodeJS.ProcessEnv,
): readonly BearerClient[] {
  if (value === undefined) return [];
  const clients = value.split(",").map(item => {
    const [clientId, tokenEnvironmentName, scopeList, ...rest] = item.split(":");
    if (rest.length > 0 || !clientId?.trim() || !tokenEnvironmentName?.trim()) {
      throw new CrmAgentConfigurationError();
    }
    const token = readSecret(environment, tokenEnvironmentName.trim());
    if (token.length < MINIMUM_BEARER_TOKEN_CHARACTERS) {
      throw new CrmAgentConfigurationError();
    }
    return {
      clientId: clientId.trim(),
      tokenHash: createHash("sha256").update(token).digest("hex"),
      scopes: parseClientScopes(scopeList),
    };
  });
  if (
    new Set(clients.map(client => client.tokenHash)).size !== clients.length ||
    new Set(clients.map(client => client.clientId)).size !== clients.length
  ) {
    throw new CrmAgentConfigurationError();
  }
  return clients;
}

export function readCrmAgentConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): CrmAgentConfiguration {
  try {
    const parsed = environmentSchema.parse(environment);
    return {
      temporal: {
        address: parsed.TEMPORAL_ADDRESS,
        namespace: parsed.TEMPORAL_NAMESPACE,
        ...(parsed.TEMPORAL_API_KEY
          ? { apiKey: parsed.TEMPORAL_API_KEY }
          : {}),
        crmTaskQueue: parsed.TEMPORAL_CRM_TASK_QUEUE,
        crmReconciliationTaskQueue:
          parsed.TEMPORAL_CRM_RECONCILIATION_TASK_QUEUE,
        rpcTimeoutMs: parsed.TEMPORAL_RPC_TIMEOUT_MS,
      },
      modelBaseUrl: parsed.CRM_AGENT_MODEL_BASE_URL,
      modelName: parsed.CRM_AGENT_MODEL_NAME,
      modelAuthToken: readSecret(
        environment,
        parsed.CRM_AGENT_MODEL_AUTH_TOKEN_ENV,
      ),
      hubSpotMcpUrl: parsed.CRM_AGENT_HUBSPOT_MCP_URL,
      hubSpotMcpClientId: parsed.CRM_AGENT_HUBSPOT_MCP_CLIENT_ID,
      hubSpotMcpClientSecret: readSecret(
        environment,
        parsed.CRM_AGENT_HUBSPOT_MCP_CLIENT_SECRET_ENV,
      ),
      officialHubSpot: readOfficialHubSpotConfiguration(environment),
      gbrain: {
        mcpUrl: parsed.CRM_AGENT_GBRAIN_MCP_URL,
        clientId: parsed.CRM_AGENT_GBRAIN_MCP_CLIENT_ID,
        clientSecret: readSecret(
          environment,
          parsed.CRM_AGENT_GBRAIN_MCP_CLIENT_SECRET_ENV,
        ),
      },
      telegramBotToken: readSecret(
        environment,
        parsed.CRM_AGENT_TELEGRAM_BOT_TOKEN_ENV,
      ),
      telegramChatId: parsed.CRM_AGENT_TELEGRAM_CHAT_ID,
      allowedTelegramUserIds: parseTelegramAllowlist(
        parsed.CRM_AGENT_TELEGRAM_ALLOWED_USER_IDS,
      ),
      publicMcpUrl: new URL(parsed.CRM_AGENT_PUBLIC_MCP_URL),
      host: parsed.CRM_AGENT_HOST,
      port: parsed.CRM_AGENT_PORT,
      bearerClients: parseBearerClients(
        parsed.CRM_AGENT_BEARER_CLIENTS,
        environment,
      ),
      ...(parsed.CRM_AGENT_ACCESS_REGISTRY_DATABASE_URL
        ? { accessRegistryDatabaseUrl: parsed.CRM_AGENT_ACCESS_REGISTRY_DATABASE_URL }
        : {}),
      ...(parsed.CRM_AGENT_WORKER_HEALTH_FILE
        ? { healthFilePath: parsed.CRM_AGENT_WORKER_HEALTH_FILE }
        : {}),
      limits: {
        maxModelTurns: parsed.CRM_AGENT_MAX_MODEL_TURNS,
        mcpTimeoutMs: parsed.CRM_AGENT_MCP_TIMEOUT_MS,
        runTimeoutMs: parsed.CRM_AGENT_RUN_TIMEOUT_MS,
        maxConcurrentRuns: parsed.CRM_AGENT_MAX_CONCURRENT_RUNS,
        clarificationTtlMs: parsed.CRM_AGENT_CLARIFICATION_TTL_MS,
        maxTextCharacters: parsed.CRM_AGENT_MAX_TEXT_CHARACTERS,
        reconciliationIntervalMs: parsed.CRM_AGENT_RECONCILIATION_INTERVAL_MS,
      },
    };
  } catch (error) {
    if (error instanceof CrmAgentConfigurationError) throw error;
    throw new CrmAgentConfigurationError();
  }
}
