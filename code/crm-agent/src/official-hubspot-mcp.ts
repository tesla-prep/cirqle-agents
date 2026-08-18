import {
  connectMcpServers,
  MCPServerStreamableHttp,
  type MCPServer,
  type MCPServers,
} from "@openai/agents";

import type { CrmAgentConfiguration } from "./config.js";
import { HubSpotOAuthProvider } from "./hubspot-oauth.js";

export const CONVERSATIONAL_HUBSPOT_AGENT_NAME = "CIRQLE HubSpot Agent";

const READ_ONLY_TOOL_PREFIX =
  /^(get|list|search|find|fetch|read|retrieve|lookup|query|describe|count|inspect)[_-]/i;

function isReadOnlyOfficialHubSpotTool(name: string): boolean {
  return READ_ONLY_TOOL_PREFIX.test(name);
}

class OfficialHubSpotMcpError extends Error {
  constructor(readonly code: "connect" | "no_tools") {
    super(`Official HubSpot MCP integration failed: ${code}.`);
    this.name = "OfficialHubSpotMcpError";
  }
}

export class OfficialHubSpotMcpConnection {
  readonly server: MCPServerStreamableHttp;
  private managedServers: MCPServers | undefined;
  private readonly timeoutMs: number;

  constructor(configuration: CrmAgentConfiguration) {
    this.timeoutMs = configuration.limits.mcpTimeoutMs;
    this.server = new MCPServerStreamableHttp({
      name: "official_hubspot",
      url: configuration.officialHubSpot.mcpUrl,
      cacheToolsList: true,
      timeout: this.timeoutMs,
      authProvider: new HubSpotOAuthProvider(configuration.officialHubSpot),
      toolFilter: async ({ agent }, tool) =>
        agent.name === CONVERSATIONAL_HUBSPOT_AGENT_NAME ||
        isReadOnlyOfficialHubSpotTool(tool.name),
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
      const toolCount = (await this.server.listTools()).length;
      if (toolCount === 0) throw new OfficialHubSpotMcpError("no_tools");
      return toolCount;
    } catch (error) {
      await this.close();
      if (error instanceof OfficialHubSpotMcpError) throw error;
      throw new OfficialHubSpotMcpError("connect");
    }
  }

  async close(): Promise<void> {
    const managedServers = this.managedServers;
    this.managedServers = undefined;
    if (managedServers) await managedServers.close().catch(() => undefined);
  }
}
