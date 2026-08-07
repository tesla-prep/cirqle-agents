import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { HubSpotOAuthProvider } from "../dist/hubspot-oauth.js";

test("persists and reloads the latest HubSpot OAuth tokens privately", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cirqle-hubspot-oauth-"));
  t.after(async () => await rm(directory, { recursive: true }));
  const tokenFile = join(directory, "tokens.json");
  const configuration = {
    mcpUrl: "https://mcp.hubspot.com",
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUrl: "http://localhost:8765/oauth/callback",
    tokenFile,
  };
  const initialTokens = {
    access_token: "initial-access",
    refresh_token: "initial-refresh",
    token_type: "Bearer",
    expires_in: 1800,
  };
  const provider = new HubSpotOAuthProvider(configuration);

  const addClientAuthentication = provider.addClientAuthentication;
  const clientParameters = new URLSearchParams();
  addClientAuthentication(new Headers(), clientParameters);
  assert.equal(clientParameters.get("client_id"), configuration.clientId);
  assert.equal(clientParameters.get("client_secret"), configuration.clientSecret);

  await provider.saveTokens(initialTokens);
  assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
  assert.deepEqual(
    await new HubSpotOAuthProvider(configuration).tokens(),
    initialTokens,
  );

  await provider.saveTokens({
    access_token: "refreshed-access",
    token_type: "Bearer",
    expires_in: 1800,
  });
  assert.deepEqual(JSON.parse(await readFile(tokenFile, "utf8")), {
    access_token: "refreshed-access",
    refresh_token: "initial-refresh",
    token_type: "Bearer",
    expires_in: 1800,
  });
});
