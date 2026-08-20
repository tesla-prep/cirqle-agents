import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
  authenticateStripeEmployee,
  createStripeInboundMcpHttpServer,
} from "../dist/inbound-mcp-server.js";

test("authenticates an Entities token only by its digest", async () => {
  const seenDigests = [];
  const registry = {
    async findEntityId(tokenDigest) {
      seenDigests.push(tokenDigest);
      return "entity-andrey";
    },
  };

  assert.equal(
    await authenticateStripeEmployee("Bearer employee-secret", registry),
    "entity-andrey",
  );
  assert.deepEqual(seenDigests, [
    createHash("sha256").update("employee-secret").digest("hex"),
  ]);
});

test("rejects missing bearer credentials without querying Entities", async () => {
  let queried = false;
  const registry = {
    async findEntityId() {
      queried = true;
      return "entity-andrey";
    },
  };

  assert.equal(await authenticateStripeEmployee(undefined, registry), undefined);
  assert.equal(await authenticateStripeEmployee("Basic secret", registry), undefined);
  assert.equal(queried, false);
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
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.notEqual(address, null);
  assert.equal(typeof address, "object");
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${address.port}/mcp`),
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
