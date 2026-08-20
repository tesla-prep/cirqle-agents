import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createStripeInboundMcpHttpServer } from "../dist/inbound-mcp-server.js";

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.notEqual(address, null);
  assert.equal(typeof address, "object");
  return new URL(`http://127.0.0.1:${address.port}/mcp`);
}

test("authenticates an Entities token only by its digest", async () => {
  const seenDigests = [];
  const registry = {
    async findEntityId(tokenDigest) {
      seenDigests.push(tokenDigest);
      return "entity-andrey";
    },
  };

  const server = createStripeInboundMcpHttpServer(
    {},
    { async handleMcpConversation() { return { status: "answered", message: "ok" }; } },
    registry,
  );
  const client = new Client({ name: "auth-test-client", version: "1.0.0" });
  try {
    const url = await listen(server);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: "Bearer employee-secret" } },
    }));
    assert.ok(seenDigests.length > 0);
    assert.deepEqual([...new Set(seenDigests)], [
      createHash("sha256").update("employee-secret").digest("hex"),
    ]);
  } finally {
    await client.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test("rejects missing bearer credentials without querying Entities", async () => {
  let queried = false;
  const registry = {
    async findEntityId() {
      queried = true;
      return "entity-andrey";
    },
  };

  const server = createStripeInboundMcpHttpServer(
    {},
    { async handleMcpConversation() { return { status: "answered", message: "ok" }; } },
    registry,
  );
  try {
    const url = await listen(server);
    const missing = await fetch(url, { method: "POST" });
    const wrongScheme = await fetch(url, {
      method: "POST",
      headers: { authorization: "Basic secret" },
    });
    assert.equal(missing.status, 401);
    assert.equal(wrongScheme.status, 401);
    assert.equal(queried, false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("publishes ask_stripe only after employee grant authentication", async () => {
  const calls = [];
  const registry = {
    async findEntityId() {
      return "entity-andrey";
    },
  };
  const application = {
    async handleMcpConversation(entityId, question) {
      calls.push({ entityId, question });
      return { status: "answered", message: "Created" };
    },
  };
  const server = createStripeInboundMcpHttpServer(
    {},
    application,
    registry,
  );
  const url = await listen(server);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    url,
    { requestInit: { headers: { authorization: "Bearer entity-token" } } },
  );

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name), ["ask_stripe"]);
    const result = await client.callTool({
      name: "ask_stripe",
      arguments: {
        requestId: "turn-1",
        question: "Create The Shawshank Redemption for 100 dollars",
      },
    });
    assert.deepEqual(result.content, [
      {
        type: "text",
        text: JSON.stringify({ status: "answered", message: "Created" }),
      },
    ]);
    assert.deepEqual(calls, [
      {
        entityId: "entity-andrey",
        question: {
          requestId: "turn-1",
          question: "Create The Shawshank Redemption for 100 dollars",
        },
      },
    ]);
  } finally {
    await client.close();
    await new Promise(resolve => server.close(resolve));
  }
});
