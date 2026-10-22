# Team Messenger · Respond.io channel

Lets managers answer the private WhatsApp chats of our QR-linked numbers from
Respond.io, as a [Custom Channel](https://respond.io/help/channels/custom-channel).
Messages go out from our number through the WhatsApp bridge's relay mode,
exactly like staff replies from Element. Groups never reach Respond.io.

```text
WhatsApp ── mautrix-whatsapp ── private chat (Matrix) ── @respond-io ── this adapter ── Respond.io
                                   ▲    │                                  │
                staff in Element ──┘    └── receipts, delivery statuses ───┘
```

Which numbers go to Respond.io is switched per inbox in Directory («Messenger
inboxes», off until turned on). All of them go to one Respond.io Custom Channel
(ID type **Phone Number**); a contact who talks to two of our numbers is answered
in the chat that was active last.

| What happens in the chat | Respond.io gets |
| --- | --- |
| the contact writes | `message` |
| staff answer in Element, or someone answers on the phone itself | `message_echo` (shown as outgoing) |
| the bridge took our message / it reached the contact's phone / the bridge refused it | `message_status` `sent` / `delivered` / `failed` |
| the contact read it (blue ticks) | `message_status` `read` |

| Respond.io sends `POST <base>/message` | The chat gets |
| --- | --- |
| `text` | the text |
| `attachment` | the file, copied into the homeserver; an image description is its caption |
| `location` | a location |
| `quick_reply` | the title and numbered options as text (a linked device cannot send WhatsApp buttons) |

The answer is `{"mId": "<Matrix event id>"}`; later statuses refer to that id.
Messages the adapter itself sent came from Respond.io, so they are never echoed
back. Edits, reactions and notices are not sent.

## How it reads the chats

The relay bot joins `@respond-io` to every private chat of the switched-on
inboxes (and removes it everywhere else, within seconds of switching off), the
same way it joins Learning Center's reader. Directory switches an inbox with
`PUT /api/inboxes/whatsapp/<name>/respond-io {"enabled": true|false}` on the
relay bot; `GET /api/inboxes` reports `respondIo` for each. The homeserver pushes those chats'
events and receipts to this adapter as the `respond-io` appservice.

- The contact is the bridge's puppet named in `m.bridge` (`<number>@s.whatsapp.net`
  or `<lid>@lid`). Every other `@whatsapp_` puppet in the chat is our own number,
  writing from the phone.
- Respond.io knows contacts by number. WhatsApp shows many contacts only by a
  hidden id (LID); the number comes from the bridge's `whatsmeow_lid_map`
  (database mounted read-only). Until the bridge learns it, that chat's events
  are logged and skipped.
- A manager can also write first to someone who never wrote to us. The
  adapter asks the relay bot (`POST /api/respond-io/chats`, its own token
  `RESPOND_IO_RELAY_BOT_TOKEN` = the bot's `TEAM_MESSENGER_RESPOND_IO_TOKEN`) to
  open the private chat through the bridge, waits until `@respond-io` is in it,
  then sends. It goes out from the first switched-on number in Directory's list
  whose WhatsApp is connected. A number not on WhatsApp answers 404.

For a pilot or a test, `RESPOND_IO_ONLY_CONTACTS=+13026180314,…` limits both
directions to chats with these numbers; empty means every private chat.

## Files

Chat files go to Respond.io as links `<base>/files/<signed link>`: the link
names one file and expires after `RESPOND_IO_FILE_LINK_TTL_MINUTES` (60).
Nothing is stored, and no chat file is reachable without a link. Respond.io
fetches the file when the message arrives.

## Setup

1. Tokens in `data/respond-io.env` (mode 600): `RESPOND_IO_AS_TOKEN`,
   `RESPOND_IO_HS_TOKEN` and `RESPOND_IO_FILE_LINK_SECRET`, each
   `openssl rand -hex 32`.
2. Register the appservice in `#admins:<server>` (tuwunel keeps it in its
   database; no restart):

   ````text
   !admin appservices register
   ```
   id: respond-io
   url: http://respond-io:9030
   as_token: <RESPOND_IO_AS_TOKEN>
   hs_token: <RESPOND_IO_HS_TOKEN>
   sender_localpart: respond-io
   rate_limited: false
   receive_ephemeral: true
   de.sorunome.msc2409.push_ephemeral: true
   namespaces:
     users:
       - exclusive: true
         regex: '(?-i)^@respond-io:<server, dots escaped>$'
   ```
   ````

3. WhatsApp bridge: `bridge.message_status_events: true` (set by
   `deploy/team-messenger/configure.sh`), so the bridge reports sent, delivered
   and failed.
4. In Respond.io: Settings → Channels → Add Channel → Custom Channel. API Base
   URL `https://connect.cirqlecirqle.com/respond-io`, ID type Phone Number. Put
   the Channel ID and API Token it shows into `RESPOND_IO_CHANNEL_ID` and
   `RESPOND_IO_API_TOKEN`, then restart the adapter.
5. Switch numbers on in Directory → «Messenger inboxes».

The API Token is a secret: it lives only in `data/respond-io.env`.

```sh
npm run check:team-messenger-respond-io
npm run build:team-messenger-respond-io
node code/team-messenger-respond-io/dist/main.js
```
