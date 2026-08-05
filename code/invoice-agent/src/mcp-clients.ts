import {
  connectMcpServers,
  MCPServerStreamableHttp,
  type MCPServer,
  type MCPServers,
} from "@openai/agents";
import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";

import type { InvoiceAgentConfiguration } from "./config.js";
import {
  analyzeInvoiceResultSchema,
  type AnalyzeInvoiceResult,
} from "./invoice-domain.js";

const GBRAIN_TOOL_NAMES = ["query", "search", "get_page"] as const;
const INVOICE_TOOL_NAMES = ["analyze_invoice"] as const;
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
  name: "gbrain" | "invoice";
  url: string;
  clientId: string;
  clientSecret: string;
  scope: "read" | "invoice_analysis";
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
    properties.clarificationContext === undefined ||
    !required.has("inputRevisionId")
  ) {
    throw new McpIntegrationError("tool_missing");
  }
}

export class InvoiceMcpConnections {
  readonly gbrain: MCPServerStreamableHttp;
  readonly invoice: MCPServerStreamableHttp;
  private managedServers: MCPServers | undefined;
  private readonly timeoutMs: number;
  private readonly invoiceAuthProvider: ClientCredentialsProvider;
  private readonly invoiceMcpUrl: string;

  constructor(configuration: InvoiceAgentConfiguration) {
    this.timeoutMs = configuration.limits.mcpTimeoutMs;
    this.invoiceMcpUrl = configuration.invoiceMcpUrl;
    this.gbrain = createMcpServer({
      name: "gbrain",
      url: configuration.gbrainMcpUrl,
      clientId: configuration.gbrainMcpClientId,
      clientSecret: configuration.gbrainMcpClientSecret,
      scope: "read",
      allowedTools: GBRAIN_TOOL_NAMES,
      timeoutMs: this.timeoutMs,
    });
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
  }

  get servers(): MCPServer[] {
    return [this.gbrain, this.invoice];
  }

  async connectAndPreflight(): Promise<void> {
    try {
      this.managedServers = await connectMcpServers(this.servers, {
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

  private async preflightToolContracts(): Promise<void> {
    try {
      const [gbrainTools, invoiceTools] = await Promise.all([
        this.gbrain.listTools(),
        this.invoice.listTools(),
      ]);
      requireNamedTools(gbrainTools, GBRAIN_TOOL_NAMES);
      requireNamedTools(invoiceTools, INVOICE_TOOL_NAMES);
      requireAnalyzeInvoiceContract(invoiceTools);
    } catch (error) {
      classifyMcpFailure(error, "tool_missing");
    }
  }
}

function unwrapMcpToolOutput(rawOutput: string): unknown {
  const parsed: unknown = JSON.parse(rawOutput);

  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "type" in parsed &&
    parsed.type === "text" &&
    "text" in parsed &&
    typeof parsed.text === "string"
  ) {
    return JSON.parse(parsed.text);
  }

  return parsed;
}

export function parseAnalyzeInvoiceToolOutput(
  rawOutput: string,
  expectedInputRevisionId: string,
): AnalyzeInvoiceResult {
  try {
    const result = analyzeInvoiceResultSchema.parse(
      unwrapMcpToolOutput(rawOutput),
    );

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
