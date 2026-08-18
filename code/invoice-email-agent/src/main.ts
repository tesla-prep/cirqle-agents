import {
  InvoiceEmailConfigurationError,
  readInvoiceEmailConfiguration,
} from "./config.js";
import {
  closeInvoiceEmailHttpServer,
  createInvoiceEmailHttpServer,
  listenInvoiceEmailHttpServer,
} from "./http-server.js";
import { InvoiceEmailRuntime } from "./runtime.js";
import { createInvoiceEmailRoutes } from "./routes.js";
import { getSafeErrorName } from "./safe-error-name.js";

async function run(): Promise<void> {
  const configuration = readInvoiceEmailConfiguration();
  const runtime = new InvoiceEmailRuntime(configuration);
  await runtime.start();
  const server = createInvoiceEmailHttpServer({
    configuration,
    readiness: runtime.readiness,
    route: createInvoiceEmailRoutes(runtime),
  });
  await listenInvoiceEmailHttpServer(server, configuration);
  console.info("invoice_email_ingress_started", {
    host: configuration.http.host,
    port: configuration.http.port,
    ingressEnabled: configuration.features.ingress,
  });

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal?: NodeJS.Signals): Promise<void> => {
    shutdownPromise ??= (async () => {
      if (signal) console.info("invoice_email_ingress_stopping", { signal });
      await closeInvoiceEmailHttpServer(server);
      await runtime.close();
    })();
    return shutdownPromise;
  };
  process.once("SIGINT", signal => void shutdown(signal));
  process.once("SIGTERM", signal => void shutdown(signal));
}

try {
  await run();
} catch (error) {
  console.error(
    error instanceof InvoiceEmailConfigurationError
      ? error.message
      : "Invoice Email ingress stopped unexpectedly.",
    error instanceof InvoiceEmailConfigurationError
      ? undefined
      : { errorName: getSafeErrorName(error) },
  );
  process.exitCode = 1;
}
