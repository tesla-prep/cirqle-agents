import assert from "node:assert/strict";
import test from "node:test";

import { anotherInboxRelays, primaryLogin, relayLoginFor } from "../dist/account-logins.js";
import { portalReceiver, privateChatContact } from "../dist/bridged-room-kind.js";
import { directChatsWith } from "../dist/staff-direct-chats.js";
import { inboxState } from "../dist/team-room-setup.js";

const server = "messenger.test";
const company = { id: "16463313251", name: "+16463313251", loggedOut: true };
const andrey = { id: "13026180314", name: "+13026180314", loggedOut: false };

test("an account with two numbers is shown as, and opens chats through, the connected one", () => {
  assert.equal(primaryLogin([company, andrey]), andrey);
  assert.equal(primaryLogin([andrey, company]), andrey);
  assert.equal(primaryLogin([company]), company);
  assert.equal(primaryLogin([]), undefined);
});

test("a private chat is relayed through the number it belongs to, whatever the bridge lists first", () => {
  for (const logins of [[company, andrey], [andrey, company]]) {
    const chat = { receiver: andrey.id, loginsInChat: undefined };
    assert.equal(relayLoginFor(logins, chat, company.id), andrey);
  }
  assert.equal(relayLoginFor([andrey], { receiver: "unknown", loginsInChat: undefined }, undefined), undefined);
});

test("a group is relayed through a number that is in it, connected first, and keeps a working relay", () => {
  const both = [company, andrey];
  assert.equal(relayLoginFor(both, { receiver: undefined, loginsInChat: [andrey.id] }, company.id), andrey);
  assert.equal(relayLoginFor(both, { receiver: undefined, loginsInChat: [company.id] }, undefined), company);
  assert.equal(relayLoginFor(both, { receiver: undefined, loginsInChat: [company.id, andrey.id] }, company.id), andrey);
  const relinked = { ...company, loggedOut: false };
  assert.equal(relayLoginFor([relinked, andrey], { receiver: undefined, loginsInChat: undefined }, relinked.id), relinked);
  assert.equal(relayLoginFor(both, { receiver: undefined, loginsInChat: [] }, undefined), undefined);
});

test("reads the owning login and the contact of a bridged private chat", () => {
  const bridge = (roomType, receiver) => ({
    type: "m.bridge",
    state_key: `${server}/whatsapp`,
    content: { "com.beeper.room_type": roomType, channel: { "fi.mau.receiver": receiver } },
  });
  const member = (userId, membership) => ({ type: "m.room.member", state_key: userId, content: { membership } });
  const contact = `@whatsapp_lid-195799069757505:${server}`;
  const dm = [
    bridge("dm", andrey.id),
    member(`@account_whatsapp_main:${server}`, "join"),
    member(`@whatsappbot:${server}`, "join"),
    member(`@anna:${server}`, "join"),
    member(contact, "join"),
  ];
  assert.equal(portalReceiver(dm), andrey.id);
  assert.equal(privateChatContact(dm), contact);
  assert.equal(portalReceiver([bridge("group", "")]), undefined);
  assert.equal(privateChatContact([bridge("group", ""), member(contact, "join")]), undefined);
  assert.equal(privateChatContact([bridge("dm", andrey.id), member(contact, "leave")]), undefined);
});

test("adds private chats to m.direct without dropping what the person already has", () => {
  const contact = `@whatsapp_lid-1:${server}`;
  const own = { [`@petr:${server}`]: ["!own"] };
  assert.deepEqual(directChatsWith(own, [{ room: "!client", contact }]), { ...own, [contact]: ["!client"] });
  assert.equal(directChatsWith({ [contact]: ["!client"] }, [{ room: "!client", contact }]), undefined);
  assert.deepEqual(directChatsWith(undefined, [{ room: "!client", contact }]), { [contact]: ["!client"] });
});

test("a group two inboxes share keeps the number another inbox set while it is connected and in the group", () => {
  const slava = { id: "79648986389", name: "+79648986389", loggedOut: false };
  const group = { receiver: undefined, loginsInChat: [slava.id, andrey.id], relay: slava.id };
  assert.equal(anotherInboxRelays([andrey], group, [slava.id]), true);
  assert.equal(anotherInboxRelays([andrey], group, []), false, "the other number is logged out");
  assert.equal(anotherInboxRelays([andrey], { ...group, loginsInChat: [andrey.id] }, [slava.id]), false, "it left the group");
  assert.equal(anotherInboxRelays([slava], group, [andrey.id]), false, "its own number");
  assert.equal(anotherInboxRelays([andrey], { ...group, receiver: andrey.id }, [slava.id]), false, "private chats go by receiver");
});

test("an account space says whether its number is still connected, through short drops too", () => {
  assert.deepEqual(inboxState({ ...company, state: "BAD_CREDENTIALS" }), { connected: false, number: "+16463313251", state: "BAD_CREDENTIALS" });
  assert.deepEqual(inboxState({ ...andrey, state: "TRANSIENT_DISCONNECT" }), { connected: true, number: "+13026180314", state: "TRANSIENT_DISCONNECT" });
  assert.equal(inboxState({ ...andrey, state: "LOGGED_OUT" }).connected, false);
  const restrictedUntil = new Date(Date.now() + 60_000);
  const credentials = { ...company, state: "BAD_CREDENTIALS", error: "wa-login-rejected", onConnect: true };
  assert.deepEqual(inboxState({ ...credentials, restrictedUntil, enforcementType: "RESTRICT_ALL_COMPANIONS" }, "wa-login-rejected"), {
    connected: false, number: company.name, state: "BAD_CREDENTIALS", error: "wa-login-rejected", on_connect: true,
    restricted_until: restrictedUntil.toISOString(), enforcement_type: "RESTRICT_ALL_COMPANIONS", hold_reason: "wa-login-rejected",
  });
  assert.deepEqual(inboxState({ ...andrey, restrictedUntil: new Date(0), enforcementType: "expired" }), inboxState(andrey));
  assert.deepEqual(inboxState(andrey), { connected: true, number: "+13026180314", state: "UNKNOWN" });
});

