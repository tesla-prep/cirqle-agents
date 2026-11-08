import type { TemporalConnectionConfiguration } from "@cirqle/orchestration";
import { z } from "zod";

const secret = z.string().trim().min(1);
const httpsUrl = z.url().refine(value => new URL(value).protocol === "https:");

const ingressEnvironmentSchema = z.object({
  TASK_SECRETARY_TELEGRAM_BOT_TOKEN: secret,
  TASK_SECRETARY_REVIEWER_TELEGRAM_USER_ID: z.coerce.number().int().positive(),
  TASK_SECRETARY_WORKFLOW_ID: z.string().trim().min(1).default("task-secretary"),
  TASK_SECRETARY_SCAN_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(2 * 60 * 60 * 1_000),
  TEMPORAL_ADDRESS: z.string().trim().regex(/^[A-Za-z0-9.-]+:[0-9]+$/),
  TEMPORAL_NAMESPACE: z.string().trim().min(1),
  TEMPORAL_API_KEY: z.string().trim().optional(),
  TEMPORAL_TASK_SECRETARY_TASK_QUEUE: z
    .string()
    .trim()
    .min(1)
    .default("task-secretary-v1"),
  TEMPORAL_RPC_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
});

const workerEnvironmentSchema = ingressEnvironmentSchema.extend({
  TASK_SECRETARY_GBRAIN_URL: httpsUrl,
  TASK_SECRETARY_GBRAIN_CLIENT_ID: secret,
  TASK_SECRETARY_GBRAIN_CLIENT_SECRET: secret,
  TASK_SECRETARY_PLAN_API_URL: httpsUrl,
  TASK_SECRETARY_PLAN_WEB_URL: httpsUrl,
  TASK_SECRETARY_PLAN_API_KEY: secret,
  TASK_SECRETARY_PLAN_PROJECT_KEY: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]+\.[A-Z][A-Z0-9]{0,9}$/),
  TASK_SECRETARY_TIME_ZONE: z.string().trim().min(1).default("America/Chicago"),
});

export class TaskSecretaryConfigurationError extends Error {
  constructor(variables: string[]) {
    super(`Task Secretary configuration is invalid: ${variables.join(", ")}.`);
    this.name = "TaskSecretaryConfigurationError";
  }
}

export interface TaskSecretaryIngressConfiguration {
  telegramBotToken: string;
  reviewerTelegramUserId: number;
  workflowId: string;
  scanIntervalMs: number;
  taskQueue: string;
  temporal: TemporalConnectionConfiguration;
}

export interface GBrainClientConfiguration {
  url: string;
  clientId: string;
  clientSecret: string;
}

export interface PlanBoardConfiguration {
  apiUrl: string;
  webUrl: string;
  apiKey: string;
  projectKey: string;
}

export interface TaskSecretaryWorkerConfiguration
  extends TaskSecretaryIngressConfiguration {
  gbrain: GBrainClientConfiguration;
  plan: PlanBoardConfiguration;
  timeZone: string;
}

function parseEnvironment<Schema extends z.ZodType>(
  schema: Schema,
  environment: NodeJS.ProcessEnv,
): z.infer<Schema> {
  const parsed = schema.safeParse(environment);
  if (!parsed.success) {
    throw new TaskSecretaryConfigurationError([
      ...new Set(parsed.error.issues.map(issue => String(issue.path[0]))),
    ]);
  }
  return parsed.data;
}

function ingressConfiguration(
  parsed: z.infer<typeof ingressEnvironmentSchema>,
): TaskSecretaryIngressConfiguration {
  return {
    telegramBotToken: parsed.TASK_SECRETARY_TELEGRAM_BOT_TOKEN,
    reviewerTelegramUserId: parsed.TASK_SECRETARY_REVIEWER_TELEGRAM_USER_ID,
    workflowId: parsed.TASK_SECRETARY_WORKFLOW_ID,
    scanIntervalMs: parsed.TASK_SECRETARY_SCAN_INTERVAL_MS,
    taskQueue: parsed.TEMPORAL_TASK_SECRETARY_TASK_QUEUE,
    temporal: {
      address: parsed.TEMPORAL_ADDRESS,
      namespace: parsed.TEMPORAL_NAMESPACE,
      rpcTimeoutMs: parsed.TEMPORAL_RPC_TIMEOUT_MS,
      ...(parsed.TEMPORAL_API_KEY ? { apiKey: parsed.TEMPORAL_API_KEY } : {}),
    },
  };
}

export function readIngressConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): TaskSecretaryIngressConfiguration {
  return ingressConfiguration(
    parseEnvironment(ingressEnvironmentSchema, environment),
  );
}

export function readWorkerConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): TaskSecretaryWorkerConfiguration {
  const parsed = parseEnvironment(workerEnvironmentSchema, environment);
  return {
    ...ingressConfiguration(parsed),
    gbrain: {
      url: parsed.TASK_SECRETARY_GBRAIN_URL,
      clientId: parsed.TASK_SECRETARY_GBRAIN_CLIENT_ID,
      clientSecret: parsed.TASK_SECRETARY_GBRAIN_CLIENT_SECRET,
    },
    plan: {
      apiUrl: parsed.TASK_SECRETARY_PLAN_API_URL,
      webUrl: parsed.TASK_SECRETARY_PLAN_WEB_URL,
      apiKey: parsed.TASK_SECRETARY_PLAN_API_KEY,
      projectKey: parsed.TASK_SECRETARY_PLAN_PROJECT_KEY,
    },
    timeZone: parsed.TASK_SECRETARY_TIME_ZONE,
  };
}
