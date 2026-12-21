# Team Messenger relay bot

Lets the whole team read and answer CIRQLE's WhatsApp numbers and teachers'
Telegram accounts from Element or Cinny, each staff member under their own
Matrix login. It also serves the page where an account gets connected.

## Connecting an account

```text
Directory ── POST /api/accounts/<bridge>/<name>/invite ──> link
                                                            │
teacher (Telegram) or admin (WhatsApp) opens the link ──────┘
   └─> scans a QR, or enters a phone number and a pairing code
       └─> the bridge logs the account in under @account_<bridge>_<name>
```

`<name>` is the Directory uid for a teacher, or a short name for a shared
WhatsApp number. The link is signed, names exactly one account, and expires
(`validHours`, default 72). Opening it again after success shows "already
connected".

Directory API, all with `Authorization: Bearer $TEAM_MESSENGER_ADMIN_API_TOKEN`:

| Request | Result |
| --- | --- |
| `POST /api/accounts/{telegram\|whatsapp}/{name}/invite` with `{"displayName": "Анна Иванова", "validHours": 72}` | `{"url", "expiresAt"}`; also adds the account to the list |
| `GET /api/accounts` | every account with `displayName` and `connectedAs` (null when not connected) |
| `POST /api/accounts/{telegram\|whatsapp}/{name}/disconnect` | logs the account out of the bridge |
| `DELETE /api/accounts/{telegram\|whatsapp}/{name}` | deletes an inbox that is not connected (see "Deleting an inbox"); `{"deleted": true}`, 404 for an unknown one, 409 with the reason for a connected one or a Telegram number still issued to a teacher |
| `GET /api/staff` | `{"staff": ["ivan.petrov", ...]}`, the Directory uids who may use the messenger |
| `POST /api/staff/{uid}/grant` | adds the person, creates their Matrix account if missing, and joins them right away to the chats of every inbox they read |
| `POST /api/staff/{uid}/revoke` | removes the person from every chat right away |
| `GET /api/inboxes` | `{"inboxes": [{"bridge", "accountName", "displayName", "readers": ["ivan.petrov", ...]}]}` |
| `PUT /api/staff/{uid}/inboxes` with `{"inboxes": ["whatsapp/wa-01d17870", "telegram/tg-447877300139"]}` | the person reads exactly these inboxes; returns `{"inboxes"}`, the resulting list; 404 for an inbox not in the account list |
| `PUT /api/inboxes/{telegram\|whatsapp}/{name}/readers` with `{"readers": ["ivan.petrov"]}` | exactly these people read the inbox; returns `{"readers"}`; 404 for an unknown inbox, 400 for a malformed uid |

Learning Center reads one more route with its own token,
`Authorization: Bearer $TEAM_MESSENGER_LID_PHONES_TOKEN` (the admin token does
not open it):

| Request | Result |
| --- | --- |
| `GET /api/whatsapp/lid-phones` | `{"pairs": [{"lid": "…", "phone": "+1…"}]}`: the LID → number pairs the WhatsApp bridge has learned, read from its database (`TEAM_MESSENGER_WHATSAPP_BRIDGE_DB`, mounted read-only). WhatsApp shows many senders only by a hidden id; Learning Center uses the number to find the client. 404 unless both variables are set. nginx opens this exact path to the Learning Center server only. |

The account list and the staff list live in the relay bot's account data on
the homeserver (`com.cirqle.team_messenger.accounts` and
`com.cirqle.team_messenger.staff`), so neither changes config or restarts
anything. Until Directory first changes the staff list, it is
`TEAM_MESSENGER_STAFF` from the environment.

## Deleting an inbox

A dead or test number is deleted in Directory («Messenger inboxes» → Delete…)
once it is not connected; a teacher's Telegram number is taken back first
(`inbox-deletion.ts`):

```text
noted in com.cirqle.team_messenger.deleted_accounts
  ──> a WhatsApp relink waiting for the phone is cancelled; a pool number's service session signs out and its record goes
  ──> out of the account list, the reader lists and Respond.io: nothing reconciles, relinks or lists it again
  ──> every pass (right away, then after each reconcile): staff, Learning Center's reader and Respond.io's user
      are taken out of its chats and its space; the bridge login is logged out
  ──> a pass with nothing left to do drops the note
```

The rooms are not purged: the account owner and the bridge's contacts stay in
them, so the history is kept on the server. A group another of our inboxes is in
is left to that inbox's pass, which keeps only its own readers there.

## Who reads which inbox

An inbox is one WhatsApp number or one Telegram account, named
`<bridge>/<accountName>`. Each has its own reader list, in the relay bot's
account data `com.cirqle.team_messenger.readers`
(`{"inboxes": {"telegram/tg-447877300139": ["@anna:<server>", ...]}}`):

```text
inbox chats and space  = (readers ∩ staff) + Learning Center's reader + service users
```

- Both `PUT` routes take the whole list and can be repeated. Setting a
  person's inboxes writes out the list of every inbox, so from then on that
  person's access to each one is explicit.
- Readers who are not staff are kept but get no chats until they are granted.
  Revoking someone leaves their reader lists alone; they simply leave every chat.
- An inbox Directory has not set yet is read by all staff, the way every inbox
  was read before reader lists existed. That covers the first start (nothing
  stored, so everyone keeps their chats) and every newly added inbox, until
  Directory sets otherwise.
- Issuing a Telegram number makes the teacher a reader of its inbox; taking it
  back removes them. Directory still grants the teacher the messenger itself.
- A chat two inboxes share (a group both accounts are in) is for both inboxes'
  readers, so neither account's pass removes the other's.

Directory also gives the person the Keycloak realm role `team-messenger`,
which is what lets them sign in to Element; this bot only decides which chats
they are in.

## Teacher Telegram numbers

Teachers work from Telegram accounts the school owns: numbers from SMSPool,
registered once by hand, issued to one teacher at a time and taken back when
they leave. Directory drives it (section «Telegram» and the teacher's card):

```text
admin registers the number in the official Telegram app (any phone, login email subscriptions@cirqleacademy.com)
   └─> Directory «Добавить номер» ──> QR link ──> bridge session (chats in Element)
         └─> service session signs in with a code from the bridge's "Telegram" chat (777000),
             sets a cloud password only the server knows, the default privacy, the free number's profile and logo
Directory «Выдать номер» ──> teacher's name, the default teacher bio, Directory photo, username `anna_cirqle`; teacher reads the inbox; link for the teacher
teacher opens /teacher/<link> ──> Start ──> password off (an hour at most) ──> number and login code on the page
   └─> teacher's device appears ──> device confirmed, password back
Directory «Забрать номер» ──> free profile and default privacy, username removed; teacher no longer reads the inbox; devices ended once the service session is a day old
```

- Telegram lets a session end other sessions only 24 hours after it signed in.
  Taking a number back that soon shows `taking-back` until the periodic check
  (`TEAM_MESSENGER_TELEGRAM_CHECK_INTERVAL_MS`, 5 minutes) can end the devices.
- After 24 hours the teacher's own session could end ours too; Telegram has no
  way to forbid it. The number then shows `disconnected`. If only the service
  session went, it signs in again by itself through the bridge; if only the
  bridge went, it logs back in by phone with the code the service session reads
  and the stored cloud password. If both went, a new QR link has to be scanned
  on a device where the account is open, and the connection page fills in the
  cloud password itself.
- A session that signed in by scanning a QR code ends together with the device
  that showed it. The bridge connected that way therefore drops when the
  registration phone is ended a day after setup, and the bridge relogin above
  brings it back within the check interval.
- The service session and the cloud password are stored in the relay bot's
  account data (`com.cirqle.team_messenger.telegram_numbers`), sealed with
  `TEAM_MESSENGER_TELEGRAM_SECRETS_KEY`. Losing that key means signing every
  number in again with its cloud password, which nobody knows: keep it.
- The account's chat with Telegram itself carries login codes. Staff and
  Learning Center's reader are kept out of it, so codes reach neither Element
  nor GBrain; the teacher's page reads them as the account owner.

### Profile and privacy of each number

Directory edits each number on its own (Messenger inboxes → Edit profile…,
Privacy…). The bot keeps per number the profile and privacy Directory set
(`profile`, `privacy` in the number's record) and treats them differently:

- **Profile** (name, bio, username, photo) is the teacher's to change. Every
  check reads it (`users.getFullUser`, one call). A difference from Directory's
  shows as `changedInTelegram` and becomes one `changed-in-telegram` event; the
  bot never undoes it. Restore in Directory puts Directory's profile back, the
  photo from its copy in Matrix media (`mxc://`, the logo needs none).
- **Privacy** is the school's. Every 6 hours the check reads the 12 privacy
  keys and the global settings, puts back what differs and writes a
  `privacy-restored` event; it also keeps the account TTL at 24 months.
- **Defaults** (`com.cirqle.team_messenger.telegram_defaults`): the free
  number's name and bio, the teacher's bio and the starting privacy. They go
  to a number when it is added (privacy), issued (teacher bio) and taken back
  (free profile and privacy), and to every number with Apply to all: in the
  background, one number at a time 3–5 s apart; a `FLOOD_WAIT` fails that
  number with `retryAt`. Progress lives in memory only.
- A number from before this existed keeps what Telegram has: the first check
  takes Telegram's profile (with a copy of its photo) and privacy as its own,
  and changes nothing.
- Every change the bot makes or sees goes to the event log
  (`com.cirqle.team_messenger.telegram_events`, the newest 100), which Directory
  reads every few minutes and turns into History rows with was and now.

Directory API for the pool, with the same bearer token:

| Request | Result |
| --- | --- |
| `GET /api/telegram/numbers` | every number with `status`, `teacher`, `username`, `devices`, `endsDevicesAt`, `problem` |
| `POST /api/telegram/numbers` with `{"phone": "+447700900123", "cloudPassword": "…"}` | adds the number (`tg-<digits>`); returns the QR link `{url, expiresAt}`. The password only if the account already has one |
| `POST /api/telegram/numbers/tg-<digits>/connect-link` | a new QR link |
| `POST /api/telegram/numbers/tg-<digits>/cloud-password` | `{"cloudPassword": "…"}`, the current one (null before setup); Directory shows it to administrators and logs who looked |
| `GET /api/telegram/teachers/{uid}` | `{"number": … or null}` |
| `POST /api/telegram/teachers/{uid}/issue` with `{"actor", "firstName", "lastName", "photoJpegBase64"}` | a free number under the teacher's name; `{number, url, expiresAt}`; 409 with the reason when none is free |
| `POST /api/telegram/teachers/{uid}/link` | a new link for the teacher (expired, signed out, another device) |
| `POST /api/telegram/teachers/{uid}/take-back` with `{"actor"}` | `{"takenBack": true}` |
| `GET /api/telegram/numbers/tg-<digits>/profile` | `{set, current, changedInTelegram}`: Directory's profile (`photoSource` logo, directory, upload or telegram) and Telegram's, read live, with `photoJpegBase64` |
| `PUT /api/telegram/numbers/tg-<digits>/profile` with `{"actor", "firstName", "lastName", "bio", "username", "photo": {"kind": "keep" \| "logo" \| "jpeg", "jpegBase64", "source": "directory" \| "upload"}}` | sets what differs at once; the same view. 409 with Telegram's reason (username taken, `Telegram asks to wait until 12:40 UTC.` with `retryAt`) |
| `POST /api/telegram/numbers/tg-<digits>/profile/restore` with `{"actor"}` | puts Directory's profile back |
| `GET /api/telegram/numbers/tg-<digits>/privacy` | `{set, current, checkedAt}`; `set` is null until the first check |
| `PUT /api/telegram/numbers/tg-<digits>/privacy` with `{"actor", "settings"}` | sets what differs at once |
| `GET`, `PUT /api/telegram/defaults` (`{"actor", "defaults"}`) | `{"defaults": {freeProfile, teacherBio, privacy}}` |
| `GET /api/telegram/defaults/apply` | `{"rollout"}`: Apply to all with each number's `state` (waiting, applying, applied, failed), or null |
| `POST /api/telegram/defaults/apply` with `{"actor", "scope": {"privacy", "freeProfiles", "teacherProfiles"}}` | starts it; 409 while one runs |
| `GET /api/telegram/events?log=<log>&after=<id>` | `{log, events: [{id, at, actor, action, subject, changes: [{field, before, after}]}]}`; every event when `log` is another |

Privacy settings: `phoneNumber`, `findByPhone` (everybody or contacts),
`lastSeen`, `profilePhoto`, `bio`, `calls`, `callsPeerToPeer`, `groupInvites`,
`forwards`, `birthday`, `giftsOnProfile`, `musicOnProfile` (everybody,
contacts, nobody), `messagesFromNonContacts` (everybody or
contacts-and-premium; `paid` is only read), `archiveNewChats`, `hideReadTime`.
Voice messages and paid messages are left alone: limiting them needs Premium.

## Removing people from groups

Staff remove people with Element's own «Remove from room»; the bridge carries out
a relay user's invite or removal through the account. Removing needs the room's
kick level and deleting someone else's message for everyone its redact level,
so in a group where the account may give them the bot raises staff to the
higher of the two (the bridges ignore Matrix power levels, so this changes
nothing on WhatsApp or Telegram). A staff redaction of someone else's message
then goes out through the account: on WhatsApp as an admin's «Delete for
everyone» (a refusal shows as the bridge's failed status on the redaction; the
message is gone in Matrix either way), on Telegram as a delete for everyone.
In practice: WhatsApp groups where the number is an admin (kick and redact 50);
Telegram groups where the account is the creator (power level 95, which may
change power levels at 85; kick 55, redact 44). Elsewhere staff stay at 0 and
Matrix refuses the redaction. WhatsApp groups only allow this since our bridge build lets a group
admin change Matrix power levels (github.com/tesla-prep/mautrix-whatsapp,
CIRQLE.md). A group two of our inboxes are in keeps the relay number already set
while it is connected and in the group, so the two inboxes' passes no longer
switch it back and forth.

Until 2026-10-23 each account also had a room «➕ Новый чат» where staff typed
commands; Element's own buttons below replaced it. The bot retires each old room
once (`retired-new-chat-rooms.ts`): it leaves the account's spaces, everyone is
taken out, and the owner's account data `com.cirqle.team_messenger.new_chat_room`
is marked `retired`.

## Element's own buttons

Staff use Element's own «Start chat», «New room» and «Invite», on computers
and in Element X (`element-chats/`):

```text
search ("+1 469…", "Anna") ──> nginx ──> relay bot: tuwunel's results + the person's inboxes'
                                         contacts for a name, or only the exact typed number or username,
                                         as @newchat_<bridge>_<inbox>_<contact>
                                         labelled "+14695551234 · Main #1" (bridge resolve_identifier, search_users)
Start chat with one (createRoom, is_direct) ──> bridge create_dm through that inbox's connected number
                                         ──> the real chat's room id is the answer; Element opens it
New room with them in createRoom ──> bridge create_group under the room's name, answered the same way
New room, public, no contacts   ──> WhatsApp channel with the room's name (create_group/channel), answered the
                                    same way: through the inbox whose space the room is created in, else the
                                    person's only WhatsApp inbox; with several, a private room (no address, not
                                    in the directory) is created and the relay bot asks in it «Which number…»,
                                    then the room points to the channel; if WhatsApp refuses, the bot says so
                                    and the room is emptied a minute later
invite one into an existing room:
  a chat of that inbox ──> the account invites the real contact; the bridge adds them, and the
                           contact's @newchat_ user leaves with the outcome (below)
  any other room       ──> group (or chat) created with everyone invited within 3 s;
                           the room gets a tombstone pointing to it («The conversation continues here»)
                           and is emptied a minute later
```

- nginx sends `user_directory/search` and `createRoom` on the Matrix host to
  the relay bot (port 9020), which passes everything else on to tuwunel with the
  person's own token, so tuwunel still decides who they are.
- `@newchat_.*` is the relay bot's exclusive namespace; the bot registers each
  shown contact and names it, because Element checks that an invitee exists.
- Only inboxes the person reads, with a connected number, are offered. A contact
  Element suggests by itself (`@whatsapp_…`) goes through the person's only inbox
  of that messenger; with several, Element shows «Pick the line that names a number in the search…».
- The tombstone is sent as the person who invited, through Learning Center's
  appservice (room version 12 makes the creator able to send it).

Adding someone to a group ends with the picked `@newchat_…` user leaving the
room, a state event CIRQLE Messenger reads (`m.room.member`, membership
`leave`, sent by that user):

```json
{
  "membership": "leave",
  "reason": "They left this group recently, so WhatsApp won't add them back yet.",
  "com.cirqle.add_member": {
    "outcome": "failed",
    "contact": "+14695551234",
    "member": "@whatsapp_lid-195799069757505:matrix.cirqlecirqle.com",
    "error": "recently_left",
    "message": "They left this group recently, so WhatsApp won't add them back yet."
  }
}
```

`outcome` is `added` once the bridge reported success on the owner's invite,
`failed` (with `error`: `not_found`, `privacy`, `recently_left`,
`already_member`, `not_admin`, `not_connected` or `failed`, and a `message`
for people; `reason` repeats it), or `unknown` when the bridge has not answered
within a minute. The bot waits for the bridge's `com.beeper.message_send_status`
on the invite, so a WhatsApp refusal (its participant codes 401, 403, 408, 409)
is no longer lost.

Messages staff see from these buttons are in English, like CIRQLE Messenger.

## Shared contact book

One book of the company's contacts (VLA-864): the same names and numbers on
every WhatsApp number and Telegram account, kept by staff in CIRQLE Messenger's
Contacts and by employees' agents through QBrain (`messenger_contacts__*` in
Learning Center). The numbers' own phone books (what WhatsApp copies from the
phone) are no longer shown.

```text
room «CIRQLE contacts», only the relay bot in it (id in the bot's account data com.cirqle.team_messenger.contact_book)
  state com.cirqle.team_messenger.contact, key "+14695551234":  {"name": "Anna Petrova", "changed_by": "@vchizhov:…"}
  a deleted contact: the same key with {"changed_by": "@…"} and no name; when: the event's origin_server_ts
```

The number in E.164 is the key, so one number is one contact; changing a number
writes the new key and empties the old one. Only the relay bot writes
(`contact-book.ts`, one change at a time). All requests are `POST` through nginx
on both hosts (`element-chats/client-api-proxy.ts`):

```text
/_matrix/client/unstable/com.cirqle/contacts          {}                               → {"contacts": [{number, name, changed_by, changed_at}], "can_edit"}
/_matrix/client/unstable/com.cirqle/contacts/save     {number, name, previous_number?} → {"contact": …}  (no previous_number: add)
/_matrix/client/unstable/com.cirqle/contacts/delete   {number}                         → {}
/_matrix/client/unstable/com.cirqle/contacts/editors  {"editors": [uid, …]}            → {"editors": […]}  (Learning Center only)
```

- **Staff**, with their own token: everyone on the staff list reads the book;
  only the editors change it (403 «You can't change contacts» otherwise).
- **Editors** are the Directory uids with Write on «Messenger contacts»
  (Directory → person → QBrain → Live MCP access). Learning Center keeps that
  grant and, after every change of it, sends the whole list to `/editors`; the
  bot keeps it in its account data `com.cirqle.team_messenger.contact_editors`.
- **Learning Center**, with its appservice token (`TEAM_MESSENGER_LEARNING_CENTER_AS_TOKEN`)
  and `?user_id=@<uid>:<server>`: its QBrain tools read and change the book for
  that employee, who is `changed_by`. LC shows write tools only with
  `messenger_contacts.write`, so the bot does not check the grant again, nor
  that the employee is staff (Read in QBrain is enough to read).
- Refusals come back as `{"errcode", "error"}` with `error` for people: a number
  without its country code (400), a number already in the book (409, «… is
  already in contacts as «Anna»»), a contact no longer there (404).

### New chat

«New chat» lists the shared book as contacts of the number staff write from,
the same @newchat_… users the search offers, so picking one starts the chat
through that number:

```text
POST /_matrix/client/unstable/com.cirqle/phone_book {"network": "whatsapp", "account": "wa-e7d32330"}  (nginx ──> relay bot, the person's token)
  ──> the person reads the inbox and its number is connected (otherwise 403 / 400 with a message)
  ──> 200 {"contacts": [{"user_id": "@newchat_whatsapp_wa-e7d32330_=14695551234", "name": "Anna Petrova", "number": "+14695551234"}]}
```

The client sorts and filters the list itself and lists the number's own chats under it.

### First fill

At rollout the book is filled once from the people of every number's private
chats, named as the chat is (decided 2026-11-06): WhatsApp chats give the number
from the chat id, or from the bridge's LID → number pairs; Telegram chats have no
number and are left out. Numbers the book already has are left as they are; a
person in chats of several numbers takes the first chat's name; `changed_by` is
the relay bot. Without `apply` it only counts:

```sh
cd /opt/team-messenger/prod && sudo docker compose exec relay-bot node -e 'fetch("http://127.0.0.1:" + (process.env.TEAM_MESSENGER_CONNECTION_LISTEN_PORT || 9020) + "/api/contacts/fill-from-chats", {method: "POST", headers: {Authorization: "Bearer " + process.env.TEAM_MESSENGER_ADMIN_API_TOKEN}, body: JSON.stringify({apply: false})}).then(r => r.text()).then(console.log)'
# {"chats":…,"numbers":…,"alreadyInBook":…,"added":0}; then the same with apply: true
```

## Leaving a group

CIRQLE Messenger's «Leave group» makes the number leave the WhatsApp group for
everyone who reads it (decided 2026-10-24, option B):

```text
POST /_matrix/client/unstable/com.cirqle/leave_group {"room_id": "!…"}  (nginx ──> relay bot, the person's token)
  ──> the person reads a WhatsApp number that is in the room, the room is a WhatsApp group, and no other of our numbers is in it
  ──> the account sends the bridge com.beeper.delete_chat {"com.cirqle.keep_on_phone": true}
  ──> our bridge build leaves the group (WhatsApp's «Exit group»; the chat stays on the phone)
      and deletes the portal: everyone is taken out of the room ("Deleting portal")
  ──> 200 {} once the account is out of the room; 403 / 400 / 409 / 502 / 504 {"errcode", "error"} otherwise
```

Anyone who reads the number may do it; the client asks to confirm. The owner is
no longer in the room, so reconciliation never brings staff back. Private chats,
WhatsApp channels and Telegram chats are refused (400); a group another of our
numbers is also in is refused (409), since the bridge would keep the room for
that number. Without our bridge build the same event would also delete the chat
on the phone.

## Group admins

CIRQLE Messenger's «Make group admin» and «Dismiss as admin» on a WhatsApp group
member (VLA-214):

```text
POST /_matrix/client/unstable/com.cirqle/group_admin {"room_id": "!…", "user_id": "@whatsapp_…", "admin": true}
     (nginx ──> relay bot, the person's token)
  ──> a number the person reads is in the room, the room is a WhatsApp group,
      and the number is an admin there (power level 50 or more) and connected
  ──> bridge POST /_matrix/provision/v3/cirqle/group_admin?user_id=<owner>&login_id=<login>
      {"room_id", "participant", "admin"}: our bridge build asks WhatsApp who is in the group,
      promotes or demotes, and sets the member's power level in the room (50, or 0)
  ──> 200 {} once WhatsApp accepted and the room shows the role (at most 20 s more)
```

Refusals come back as `{"errcode", "error"}` with a message for people: 403
when none of the person's numbers is in the room, none of them is an admin of
the group, or it is not connected; 400 for anything but a WhatsApp group,
someone who is not a WhatsApp member of it, the number itself, or dismissing the
group's creator; 502 when WhatsApp refused (its reason or participant code); 504
when it has not answered within 30 s. `user_id` is a member's ghost or the
owner of another of our numbers in the group. Matrix power levels can't do
this by themselves: the number, at 50, can't lower another admin at 50.

## Invite links

CIRQLE Messenger's «Invite to group via link» and «Invite to community via link»
(VLA-1722), like the same screens in WhatsApp:

```text
POST /_matrix/client/unstable/com.cirqle/invite_link {"room_id": "!…", "reset": false}
     (nginx ──> relay bot, the person's token)
  ──> a connected number the person reads is in the room (a group, or a community's
      space room), an admin (power level 50 or more) when there is one
  ──> our bridge build: POST /_matrix/provision/v3/cirqle/invite_link?user_id=<owner>&login_id=<login>
      {"room_id", "reset"} ──> whatsmeow GetGroupInviteLink as that number
  ──> 200 {"link": "https://chat.whatsapp.com/…"}
```

WhatsApp gives the link to admins, and to members in groups that let members
add people (faq.whatsapp.com/3242937609289432). `reset` revokes the old link
and makes a new one; only an admin number may. Refusals come back as
`{"errcode", "error"}` with a message for people: 403 when none of the person's
numbers is in the room or connected, a reset without an admin number, or
WhatsApp's own "only admins" and "not in this group"; 400 for anything but a
WhatsApp group or community; 502 when WhatsApp refused otherwise; 504 when it
has not answered within 75 s. The link is the bridge's HTTP answer to this
request, as with `cirqle/group_admin`: the bridge's `invite-link` command
answers with a message that does not say which command it answers, so
matching answers to requests that way was unreliable.

Neither the relay bot nor the bridge logs the link or sends it to a room. The
bridge logs WhatsApp's traffic at debug level (`logging.min_level: debug`), so
its log keeps WhatsApp's answer with the invite code, as it keeps every message
it bridges. That log is the mautrix-whatsapp container's output on
cirqle-vps-misc, readable by root.

## Sharing WhatsApp group history

Element sends `POST /_matrix/client/unstable/com.cirqle/share_group_history`
with the staff member's Matrix bearer token and `{"room_id", "user_id", "joined_at"}`.
`user_id` is the recipient's WhatsApp ghost in that group, and `joined_at` is
the integer Unix timestamp in milliseconds from the bridge's invite-link join event.

The requester must be joined to the bridged group, have permission to send
messages, and read a connected WhatsApp number joined to the group. The relay
chooses the number, preferring a group admin when available, and sends
`{"room_id", "participant", "joined_at"}` to the bridge's
`POST /_matrix/provision/v3/cirqle/share_group_history?user_id=<owner>&login_id=<login>`.
The bridge checks eligibility and WhatsApp permissions and sends the history
natively. The relay returns `200 {"sent": true}` or the bridge's error status
and never reads or logs the history.

## Read receipts and typing

The bridges carry read receipts and typing only for logged-in users, so clients
never saw that staff read their message or were answering. The account owner
repeats them (`element-chats/read-typing-mirror.ts`): when someone on staff
reads a bridged chat (a public `m.read` receipt), the owner sends `m.read` on the
same message, and WhatsApp shows blue ticks (the chat turns read on the number's
phone as well); while someone on staff types, the owner types, renewed every
20 s, and stops when they stop. Receipts and typing reach the bot because its
registration has `receive_ephemeral: true`; tuwunel never pushes private
receipts, so someone with read receipts off in Element is not repeated.
Learning Center's and Respond.io's readers are not staff here.

## The number in Matrix

The account owner is how the number appears in Matrix: a mention of our own
number in a group, a reaction repeated as the number, a member list. The bot
names each owner after the inbox in Directory (instead of
"account_whatsapp_wa-… 💕").

Each account space also says whether its number is connected, for CIRQLE
Messenger to mark a dead number (state `com.cirqle.team_messenger.inbox`, key
`""`, sent by the owner):

```json
{ "connected": false, "number": "+16463313251", "state": "BAD_CREDENTIALS" }
```

`state` is the bridge's state for the login (`CONNECTED`, `TRANSIENT_DISCONNECT`,
`BAD_CREDENTIALS`, …); `connected` stays true through short drops and turns
false once WhatsApp or Telegram ended the session. It is updated on every
reconciliation, so within `TEAM_MESSENGER_RECONCILE_INTERVAL_MS`.

WhatsApp names most people only by a hidden id (LID). Each WhatsApp account
space lists the numbers of the number's LID contacts, for Contact info and group
member lists (state `com.cirqle.team_messenger.contact_phones`, keys `"0"`,
`"1"`, … of up to 1000 each, sent by the owner):

```json
{ "phones": { "195799069757505@lid": "+14695551234" } }
```

The contacts are the people of the number's private chats WhatsApp names by LID
(`<lid>@lid`) and the LID members (`@whatsapp_lid-<lid>`) of its groups; the
numbers come from the bridge's `whatsmeow_lid_map`
(`TEAM_MESSENGER_WHATSAPP_BRIDGE_DB`; without it nothing is listed). Written on
reconciliation when the list changed; a key no longer needed is left with no phones.

Reactions: the bridges drop reactions from relayed users, so the account owner
repeats each staff reaction on the same message and redacts it when the last
staff reaction with that emoji is taken back (`reaction-mirror.ts`, pairs kept in
the owner's room account data `com.cirqle.team_messenger.reaction_mirrors`). In
Element the reaction shows twice ("you and <inbox name>"); WhatsApp keeps one per person.

The connection page refuses a second number in an account that already has one
(logged out or not): a typed WhatsApp number is refused before linking, a QR
login with another number is logged out again at once. The page says «В этом ящике
уже есть номер +X. Для нового номера создайте отдельный ящик в Directory».

## Making chats usable by the team

mautrix bridges are built for one person per account: a bridged chat only
contains the account owner, and only the owner's messages reach WhatsApp or
Telegram. For every chat a bridge opens, the bot:

1. joins it as the account owner;
2. sends `!wa doin <chat> set-relay <login>` / `!tg doin …` in its own room
   with the bridge bot (account data
   `com.cirqle.team_messenger.bridge_command_room.<bridge>`), so neither the
   command nor the bridge's reply shows up in the chat. The bot is
   the only bridge admin, which is what lets it set relay for any account in a
   chat it is not in. Staff messages then go out as the account, without a
   name prefix;
3. invites the inbox's readers who are staff and Learning Center's reader
   `@learning-center` as the owner and joins them through the tuwunel admin
   room (`force-join-room`), so nobody accepts invites;
4. removes every other local person (`force-leave-room`): no longer staff, or
   no longer a reader of this inbox.
5. in a private chat, adds it to each reader's `m.direct` (writing as them
   through Learning Center's appservice), so Element lists it under «People»
   rather than «Rooms».

One account can end up with two logins: connecting another number through the
account's link adds it beside the old, logged-out one (2026-10-22, «Main #1»).
The bridge lists logins in random order, so `account-logins.ts` decides: a
private chat is relayed through the login it belongs to (`fi.mau.receiver` in
`m.bridge`), a group through one of the account's logins that is in it (from
the WhatsApp bridge's `user_portal`), connected first; new chats and the
account's status use the connected login; the old number keeps being relinked.

The per-account spaces get the same membership, so each account shows up
in the sidebar. The bot renames each account's space (the one the bridge reports
as `space_room`) from "WhatsApp (+7…)" / "Telegram (nick)" to
"WhatsApp · <name from Directory>", with the number added when the account has
several logins. It also lists the account's own bridge users in its space
(`com.cirqle.team_messenger.number_users`: the number's ghost and, for WhatsApp,
its LID ghost from the bridge's `whatsmeow_lid_map`), so CIRQLE Messenger puts
what the owner sends from the phone on our side. Logging an account out makes the bridge delete
that space; the chats stay and show under Home. WhatsApp channels the number
only follows get the readers (CIRQLE Messenger's Channels) but no relay, since
nobody posts there; Telegram read-only channels and the owner's management room are skipped.
The bot reconciles every account on start, after every staff or reader change,
and every `TEAM_MESSENGER_RECONCILE_INTERVAL_MS`.

## Learning Center: GBrain and the company MCP

Learning Center indexes every chat into GBrain and serves `team_messenger__*`
tools in the company MCP. Both go through one appservice, `learning-center`,
that the bot registers in the admin room:

```text
@learning-center ──── joined to every chat ─────────────> GBrain indexing reads them
?user_id=@<staff> ─── the employee who called the MCP ───> reads and sends as that person
```

Its user namespace lists exactly the current staff, without server admins
(members of `#admins`). The bot replaces the registration on start and after
every staff change, so revoking someone in Directory stops the MCP from acting
as them at once. A wider namespace would be unsafe: tuwunel lets an appservice
act as anyone it matches, including `@admin`, `@relay-bot` and other
appservices' users. The registration has `url: null`, so the homeserver pushes
it nothing; Learning Center pulls with its AS token
(`TEAM_MESSENGER_LEARNING_CENTER_AS_TOKEN`).

## Respond.io

Directory switches each WhatsApp inbox to Respond.io or back (off until turned
on); the switches live in the relay bot's account data
`com.cirqle.team_messenger.respond_io` (`{"inboxes": ["whatsapp/<name>", …]}`).
The private chats of switched-on inboxes also get `@respond-io`, the user of the
Respond.io adapter ([`team-messenger-respond-io`](../team-messenger-respond-io/README.md)),
joined and removed like Learning Center's reader. Groups never get it, and it is
never listed under «People».

| Request | Result |
| --- | --- |
| `PUT /api/inboxes/whatsapp/{name}/respond-io` with `{"enabled": true}` | `{"enabled"}`; the inbox's private chats go to Respond.io (`false` stops it). 404 for an unknown or Telegram inbox |

`GET /api/inboxes` also reports `respondIo` (true or false) for every inbox.

## WhatsApp relinks itself

WhatsApp ends a linked-device session now and then (the phone was offline for
too long, or someone pressed «Выйти»). The bridge then keeps the login but marks
it `BAD_CREDENTIALS`. Every `TEAM_MESSENGER_RELINK_CHECK_INTERVAL_MS` (default a
minute) the bot looks for such logins and relinks them:

```text
login logged out ──> phone-number login for +<login id> ──> 8-character pairing code
   phone with that number: MacroDroid polls GET /relink/<token> every minute
   ──> gets the code ──> opens WhatsApp ──> «Связать по номеру телефона» ──> code typed in
   ──> bridge reports the login complete
```

- `GET /api/accounts/whatsapp/{name}/relink-link` gives Directory the phone's
  address. It is signed, names one account and does not expire.
- `GET /relink/<token>` answers plain text: the code without the dash, or
  nothing. A code is handed out once every three minutes, so the next poll does
  not reopen WhatsApp while it is still linking.
- A failed attempt (the code timed out) is retried after 5, then 15, then every
  60 minutes. An account an admin disconnected has no login at all and is never
  relinked.
- `GET /api/accounts` reports `connectedAs: null` for a logged-out login and
  `relinking: true` while a code is waiting for the phone.

A ban is not relinked: pairing codes for a banned number only fail, hour after
hour. The bridge's error for the logout tells it apart, as do WhatsApp's
restrictions, which the bridge reports in the login's state:

| Bridge reports | WhatsApp | The bot |
| --- | --- | --- |
| `wa-temporary-ban` (402), `wa-main-device-gone` (403), `wa-unknown-logout` (406) | banned the number, or WhatsApp was logged out on the phone (403 is also a phone switch) | asks for no more codes; once the bridge reports the login `CONNECTED` again, relinks as before |
| `info.reachout_timelock_until` in the future | restricts the number: no new chats, linked devices may stop | asks for no codes until then |
| `wa-logged-out` (401) and anything else | unlinked the device | relinks |

Either way the monitoring chat hears once, from Cirqle Team Bot
(`TEAM_MESSENGER_ALERT_TELEGRAM_BOT_TOKEN`, `TEAM_MESSENGER_ALERT_TELEGRAM_CHAT_ID`):
check the ban on the phone and press Request review; an alert that did not go
through is sent again on the next check. Once the ban is lifted, the phone's
macro says so with `POST /relink/<token>/unbanned` (no body; answers `ok`, or
nothing when no number of the account is banned), and the number is relinked as
usual, backoff included, until the bridge reports it `CONNECTED`: WhatsApp may
first ask to verify the number by SMS. Without the phone, connect it again with
a connection link from Directory. Holds and sent alerts are
kept by login in the bot's account data `com.cirqle.team_messenger.whatsapp_holds`
(`{"logins": {"<number>": {"reason", "until", "alerted"}}}`, `until` null for a ban), because after a
restart the bridge only says `wa-not-logged-in`.

The phone must be the one that holds the number, with no screen lock: the macro
can wake the screen but cannot type a PIN. Setup steps are in
`deploy/team-messenger/whatsapp-relink-phone.md`.

## Requirements on the homeserver and bridges

- the appservice registration `relay-bot.yaml` owns `@account_.*` and `@newchat_.*`
  and receives ephemeral events (`receive_ephemeral: true`);
- `@relay-bot` is a server admin (`!admin users make-user-admin`) and joined
  to `#admins:<server>`;
- bridge permissions: `"*": relay`, `<server>: user`, `@relay-bot:<server>: admin`.
  Any local user may log an account into a bridge; staff only ever reach the
  bridges through relay.

`deploy/team-messenger/configure.sh` sets all of this up for the local and production stands.
Configuration is in [`.env.example`](.env.example); the local walkthrough is in
[`deploy/team-messenger/local`](../../deploy/team-messenger/local/README.md).

```sh
npm run check:team-messenger-relay-bot
npm run build:team-messenger-relay-bot
node code/team-messenger-relay-bot/dist/main.js
```
