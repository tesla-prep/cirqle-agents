import {
  connectMcpServers,
  MCPServerStreamableHttp,
  type MCPServers,
} from "@openai/agents";
import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { z } from "zod";

import type { InvoiceAgentConfiguration } from "./config.js";
import {
  INVOICE_FIELDS,
  analyzeInvoiceResultSchema,
  type AnalyzeInvoiceInput,
  type InvoiceData,
  type AnalyzeInvoiceResult,
} from "./invoice-domain.js";
import {
  createRevolutDraftInput,
  revolutDraftErrorEnvelopeSchema,
  revolutDraftResultSchema,
  RevolutDraftToolError,
  type RevolutDraftResult,
} from "./revolut-draft-domain.js";

const INVOICE_TOOL_NAMES = ["analyze_invoice"] as const;
const REVOLUT_DRAFT_TOOL_NAME = "create_revolut_invoice_payment_draft";
const REVOLUT_DRAFT_TOOL_NAMES = [REVOLUT_DRAFT_TOOL_NAME] as const;
const REQUIRED_COMPLETE_INVOICE_FIELDS = [
  "supplierName",
  "paymentRecipientName",
  "amount",
  "currency",
  "paymentReference",
] as const;
type McpToolDefinition = Awaited<
  ReturnType<MCPServerStreamableHttp["listTools"]>
>[number];
type AuthenticatedMcpServer = MCPServerStreamableHttp & {
  authProvider: ClientCredentialsProvider;
};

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
  name: "invoice" | "revolut_draft";
  url: string;
  clientId: string;
  clientSecret: string;
  scope: "invoice_analysis" | "revolut_draft";
  allowedTools: readonly string[];
  timeoutMs: number;
  useStructuredContent?: boolean;
}): AuthenticatedMcpServer {
  const authProvider = Object.assign(
    new ClientCredentialsProvider({
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      clientName: `cirqle-invoice-agent-${options.name}`,
      scope: options.scope,
    }),
    {
      addClientAuthentication(
        _headers: Headers,
        parameters: URLSearchParams,
      ): void {
        parameters.set("client_id", options.clientId);
        parameters.set("client_secret", options.clientSecret);
      },
    },
  );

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

  return Object.assign(server, { authProvider });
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

function requireRevolutDraftContract(
  availableTools: McpToolDefinition[],
): void {
  const tool = availableTools.find(
    (candidate) => candidate.name === REVOLUT_DRAFT_TOOL_NAME,
  );
  const topLevelProperties = tool?.inputSchema.properties;
  const invoiceProperty = topLevelProperties?.invoice;
  const invoiceSchema = schemaProperty(invoiceProperty) as
    | {
          type?: unknown;
          properties?: Record<string, unknown>;
          required?: string[];
          additionalProperties?: unknown;
        }
    | undefined;

  if (
    !tool ||
    tool.inputSchema.additionalProperties !== false ||
    !exactStringSet(tool.inputSchema.required, ["inputRevisionId", "invoice"]) ||
    !topLevelProperties ||
    !exactStringSet(Object.keys(topLevelProperties), [
      "inputRevisionId",
      "invoice",
      "transferReasonCode",
    ]) ||
    !hasExactSchemaType(topLevelProperties.inputRevisionId, ["string"]) ||
    !hasExactSchemaType(topLevelProperties.transferReasonCode, [
      "string",
      "null",
    ]) ||
    invoiceSchema?.type !== "object" ||
    invoiceSchema.additionalProperties !== false ||
    !invoiceSchema.properties ||
    !exactStringSet(Object.keys(invoiceSchema.properties), INVOICE_FIELDS) ||
    !exactStringSet(invoiceSchema.required, INVOICE_FIELDS) ||
    INVOICE_FIELDS.some(
      (field) =>
        !hasExactSchemaType(invoiceSchema.properties?.[field], [
          "string",
          "null",
        ]),
    )
  ) {
    throw new McpIntegrationError("tool_missing");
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
  readonly revolutDraft: MCPServerStreamableHttp;
  private managedServers: MCPServers | undefined;
  private readonly timeoutMs: number;
  private readonly invoiceAuthProvider: ClientCredentialsProvider;
  private readonly invoiceMcpUrl: string;

  constructor(configuration: InvoiceAgentConfiguration) {
    this.timeoutMs = configuration.limits.mcpTimeoutMs;
    this.invoiceMcpUrl = configuration.invoiceMcpUrl;
    const invoiceServer = createMcpServer({
      name: "invoice",
      url: configuration.invoiceMcpUrl,
      clientId: configuration.invoiceMcpClientId,
      clientSecret: configuration.invoiceMcpClientSecret,
      scope: "invoice_analysis",
      allowedTools: INVOICE_TOOL_NAMES,
      timeoutMs: this.timeoutMs,
      useStructuredContent: true,
    });
    this.invoice = invoiceServer;
    this.invoiceAuthProvider = invoiceServer.authProvider;
    this.revolutDraft = createMcpServer({
      name: "revolut_draft",
      url: configuration.revolutDraftMcpUrl,
      clientId: configuration.revolutDraftMcpClientId,
      clientSecret: configuration.revolutDraftMcpClientSecret,
      scope: "revolut_draft",
      allowedTools: REVOLUT_DRAFT_TOOL_NAMES,
      timeoutMs: this.timeoutMs,
    });
  }

  private get allServers(): MCPServerStreamableHttp[] {
    return [this.invoice, this.revolutDraft];
  }

  async connectAndPreflight(): Promise<void> {
    try {
      this.managedServers = await connectMcpServers(this.allServers, {
        connectTimeoutMs: this.timeoutMs,
        closeTimeoutMs: this.timeoutMs,
        connectInParallel: true,
        strict: true,
      });
      await this.preflightToolContracts();
    } catch (error) {
      await this.close();
      classifyMcpFailure(error, "connect");
    }
  }

  async reconnectAndPreflight(): Promise<void> {
    if (!this.managedServers) {
      await this.connectAndPreflight();
      return;
    }

    try {
      await this.managedServers.reconnect({ failedOnly: false });
      await this.preflightToolContracts();
    } catch (error) {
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

  async getInvoiceAccessToken(refresh = false): Promise<string> {
    if (refresh) {
      try {
        await auth(this.invoiceAuthProvider, {
          serverUrl: this.invoiceMcpUrl,
          scope: "invoice_analysis",
          fetchFn: async (input, init) => {
            const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
            const signal = init?.signal
              ? AbortSignal.any([init.signal, timeoutSignal])
              : timeoutSignal;
            return await fetch(input, { ...init, signal });
          },
        });
      } catch (error) {
        classifyMcpFailure(error, "auth");
      }
    }

    const token = this.invoiceAuthProvider.tokens()?.access_token;
    if (!token) {
      throw new McpIntegrationError("auth");
    }
    return token;
  }

  async analyzeInvoice(
    input: AnalyzeInvoiceInput,
    signal?: AbortSignal,
  ): Promise<AnalyzeInvoiceResult> {
    try {
      const callResult = await this.invoice.callToolResult(
        "analyze_invoice",
        input,
        null,
        signal ? { signal } : undefined,
      );
      const payload = callResult.structuredContent ??
        parseMcpTextPayload(callResult.content);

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
        throw new McpIntegrationError("tool_error");
      }

      return parseAnalyzeInvoicePayload(payload, input.inputRevisionId);
    } catch (error) {
      if (error instanceof McpIntegrationError) {
        throw error;
      }
      classifyMcpFailure(error, "invalid_output");
    }
  }

  async createRevolutInvoicePaymentDraft(options: {
    inputRevisionId: string;
    invoice: InvoiceData;
    transferReasonCode?: string;
    signal?: AbortSignal;
  }): Promise<RevolutDraftResult> {
    try {
      const callResult = await this.revolutDraft.callToolResult(
        REVOLUT_DRAFT_TOOL_NAME,
        createRevolutDraftInput(options),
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

        const errorEnvelope = revolutDraftErrorEnvelopeSchema.safeParse(payload);
        if (!errorEnvelope.success) {
          throw new McpIntegrationError("tool_error");
        }
        throw new RevolutDraftToolError(
          errorEnvelope.data.error,
          errorEnvelope.data.details,
        );
      }

      const result = revolutDraftResultSchema.parse(payload);
      if (result.inputRevisionId !== options.inputRevisionId) {
        throw new McpIntegrationError("invalid_output");
      }
      return result;
    } catch (error) {
      if (
        error instanceof RevolutDraftToolError ||
        error instanceof McpIntegrationError
      ) {
        throw error;
      }
      classifyMcpFailure(error, "invalid_output");
    }
  }

  private async preflightToolContracts(): Promise<void> {
    try {
      const [invoiceTools, revolutDraftTools] = await Promise.all([
        this.invoice.listTools(),
        this.revolutDraft.listTools(),
      ]);
      requireNamedTools(invoiceTools, INVOICE_TOOL_NAMES);
      requireAnalyzeInvoiceContract(invoiceTools);
      requireNamedTools(revolutDraftTools, REVOLUT_DRAFT_TOOL_NAMES);
      requireRevolutDraftContract(revolutDraftTools);
    } catch (error) {
      classifyMcpFailure(error, "tool_missing");
    }
  }
}

function parseAnalyzeInvoicePayload(
  payload: unknown,
  expectedInputRevisionId: string,
): AnalyzeInvoiceResult {
  try {
    const result = analyzeInvoiceResultSchema.parse(payload);

    if (result.inputRevisionId !== expectedInputRevisionId) {
      throw new McpIntegrationError("invalid_output");
    }
    if (
      result.status === "analysis_complete" &&
      REQUIRED_COMPLETE_INVOICE_FIELDS.some(
        (field) => result.invoice[field] === null,
      )
    ) {
      throw new McpIntegrationError("invalid_output");
    }

    return result;
  } catch (error) {
    classifyMcpFailure(error, "invalid_output");
  }
}
