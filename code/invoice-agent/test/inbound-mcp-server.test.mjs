import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createInvoiceInboundMcpHttpServer } from "../dist/inbound-mcp-server.js";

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

test("authenticates an employee token only by its digest", async () => {
  const seenDigests = [];
  const registry = {
    async findEntityId(tokenDigest) {
      seenDigests.push(tokenDigest);
      return "entity-andrey";
    },
  };
  const server = createInvoiceInboundMcpHttpServer(
    {},
    {
      async handleMcpConversation() {
        return { status: "answered", message: "ok", outcome: "active" };
      },
    },
    registry,
  );
  const client = new Client({ name: "auth-test-client", version: "1.0.0" });
  try {
    const url = await listen(server);
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: {
          headers: { authorization: "Bearer employee-secret" },
        },
      }),
    );
    assert.ok(seenDigests.length > 0);
    assert.deepEqual([...new Set(seenDigests)], [
      createHash("sha256").update("employee-secret").digest("hex"),
    ]);
  } finally {
    await client.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test("rejects missing bearer credentials without querying the registry", async () => {
  let queried = false;
  const registry = {
    async findEntityId() {
      queried = true;
      return "entity-andrey";
    },
  };
  const server = createInvoiceInboundMcpHttpServer(
    {},
    {
      async handleMcpConversation() {
        return { status: "answered", message: "ok", outcome: "active" };
      },
    },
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

test("publishes only ask_invoice and binds the authenticated employee", async () => {
  const calls = [];
  const server = createInvoiceInboundMcpHttpServer(
    {},
    {
      async handleMcpConversation(actorId, question) {
        calls.push({ actorId, question });
        return {
          status: "answered",
          message: "Which bank should hold the draft?",
          outcome: "active",
        };
      },
    },
    { async findEntityId() { return "entity-andrey"; } },
  );
  const url = await listen(server);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: "Bearer entity-token" } },
  });

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name), ["ask_invoice"]);
    const result = await client.callTool({
      name: "ask_invoice",
      arguments: {
        requestId: "turn-1",
        question: "Please analyze this invoice",
        conversation: [{ role: "user", text: "I have an invoice" }],
        attachment: {
          mediaType: "application/pdf",
          contentBase64: "JVBERg==",
        },
      },
    });
    assert.deepEqual(result.content, [
      {
        type: "text",
        text: JSON.stringify({
          status: "answered",
          message: "Which bank should hold the draft?",
          outcome: "active",
        }),
      },
    ]);
    assert.deepEqual(calls, [
      {
        actorId: "entity-andrey",
        question: {
          requestId: "turn-1",
          question: "Please analyze this invoice",
          conversation: [{ role: "user", text: "I have an invoice" }],
          attachment: {
            mediaType: "application/pdf",
            contentBase64: "JVBERg==",
          },
        },
      },
    ]);
  } finally {
    await client.close();
    await new Promise(resolve => server.close(resolve));
  }
});
