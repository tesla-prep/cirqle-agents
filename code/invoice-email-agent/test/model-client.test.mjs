import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createModelClient } from "../dist/model-client.js";

// One local server plays GBrain: OAuth metadata, the token endpoint and the
// model endpoint, which rejects the first token as if it had expired.
async function startGBrain() {
  const minted = [];
  const modelAuthorizations = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const base = `http://127.0.0.1:${server.address().port}`;
    if (request.url === "/.well-known/oauth-authorization-server") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        issuer: `${base}/`, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
        response_types_supported: ["code"], grant_types_supported: ["client_credentials"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      }));
      return;
    }
    if (request.url === "/token" && request.method === "POST") {
      const form = new URLSearchParams(body);
      minted.push({ grant: form.get("grant_type"), client: form.get("client_id"), scope: form.get("scope") });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ access_token: `token-${minted.length}`, token_type: "bearer", expires_in: 2592000 }));
      return;
    }
    if (request.url === "/v1/responses") {
      modelAuthorizations.push(request.headers.authorization);
      const expired = request.headers.authorization === "Bearer token-1";
      response.writeHead(expired ? 401 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(expired ? { error: "invalid_token" } : { id: "response-1" }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, minted, modelAuthorizations, base: `http://127.0.0.1:${server.address().port}` };
}

test("the model client mints its token from client credentials and renews it after a 401", async () => {
  const gbrain = await startGBrain();
  try {
    const client = createModelClient({
      baseUrl: `${gbrain.base}/v1`, authorizationServerUrl: gbrain.base,
      clientId: "jeff-model", clientSecret: "model-secret", scope: "model_invocation",
      timeoutMs: 5000, modelName: "test",
    });
    const result = await client.post("/responses", { body: { model: "test", input: [] } });
    assert.equal(result.id, "response-1");
    assert.deepEqual(gbrain.minted, [
      { grant: "client_credentials", client: "jeff-model", scope: "model_invocation" },
      { grant: "client_credentials", client: "jeff-model", scope: "model_invocation" },
    ]);
    assert.deepEqual(gbrain.modelAuthorizations, ["Bearer token-1", "Bearer token-2"]);
  } finally {
    gbrain.server.close();
  }
});
