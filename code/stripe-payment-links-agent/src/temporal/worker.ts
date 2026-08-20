import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { connectTemporalWorker } from "@cirqle/orchestration";
import {
  renderTelegramAgentRunFooter,
  renderTelegramRichHtml,
  splitTelegramRichHtml,
} from "@cirqle/telegram";
import { Context } from "@temporalio/activity";
import { Worker, type NativeConnection } from "@temporalio/worker";

import type { StripePaymentLinksWorkerConfiguration } from "../config.js";
import { PaymentLinkOperationService } from "../payment-link-operation.js";
import { PostgresStripeAgentDatabase } from "../postgres-database.js";
import { PostgresPaymentLinkDeliveryStore } from "../postgres-delivery-store.js";
import { PostgresPaymentLinkOperationStore } from "../postgres-operation-store.js";
import { resolvePaymentLinkTurn } from "../request-validation.js";
import { PaymentLinkRequestInterpreter } from "../interpreter.js";
import { StripeAgentRuntime } from "../stripe-agent.js";
import {
  StripePaymentLinkGateway,
  StripeSdkPaymentLinkPort,
} from "../stripe-gateway.js";
import { StripeMcpConnection } from "../stripe-mcp.js";
import {
  GrammyTelegramPaymentLinkMessagePort,
  TelegramPaymentLinkDeliveryService,
} from "../telegram-delivery.js";
import type {
  StripeAgentRunProgress,
  StripePaymentLinksActivities,
} from "./contracts.js";

export interface StripePaymentLinksWorkerHandle {
  completion: Promise<void>;
  stripeMcpToolCount: number;
  shutdown(): Promise<void>;
}

function createActivities(
  configuration: StripePaymentLinksWorkerConfiguration,
  runtime: StripeAgentRuntime,
  interpreter: PaymentLinkRequestInterpreter,
  operations: PaymentLinkOperationService,
  delivery: TelegramPaymentLinkDeliveryService,
): StripePaymentLinksActivities {
  return {
    processStripeAgentMcpTurn: async request =>
      await runtime.run({
        currentMessage: request.currentMessage,
        conversation: request.conversation,
      }),
    processStripeAgentTurn: async request => {
      const progressEvents: {
        sequence: number;
        progress: StripeAgentRunProgress;
      }[] = [];
      return await runtime.run({
        currentMessage: request.text,
        conversation: request.conversation,
        progress: progress => {
          progressEvents.push({
            sequence: progressEvents.length + 1,
            progress,
          });
          Context.current().heartbeat({
            messageId: request.messageId,
            events: [...progressEvents],
          });
        },
      });
    },
    deliverStripeAgentResult: async input => {
      const footer = renderTelegramAgentRunFooter(
        configuration.modelName,
        input.result.workedMs,
      );
      const messages = splitTelegramRichHtml(
        renderTelegramRichHtml(input.result.message) + footer,
      );
      for (const [index, body] of messages.entries()) {
        const outcome = await delivery.deliver({
          deliveryId: `${input.deliveryId}:${index + 1}`,
          chatId: input.chatId,
          replyToMessageId: input.replyToMessageId,
          body,
        });
        if (outcome.status !== "delivered") return outcome;
      }
      return { status: "delivered" };
    },
    interpretPaymentLinkRequest: async request => {
      const decision = await interpreter.interpret({
        currentMessage: request.currentMessage,
        ...(request.draft ? { draft: request.draft } : {}),
      });
      if (decision.kind === "conversation") {
        return decision;
      }
      return resolvePaymentLinkTurn({
        currentMessage: request.currentMessage,
        messageId: request.messageId,
        interpretation: decision,
        currencies: configuration.currencies,
        decimalSeparator: configuration.decimalSeparator,
        ...(request.draft ? { draft: request.draft } : {}),
      });
    },
    createStripePaymentLink: async command => await operations.create(command),
    deliverPaymentLinkResult: async input => await delivery.deliver(input),
  };
}

export async function startStripePaymentLinksWorker(
  configuration: StripePaymentLinksWorkerConfiguration,
): Promise<StripePaymentLinksWorkerHandle> {
  const stripeMcp = new StripeMcpConnection(configuration);
  const runtime = new StripeAgentRuntime(configuration, stripeMcp.servers);
  const interpreter = new PaymentLinkRequestInterpreter(configuration);
  const gateway = new StripePaymentLinkGateway(
    new StripeSdkPaymentLinkPort(configuration),
  );
  const database = new PostgresStripeAgentDatabase(configuration.databaseUrl);
  const operationStore = new PostgresPaymentLinkOperationStore(database);
  const operations = new PaymentLinkOperationService(operationStore, gateway);
  const delivery = new TelegramPaymentLinkDeliveryService(
    new PostgresPaymentLinkDeliveryStore(database),
    new GrammyTelegramPaymentLinkMessagePort(configuration.telegramBotToken),
  );
  let connection: NativeConnection | undefined;
  try {
    await database.initialize();
    await gateway.verifyContract();
    const stripeMcpToolCount = await stripeMcp.connectAndPreflight();
    connection = await connectTemporalWorker(configuration.temporal);
    const worker = await Worker.create({
      connection,
      namespace: configuration.temporal.namespace,
      taskQueue: configuration.temporal.taskQueue,
      workflowsPath: resolveWorkflowsPath(),
      activities: createActivities(
        configuration,
        runtime,
        interpreter,
        operations,
        delivery,
      ),
      defaultHeartbeatThrottleInterval: "250ms",
    });
    const healthHeartbeat = startHealthHeartbeat(configuration.healthFilePath);
    let stopping = false;
    const completion = worker.run().finally(async () => {
      if (healthHeartbeat) clearInterval(healthHeartbeat);
      await Promise.allSettled([
        runtime.close(),
        interpreter.close(),
        stripeMcp.close(),
        database.close(),
        connection?.close(),
      ]);
    });
    return {
      completion,
      stripeMcpToolCount,
      shutdown: async () => {
        if (!stopping) {
          stopping = true;
          if (worker.getState() === "RUNNING") worker.shutdown();
        }
        await completion;
      },
    };
  } catch (error) {
    await Promise.allSettled([
      runtime.close(),
      interpreter.close(),
      stripeMcp.close(),
      database.close(),
      connection?.close(),
    ]);
    throw error;
  }
}

function resolveWorkflowsPath(): string {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(new URL(`./workflows.${extension}`, import.meta.url));
}

function startHealthHeartbeat(
  healthFilePath: string | undefined,
): NodeJS.Timeout | undefined {
  if (!healthFilePath) return undefined;
  const touch = (): void => {
    writeFileSync(healthFilePath, `${Date.now()}\n`, { mode: 0o600 });
  };
  touch();
  const heartbeat = setInterval(touch, 30_000);
  heartbeat.unref();
  return heartbeat;
}
