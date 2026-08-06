import { Client, Connection } from "@temporalio/client";
import { NativeConnection } from "@temporalio/worker";

import type { TemporalConnectionConfiguration } from "./configuration.js";

export class TemporalConnectionConfigurationError extends Error {
  constructor() {
    super("Temporal connection configuration is invalid.");
    this.name = "TemporalConnectionConfigurationError";
  }
}

function addressHost(address: string): string {
  if (address.startsWith("[")) {
    const closingBracket = address.indexOf("]");
    return closingBracket === -1 ? address : address.slice(1, closingBracket);
  }
  return address.split(":", 1)[0] ?? address;
}

function isLocalTemporalAddress(address: string): boolean {
  const host = addressHost(address).toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function connectionSecurity(configuration: TemporalConnectionConfiguration): {
  tls?: true;
  apiKey?: string;
  metadata?: Record<string, string>;
} {
  if (!configuration.apiKey) {
    if (!isLocalTemporalAddress(configuration.address)) {
      throw new TemporalConnectionConfigurationError();
    }
    return {};
  }

  return {
    tls: true,
    apiKey: configuration.apiKey,
    metadata: { "temporal-namespace": configuration.namespace },
  };
}

export function assertTemporalConnectionConfiguration(
  configuration: TemporalConnectionConfiguration,
): void {
  connectionSecurity(configuration);
}

export interface TemporalClientConnection {
  client: Client;
  close(): Promise<void>;
}

export async function connectTemporalClient(
  configuration: TemporalConnectionConfiguration,
): Promise<TemporalClientConnection> {
  const connection = await Connection.connect({
    address: configuration.address,
    connectTimeout: configuration.rpcTimeoutMs,
    ...connectionSecurity(configuration),
  });

  return {
    client: new Client({
      connection,
      namespace: configuration.namespace,
    }),
    close: async () => {
      await connection.close();
    },
  };
}

export async function connectTemporalWorker(
  configuration: TemporalConnectionConfiguration,
): Promise<NativeConnection> {
  return await NativeConnection.connect({
    address: configuration.address,
    ...connectionSecurity(configuration),
  });
}
