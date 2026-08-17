import { createServer } from "node:http";

import { EmployeeMcpAccessRegistry } from "@cirqle/mcp-access-registry";
import { connectTemporalClient } from "@cirqle/orchestration";

import {
  InvoiceAgentConfigurationError,
  readInvoiceMcpIngressConfiguration,
} from "./config.js";
import { InvoiceIngressClient } from "./invoice/ingress-client.js";
import { InvoiceTemporalClient } from "./invoice/workflow-client.js";
import { JeffInvoiceApplication } from "./jeff/application.js";
import { JeffOAuthAuthenticator } from "./jeff/auth.js";
import { JeffGBrainClient } from "./jeff/gbrain-client.js";
import { handleJeffRequest } from "./jeff/http.js";
import { InvoiceMcpApplication } from "./mcp/invoice-mcp-application.js";
import { handleInvoiceMcpRequest } from "./mcp/invoice-mcp-http.js";
import { getSafeErrorName } from "./safe-error-name.js";

const MCP_PATH = "/mcp";

async function run(): Promise<void> {
  const configuration = readInvoiceMcpIngressConfiguration();
  const temporalConnection = await connectTemporalClient(
    configuration.temporal,
  );
  const invoiceApi = new InvoiceIngressClient(configuration.invoiceApi);
  await invoiceApi.preflight();
  const application = new InvoiceMcpApplication(
    configuration,
    invoiceApi,
    new InvoiceTemporalClient(temporalConnection.client, configuration.temporal),
  );
  const jeffTarget = new JeffGBrainClient(
    configuration.invoiceApi,
    configuration.invoiceApi.clientId,
  );
  if (configuration.jeff.enabled) await jeffTarget.preflight();
  const jeffApplication = new JeffInvoiceApplication(
    jeffTarget,
    application,
    configuration.jeff.maxAttachmentBytes,
  );
  const jeffAuthenticator = new JeffOAuthAuthenticator(configuration);
  const employeeRegistry = new EmployeeMcpAccessRegistry({
    databaseUrl: configuration.accessRegistryDatabaseUrl,
    grant: { service: "invoice", scope: "invoice" },
    onUnavailable: service => {
      console.error("employee_mcp_registry_lookup_failed", { service });
    },
  });

  const httpServer = createServer((request, response) => {
    void (async () => {
      try {
        if (await handleJeffRequest({
          request,
          response,
          application: jeffApplication,
          authenticator: jeffAuthenticator,
          configuration,
        })) {
          return;
        }
        if (request.url?.split("?")[0] !== MCP_PATH) {
          response
            .writeHead(404, { "content-type": "application/json" })
            .end(JSON.stringify({ error: "not_found" }));
          return;
        }
        await handleInvoiceMcpRequest({
          request,
          response,
          application,
          configuration,
          employeeRegistry,
        });
      } catch (error) {
        console.error("mcp_request_failed", {
          errorName: getSafeErrorName(error),
        });
        if (!response.headersSent) {
          response
            .writeHead(500, { "content-type": "application/json" })
            .end(JSON.stringify({ error: "internal_error" }));
        }
      }
    })();
  });

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) {
        console.info("mcp_ingress_stopping", { signal });
      }
      await new Promise<void>((resolve) => {
        httpServer.close(() => {
          resolve();
        });
      });
      await temporalConnection.close();
    })();
    return shutdownPromise;
  };

  process.once("SIGINT", (signal) => {
    void shutdown(signal);
  });
  process.once("SIGTERM", (signal) => {
    void shutdown(signal);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(configuration.http.port, configuration.http.host, () => {
      console.info("mcp_ingress_started", {
        host: configuration.http.host,
        port: configuration.http.port,
        path: MCP_PATH,
        jeffApiEnabled: configuration.jeff.enabled,
      });
      resolve();
    });
  });
}

try {
  await run();
} catch (error) {
  if (error instanceof InvoiceAgentConfigurationError) {
    console.error(error.message);
  } else {
    console.error("Invoice MCP ingress stopped unexpectedly.", {
      errorType: "startup_error",
      errorName: getSafeErrorName(error),
    });
  }
  process.exitCode = 1;
}
