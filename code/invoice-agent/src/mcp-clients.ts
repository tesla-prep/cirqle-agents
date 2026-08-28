import {
  connectMcpServers,
  MCPServerStreamableHttp,
  type MCPServers,
} from "@openai/agents";
import { z } from "zod";

import type { InvoiceWorkerConfiguration } from "./config.js";
import {
  INVOICE_FIELDS,
  analyzeInvoiceInputSchema,
  analyzeInvoiceResultSchema,
  type AnalyzeInvoiceInput,
  type InvoiceData,
  type AnalyzeInvoiceResult,
} from "./invoice-domain.js";
import {
  createPaymentDraftInput,
  paymentDraftErrorEnvelopeSchema,
  paymentDraftProviderSchema,
  paymentDraftResultSchema,
  paymentDraftToolNames,
  PaymentDraftToolError,
  type PaymentDraftProvider,
  type PaymentDraftResult,
} from "./payment-draft-domain.js";
import { createClientCredentialsProvider } from "./oauth-client-credentials.js";

const INVOICE_TOOL_NAMES = ["analyze_invoice"] as const;
const PAYMENT_DRAFT_TOOL_NAMES = Object.values(paymentDraftToolNames);
type McpToolDefinition = Awaited<
  ReturnType<MCPServerStreamableHttp["listTools"]>
>[number];

export type McpErrorCode =
  | "auth"
  | "connect"
  | "invalid_output"
  | "timeout"
  | "tool_error"
  | "tool_missing";

export class McpIntegrationError extends Error {
  readonly code: McpErrorCode;

  constructor(code: McpErrorCode) {
    super(`MCP integration failed: ${code}.`);
    this.name = "McpIntegrationError";
    this.code = code;
  }
}

function createMcpServer(options: {
  name: "invoice" | "payment_draft";
  url: string;
  clientId: string;
  clientSecret: string;
  allowedTools: readonly string[];
  timeoutMs: number;
  useStructuredContent?: boolean;
}): MCPServerStreamableHttp {
  const authProvider = createClientCredentialsProvider({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    clientName: `cirqle-invoice-agent-${options.name}`,
    scope: "invoice",
  });

  const server = new MCPServerStreamableHttp({
    name: options.name,
    url: options.url,
    cacheToolsList: true,
    timeout: options.timeoutMs,
    authProvider,
    toolFilter: { allowedToolNames: [...options.allowedTools] },
    useStructuredContent: options.useStructuredContent ?? false,
    errorFunction: null,
  });
  return server;
}

function classifyMcpFailure(error: unknown, fallback: McpErrorCode): never {
  if (error instanceof McpIntegrationError) {
    throw error;
  }

  const errorText = error instanceof Error ? `${error.name} ${error.message}` : "";
  if (/401|403|unauthori[sz]ed|forbidden/i.test(errorText)) {
    throw new McpIntegrationError("auth");
  }
  if (/timeout|timed out|abort/i.test(errorText)) {
    throw new McpIntegrationError("timeout");
  }

  throw new McpIntegrationError(fallback);
}

function requireNamedTools(
  availableTools: McpToolDefinition[],
  requiredNames: readonly string[],
): void {
  const availableNames = new Set(availableTools.map((tool) => tool.name));

  if (requiredNames.some((name) => !availableNames.has(name))) {
    throw new McpIntegrationError("tool_missing");
  }
}

function requireAnalyzeInvoiceContract(
  availableTools: McpToolDefinition[],
): void {
  const analyzer = availableTools.find((tool) => tool.name === "analyze_invoice");
  const properties = analyzer?.inputSchema.properties;
  const required = new Set(analyzer?.inputSchema.required ?? []);

  if (
    !analyzer ||
    properties?.inputRevisionId === undefined ||
    properties.text === undefined ||
    properties.attachmentId === undefined ||
    properties.mediaType === undefined ||
    properties.supplementalText === undefined ||
    properties.clarificationContext === undefined ||
    !required.has("inputRevisionId")
  ) {
    throw new McpIntegrationError("tool_missing");
  }
}

function exactStringSet(
  actual: readonly string[] | undefined,
  expected: readonly string[],
): boolean {
  return (
    actual !== undefined &&
    actual.length === expected.length &&
    expected.every((item) => actual.includes(item))
  );
}

function schemaProperty(
  value: unknown,
): { type?: unknown; [key: string]: unknown } | undefined {
  return typeof value === "object" && value !== null
    ? (value as { type?: unknown; [key: string]: unknown })
    : undefined;
}

function hasExactSchemaType(value: unknown, expected: readonly string[]): boolean {
  const type = schemaProperty(value)?.type;
  const actual = Array.isArray(type) ? type : [type];
  return exactStringSet(
    actual.filter((item): item is string => typeof item === "string"),
    expected,
  );
}

function requirePaymentDraftContracts(
  availableTools: McpToolDefinition[],
): void {
  for (const provider of paymentDraftProviderSchema.options) {
    const tool = availableTools.find(
      (candidate) => candidate.name === paymentDraftToolNames[provider],
    );
    const topLevelProperties = tool?.inputSchema.properties;
    const invoiceSchema = schemaProperty(topLevelProperties?.invoice) as
      | {
            type?: unknown;
            properties?: Record<string, unknown>;
            required?: string[];
            additionalProperties?: unknown;
          }
      | undefined;
    const expectedProperties = provider === "revolut"
      ? ["inputRevisionId", "invoice", "transferReasonCode"]
      : ["inputRevisionId", "invoice"];
    if (
      !tool ||
      tool.inputSchema.additionalProperties !== false ||
      !exactStringSet(tool.inputSchema.required, ["inputRevisionId", "invoice"]) ||
      !topLevelProperties ||
      !exactStringSet(Object.keys(topLevelProperties), expectedProperties) ||
      !hasExactSchemaType(topLevelProperties.inputRevisionId, ["string"]) ||
      (provider === "revolut" && !hasExactSchemaType(
        topLevelProperties.transferReasonCode,
        ["string", "null"],
      )) ||
      invoiceSchema?.type !== "object" ||
      invoiceSchema.additionalProperties !== false ||
      !invoiceSchema.properties ||
      !exactStringSet(Object.keys(invoiceSchema.properties), INVOICE_FIELDS) ||
      !exactStringSet(invoiceSchema.required, INVOICE_FIELDS) ||
      INVOICE_FIELDS.some(
        (field) => !hasExactSchemaType(invoiceSchema.properties?.[field], ["string", "null"]),
      )
    ) {
      throw new McpIntegrationError("tool_missing");
    }
  }
}

function parseMcpTextPayload(content: Array<{ type: string; [key: string]: unknown }>): unknown {
  if (
    content.length !== 1 ||
    content[0]?.type !== "text" ||
    typeof content[0].text !== "string" ||
    content[0].text.length > 64 * 1024
  ) {
    throw new McpIntegrationError("invalid_output");
  }

  try {
    return JSON.parse(content[0].text);
  } catch {
    throw new McpIntegrationError("invalid_output");
  }
}

export class InvoiceMcpConnections {
  readonly invoice: MCPServerStreamableHttp;
  readonly paymentDraft: MCPServerStreamableHttp;
  private managedServers: MCPServers | undefined;
  private readonly timeoutMs: number;

  constructor(configuration: InvoiceWorkerConfiguration) {
    this.timeoutMs = configuration.limits.mcpTimeoutMs;
    this.invoice = createMcpServer({
      name: "invoice",
      url: configuration.invoiceMcpUrl,
      clientId: configuration.invoiceMcpClientId,
      clientSecret: configuration.invoiceMcpClientSecret,
      allowedTools: INVOICE_TOOL_NAMES,
      timeoutMs: this.timeoutMs,
      useStructuredContent: true,
    });
    this.paymentDraft = createMcpServer({
      name: "payment_draft",
      url: configuration.paymentDraftMcpUrl,
      clientId: configuration.paymentDraftMcpClientId,
      clientSecret: configuration.paymentDraftMcpClientSecret,
      allowedTools: PAYMENT_DRAFT_TOOL_NAMES,
      timeoutMs: this.timeoutMs,
    });
  }

  async connectAndPreflight(): Promise<void> {
    try {
      this.managedServers = await connectMcpServers(
        [this.invoice, this.paymentDraft],
        {
        connectTimeoutMs: this.timeoutMs,
        closeTimeoutMs: this.timeoutMs,
        connectInParallel: true,
        strict: true,
        },
      );
      await this.preflightToolContracts();
    } catch (error) {
      await this.close();
      classifyMcpFailure(error, "connect");
    }
  }

  async close(): Promise<void> {
    const managedServers = this.managedServers;
    this.managedServers = undefined;

    if (managedServers) {
      await managedServers.close().catch(() => undefined);
    }
  }

  async createInvoicePaymentDraft(options: {
    provider: PaymentDraftProvider;
    inputRevisionId: string;
    invoice: InvoiceData;
    transferReasonCode?: string;
    signal?: AbortSignal;
  }): Promise<PaymentDraftResult> {
    try {
      const callResult = await this.paymentDraft.callToolResult(
        paymentDraftToolNames[options.provider],
        createPaymentDraftInput(options),
        null,
        options.signal ? { signal: options.signal } : undefined,
      );
      const payload = parseMcpTextPayload(callResult.content);

      if (callResult.isError === true) {
        const genericError = z
          .object({ error: z.string() })
          .passthrough()
          .safeParse(payload);
        if (
          genericError.success &&
          (genericError.data.error === "permission_denied" ||
            genericError.data.error === "unauthorized")
        ) {
          throw new McpIntegrationError("auth");
        }

        const errorEnvelope = paymentDraftErrorEnvelopeSchema.safeParse(payload);
        if (!errorEnvelope.success) {
          throw new McpIntegrationError("tool_error");
        }
        throw new PaymentDraftToolError(
          options.provider,
          errorEnvelope.data.error,
          errorEnvelope.data.message,
          errorEnvelope.data.details,
        );
      }

      const result = paymentDraftResultSchema.parse(payload);
      if (
        result.inputRevisionId !== options.inputRevisionId ||
        result.provider !== options.provider
      ) {
        throw new McpIntegrationError("invalid_output");
      }
      return result;
    } catch (error) {
      if (
        error instanceof PaymentDraftToolError ||
        error instanceof McpIntegrationError
      ) {
        throw error;
      }
      classifyMcpFailure(error, "invalid_output");
    }
  }

  async analyzeInvoice(
    input: AnalyzeInvoiceInput,
    signal?: AbortSignal,
  ): Promise<AnalyzeInvoiceResult> {
    const parsedInput = analyzeInvoiceInputSchema.parse(input);
    try {
      const callResult = await this.invoice.callToolResult(
        "analyze_invoice",
        parsedInput,
        null,
        signal ? { signal } : undefined,
      );
      const payload = callResult.structuredContent ??
        parseMcpTextPayload(callResult.content);

      if (callResult.isError === true) {
        const errorEnvelope = z
          .object({ error: z.string() })
          .passthrough()
          .safeParse(payload);
        if (
          errorEnvelope.success &&
          (errorEnvelope.data.error === "permission_denied" ||
            errorEnvelope.data.error === "unauthorized")
        ) {
          throw new McpIntegrationError("auth");
        }
        throw new McpIntegrationError("tool_error");
      }

      const result = analyzeInvoiceResultSchema.parse(payload);
      if (result.inputRevisionId !== parsedInput.inputRevisionId) {
        throw new McpIntegrationError("invalid_output");
      }
      return result;
    } catch (error) {
      if (error instanceof McpIntegrationError) {
        throw error;
      }
      classifyMcpFailure(error, "invalid_output");
    }
  }

  private async preflightToolContracts(): Promise<void> {
    try {
      const [invoiceTools, paymentDraftTools] = await Promise.all([
        this.invoice.listTools(),
        this.paymentDraft.listTools(),
      ]);
      requireNamedTools(invoiceTools, INVOICE_TOOL_NAMES);
      requireAnalyzeInvoiceContract(invoiceTools);
      requireNamedTools(paymentDraftTools, PAYMENT_DRAFT_TOOL_NAMES);
      requirePaymentDraftContracts(paymentDraftTools);
    } catch (error) {
      classifyMcpFailure(error, "tool_missing");
    }
  }
}
