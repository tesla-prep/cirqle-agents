import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defaultPayloadConverter, StorageDriverClaim } from "@temporalio/common";
import { ExternalStorageRunner } from "@temporalio/common/lib/internal-non-workflow/external-storage-runner.js";
import proto from "@temporalio/proto";

import { createCrmTemporalDataConverter } from "../dist/temporal/payload-storage.js";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "crm-payload-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, "hubspot-oauth-tokens.json");
  const converter = createCrmTemporalDataConverter(tokenFile, true);
  return {
    directory: join(directory, "temporal-payloads"),
    tokenFile,
    driver: converter.externalStorage.drivers[0],
    runner: new ExternalStorageRunner(converter.externalStorage),
  };
}

test("SDK offloads a 34 MB rollover and a fresh ingress restores all state", async t => {
  const f = await fixture(t);
  const state = {
    checkpoint: "2026-09-02T22:42:00Z",
    proposals: [{ proposalId: "proposal-1", text: "Approve only after review" }],
    finalDecisions: [{ proposalId: "proposal-2", decision: "rejected" }],
    mutationOutcomes: [{ operationId: "write-1", status: "applied" }],
    pendingDeltas: [{ compiledTruth: "я🙂".repeat(6_000_000) }],
  };
  const original = defaultPayloadConverter.toPayload(state);
  assert.ok(original.data.byteLength > 34_000_000);
  const wire = await f.runner.store([original]);
  assert.ok(proto.temporal.api.common.v1.Payload.encode(wire[0]).finish().byteLength < 1024);

  const ingress = new ExternalStorageRunner(
    createCrmTemporalDataConverter(f.tokenFile, false).externalStorage,
  );
  const [restored] = await ingress.retrieve(wire);
  assert.deepEqual(defaultPayloadConverter.fromPayload(restored), state);
  // Existing plain history and ingress submissions stay unchanged.
  assert.deepEqual(await ingress.retrieve([original]), [original]);
  assert.deepEqual(await ingress.store([original]), [original]);
  assert.equal((await stat(f.directory)).mode & 0o777, 0o700);
  const files = await readdir(f.directory);
  assert.equal(files.length, 1);
  assert.equal((await stat(join(f.directory, files[0]))).mode & 0o777, 0o600);
});

test("small payloads remain readable JSON and require no storage directory", async t => {
  const f = await fixture(t);
  const payload = defaultPayloadConverter.toPayload({ message: "Hello" });
  assert.deepEqual(await f.runner.store([payload]), [payload]);
  assert.deepEqual(await f.runner.retrieve([payload]), [payload]);
  await assert.rejects(stat(f.directory), { code: "ENOENT" });
});

test("concurrent retries publish one immutable complete blob", async t => {
  const f = await fixture(t);
  const payload = defaultPayloadConverter.toPayload({ text: "x".repeat(300_000) });
  const results = await Promise.all(Array.from({ length: 8 }, () => f.runner.store([payload])));
  for (const result of results) {
    assert.deepEqual(result, results[0]);
    const [restored] = await f.runner.retrieve(result);
    assert.deepEqual(defaultPayloadConverter.fromPayload(restored), { text: "x".repeat(300_000) });
  }
  assert.equal((await readdir(f.directory)).length, 1);
});

test("missing or corrupted blobs fail closed; retry cannot overwrite corruption", async t => {
  const f = await fixture(t);
  const payload = defaultPayloadConverter.toPayload({ text: "x".repeat(300_000) });
  const wire = await f.runner.store([payload]);
  const [filename] = await readdir(f.directory);
  const path = join(f.directory, filename);
  const saved = await readFile(path);
  await writeFile(path, "corrupted");
  await assert.rejects(f.runner.retrieve(wire), /integrity/);
  await assert.rejects(f.runner.store([payload]), /integrity/);
  assert.equal((await readFile(path)).toString(), "corrupted");
  assert.deepEqual(await readdir(f.directory), [filename]);
  await writeFile(path, saved);
  assert.equal((await f.runner.retrieve(wire)).length, 1);
  await rm(path);
  await assert.rejects(f.runner.retrieve(wire), { code: "ENOENT" });
});

test("references cannot read arbitrary paths and aborted writes publish nothing", async t => {
  const f = await fixture(t);
  for (const key of ["../hubspot-oauth-tokens.json", "", "f".repeat(65)]) {
    await assert.rejects(
      f.driver.retrieve({}, [new StorageDriverClaim({ sha256: key })]),
      /Invalid CRM payload reference/,
    );
  }
  const signal = AbortSignal.abort();
  await assert.rejects(f.driver.store({ abortSignal: signal }, [defaultPayloadConverter.toPayload("large")]));
  assert.deepEqual(await readdir(f.directory), []);
});
