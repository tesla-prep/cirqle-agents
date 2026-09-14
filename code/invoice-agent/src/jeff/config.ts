import { z } from "zod";

import type { InvoiceApiConfiguration } from "../config.js";

const clientId = z.string().regex(/^gbrain_cl_[a-f0-9]{64}$/);
const configurationSchema = z.object({
  GBRAIN_JEFF_PROCESSOR_CLIENT_ID: clientId,
  GBRAIN_JEFF_PROCESSOR_CLIENT_SECRET: z.string().trim().min(32),
  JEFF_OAUTH_CLIENT_IDS: z.string().trim().min(1),
  INVOICE_STATUS_REPORTER_OAUTH_CLIENT_IDS: z.string().trim().default(""),
});

export interface JeffConfiguration {
  processorApi: InvoiceApiConfiguration;
  clientIds: ReadonlySet<string>;
  statusReporterClientIds: ReadonlySet<string>;
}

export function readJeffConfiguration(
  environment: NodeJS.ProcessEnv,
  baseUrl: string,
  timeoutMs: number,
): JeffConfiguration | undefined {
  const enabled = z.enum(["true", "false"]).default("false").parse(environment.JEFF_API_ENABLED);
  if (enabled === "false") return undefined;
  const parsed = configurationSchema.parse(environment);
  const ids = (value: string) => new Set(value.split(",").filter(Boolean).map(value => clientId.parse(value.trim())));
  const clientIds = ids(parsed.JEFF_OAUTH_CLIENT_IDS);
  const statusReporterClientIds = ids(parsed.INVOICE_STATUS_REPORTER_OAUTH_CLIENT_IDS);
  if (clientIds.size === 0 || [...clientIds].some(id => statusReporterClientIds.has(id)) ||
    clientIds.has(parsed.GBRAIN_JEFF_PROCESSOR_CLIENT_ID) || statusReporterClientIds.has(parsed.GBRAIN_JEFF_PROCESSOR_CLIENT_ID)) {
    throw new Error("Jeff and provider status reporter identities must be separate.");
  }
  return {
    clientIds,
    statusReporterClientIds,
    processorApi: {
      baseUrl,
      clientId: parsed.GBRAIN_JEFF_PROCESSOR_CLIENT_ID,
      clientSecret: parsed.GBRAIN_JEFF_PROCESSOR_CLIENT_SECRET,
      timeoutMs,
      scope: "invoice",
    },
  };
}
