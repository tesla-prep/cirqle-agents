import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

import { z } from "zod";

import type { InvoiceEmailConfiguration } from "./config.js";
import type { InvoiceStatusSignal } from "./domain.js";

const MAX_CALLBACK_BYTES = 128 * 1024;
const callbackSchema = z.object({
  submissionId: z.string().min(1).max(200),
  paymentRequestId: z.string().min(1).max(200),
  sequence: z.number().int().positive(),
  kind: z.string().min(1).max(100),
  state: z.string().min(1).max(100),
  signingKeyReference: z.string().min(1).max(200),
  data: z.record(z.string(), z.unknown()),
}).strict();

class StatusCallbackError extends Error {
  constructor() {
    super("Invoice status callback is invalid.");
    this.name = "StatusCallbackError";
  }
}

export class StatusCallbackVerifier {
  constructor(private readonly configuration: InvoiceEmailConfiguration) {}

  async verify(request: IncomingMessage): Promise<InvoiceStatusSignal> {
    try {
      const timestamp = request.headers["x-jeff-timestamp"];
      const signature = request.headers["x-jeff-signature"];
      if (typeof timestamp !== "string" || typeof signature !== "string") {
        throw new StatusCallbackError();
      }
      const epochSeconds = Number(timestamp);
      if (!Number.isInteger(epochSeconds) || Math.abs(Date.now() / 1_000 - epochSeconds) > 300) {
        throw new StatusCallbackError();
      }
      const bytes = await this.read(request);
      const expected = createHmac("sha256", this.configuration.callback.signingKey)
        .update(timestamp)
        .update(".")
        .update(bytes)
        .digest();
      const suppliedHex = signature.startsWith("sha256=")
        ? signature.slice("sha256=".length)
        : "";
      const supplied = /^[a-f0-9]{64}$/i.test(suppliedHex)
        ? Buffer.from(suppliedHex, "hex")
        : Buffer.alloc(0);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        throw new StatusCallbackError();
      }
      const callback = callbackSchema.parse(JSON.parse(bytes.toString("utf8")));
      if (callback.signingKeyReference !== this.configuration.callback.signingKeyReference) {
        throw new StatusCallbackError();
      }
      return {
        submissionId: callback.submissionId,
        paymentRequestId: callback.paymentRequestId,
        sequence: callback.sequence,
        kind: callback.kind,
        state: callback.state,
        // The workflow refreshes authoritative state by submission ID. Keep
        // revision metadata and draft references out of Temporal history.
        data: {},
      };
    } catch (error) {
      if (error instanceof StatusCallbackError) throw error;
      throw new StatusCallbackError();
    }
  }

  private async read(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const bytes = chunk as Buffer;
      size += bytes.length;
      if (size > MAX_CALLBACK_BYTES) throw new StatusCallbackError();
      chunks.push(bytes);
    }
    return Buffer.concat(chunks);
  }
}
