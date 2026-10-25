import assert from "node:assert/strict";
import test from "node:test";

import { tl } from "@mtcute/core";

import { TelegramDefaultsRollout } from "../dist/telegram-numbers/telegram-defaults-rollout.js";
import { TelegramNumberDefaultsStore } from "../dist/telegram-numbers/telegram-number-defaults.js";
import { TelegramNumberEvents } from "../dist/telegram-numbers/telegram-number-events.js";
import { profileChanges, profileDifferences, setProfileForHistory } from "../dist/telegram-numbers/telegram-number-profile.js";
import { TelegramNumberRecords } from "../dist/telegram-numbers/telegram-number-records.js";
import { poolErrorOf, TelegramNumberPoolError, TelegramNumberSettings } from "../dist/telegram-numbers/telegram-number-settings.js";
import {
  audienceOf,
  defaultPrivacy,
  privacyChanges,
  privacyDifferences,
  privacyRulesFor,
} from "../dist/telegram-numbers/telegram-privacy-settings.js";
import { TelegramFloodWaitError } from "../dist/telegram-numbers/telegram-service-session.js";

/** The relay bot's account data, as the homeserver keeps it. */
function accountData() {
  const stored = new Map();
  return {
    stored,
    ownAccountData: async type => (stored.has(type) ? structuredClone(stored.get(type)) : undefined),
    setOwnAccountData: async (type, content) => void stored.set(type, structuredClone(content)),
    uploadMedia: async () => "mxc://example/photo1",
    downloadMedia: async () => new Uint8Array([9, 9]),
  };
}

/** A pool account as the service session sees it, counting every call that would change Telegram. */
function account(profile, privacy = defaultPrivacy) {
  const state = { profile: { ...profile }, privacy: { ...privacy }, writes: [] };
  return {
    state,
    connection: {
      profile: async () => ({ ...state.profile }),
      photo: async () => new Uint8Array([1, 2, 3]),
      setProfile: async next => { state.writes.push("setProfile"); Object.assign(state.profile, next); },
      setUsername: async candidates => { state.writes.push("setUsername"); state.profile.username = candidates[0]; return candidates[0]; },
      changeUsername: async username => { state.writes.push("changeUsername"); state.profile.username = username; },
      replacePhoto: async () => { state.writes.push("replacePhoto"); state.profile.photoId = String(100 + state.writes.length); return state.profile.photoId; },
      privacy: async () => ({ ...state.privacy }),
      setPrivacy: async (settings, only) => { state.writes.push(`setPrivacy ${only.join(",")}`); for (const key of only) state.privacy[key] = settings[key]; },
      keepAccountLongest: async () => undefined,
    },
  };
}

const school = { firstName: "CIRQLE Academy", lastName: "", bio: "", username: null, photoId: "1" };
const number = { accountName: "tg-447877300139", phone: "+447877300139", serviceSessionSince: "2026-10-09T09:00:00Z" };

async function settingsFor(record) {
  const client = accountData();
  const records = new TelegramNumberRecords(client);
  await records.update(record.accountName, () => record);
  const events = new TelegramNumberEvents(client);
  const settings = new TelegramNumberSettings({ records, events, media: client, logo: new Uint8Array([7]) });
  const logged = async () => (await events.after(undefined, 0)).events;
  return { records, settings, logged };
}

test("an audience is one rule; Telegram's lists read back as the same audience", () => {
  for (const value of ["everybody", "contacts", "nobody"]) {
    const read = privacyRulesFor(value).map(rule => ({ _: rule._.replace("input", "").replace(/^P/, "p") }));
    assert.equal(audienceOf(read), value);
  }
  // An exception for one person does not change the audience.
  assert.equal(audienceOf([{ _: "privacyValueAllowUsers", users: [1] }, { _: "privacyValueDisallowAll" }]), "nobody");
});

test("the school's defaults are the ones decided for VLA-211", () => {
  assert.deepEqual(
    [defaultPrivacy.calls, defaultPrivacy.lastSeen, defaultPrivacy.phoneNumber, defaultPrivacy.profilePhoto, defaultPrivacy.bio],
    ["nobody", "nobody", "nobody", "everybody", "everybody"],
  );
  assert.deepEqual([defaultPrivacy.groupInvites, defaultPrivacy.forwards, defaultPrivacy.findByPhone], ["contacts", "contacts", "contacts"]);
  assert.equal(defaultPrivacy.messagesFromNonContacts, "everybody");
  assert.equal(defaultPrivacy.archiveNewChats, false);
});

test("privacy changes read as was and now, one line per setting", () => {
  const teacherChanged = { ...defaultPrivacy, lastSeen: "everybody", archiveNewChats: true };
  assert.deepEqual(privacyDifferences(defaultPrivacy, teacherChanged), ["lastSeen", "archiveNewChats"]);
  assert.deepEqual(privacyChanges(teacherChanged, defaultPrivacy), [
    { field: "Last seen and online", before: "Everybody", after: "Nobody" },
    { field: "Archive and mute new chats", before: "On", after: "Off" },
  ]);
});

test("a change in Telegram is told by field; a username differs only by letters, not case", () => {
  const set = { firstName: "Anna", lastName: "Ivanova", bio: "Teacher at CIRQLE Academy", username: "anna_cirqle", photo: { telegramId: "5", source: "directory" }, setAt: "" };
  const current = { firstName: "Anna", lastName: "Ivanova", bio: "Teacher at CIRQLE Academy", username: "Anna_Cirqle", photoId: "5" };
  assert.deepEqual(profileDifferences(set, current), []);
  assert.deepEqual(profileDifferences(set, { ...current, firstName: "Annie", bio: "Maths", photoId: "6" }), ["Name", "Bio", "Photo"]);
  assert.deepEqual(profileDifferences(set, { ...current, username: null }), ["Username"]);
});

test("a new photo of the same kind reads as new, not as the same twice", () => {
  const before = setProfileForHistory({ firstName: "CIRQLE Academy", lastName: "", bio: "", username: "anna_cirqle", photo: { telegramId: "1", source: "upload" }, setAt: "" });
  const after = { ...before, username: null, photoId: "2" };
  assert.deepEqual(profileChanges(before, after), [
    { field: "Username", before: "@anna_cirqle", after: null },
    { field: "Photo", before: "Uploaded photo", after: "New uploaded photo" },
  ]);
});

test("Telegram is called only for what differs, and History gets one row with was and now", async () => {
  const { records, settings, logged } = await settingsFor({ ...number, profile: { ...school, photo: { telegramId: "1", source: "logo" }, setAt: "" } });
  const { state, connection } = account(school);
  const record = await records.get(number.accountName);
  const event = { actor: "anna", action: "profile", subject: number.accountName };
  await settings.applyProfile(record, connection, { ...school, username: null, photo: { kind: "logo" } }, event);
  assert.deepEqual(state.writes, [], "the free profile with the logo already on is not set again");
  assert.deepEqual(await logged(), [], "nothing changed, nothing written");

  await settings.applyProfile(await records.get(number.accountName), connection, { ...school, bio: "Maths and physics", username: "maths_cirqle", photo: { kind: "jpeg", jpeg: new Uint8Array([4]), source: "upload" } }, event);
  assert.deepEqual(state.writes, ["setProfile", "changeUsername", "replacePhoto"]);
  const [row] = await logged();
  assert.equal(row.actor, "anna");
  assert.deepEqual(row.changes.map(change => [change.field, change.before, change.after]), [
    ["Bio", null, "Maths and physics"],
    ["Username", null, "@maths_cirqle"],
    ["Photo", "School logo", "Uploaded photo"],
  ]);
  assert.deepEqual((await records.get(number.accountName)).profile.photo, { telegramId: state.profile.photoId, source: "upload", mxc: "mxc://example/photo1" });
});

test("privacy: only the settings that differ are set, and the number keeps them as its own", async () => {
  const { records, settings, logged } = await settingsFor(number);
  const { state, connection } = account(school, { ...defaultPrivacy, lastSeen: "everybody", calls: "everybody" });
  const changes = await settings.putPrivacy(await records.get(number.accountName), connection, defaultPrivacy, { actor: "system", action: "privacy-restored", subject: "anna" });
  assert.deepEqual(state.writes, ["setPrivacy lastSeen,calls"]);
  assert.deepEqual(changes.map(change => change.field), ["Last seen and online", "Calls"]);
  assert.deepEqual((await records.get(number.accountName)).privacy, defaultPrivacy);
  assert.equal((await logged())[0].action, "privacy-restored");
});

test("a teacher's own change is shown and written once, never undone; a number from before takes Telegram's profile", async () => {
  const { records, settings, logged } = await settingsFor(number);
  const teacher = { firstName: "Anna", lastName: "Ivanova", bio: "Teacher at CIRQLE Academy", username: "anna_cirqle", photoId: "5" };
  await settings.trackProfile(await records.get(number.accountName), teacher, async () => new Uint8Array([1]), "anna");
  assert.deepEqual((await records.get(number.accountName)).profile.photo, { telegramId: "5", source: "telegram", mxc: "mxc://example/photo1" });
  assert.deepEqual(await logged(), [], "taking the profile over is not a change");

  const changed = { ...teacher, bio: "Maths, 10 years" };
  for (let check = 0; check < 3; check++) await settings.trackProfile(await records.get(number.accountName), changed, async () => null, "anna");
  const rows = await logged();
  assert.equal(rows.length, 1, "three checks, one row");
  assert.deepEqual(rows[0], { ...rows[0], actor: "system", action: "changed-in-telegram", subject: "anna", changes: [{ field: "Bio", before: "Teacher at CIRQLE Academy", after: "Maths, 10 years" }] });
  assert.equal((await records.get(number.accountName)).profile.bio, "Teacher at CIRQLE Academy", "Directory's profile stays for Restore");

  await settings.trackProfile(await records.get(number.accountName), teacher, async () => null, "anna");
  assert.equal((await records.get(number.accountName)).profileChange, undefined, "changed back: nothing to show");
});

test("Restore puts back Directory's copy of the photo, and says so when there is none", async () => {
  const { records, settings } = await settingsFor(number);
  const { state, connection } = account({ ...school, photoId: "77" });
  const record = await records.get(number.accountName);
  const target = { ...school, username: null };
  await settings.applyProfile(record, connection, { ...target, photo: { kind: "stored", photo: { telegramId: "5", source: "upload", mxc: "mxc://example/photo1" } } }, { actor: "anna", action: "profile-restored", subject: "anna" });
  assert.deepEqual(state.writes, ["replacePhoto"]);
  await assert.rejects(
    settings.applyProfile(await records.get(number.accountName), connection, { ...target, photo: { kind: "stored", photo: { telegramId: "6", source: "telegram" } } }, { actor: "anna", action: "profile-restored", subject: "anna" }),
    TelegramNumberPoolError,
  );
});

test("the event log: a page after Directory's last id, all of it after the log was lost, the newest 100 kept", async () => {
  const events = new TelegramNumberEvents(accountData());
  await events.record({ actor: "anna", action: "privacy", subject: "anna", changes: [] });
  for (let index = 0; index < 105; index++) {
    await events.record({ actor: "anna", action: "privacy", subject: "anna", changes: [{ field: "Calls", before: "Everybody", after: `${index}` }] });
  }
  const all = await events.after("another-log", 50);
  assert.equal(all.events.length, 100);
  assert.equal(all.events[0].id, 6, "an event without changes is not written; the oldest five are gone");
  assert.deepEqual((await events.after(all.log, 103)).events.map(event => event.id), [104, 105]);
});

test("defaults saved before a new privacy setting existed get the built-in value for it", async () => {
  const client = accountData();
  const store = new TelegramNumberDefaultsStore(client);
  assert.equal((await store.get()).freeProfile.firstName, "CIRQLE Academy");
  const { musicOnProfile: _missing, ...older } = defaultPrivacy;
  client.stored.set("com.cirqle.team_messenger.telegram_defaults", { freeProfile: { firstName: "School", lastName: "", bio: "" }, teacherBio: "Tutor", privacy: { ...older, calls: "contacts" } });
  const read = await store.get();
  assert.deepEqual([read.freeProfile.firstName, read.teacherBio, read.privacy.calls, read.privacy.musicOnProfile], ["School", "Tutor", "contacts", "nobody"]);
});

test("Telegram's flood wait reads as a time to try again", () => {
  const error = poolErrorOf(new TelegramFloodWaitError(600));
  assert.ok(error instanceof TelegramNumberPoolError);
  assert.match(error.message, /^Telegram asks to wait until \d\d:\d\d UTC\.$/);
  assert.ok(Math.abs(error.retryAt.getTime() - Date.now() - 600_000) < 2_000);
  assert.equal(poolErrorOf(new tl.RpcError(400, "USERNAME_OCCUPIED")).message, "This username is taken.");
});

test("Apply to all goes one number at a time and keeps going past a failure", async () => {
  const order = [];
  const pool = {
    list: async () => [
      { accountName: "tg-1", phone: "+1", status: "free", teacher: null },
      { accountName: "tg-2", phone: "+2", status: "with-teacher", teacher: { name: "Anna Ivanova" } },
      { accountName: "tg-3", phone: "+3", status: "free", teacher: null },
      { accountName: "tg-4", phone: "+4", status: "disconnected", teacher: null },
    ],
    applyDefaults: async accountName => {
      order.push(`start ${accountName}`);
      await new Promise(resolve => setTimeout(resolve, 5));
      order.push(`end ${accountName}`);
      if (accountName === "tg-2") throw new TelegramNumberPoolError("Telegram asks to wait until 12:00 UTC.", new Date("2026-10-25T12:00:00Z"));
    },
  };
  const rollout = new TelegramDefaultsRollout(pool, () => 0);
  await assert.rejects(rollout.start({ privacy: false, freeProfiles: false, teacherProfiles: false }, "anna"), TelegramNumberPoolError);
  const started = await rollout.start({ privacy: false, freeProfiles: true, teacherProfiles: false }, "anna");
  assert.deepEqual(started.numbers.map(item => item.accountName), ["tg-1", "tg-3"], "only free numbers when only free profiles are applied, and not one the server can't reach");
  await assert.rejects(rollout.start({ privacy: true, freeProfiles: false, teacherProfiles: false }, "anna"), /already running/);
  while (!rollout.view().finishedAt) await new Promise(resolve => setTimeout(resolve, 5));

  order.length = 0;
  await rollout.start({ privacy: true, freeProfiles: false, teacherProfiles: false }, "anna");
  while (!rollout.view().finishedAt) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(order, ["start tg-1", "end tg-1", "start tg-2", "end tg-2", "start tg-3", "end tg-3"]);
  assert.deepEqual(rollout.view().numbers.map(item => [item.state, item.retryAt]), [
    ["applied", null],
    ["failed", "2026-10-25T12:00:00.000Z"],
    ["applied", null],
  ]);
});
