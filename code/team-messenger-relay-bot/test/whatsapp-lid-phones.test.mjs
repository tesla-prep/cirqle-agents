import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { readWhatsAppLidPhones } from "../dist/whatsapp-lid-phones.js";

test("LID → number pairs come back in E.164, malformed rows are dropped", () => {
  const directory = mkdtempSync(join(tmpdir(), "lid-phones-"));
  const path = join(directory, "bridge.db");
  try {
    const bridge = new DatabaseSync(path);
    bridge.exec("CREATE TABLE whatsmeow_lid_map (lid TEXT PRIMARY KEY, pn TEXT NOT NULL)");
    const insert = bridge.prepare("INSERT INTO whatsmeow_lid_map (lid, pn) VALUES (?, ?)");
    insert.run("123456789012345", "14695550123");
    insert.run("not-a-lid", "14695550124");
    insert.run("223456789012345", "12");
    bridge.close();

    assert.deepEqual(readWhatsAppLidPhones(path), [{ lid: "123456789012345", phone: "+14695550123" }]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
