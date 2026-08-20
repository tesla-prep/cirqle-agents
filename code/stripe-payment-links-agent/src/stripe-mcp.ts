import {
  connectMcpServers,
  MCPServerStreamableHttp,
  type MCPServer,
  type MCPServers,
} from "@openai/agents";

import type { StripePaymentLinksWorkerConfiguration } from "./config.js";
import { hasRequiredStripeMcpTools } from "./stripe-mcp-contract.js";

class StripeMcpError extends Error {
  constructor(readonly code: "connect" | "tool_missing") {
    super(`Official Stripe MCP integration failed: ${code}.`);
    this.name = "StripeMcpError";
  }
}

export class StripeMcpConnection {
  readonly server: MCPServerStreamableHttp;
  private managedServers: MCPServers | undefined;
  private readonly timeoutMs: number;

  constructor(configuration: StripePaymentLinksWorkerConfiguration) {
    this.timeoutMs = configuration.mcpTimeoutMs;
    this.server = new MCPServerStreamableHttp({
      name: "official_stripe",
      url: configuration.stripeMcpUrl,
      cacheToolsList: true,
      timeout: this.timeoutMs,
      requestInit: {
        headers: {
          Authorization: `Bearer ${configuration.stripeRestrictedKey}`,
        },
      },
      useStructuredContent: false,
      errorFunction: null,
    });
  }

  get servers(): MCPServer[] {
    return [this.server];
  }

  async connectAndPreflight(): Promise<number> {
    try {
      this.managedServers = await connectMcpServers(this.servers, {
        connectTimeoutMs: this.timeoutMs,
        closeTimeoutMs: this.timeoutMs,
        connectInParallel: false,
        strict: true,
      });
      const tools = await this.server.listTools();
      if (!hasRequiredStripeMcpTools(tools)) {
        throw new StripeMcpError("tool_missing");
      }
      return tools.length;
    } catch (error) {
      await this.close();
      if (error instanceof StripeMcpError) throw error;
      throw new StripeMcpError("connect");
    }
  }

  async close(): Promise<void> {
    const managedServers = this.managedServers;
    this.managedServers = undefined;
    if (managedServers) await managedServers.close().catch(() => undefined);
  }
}
