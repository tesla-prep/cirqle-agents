import {
  connectMcpServers,
  MCPServerStreamableHttp,
  type MCPServers,
} from "@openai/agents";
import { z } from "zod";

import type { CrmAgentConfiguration } from "./config.js";
import { createClientCredentialsProvider } from "./oauth-client-credentials.js";
import type {
  GBrainPageCandidate,
  GBrainRevisionReader,
  GBrainRevisionSnapshot,
  JsonObject,
} from "./reconciliation.js";

const GBRAIN_LIST_PAGES_TOOL = "list_pages";
const GBRAIN_LIST_PAGE_REVISIONS_TOOL = "list_page_revisions";
const GBRAIN_PAGE_LIMIT = 100;

const pageCandidateSchema = z
  .object({
    slug: z.string().min(1),
    source_id: z.string().min(1),
    updated_at: z.string().min(1),
  })
  .passthrough();

const revisionSnapshotSchema = z
  .object({
    version_id: z.union([z.string().min(1), z.number().int().nonnegative()]),
    source_id: z.string().min(1),
    slug: z.string().min(1),
    revision_at: z.string().min(1),
    compiled_truth: z.string(),
    frontmatter: z.record(z.string(), z.json()),
  })
  .passthrough();

class GBrainMcpError extends Error {
  constructor(readonly code: "connect" | "contract" | "invalid_output") {
    super(`GBrain MCP integration failed: ${code}.`);
    this.name = "GBrainMcpError";
  }
}

function parseTextPayload(
  content: Awaited<
    ReturnType<MCPServerStreamableHttp["callToolResult"]>
  >["content"],
) {
  // The tool's JSON body is always the first block. Newer GBrain releases
  // append notice blocks after it (for example when a listing is truncated),
  // so extra blocks are expected and ignored.
  if (
    content[0]?.type !== "text" ||
    typeof content[0].text !== "string"
  ) {
    throw new GBrainMcpError("invalid_output");
  }
  try {
    return JSON.parse(content[0].text);
  } catch {
    throw new GBrainMcpError("invalid_output");
  }
}

export class GBrainMcpConnection implements GBrainRevisionReader {
  readonly server: MCPServerStreamableHttp;
  private managedServers: MCPServers | undefined;
  private readonly timeoutMs: number;

  constructor(configuration: CrmAgentConfiguration) {
    this.timeoutMs = configuration.limits.mcpTimeoutMs;
    this.server = new MCPServerStreamableHttp({
      name: "gbrain",
      url: configuration.gbrain.mcpUrl,
      cacheToolsList: true,
      timeout: this.timeoutMs,
      authProvider: createClientCredentialsProvider({
        clientId: configuration.gbrain.clientId,
        clientSecret: configuration.gbrain.clientSecret,
        clientName: "cirqle-crm-agent-gbrain",
        scope: "read",
      }),
      toolFilter: {
        allowedToolNames: [
          GBRAIN_LIST_PAGES_TOOL,
          GBRAIN_LIST_PAGE_REVISIONS_TOOL,
        ],
      },
      useStructuredContent: false,
      errorFunction: null,
    });
  }

  async connectAndPreflight(): Promise<void> {
    try {
      this.managedServers = await connectMcpServers([this.server], {
        connectTimeoutMs: this.timeoutMs,
        closeTimeoutMs: this.timeoutMs,
        connectInParallel: false,
        strict: true,
      });
      const tools = await this.server.listTools();
      const names = new Set(tools.map(tool => tool.name));
      if (
        !names.has(GBRAIN_LIST_PAGES_TOOL) ||
        !names.has(GBRAIN_LIST_PAGE_REVISIONS_TOOL)
      ) {
        throw new GBrainMcpError("contract");
      }
    } catch (error) {
      await this.close();
      if (error instanceof GBrainMcpError) throw error;
      throw new GBrainMcpError("connect");
    }
  }

  async listPagesUpdatedAfter(
    checkpoint: string,
    limit: number,
  ): Promise<GBrainPageCandidate[]> {
    const candidates: GBrainPageCandidate[] = [];
    let cursorUpdatedAt = checkpoint;
    let cursorSlug = "";
    for (;;) {
      const result = await this.server.callToolResult(
        GBRAIN_LIST_PAGES_TOOL,
        {
          updated_after: cursorUpdatedAt,
          updated_after_slug: cursorSlug,
          sort: "updated_asc",
          limit: GBRAIN_PAGE_LIMIT,
        },
        null,
      );
      if (result.isError === true) throw new GBrainMcpError("invalid_output");
      const page = z.array(pageCandidateSchema).parse(parseTextPayload(result.content));
      candidates.push(
        ...page.map(candidate => ({
          sourceId: candidate.source_id,
          slug: candidate.slug,
          updatedAt: candidate.updated_at,
        })),
      );
      if (page.length < GBRAIN_PAGE_LIMIT) return candidates;
      // The caller bounds one scan; paging past that bound only buys work the
      // scan will not do. `updated_asc` makes the tail resumable from the
      // checkpoint the scan reports back.
      if (candidates.length >= limit) return candidates;
      const lastCandidate = page.at(-1);
      if (!lastCandidate) return candidates;
      cursorUpdatedAt = lastCandidate.updated_at;
      cursorSlug = lastCandidate.slug;
    }
  }

  async listRevisionSnapshots(
    candidate: GBrainPageCandidate,
  ): Promise<GBrainRevisionSnapshot[]> {
    const result = await this.server.callToolResult(
      GBRAIN_LIST_PAGE_REVISIONS_TOOL,
      { source_id: candidate.sourceId, slug: candidate.slug },
      null,
    );
    if (result.isError === true) throw new GBrainMcpError("invalid_output");
    return z
      .array(revisionSnapshotSchema)
      .parse(parseTextPayload(result.content))
      .map(revision => ({
        sourceId: revision.source_id,
        slug: revision.slug,
        versionId: String(revision.version_id),
        revisedAt: revision.revision_at,
        compiledTruth: revision.compiled_truth,
        frontmatter: revision.frontmatter as JsonObject,
      }));
  }

  async close(): Promise<void> {
    const managedServers = this.managedServers;
    this.managedServers = undefined;
    if (managedServers) await managedServers.close().catch(() => undefined);
  }
}
