import { isAbsolute } from "node:path";

import type { TemporalConnectionConfiguration } from "@cirqle/orchestration";
import { z } from "zod";

import type { CommunicationChannel } from "./contracts.js";

const positiveInteger = z.coerce.number().int().positive();
const providerId = z.coerce.number().int().positive().safe();
const temporalName = z.string().trim().min(1).regex(/^[A-Za-z0-9._-]+$/);
const temporalAddress = z.string().trim().regex(/^[A-Za-z0-9.:[\]-]+:[0-9]+$/);
const absolutePath = z.string().trim().min(1).refine(isAbsolute);

function inspectConfigurationList(value: string | undefined): {
  items: string[];
  valid: boolean;
} {
  if (value == null || value.trim().length === 0) {
    return { items: [], valid: true };
  }
  const items = value.split(",").map(item => item.trim());
  return {
    items,
    valid:
      items.length <= 100 &&
      items.every(item => item.length > 0 && item.length <= 200) &&
      new Set(items).size === items.length,
  };
}

const serviceUrl = z.url().refine(value => {
  const url = new URL(value);
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(url.hostname))
  );
});

const mcpUrl = serviceUrl.refine(value => {
  const url = new URL(value);
  return (
    (url.pathname === "/mcp" || url.pathname.endsWith("/mcp")) &&
    url.search === "" &&
    url.hash === ""
  );
});

const webhookPath = z
  .string()
  .trim()
  .min(2)
  .max(200)
  .regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]+$/);

const environmentSchema = z
  .object({
    CUSTOMER_FACING_MODEL_BASE_URL: serviceUrl,
    CUSTOMER_FACING_MODEL_NAME: z.string().trim().min(1).default("codex"),
    CUSTOMER_FACING_MODEL_AUTH_TOKEN_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CUSTOMER_FACING_MODEL_AUTH_TOKEN"),
    CUSTOMER_FACING_RESPOND_IO_BASE_URL: serviceUrl.default(
      "https://api.respond.io/v2",
    ),
    CUSTOMER_FACING_RESPOND_IO_API_TOKEN_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CUSTOMER_FACING_RESPOND_IO_API_TOKEN"),
    CUSTOMER_FACING_RESPOND_IO_SIGNING_KEY_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CUSTOMER_FACING_RESPOND_IO_SIGNING_KEY"),
    CUSTOMER_FACING_RESPOND_IO_RECEPTION_ASSIGNEE_ID: providerId,
    CUSTOMER_FACING_RESPOND_IO_SALES_ASSIGNEE_ID: providerId,
    CUSTOMER_FACING_RESPOND_IO_SUPPORT_ASSIGNEE_ID: providerId,
    CUSTOMER_FACING_RESPOND_IO_HUMAN_INSTAGRAM_ASSIGNEE_ID: providerId,
    CUSTOMER_FACING_RESPOND_IO_HUMAN_MESSENGER_ASSIGNEE_ID: providerId,
    CUSTOMER_FACING_RESPOND_IO_HUMAN_WHATSAPP_ASSIGNEE_ID: providerId,
    CUSTOMER_FACING_RESPOND_IO_HUMAN_SMS_ASSIGNEE_ID: providerId,
    CUSTOMER_FACING_RESPOND_IO_HUMAN_EMAIL_ASSIGNEE_ID: providerId,
    CUSTOMER_FACING_RESPOND_IO_SMS_CHANNEL_IDS: z.string().trim().optional(),
    CUSTOMER_FACING_RESPOND_IO_ALLOWED_CHANNEL_IDS: z
      .string()
      .trim()
      .optional(),
    CUSTOMER_FACING_ENABLED_CHANNELS: z.string().trim().min(1),
    CUSTOMER_FACING_RECEPTION_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform(value => value === "true"),
    CUSTOMER_FACING_SALES_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform(value => value === "true"),
    CUSTOMER_FACING_SUPPORT_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform(value => value === "true"),
    CUSTOMER_FACING_SALES_QUALIFICATION_FIELDS: z.string().max(20_000).optional(),
    CUSTOMER_FACING_SALES_REQUIRED_QUALIFICATION_FIELDS: z.string().max(20_000).optional(),
    CUSTOMER_FACING_SALES_CONVERSION_GOAL_IDS: z.string().max(20_000).optional(),
    CUSTOMER_FACING_SALES_CHAT_FOLLOW_UP_MINUTES: positiveInteger
      .max(525_600)
      .default(60),
    CUSTOMER_FACING_SALES_EMAIL_FOLLOW_UP_MINUTES: positiveInteger
      .max(525_600)
      .default(1_440),
    CUSTOMER_FACING_RESPOND_IO_WEBHOOK_PATH: webhookPath.default(
      "/v1/respond-io/webhook",
    ),
    CUSTOMER_FACING_GUIDELINES_RESOURCE_ID: z
      .uuid()
      .default("0f260cd7-17a6-4f1b-9f26-e780035820e7"),
    CUSTOMER_FACING_GUIDELINES_MCP_URL: mcpUrl,
    CUSTOMER_FACING_GUIDELINES_MCP_CLIENT_ID: z.string().trim().min(1).max(200),
    CUSTOMER_FACING_GUIDELINES_MCP_CLIENT_SECRET_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CUSTOMER_FACING_GUIDELINES_MCP_CLIENT_SECRET"),
    CUSTOMER_FACING_AGENT_CONTENT_MCP_URL: mcpUrl,
    CUSTOMER_FACING_AGENT_CONTENT_MCP_CLIENT_ID: z
      .string()
      .trim()
      .min(1)
      .max(200),
    CUSTOMER_FACING_AGENT_CONTENT_MCP_CLIENT_SECRET_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CUSTOMER_FACING_AGENT_CONTENT_MCP_CLIENT_SECRET"),
    CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_URL: mcpUrl,
    CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_CLIENT_ID: z
      .string()
      .trim()
      .min(1)
      .max(200),
    CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_CLIENT_SECRET_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_CLIENT_SECRET"),
    CUSTOMER_FACING_CONVERSATION_STATE_MCP_URL: mcpUrl,
    CUSTOMER_FACING_CONVERSATION_STATE_MCP_CLIENT_ID: z
      .string()
      .trim()
      .min(1)
      .max(200),
    CUSTOMER_FACING_CONVERSATION_STATE_MCP_CLIENT_SECRET_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CUSTOMER_FACING_CONVERSATION_STATE_MCP_CLIENT_SECRET"),
    CUSTOMER_FACING_CRM_OUTCOMES_MCP_URL: mcpUrl.optional(),
    CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_ID: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional(),
    CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_SECRET_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_SECRET"),
    CUSTOMER_FACING_KNOWLEDGE_MCP_URL: mcpUrl.optional(),
    CUSTOMER_FACING_KNOWLEDGE_MCP_CLIENT_ID: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional(),
    CUSTOMER_FACING_KNOWLEDGE_MCP_CLIENT_SECRET_ENV: z
      .string()
      .trim()
      .min(1)
      .default("CUSTOMER_FACING_KNOWLEDGE_MCP_CLIENT_SECRET"),
    CUSTOMER_FACING_HOST: z.string().trim().min(1).default("127.0.0.1"),
    CUSTOMER_FACING_PORT: z.coerce
      .number()
      .int()
      .min(1)
      .max(65_535)
      .default(8790),
    CUSTOMER_FACING_MAX_WEBHOOK_BYTES: positiveInteger
      .max(1024 * 1024)
      .default(256 * 1024),
    CUSTOMER_FACING_MAX_MESSAGE_CHARACTERS: positiveInteger
      .max(100_000)
      .default(20_000),
    CUSTOMER_FACING_ROUTING_HISTORY_MESSAGES: positiveInteger.max(20).default(12),
    CUSTOMER_FACING_MAX_MODEL_TURNS: positiveInteger.max(5).default(1),
    CUSTOMER_FACING_MODEL_TIMEOUT_MS: positiveInteger.default(30_000),
    CUSTOMER_FACING_REMOTE_TIMEOUT_MS: positiveInteger.default(20_000),
    CUSTOMER_FACING_RESPOND_IO_TIMEOUT_MS: positiveInteger.default(20_000),
    CUSTOMER_FACING_CHAT_GENERATION_IDLE_MS: positiveInteger.default(
      30 * 60 * 1_000,
    ),
    CUSTOMER_FACING_HUMAN_TAKEOVER_IDLE_MS: positiveInteger.default(
      30 * 60 * 1_000,
    ),
    CUSTOMER_FACING_GUIDELINES_MAX_AGE_MS: positiveInteger.default(5 * 60_000),
    CUSTOMER_FACING_MAX_CONCURRENT_ACTIVITIES: positiveInteger
      .max(100)
      .default(10),
    CUSTOMER_FACING_WORKER_HEALTH_FILE: absolutePath.optional(),
    TEMPORAL_ADDRESS: temporalAddress,
    TEMPORAL_NAMESPACE: temporalName,
    TEMPORAL_API_KEY: z.string().trim().min(1).optional(),
    TEMPORAL_CUSTOMER_FACING_TASK_QUEUE: temporalName.default(
      "customer-facing-v1",
    ),
    TEMPORAL_RPC_TIMEOUT_MS: positiveInteger.max(4_000).default(3_000),
  })
  .superRefine((value, context) => {
    const qualificationFields = inspectConfigurationList(
      value.CUSTOMER_FACING_SALES_QUALIFICATION_FIELDS,
    );
    const requiredQualificationFields = inspectConfigurationList(
      value.CUSTOMER_FACING_SALES_REQUIRED_QUALIFICATION_FIELDS,
    );
    const conversionGoalIds = inspectConfigurationList(
      value.CUSTOMER_FACING_SALES_CONVERSION_GOAL_IDS,
    );
    if (
      !qualificationFields.valid ||
      !requiredQualificationFields.valid ||
      !conversionGoalIds.valid
    ) {
      context.addIssue({
        code: "custom",
        message: "Sales configuration lists must contain unique, non-empty comma-separated values.",
      });
    }
    if (
      value.CUSTOMER_FACING_SALES_ENABLED &&
      qualificationFields.items.length === 0
    ) {
      context.addIssue({
        code: "custom",
        message: "Sales qualification fields are required when Sales is enabled.",
      });
    }
    if (
      requiredQualificationFields.items.some(
        field => !qualificationFields.items.includes(field),
      )
    ) {
      context.addIssue({
        code: "custom",
        message: "Required Sales qualification fields must be included in all qualification fields.",
      });
    }
    const automatedAssigneeIds = [
      value.CUSTOMER_FACING_RESPOND_IO_RECEPTION_ASSIGNEE_ID,
      value.CUSTOMER_FACING_RESPOND_IO_SALES_ASSIGNEE_ID,
      value.CUSTOMER_FACING_RESPOND_IO_SUPPORT_ASSIGNEE_ID,
    ];
    const humanAssigneeIds = [
      value.CUSTOMER_FACING_RESPOND_IO_HUMAN_INSTAGRAM_ASSIGNEE_ID,
      value.CUSTOMER_FACING_RESPOND_IO_HUMAN_MESSENGER_ASSIGNEE_ID,
      value.CUSTOMER_FACING_RESPOND_IO_HUMAN_WHATSAPP_ASSIGNEE_ID,
      value.CUSTOMER_FACING_RESPOND_IO_HUMAN_SMS_ASSIGNEE_ID,
      value.CUSTOMER_FACING_RESPOND_IO_HUMAN_EMAIL_ASSIGNEE_ID,
    ];
    if (
      new Set(automatedAssigneeIds).size !== automatedAssigneeIds.length ||
      humanAssigneeIds.some(id => automatedAssigneeIds.includes(id))
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Respond.io automated assignee IDs must be distinct and cannot be human destinations.",
      });
    }
    if (
      value.CUSTOMER_FACING_AGENT_CONTENT_MCP_CLIENT_ID ===
      value.CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_CLIENT_ID
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Agent Content and Customer Records must use distinct OAuth clients.",
      });
    }
    if (
      value.CUSTOMER_FACING_SUPPORT_ENABLED &&
      (!value.CUSTOMER_FACING_KNOWLEDGE_MCP_URL ||
        !value.CUSTOMER_FACING_KNOWLEDGE_MCP_CLIENT_ID)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Customer knowledge capability configuration is required when Support is enabled.",
      });
    }
    if (
      (value.CUSTOMER_FACING_SALES_ENABLED ||
        value.CUSTOMER_FACING_SUPPORT_ENABLED) &&
      (!value.CUSTOMER_FACING_CRM_OUTCOMES_MCP_URL ||
        !value.CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_ID)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "CRM outcome capability configuration is required when Sales or Support is enabled.",
      });
    }
  });

export type CapabilityConfiguration = {
  mcpUrl: string;
  clientId: string;
  clientSecret: string;
  scope: string;
};

export interface CustomerFacingTemporalConfiguration
  extends TemporalConnectionConfiguration {
  taskQueue: string;
}

export type RespondIoAssigneeConfiguration = {
  reception: number;
  sales: number;
  support: number;
  humanByChannel: Readonly<Record<CommunicationChannel, number>>;
};

export type SalesAutomationConfiguration = {
  qualificationFields: readonly string[];
  requiredQualificationFields: readonly string[];
  conversionGoals: readonly SalesConversionGoalConfiguration[];
  recoveryPolicy: {
    chatDelayMinutes: number;
    emailDelayMinutes: number;
  };
};

export type SalesConversionGoalConfiguration = {
  id: string;
  name: string;
  enabled: boolean;
  eligibility: string;
  requiredQualificationFields: readonly string[];
};

export type CustomerFacingConfiguration = {
  temporal: CustomerFacingTemporalConfiguration;
  model: {
    baseUrl: string;
    name: string;
    authToken: string;
  };
  respondIo: {
    baseUrl: string;
    apiToken: string;
    signingKeys: readonly string[];
    webhookPath: string;
    assignees: RespondIoAssigneeConfiguration;
    smsChannelIds: ReadonlySet<number>;
    enabledChannels: ReadonlySet<CommunicationChannel>;
    /** Empty means every channel of an enabled type is in scope. */
    allowedChannelIds: ReadonlySet<number>;
    receptionEnabled: boolean;
    salesEnabled: boolean;
    supportEnabled: boolean;
  };
  capabilities: {
    guidelines: CapabilityConfiguration;
    agentContent: CapabilityConfiguration;
    customerRecords: CapabilityConfiguration;
    conversationState: CapabilityConfiguration;
    crmOutcomes: CapabilityConfiguration | null;
    knowledge: CapabilityConfiguration | null;
  };
  guidelinesResourceId: string;
  salesAutomation: SalesAutomationConfiguration;
  host: string;
  port: number;
  workerHealthFile?: string;
  limits: {
    maxWebhookBytes: number;
    maxMessageCharacters: number;
    routingHistoryMessages: number;
    maxModelTurns: number;
    modelTimeoutMs: number;
    remoteTimeoutMs: number;
    respondIoTimeoutMs: number;
    chatGenerationIdleMs: number;
    humanTakeoverIdleMs: number;
    guidelinesMaxAgeMs: number;
    maxConcurrentActivities: number;
  };
};

/** @public Contract-test seam for fail-closed configuration validation. */
export class CustomerFacingConfigurationError extends Error {
  constructor() {
    super("Customer-facing agent deployment configuration is invalid.");
    this.name = "CustomerFacingConfigurationError";
  }
}

function readSecret(environment: NodeJS.ProcessEnv, reference: string): string {
  const value = environment[reference]?.trim();
  if (!value) throw new CustomerFacingConfigurationError();
  return value;
}

function parseChannelIds(value: string | undefined): ReadonlySet<number> {
  if (!value) return new Set();
  const ids = value.split(",").map(item => providerId.parse(item.trim()));
  return new Set(ids);
}

function parseEnabledChannels(value: string): ReadonlySet<CommunicationChannel> {
  const allowed = new Set<CommunicationChannel>([
    "instagram",
    "messenger",
    "whatsapp",
    "sms",
    "email",
  ]);
  const channels = value.split(",").map(item => item.trim());
  if (
    channels.some(
      (channel): channel is string =>
        !allowed.has(channel as CommunicationChannel),
    )
  ) {
    throw new CustomerFacingConfigurationError();
  }
  return new Set(channels as CommunicationChannel[]);
}

function parseSigningKeys(value: string): readonly string[] {
  const keys = value.split(",").map(item => item.trim());
  if (
    keys.length > 10 ||
    keys.some(key => key.length < 16) ||
    new Set(keys).size !== keys.length
  ) {
    throw new CustomerFacingConfigurationError();
  }
  return keys;
}

function capability(
  environment: NodeJS.ProcessEnv,
  values: {
    mcpUrl: string;
    clientId: string;
    clientSecretEnvironment: string;
    scope: string;
  },
): CapabilityConfiguration {
  return {
    mcpUrl: values.mcpUrl,
    clientId: values.clientId,
    clientSecret: readSecret(environment, values.clientSecretEnvironment),
    scope: values.scope,
  };
}

export function readCustomerFacingConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): CustomerFacingConfiguration {
  try {
    const value = environmentSchema.parse(environment);
    return {
      temporal: {
        address: value.TEMPORAL_ADDRESS,
        namespace: value.TEMPORAL_NAMESPACE,
        rpcTimeoutMs: value.TEMPORAL_RPC_TIMEOUT_MS,
        taskQueue: value.TEMPORAL_CUSTOMER_FACING_TASK_QUEUE,
        ...(value.TEMPORAL_API_KEY
          ? { apiKey: value.TEMPORAL_API_KEY }
          : {}),
      },
      model: {
        baseUrl: value.CUSTOMER_FACING_MODEL_BASE_URL,
        name: value.CUSTOMER_FACING_MODEL_NAME,
        authToken: readSecret(
          environment,
          value.CUSTOMER_FACING_MODEL_AUTH_TOKEN_ENV,
        ),
      },
      respondIo: {
        baseUrl: value.CUSTOMER_FACING_RESPOND_IO_BASE_URL,
        apiToken: readSecret(
          environment,
          value.CUSTOMER_FACING_RESPOND_IO_API_TOKEN_ENV,
        ),
        signingKeys: parseSigningKeys(
          readSecret(
            environment,
            value.CUSTOMER_FACING_RESPOND_IO_SIGNING_KEY_ENV,
          ),
        ),
        webhookPath: value.CUSTOMER_FACING_RESPOND_IO_WEBHOOK_PATH,
        assignees: {
          reception:
            value.CUSTOMER_FACING_RESPOND_IO_RECEPTION_ASSIGNEE_ID,
          sales: value.CUSTOMER_FACING_RESPOND_IO_SALES_ASSIGNEE_ID,
          support: value.CUSTOMER_FACING_RESPOND_IO_SUPPORT_ASSIGNEE_ID,
          humanByChannel: {
            instagram:
              value.CUSTOMER_FACING_RESPOND_IO_HUMAN_INSTAGRAM_ASSIGNEE_ID,
            messenger:
              value.CUSTOMER_FACING_RESPOND_IO_HUMAN_MESSENGER_ASSIGNEE_ID,
            whatsapp:
              value.CUSTOMER_FACING_RESPOND_IO_HUMAN_WHATSAPP_ASSIGNEE_ID,
            sms: value.CUSTOMER_FACING_RESPOND_IO_HUMAN_SMS_ASSIGNEE_ID,
            email: value.CUSTOMER_FACING_RESPOND_IO_HUMAN_EMAIL_ASSIGNEE_ID,
          },
        },
        smsChannelIds: parseChannelIds(
          value.CUSTOMER_FACING_RESPOND_IO_SMS_CHANNEL_IDS,
        ),
        enabledChannels: parseEnabledChannels(
          value.CUSTOMER_FACING_ENABLED_CHANNELS,
        ),
        allowedChannelIds: parseChannelIds(
          value.CUSTOMER_FACING_RESPOND_IO_ALLOWED_CHANNEL_IDS,
        ),
        receptionEnabled: value.CUSTOMER_FACING_RECEPTION_ENABLED,
        salesEnabled: value.CUSTOMER_FACING_SALES_ENABLED,
        supportEnabled: value.CUSTOMER_FACING_SUPPORT_ENABLED,
      },
      capabilities: {
        guidelines: capability(environment, {
          mcpUrl: value.CUSTOMER_FACING_GUIDELINES_MCP_URL,
          clientId: value.CUSTOMER_FACING_GUIDELINES_MCP_CLIENT_ID,
          clientSecretEnvironment:
            value.CUSTOMER_FACING_GUIDELINES_MCP_CLIENT_SECRET_ENV,
          scope: "communication_guidelines.read",
        }),
        agentContent: capability(environment, {
          mcpUrl: value.CUSTOMER_FACING_AGENT_CONTENT_MCP_URL,
          clientId: value.CUSTOMER_FACING_AGENT_CONTENT_MCP_CLIENT_ID,
          clientSecretEnvironment:
            value.CUSTOMER_FACING_AGENT_CONTENT_MCP_CLIENT_SECRET_ENV,
          scope: "agent_content.read",
        }),
        customerRecords: capability(environment, {
          mcpUrl: value.CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_URL,
          clientId: value.CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_CLIENT_ID,
          clientSecretEnvironment:
            value.CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_CLIENT_SECRET_ENV,
          scope: "customer_context.read",
        }),
        conversationState: capability(environment, {
          mcpUrl: value.CUSTOMER_FACING_CONVERSATION_STATE_MCP_URL,
          clientId: value.CUSTOMER_FACING_CONVERSATION_STATE_MCP_CLIENT_ID,
          clientSecretEnvironment:
            value.CUSTOMER_FACING_CONVERSATION_STATE_MCP_CLIENT_SECRET_ENV,
          scope: "customer_conversation_state.write",
        }),
        crmOutcomes:
          value.CUSTOMER_FACING_CRM_OUTCOMES_MCP_URL &&
          value.CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_ID
            ? capability(environment, {
                mcpUrl: value.CUSTOMER_FACING_CRM_OUTCOMES_MCP_URL,
                clientId: value.CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_ID,
                clientSecretEnvironment:
                  value.CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_SECRET_ENV,
                scope: "hubspot.crm.update",
              })
            : null,
        knowledge:
          value.CUSTOMER_FACING_KNOWLEDGE_MCP_URL &&
          value.CUSTOMER_FACING_KNOWLEDGE_MCP_CLIENT_ID
            ? capability(environment, {
                mcpUrl: value.CUSTOMER_FACING_KNOWLEDGE_MCP_URL,
                clientId: value.CUSTOMER_FACING_KNOWLEDGE_MCP_CLIENT_ID,
                clientSecretEnvironment:
                  value.CUSTOMER_FACING_KNOWLEDGE_MCP_CLIENT_SECRET_ENV,
                scope: "customer_knowledge.read",
              })
            : null,
      },
      guidelinesResourceId: value.CUSTOMER_FACING_GUIDELINES_RESOURCE_ID,
      salesAutomation: {
        qualificationFields: inspectConfigurationList(
          value.CUSTOMER_FACING_SALES_QUALIFICATION_FIELDS,
        ).items,
        requiredQualificationFields: inspectConfigurationList(
          value.CUSTOMER_FACING_SALES_REQUIRED_QUALIFICATION_FIELDS,
        ).items,
        conversionGoals: inspectConfigurationList(
          value.CUSTOMER_FACING_SALES_CONVERSION_GOAL_IDS,
        ).items.map(id => ({
          id,
          name: id,
          enabled: true,
          eligibility: "A sales manager should review this outcome.",
          requiredQualificationFields: [],
        })),
        recoveryPolicy: {
          chatDelayMinutes:
            value.CUSTOMER_FACING_SALES_CHAT_FOLLOW_UP_MINUTES,
          emailDelayMinutes:
            value.CUSTOMER_FACING_SALES_EMAIL_FOLLOW_UP_MINUTES,
        },
      },
      host: value.CUSTOMER_FACING_HOST,
      port: value.CUSTOMER_FACING_PORT,
      ...(value.CUSTOMER_FACING_WORKER_HEALTH_FILE
        ? { workerHealthFile: value.CUSTOMER_FACING_WORKER_HEALTH_FILE }
        : {}),
      limits: {
        maxWebhookBytes: value.CUSTOMER_FACING_MAX_WEBHOOK_BYTES,
        maxMessageCharacters: value.CUSTOMER_FACING_MAX_MESSAGE_CHARACTERS,
        routingHistoryMessages:
          value.CUSTOMER_FACING_ROUTING_HISTORY_MESSAGES,
        maxModelTurns: value.CUSTOMER_FACING_MAX_MODEL_TURNS,
        modelTimeoutMs: value.CUSTOMER_FACING_MODEL_TIMEOUT_MS,
        remoteTimeoutMs: value.CUSTOMER_FACING_REMOTE_TIMEOUT_MS,
        respondIoTimeoutMs: value.CUSTOMER_FACING_RESPOND_IO_TIMEOUT_MS,
        chatGenerationIdleMs:
          value.CUSTOMER_FACING_CHAT_GENERATION_IDLE_MS,
        humanTakeoverIdleMs: value.CUSTOMER_FACING_HUMAN_TAKEOVER_IDLE_MS,
        guidelinesMaxAgeMs: value.CUSTOMER_FACING_GUIDELINES_MAX_AGE_MS,
        maxConcurrentActivities:
          value.CUSTOMER_FACING_MAX_CONCURRENT_ACTIVITIES,
      },
    };
  } catch (error) {
    if (error instanceof CustomerFacingConfigurationError) throw error;
    throw new CustomerFacingConfigurationError();
  }
}
