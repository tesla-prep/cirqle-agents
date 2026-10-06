import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, link, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  ExternalStorage,
  StorageDriverClaim,
  type DataConverter,
  type Payload,
  type StorageDriver,
  type StorageDriverRetrieveContext,
  type StorageDriverStoreContext,
} from "@temporalio/common";
import proto from "@temporalio/proto";

const payloadProto = proto.temporal.api.common.v1.Payload;

// The worker and ingress share this persistent directory beside the OAuth
// token file. Never put these blobs inside a disposable release or /run.
class CrmPayloadStorage implements StorageDriver {
  readonly name = "cirqle-crm-files-v1";
  readonly type = "cirqle.crm.files";

  constructor(private readonly directory: string) {}

  async store(
    context: StorageDriverStoreContext,
    payloads: Payload[],
  ): Promise<StorageDriverClaim[]> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const parent = await open(dirname(this.directory), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    const claims: StorageDriverClaim[] = [];
    for (const payload of payloads) {
      context.abortSignal?.throwIfAborted();
      const bytes = payloadProto.encode(payload).finish();
      const digest = createHash("sha256").update(bytes).digest("hex");
      const destination = join(this.directory, digest);
      const temporary = join(this.directory, `.${randomUUID()}`);
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(bytes);
        await file.sync();
        await file.close();
        context.abortSignal?.throwIfAborted();
        try {
          await link(temporary, destination);
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") {
            throw error;
          }
          // A retry may already have committed this blob. Never accept a
          // corrupt existing file or overwrite it while a reader is using it.
          await this.readVerified(digest);
        }
        const directory = await open(this.directory, "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
        claims.push(new StorageDriverClaim({ sha256: digest }));
      } finally {
        await file.close();
        await unlink(temporary);
      }
    }
    return claims;
  }

  async retrieve(
    context: StorageDriverRetrieveContext,
    claims: StorageDriverClaim[],
  ): Promise<Payload[]> {
    const payloads: Payload[] = [];
    for (const claim of claims) {
      context.abortSignal?.throwIfAborted();
      payloads.push(payloadProto.decode(await this.readVerified(claim.claimData.sha256)));
    }
    return payloads;
  }

  private async readVerified(digest: string | undefined): Promise<Buffer> {
    if (!digest || !/^[a-f0-9]{64}$/.test(digest)) {
      throw new Error("Invalid CRM payload reference.");
    }
    const bytes = await readFile(join(this.directory, digest));
    if (createHash("sha256").update(bytes).digest("hex") !== digest) {
      throw new Error("CRM payload integrity check failed.");
    }
    return bytes;
  }
}

export function createCrmTemporalDataConverter(
  tokenFile: string,
  storePayloads: boolean,
): DataConverter {
  const driver = new CrmPayloadStorage(join(dirname(tokenFile), "temporal-payloads"));
  return {
    externalStorage: new ExternalStorage({
      drivers: [driver],
      payloadSizeThreshold: 256 * 1024,
      // Ingress can decode results but retains its read-only filesystem.
      ...(storePayloads ? {} : { driverSelector: () => null }),
    }),
  };
}
