import assert from "node:assert/strict";
import test from "node:test";

import { contactLids, contactPhonesEventType, contactPhonesUpdates } from "../dist/contact-phones.js";

const server = "messenger.test";

test("a number's LID contacts are its LID private chats and the LID members of its groups", () => {
  const member = (userId, membership = "join") => ({ type: "m.room.member", state_key: userId, content: { membership } });
  const bridge = id => ({ type: "m.bridge", state_key: "whatsapp", content: { channel: { id } } });
  assert.deepEqual(contactLids([bridge("195799069757505@lid"), member(`@whatsapp_lid-195799069757505:${server}`)], server), ["195799069757505"]);
  assert.deepEqual(contactLids([bridge("14695551234@s.whatsapp.net")], server), []);
  assert.deepEqual(
    contactLids(
      [
        bridge("120363000000000001@g.us"),
        member(`@whatsapp_lid-111:${server}`),
        member(`@whatsapp_lid-222:${server}`, "leave"),
        member(`@whatsapp_14695551234:${server}`),
        member(`@whatsapp_lid-333:other.test`),
        member(`@anna:${server}`),
      ],
      server,
    ),
    ["111"],
  );
});

test("the space lists the known numbers once, in parts, and empties parts no longer needed", () => {
  const phones = new Map([["111", "+14695551111"], ["222", "+14695552222"]]);
  const listed = (stateKey, content) => ({ type: contactPhonesEventType, state_key: stateKey, content });
  assert.deepEqual(contactPhonesUpdates([], ["222", "111", "999", "111"], phones), [
    { stateKey: "0", content: { phones: { "111@lid": "+14695551111", "222@lid": "+14695552222" } } },
  ]);
  const current = listed("0", { phones: { "111@lid": "+14695551111", "222@lid": "+14695552222" } });
  assert.deepEqual(contactPhonesUpdates([current], ["111", "222"], phones), []);
  assert.deepEqual(contactPhonesUpdates([current, listed("1", { phones: { "333@lid": "+1" } })], ["111"], phones), [
    { stateKey: "0", content: { phones: { "111@lid": "+14695551111" } } },
    { stateKey: "1", content: { phones: {} } },
  ]);
  assert.deepEqual(contactPhonesUpdates([listed("1", { phones: {} })], [], phones), []);
  const many = new Map(Array.from({ length: 1500 }, (_, index) => [String(100000 + index), `+1469555${String(index).padStart(4, "0")}`]));
  const parts = contactPhonesUpdates([], many.keys(), many);
  assert.deepEqual(parts.map(part => [part.stateKey, Object.keys(part.content.phones).length]), [["0", 1000], ["1", 500]]);
  assert.ok(JSON.stringify(parts[0].content).length < 64 * 1024);
});
