import assert from "node:assert/strict";
import test from "node:test";

import { GBrainMcpConnection } from "../dist/gbrain-mcp.js";

const CANDIDATE = { sourceId: "crm", slug: "deal/1", updatedAt: "2026-10-15T10:00:00.000Z" };

const REVISION = {
  version_id: "v1",
  source_id: "crm",
  slug: "deal/1",
  revision_at: "2026-10-15T10:00:00.000Z",
  compiled_truth: "truth",
  frontmatter: {},
};

function connectionReturning(content) {
  const connection = new GBrainMcpConnection({
    limits: { mcpTimeoutMs: 1000 },
    gbrain: {
      mcpUrl: "https://gbrain.example.com/mcp",
      clientId: "client",
      clientSecret: "secret",
    },
  });
  connection.server.callToolResult = async () => ({ content });
  return connection;
}

test("reads the JSON body from the first block and ignores trailing notice blocks", async () => {
  const connection = connectionReturning([
    { type: "text", text: JSON.stringify([REVISION]) },
    { type: "text", text: "[gbrain notice] listing_truncated: more rows remain" },
  ]);

  const revisions = await connection.listRevisionSnapshots(CANDIDATE);

  assert.deepEqual(revisions, [
    {
      sourceId: "crm",
      slug: "deal/1",
      versionId: "v1",
      revisedAt: "2026-10-15T10:00:00.000Z",
      compiledTruth: "truth",
      frontmatter: {},
    },
  ]);
});

test("rejects a result without a text body", async () => {
  await assert.rejects(
    connectionReturning([]).listRevisionSnapshots(CANDIDATE),
    { message: "GBrain MCP integration failed: invalid_output." },
  );
  await assert.rejects(
    connectionReturning([{ type: "image", data: "", mimeType: "image/png" }]).listRevisionSnapshots(CANDIDATE),
    { message: "GBrain MCP integration failed: invalid_output." },
  );
});
