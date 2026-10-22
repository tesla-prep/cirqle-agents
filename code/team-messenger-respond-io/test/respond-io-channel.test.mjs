import assert from "node:assert/strict";
import test from "node:test";

import { contactAllowed, contactDigits } from "../dist/config.js";
import { openFileLink, signFileLink } from "../dist/media-links.js";
import {
  chatAuthorOf,
  deliveryStatusOf,
  readStatusesOf,
  respondIoMessagesOf,
} from "../dist/respond-io/events-from-matrix.js";
import { matrixAttachmentContentOf, matrixContentOf } from "../dist/respond-io/matrix-content-of.js";
import { whatsAppChatFrom } from "../dist/whatsapp-chats/whatsapp-chat.js";

const server = "matrix.example.com";
const owner = `@account_whatsapp_wa-main:${server}`;
const adapter = `@respond-io:${server}`;

const member = (userId, membership = "join", displayname) => ({
  type: "m.room.member",
  state_key: userId,
  content: { membership, ...(displayname ? { displayname } : {}) },
});
const bridge = (id, roomType = "dm") => ({
  type: "m.bridge",
  state_key: `${server}/whatsapp`,
  content: { "com.beeper.room_type": roomType, channel: { id } },
});

// A real chat on our number: the contact is known only by a LID, and our own number's puppet is in it too.
const lidChatState = [
  bridge("268169855918296@lid"),
  member(owner),
  member(`@whatsapp_lid-39742053834851:${server}`, "join", "CIRQLE | Frisco (WA)"),
  member(`@whatsapp_lid-268169855918296:${server}`, "join", "Que Lachelle (WA)"),
  member(`@anna:${server}`),
];
const chat = whatsAppChatFrom("!room", lidChatState, server);

test("a private chat names the contact by the portal id, never by our own number's puppet", () => {
  assert.deepEqual(chat, {
    room: "!room",
    numberOwner: owner,
    contactPuppet: `@whatsapp_lid-268169855918296:${server}`,
    contactAddress: { kind: "lid", lid: "268169855918296" },
    contactName: "Que Lachelle",
  });
  const byNumber = whatsAppChatFrom("!r2", [bridge("14695551234@s.whatsapp.net"), member(owner)], server);
  assert.deepEqual(byNumber.contactAddress, { kind: "phone", phone: "+14695551234" });
  assert.equal(byNumber.contactPuppet, `@whatsapp_14695551234:${server}`);
});

test("groups, and chats our number's owner has left, are not chats", () => {
  assert.equal(whatsAppChatFrom("!g", [bridge("120363@g.us", "group"), member(owner)], server), undefined);
  assert.equal(whatsAppChatFrom("!o", [bridge("14695551234@s.whatsapp.net"), member(owner, "leave")], server), undefined);
  assert.equal(whatsAppChatFrom("!t", [bridge("14695551234@s.whatsapp.net"), member(`@account_telegram_x:${server}`)], server), undefined);
});

test("the customer writes as their puppet; staff, the phone and the owner are our side; the adapter is never echoed", () => {
  assert.equal(chatAuthorOf(`@whatsapp_lid-268169855918296:${server}`, chat, adapter, server), "customer");
  assert.equal(chatAuthorOf(`@whatsapp_lid-39742053834851:${server}`, chat, adapter, server), "our-side");
  assert.equal(chatAuthorOf(`@anna:${server}`, chat, adapter, server), "our-side");
  assert.equal(chatAuthorOf(owner, chat, adapter, server), "our-side");
  for (const ignored of [adapter, `@whatsappbot:${server}`, `@relay-bot:${server}`, `@learning-center:${server}`, "@x:other.org"]) {
    assert.equal(chatAuthorOf(ignored, chat, adapter, server), "ignored", ignored);
  }
});

const event = (content, type = "m.room.message") => ({
  type,
  room_id: "!room",
  sender: "@x",
  event_id: "$e",
  origin_server_ts: 1,
  content,
});
const linkFor = file => `https://link/${file.fileName}|${file.mimeType}`;

test("text, location and files become Respond.io messages; a caption follows its file as text", () => {
  assert.deepEqual(respondIoMessagesOf(event({ msgtype: "m.text", body: "Hi" }), linkFor), [{ type: "text", text: "Hi" }]);
  assert.deepEqual(respondIoMessagesOf(event({ msgtype: "m.location", body: "Frisco", geo_uri: "geo:33.15,-96.82" }), linkFor), [
    { type: "location", latitude: 33.15, longitude: -96.82, address: "Frisco" },
  ]);
  assert.deepEqual(
    respondIoMessagesOf(
      event({ msgtype: "m.image", body: "our class", filename: "photo.jpg", url: "mxc://s/a", info: { mimetype: "image/jpeg" } }),
      linkFor,
    ),
    [
      {
        type: "attachment",
        attachment: { type: "image", url: "https://link/photo.jpg|image/jpeg", fileName: "photo.jpg", mimeType: "image/jpeg", description: "our class" },
      },
      { type: "text", text: "our class" },
    ],
  );
  assert.deepEqual(respondIoMessagesOf(event({ msgtype: "m.file", body: "plan.pdf", url: "mxc://s/b" }), linkFor), [
    { type: "attachment", attachment: { type: "file", url: "https://link/plan.pdf|undefined", fileName: "plan.pdf" } },
  ]);
});

test("edits, notices and other event types are not sent", () => {
  assert.deepEqual(respondIoMessagesOf(event({ msgtype: "m.text", body: "* fixed", "m.relates_to": { rel_type: "m.replace", event_id: "$a" } }), linkFor), []);
  assert.deepEqual(respondIoMessagesOf(event({ msgtype: "m.notice", body: "bridge says" }), linkFor), []);
  assert.deepEqual(respondIoMessagesOf(event({ body: "x" }, "m.reaction"), linkFor), []);
});

test("the bridge's send status is sent, delivered or failed; the contact's read receipt is read", () => {
  const status = content => deliveryStatusOf(event({ "m.relates_to": { rel_type: "m.reference", event_id: "$sent" }, ...content }, "com.beeper.message_send_status"));
  assert.deepEqual(status({ status: "SUCCESS" }).status, { value: "sent" });
  assert.deepEqual(status({ status: "SUCCESS", delivered_to_users: ["@whatsapp_lid-1:s"] }).status, { value: "delivered" });
  assert.deepEqual(status({ status: "FAIL", reason: "m_foreign", message: "Not on WhatsApp" }), {
    type: "message_status",
    mId: "$sent",
    timestamp: 1,
    status: { value: "failed", message: "Not on WhatsApp" },
  });
  assert.equal(status({ status: "PENDING" }), undefined);
  assert.equal(deliveryStatusOf(event({ msgtype: "m.text", body: "x" })), undefined);

  const receipt = {
    type: "m.receipt",
    room_id: "!room",
    content: {
      $mine: { "m.read": { [`@whatsapp_lid-268169855918296:${server}`]: { ts: 5 } } },
      $staff: { "m.read": { [`@anna:${server}`]: { ts: 6 } } },
    },
  };
  assert.deepEqual(readStatusesOf(receipt, chat), [{ type: "message_status", mId: "$mine", timestamp: 5, status: { value: "read" } }]);
});

test("a file link opens its one file until it expires, and not when tampered with", () => {
  const file = { uri: "mxc://s/abc", fileName: "plan.pdf", mimeType: "application/pdf" };
  const token = signFileLink(file, "s".repeat(32), new Date(10_000));
  assert.deepEqual(openFileLink(token, "s".repeat(32), new Date(9_000)), file);
  assert.equal(openFileLink(token, "s".repeat(32), new Date(10_001)), undefined);
  assert.equal(openFileLink(token, "t".repeat(32), new Date(9_000)), undefined);
  const [payload, signature] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ u: "mxc://s/other", n: "x", e: 10_000 })).toString("base64url");
  assert.equal(openFileLink(`${forged}.${signature}`, "s".repeat(32), new Date(9_000)), undefined);
  assert.equal(openFileLink(payload, "s".repeat(32), new Date(9_000)), undefined);
});

test("a manager's message becomes the Matrix message the bridge sends from our number", () => {
  assert.deepEqual(matrixContentOf({ type: "text", text: "Hello" }), { msgtype: "m.text", body: "Hello" });
  assert.deepEqual(matrixContentOf({ type: "quick_reply", title: "Which day?", replies: ["Mon", "Tue"] }), {
    msgtype: "m.text",
    body: "Which day?\n1. Mon\n2. Tue",
  });
  assert.deepEqual(matrixContentOf({ type: "location", latitude: 1.5, longitude: -2 }), {
    msgtype: "m.location",
    body: "1.5,-2",
    geo_uri: "geo:1.5,-2",
  });
  assert.deepEqual(
    matrixAttachmentContentOf({
      attachment: { type: "image", url: "https://cdn.respond.io/x/Price%20list.png", description: "Prices" },
      uri: "mxc://s/up",
      size: 10,
      mimeType: "image/png",
    }),
    { msgtype: "m.image", body: "Prices", filename: "Price list.png", url: "mxc://s/up", info: { mimetype: "image/png", size: 10 } },
  );
});

test("a pilot list lets only its numbers through; an empty list lets everyone", () => {
  const onlyContacts = contactDigits(" +1 302 618-0314, ");
  assert.deepEqual([...onlyContacts], ["13026180314"]);
  assert.equal(contactAllowed({ onlyContacts }, "+13026180314"), true);
  assert.equal(contactAllowed({ onlyContacts }, "+79648986389"), false);
  assert.equal(contactDigits(""), null);
  assert.equal(contactAllowed({ onlyContacts: null }, "+79648986389"), true);
});
