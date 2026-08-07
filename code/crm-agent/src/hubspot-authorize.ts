import { createServer } from "node:http";

import { auth } from "@modelcontextprotocol/sdk/client/auth.js";

import { readOfficialHubSpotConfiguration } from "./config.js";
import { HubSpotOAuthProvider } from "./hubspot-oauth.js";

const authorizationTimeoutMs = 5 * 60 * 1_000;

async function authorize(): Promise<void> {
  const configuration = readOfficialHubSpotConfiguration();
  let resolveCode: (code: string) => void;
  let rejectCode: (error: Error) => void;
  const authorizationCode = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  const redirectUrl = new URL(configuration.redirectUrl);
  const provider = new HubSpotOAuthProvider(configuration, authorizationUrl => {
    console.info("Open this HubSpot authorization URL in your browser:");
    console.info(authorizationUrl.toString());
  });
  const server = createServer((request, response) => {
    try {
      const callbackUrl = new URL(
        request.url ?? "/",
        configuration.redirectUrl,
      );
      if (
        request.method !== "GET" ||
        callbackUrl.pathname !== redirectUrl.pathname
      ) {
        response.writeHead(404).end("Not found");
        return;
      }
      if (callbackUrl.searchParams.get("state") !== provider.authorizationState) {
        throw new Error("HubSpot OAuth state did not match.");
      }
      const authorizationError = callbackUrl.searchParams.get("error");
      if (authorizationError) {
        throw new Error(`HubSpot authorization failed: ${authorizationError}.`);
      }
      const code = callbackUrl.searchParams.get("code");
      if (!code) throw new Error("HubSpot authorization code is missing.");
      response
        .writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
        .end("HubSpot authorization completed. You can close this tab.");
      resolveCode(code);
    } catch (error) {
      response
        .writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
        .end("HubSpot authorization failed.");
      rejectCode(error instanceof Error ? error : new Error("OAuth failed."));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(
      Number(redirectUrl.port),
      redirectUrl.hostname,
      () => resolve(),
    );
  });

  try {
    const initialResult = await auth(provider, {
      serverUrl: configuration.mcpUrl,
    });
    if (initialResult === "AUTHORIZED") {
      console.info("hubspot_oauth_authorized");
      return;
    }
    const code = await Promise.race([
      authorizationCode,
      new Promise<never>((_resolve, reject) => {
        setTimeout(
          () => reject(new Error("HubSpot authorization timed out.")),
          authorizationTimeoutMs,
        ).unref();
      }),
    ]);
    const completionResult = await auth(provider, {
      serverUrl: configuration.mcpUrl,
      authorizationCode: code,
    });
    if (completionResult !== "AUTHORIZED") {
      throw new Error("HubSpot authorization did not complete.");
    }
    console.info("hubspot_oauth_authorized");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

try {
  await authorize();
} catch (error) {
  console.error(
    "HubSpot authorization failed.",
    { errorName: error instanceof Error ? error.name : "UnknownError" },
  );
  process.exitCode = 1;
}
