import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { WhatsAppFirstChats } from "../dist/whatsapp-first-chats.js";
import { readWhatsAppLidPhones } from "../dist/whatsapp-lid-phones.js";

test("a restriction permits an existing chat by LID or number only for its own inbox", async () => {
  const directory = mkdtempSync(join(tmpdir(), "wa-guard-"));
  const path = join(directory, "bridge.db");
  try {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE whatsmeow_lid_map (lid TEXT PRIMARY KEY, pn TEXT); INSERT INTO whatsmeow_lid_map VALUES ('1234', '14695550123')");
    db.exec("CREATE TABLE message (room_receiver TEXT, room_id TEXT); INSERT INTO message VALUES ('1111', '1234@lid')");
    db.close();
    const guard = new WhatsAppFirstChats({}, "test", path);
    const login = { id: "1111", state: "CONNECTED", restrictedUntil: new Date(Date.now() + 60_000) };
    const create = async () => ({ id: "ok" });
    for (const identifier of ["lid-1234", "+14695550123"]) {
      assert.equal((await guard.open(login, identifier, create)).id, "ok");
      await assert.rejects(guard.open({ ...login, id: "2222" }, identifier, create), /restricted/);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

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
