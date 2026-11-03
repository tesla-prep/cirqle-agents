import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";

import type { GBrainClientCredentials } from "./gbrain-client-credentials.js";
import type { QBrainChatCursor } from "./task-proposals.js";

const PAGE_LIMIT = 100;

const toolTextResultSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});
const chatDayPageSchema = z.object({
  slug: z.string().min(1),
  source_id: z.string().min(1),
  updated_at_iso: z.string().min(1),
});
const pageBodySchema = z.union([
  z.object({ compiled_truth: z.string() }),
  z.object({
    window: z.object({ text: z.string(), byte_start: z.number(), byte_end: z.number() }),
    next_cursor: z.string().nullish(),
  }),
]);

export interface ChatDayPage {
  sourceId: string;
  slug: string;
  updatedAt: string;
}

export class QBrainChats {
  private readonly client = new Client({
    name: "cirqle-task-secretary",
    version: "1.0.0",
  });

  constructor(
    private readonly gbrainUrl: string,
    private readonly credentials: GBrainClientCredentials,
  ) {}

  async connect(): Promise<void> {
    await this.client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", this.gbrainUrl), {
        fetch: (input, init) => this.credentials.fetch("read", input, init),
      }) as Transport,
    );
  }

  private async callTool(
    name: string,
    args: Record<string, string | number>,
  ): Promise<string> {
    const result = toolTextResultSchema.parse(
      await this.client.callTool({ name, arguments: args }),
    );
    const text = result.content[0]?.text;
    if (result.isError === true || text === undefined) {
      throw new Error(`QBrain tool ${name} returned no usable result.`);
    }
    return text;
  }

  async listChatDaysUpdatedAfter(
    cursor: Pick<QBrainChatCursor, "updatedAfter" | "updatedAfterSlug">,
  ): Promise<ChatDayPage[]> {
    const pages: ChatDayPage[] = [];
    let updatedAfter = cursor.updatedAfter;
    let updatedAfterSlug = cursor.updatedAfterSlug;
    for (;;) {
      const batch = z.array(chatDayPageSchema).parse(
        JSON.parse(
          await this.callTool("list_pages", {
            type: "telegram-chat-day",
            source_id: "__all__",
            updated_after: updatedAfter,
            updated_after_slug: updatedAfterSlug,
            sort: "updated_asc",
            limit: PAGE_LIMIT,
          }),
        ),
      );
      pages.push(
        ...batch.map(page => ({
          sourceId: page.source_id,
          slug: page.slug,
          updatedAt: page.updated_at_iso,
        })),
      );
      const last = pages.at(-1);
      if (batch.length < PAGE_LIMIT || !last) return pages;
      updatedAfter = last.updatedAt;
      updatedAfterSlug = last.slug;
    }
  }

  async readChatDay(page: ChatDayPage): Promise<string | undefined> {
    const parts: string[] = [];
    let cursor: string | undefined;
    let nextByte = 0;
    for (;;) {
      const body = pageBodySchema.safeParse(
        JSON.parse(
          await this.callTool("get_page", {
            slug: page.slug,
            source_id: page.sourceId,
            ...(cursor ? { cursor } : {}),
          }),
        ),
      );
      if (body.success && "compiled_truth" in body.data && !cursor) {
        return body.data.compiled_truth;
      }
      if (!body.success || !("window" in body.data) || body.data.window.byte_start !== nextByte) {
        console.warn(`Skipping QBrain page ${page.slug}: its body could not be read.`);
        return undefined;
      }
      parts.push(body.data.window.text);
      nextByte = body.data.window.byte_end;
      cursor = body.data.next_cursor ?? undefined;
      if (!cursor) return parts.join("");
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
