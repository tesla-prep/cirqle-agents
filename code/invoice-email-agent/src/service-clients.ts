import { z } from "zod";

import type { OAuthServiceConfiguration } from "./config.js";
import { OAuthHttpClient } from "./oauth-http-client.js";

const emptyResponseSchema = z.object({}).passthrough();

export class GBrainInvoiceClient {
  readonly http: OAuthHttpClient;

  constructor(configuration: OAuthServiceConfiguration) {
    this.http = new OAuthHttpClient(configuration);
  }

  async preflight(): Promise<void> {
    await this.http.jsonRequest(
      "/v1/invoice/target-preflight",
      { method: "GET" },
      emptyResponseSchema,
    );
  }
}

export class InvoiceAgentClient {
  readonly http: OAuthHttpClient;

  constructor(configuration: OAuthServiceConfiguration) {
    this.http = new OAuthHttpClient(configuration);
  }

  async preflight(): Promise<void> {
    await this.http.jsonRequest(
      "/v1/jeff/preflight",
      { method: "GET" },
      emptyResponseSchema,
    );
  }
}
