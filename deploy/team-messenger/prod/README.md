# Team Messenger in production

Runs on **cirqle-vps-misc** (87.99.156.47) in `/opt/team-messenger`, next to
Keycloak, Vaultwarden and Directory. There is no GitHub workflow: changes are
deployed by hand as described below.

| Address | What | Local port |
| --- | --- | --- |
| https://chat.cirqlecirqle.com | CIRQLE Messenger, the WhatsApp-style Element where staff read and answer ([tesla-prep/element-web](https://github.com/tesla-prep/element-web), branch `cirqle`, CIRQLE.md): static files in `/opt/team-messenger/prod/element-next/webapp`. Until 2026-10-24 it lived at `/next/`; `/next/...` now answers 301 to the same path here, and `/next/sw.js` serves `nginx/next-sw-unregister.js` (copied to `/opt/team-messenger/prod/element-next/`). The stock Element container (127.0.0.1:8085) is no longer served and stays only as a rollback: put back `/opt/team-messenger/backups/2026-10-24-root-switch/team-messenger.conf` and reload nginx | — |
| https://matrix.cirqlecirqle.com | Matrix client API (tuwunel, server name `matrix.cirqlecirqle.com`, federation off) | 127.0.0.1:8008 |
| https://chat.cirqlecirqle.com/_matrix/... | The same client API on CIRQLE Messenger's own domain, since 2026-10-27 (see «One domain») | 127.0.0.1:8008 |
| https://connect.cirqlecirqle.com/connect/... | Connection page for teachers and WhatsApp numbers; `/api` is not exposed | 127.0.0.1:9020 |
| https://connect.cirqlecirqle.com/relink/... | Where each WhatsApp phone's macro picks up a pairing code ([setup](../whatsapp-relink-phone.md)) | 127.0.0.1:9020 |
| https://connect.cirqlecirqle.com/teacher/... | Where a teacher signs in to the Telegram number issued to them | 127.0.0.1:9020 |
| http://relay-bot:9020/api | Directory API, only on the Docker network `team-messenger` | — |
| https://connect.cirqlecirqle.com/respond-io/... | Respond.io Custom Channel: managers' messages and signed chat file links ([adapter](../../../code/team-messenger-respond-io/README.md)) | 127.0.0.1:9030 |
| https://matrix.cirqlecirqle.com/_matrix/push/v1/notify | Sygnal, the push gateway of CIRQLE Messenger's notifications (see «Push notifications») | 127.0.0.1:5000 |

DNS lives in Vercel (team CIRQLE). nginx vhosts are in
`/etc/nginx/conf.d/team-messenger.conf`, and the certificates come from certbot
webroot, one per host.

## Layout on the server

```text
/opt/team-messenger/
  configure.sh            # same script as deploy/team-messenger/configure.sh
  prod/
    compose.yaml, element-config.json, nginx/
    release/              # build context for the relay bot image
    data/                 # secrets and state, mode 700: never copy off the box
      tuwunel.env         # registration switch and Keycloak SSO client secret
      relay-bot.env       # tokens, provisioning secrets, starting staff list, API token
      respond-io.env      # Respond.io adapter: appservice tokens, file link secret, channel tokens
      sygnal/             # Web Push VAPID key pair: vapid_private_key.pem (600), vapid_public_key.txt
      accounts.txt        # passwords of the bootstrap Matrix accounts
      tuwunel/ whatsapp/ telegram/ appservices/
```

The host's nightly autorestic backup (cirqle-sso `ops/`) is the only copy that
leaves the box, encrypted. Before it runs, it sends tuwunel SIGUSR2; with
`TUWUNEL_ADMIN_SIGNAL_EXECUTE` tuwunel then writes a consistent RocksDB
checkpoint to `data/tuwunel/checkpoint-<epoch>`, and the backup deletes it
afterwards. Attachments are not in the checkpoint: they are files in
`data/tuwunel/media/`, backed up as they are. The bridges' `bridge.db` go as
SQLite `.backup` copies. To restore tuwunel: stop it, put the files of the
restored `checkpoint-<epoch>/` and the restored `media/` into an empty
`data/tuwunel/`, start it
([tuwunel backups](https://matrix-construct.github.io/tuwunel/backups.html)).
From tuwunel 2.1.0, clear the restored one-time keys before clients connect
(`users clear-one-time-keys`); v1.9.3 here has no such command.
`TUWUNEL_DATABASE_PATH` stays as it is: it is the path inside the container.

## Update

From the repository root:

```sh
rsync -a deploy/team-messenger/{configure.sh,sygnal-keys.sh} root@87.99.156.47:/opt/team-messenger/
rsync -a deploy/team-messenger/prod/{compose.yaml,element-config.json,sygnal.yaml,nginx} root@87.99.156.47:/opt/team-messenger/prod/
rsync -a package.json package-lock.json root@87.99.156.47:/opt/team-messenger/prod/release/
rsync -a --delete code/team-messenger-relay-bot/{Dockerfile,package.json,tsconfig.json,src,assets} \
  root@87.99.156.47:/opt/team-messenger/prod/release/code/team-messenger-relay-bot/
rsync -a --delete code/team-messenger-respond-io/{Dockerfile,package.json,tsconfig.json,src} \
  root@87.99.156.47:/opt/team-messenger/prod/release/code/team-messenger-respond-io/
ssh root@87.99.156.47 'cd /opt/team-messenger/prod && docker compose build relay-bot respond-io && docker compose up -d --no-deps relay-bot respond-io'
```

The update above does not run `configure.sh`, and `configure.sh` itself keeps
every relink setting already present in `data/relay-bot.env`, so an existing
install keeps the values it already has. Once, after the update of 2026-12-24
(VLA-2356), bring the existing files to the current defaults: relink pauses of 5
and 15 minutes, history at linking of 60 days, 512 MB and 100 messages per chat,
and the Linux / Chrome device labels. The labels and the history go to WhatsApp
only when a number is next linked; a connected number just reconnects.

```sh
ssh root@87.99.156.47 'set -eu; cd /opt/team-messenger/prod
e=data/relay-bot.env f=data/whatsapp/config.yaml
one() { [ "$(grep -cE "$2" "$1")" = 1 ] || { echo "stop, nothing changed: $1 needs one line $2"; exit 1; }; }
one $e "^WHATSAPP_RELINK_BACKOFF_MINUTES=5,15(,60)?$"
one $f "^            days_limit: (365|60)$"
one $f "^            size_mb_limit: (2048|512)$"
one $f "^    max_initial_messages: (1000|100)$"
one $f "^    os_name: "
one $f "^    browser_name: "
[ -s data/whatsapp/bridge.db ] || { echo "stop, nothing changed: no data/whatsapp/bridge.db"; exit 1; }
b=$(mktemp -d "/opt/team-messenger/backups/$(date -u +%Y%m%dT%H%M%SZ)-relink-history.XXXX")
cp -p $e "$b/relay-bot.env"
cp -p $f "$b/config.yaml"
sqlite3 data/whatsapp/bridge.db ".backup $b/bridge.db"
cmp -s $e "$b/relay-bot.env"
cmp -s $f "$b/config.yaml"
[ -s "$b/bridge.db" ]
[ "$(sqlite3 "$b/bridge.db" "pragma quick_check")" = ok ]
sed -i "s/^WHATSAPP_RELINK_BACKOFF_MINUTES=5,15,60$/WHATSAPP_RELINK_BACKOFF_MINUTES=5,15/" $e
sed -i -e "s/^\(            days_limit:\) 365$/\1 60/" -e "s/^\(            size_mb_limit:\) 2048$/\1 512/" \
  -e "s/^\(    max_initial_messages:\) 1000$/\1 100/" \
  -e "s/^\(    os_name:\) Mautrix-WhatsApp bridge$/\1 Linux/" -e "s/^\(    browser_name:\) unknown$/\1 chrome/" $f
grep -E "^WHATSAPP_RELINK_BACKOFF_MINUTES=" $e
grep -E "^            (days_limit|size_mb_limit): |^    (max_initial_messages|os_name|browser_name): " $f
echo "backup: $b"
docker compose up -d --no-deps --force-recreate relay-bot mautrix-whatsapp'
```

All checks run before the backup and before any write, and a file that already
has the new values passes them. Each backup command is a separate line under
`set -e`, and the copies are compared with the originals before the first
`sed`, so a failed backup stops the step with nothing changed. Only the old
defaults change: a label someone set by hand stays as it is. Running the step
again changes nothing and only restarts the two services. `--force-recreate` is required because the bridge
reads config.yaml only at start, and editing the file does not change the
service for Compose, so a plain `up -d` would leave it running on the old
values.

After the step, check that the bridge started after the edit and kept the
values. The bridge rewrites config.yaml at start, so the file's time matches the
start time:

```sh
ssh root@87.99.156.47 'cd /opt/team-messenger/prod && docker compose ps relay-bot mautrix-whatsapp </dev/null
docker inspect -f "{{.State.StartedAt}}" $(docker compose ps -q mautrix-whatsapp </dev/null); stat -c %y data/whatsapp/config.yaml
grep -E "^            (days_limit|size_mb_limit): |^    (max_initial_messages|os_name|browser_name): " data/whatsapp/config.yaml'
```

Rollback, with the backup folder the step printed:

```sh
ssh root@87.99.156.47 'set -eu; cd /opt/team-messenger/prod; b=BACKUP_FOLDER
[ -s "$b/relay-bot.env" ]
[ -s "$b/config.yaml" ]
cp -p "$b/relay-bot.env" data/relay-bot.env
cp -p "$b/config.yaml" data/whatsapp/config.yaml
docker compose up -d --no-deps --force-recreate relay-bot mautrix-whatsapp'
```

When `nginx/team-messenger.conf` changed, install it too:

```sh
ssh root@87.99.156.47 'cp /opt/team-messenger/prod/nginx/team-messenger.conf /etc/nginx/conf.d/ && nginx -t && systemctl reload nginx'
```

### One domain

Since 2026-10-27 CIRQLE Messenger talks to tuwunel at
`https://chat.cirqlecirqle.com/_matrix` (`base_url` in element-web
`cirqle/config.json`), on the same domain as the app: one HTTP/2 connection for
the page and the API and no CORS preflight before each request, which halved
every round trip to the server. Sessions signed in before move there by
themselves (`cirqle_moved_homeservers`), with no new sign-in. nginx sends
`/_matrix/` on chat. to 127.0.0.1:8008 with `Host: matrix.cirqlecirqle.com`, so
tuwunel sees no difference, and the relay bot's routes are in both server
blocks. Sign-in stays on matrix.: `/login/sso/redirect` on chat. answers 302 there,
because tuwunel's sign-in cookie belongs to the host the sign-in starts on and
Keycloak calls back to matrix.. Push (Sygnal) is unchanged: tuwunel posts to the
`gateway_url` the pusher was registered with. matrix.cirqlecirqle.com stays as
it was for the bridges, Element X, FluffyChat and the stock Element.

Rollback: `base_url` back to `https://matrix.cirqlecirqle.com` with
`"cirqle_moved_homeservers": ["https://chat.cirqlecirqle.com"]` in element-web's
config.json (sessions move back the same way), deploy, and only then the old nginx
file.

`TUWUNEL_CLIENT_SYNC_TIMEOUT_MIN: "0"` in compose.yaml: tuwunel otherwise holds a
`/sync` with nothing new for at least 5 s even when the client asks `timeout=0`,
so the app's first sync after a quiet night took 5 s. It takes effect with
`docker compose up -d --no-deps tuwunel` (about 10 s without the messenger).

Since 2026-10-22 the relay bot also answers Element's people search and
createRoom (relay bot README, «Element's own buttons»): nginx sends those two
paths to 127.0.0.1:9020, and `data/appservices/relay-bot.yaml` has a second
exclusive namespace `@newchat_.*`. Since 2026-10-24 nginx also sends CIRQLE
Messenger's «Leave group» (`/_matrix/client/unstable/com.cirqle/leave_group`;
since VLA-214 also «Make group admin», `/_matrix/client/unstable/com.cirqle/group_admin`,
since VLA-1722 «Invite to group via link», `/_matrix/client/unstable/com.cirqle/invite_link`),
and the registration has `receive_ephemeral: true`, so staff read receipts and
typing reach the bot. Since VLA-864 it also sends the shared contact book
(`/_matrix/client/unstable/com.cirqle/contacts`, `/save`, `/delete`, `/editors`;
relay bot README, «Shared contact book»); its first fill is run once by hand
after the release (same section, «First fill»). nginx also routes
`/_matrix/client/unstable/com.cirqle/share_group_history` on both hosts to the
relay bot; it requires a WhatsApp bridge build with the matching provisioning route.
tuwunel reads appservice files only on start, so a change
there needs `docker compose restart tuwunel`.

Directory joins the external network `team-messenger`, so this stack must be up
before `docker compose up` in `/opt/cirqle-sso`.

## Old relay messages (one-time, after the 2026-10-09 release)

Before that release the relay bot set relay inside each chat, so 124 chats got
`!wa set-relay <login>` and the bridge's «Messages sent by users who haven't
logged in will now be relayed…» as their latest messages. Once the release is
up, redact them as each bridge's bot. The bridges ignore their own bot's
events, so nothing is posted back, and a second run finds nothing:

```sh
ssh root@87.99.156.47 'bash -s' <<'EOF'
cd /opt/team-messenger/prod
server=matrix.cirqlecirqle.com B=http://127.0.0.1:8008/_matrix/client/v3
for bridge in whatsapp telegram; do
  bot="@${bridge}bot:$server"
  H="Authorization: Bearer $(sed -nE 's/^as_token: *"?([^"]+)"?$/\1/p' data/$bridge/registration.yaml)"
  filter="{\"types\":[\"m.room.message\"],\"senders\":[\"@relay-bot:$server\",\"$bot\"]}"
  # the relay bot's own command room for this bridge keeps its replies
  skip=$(curl -s -H "Authorization: Bearer $(sed -n 's/^TEAM_MESSENGER_AS_TOKEN=//p' data/relay-bot.env)" \
    "$B/user/@relay-bot:$server/account_data/com.cirqle.team_messenger.bridge_command_room.$bridge" | jq -r '.roomId // empty')
  for room in $(curl -s -H "$H" "$B/joined_rooms?user_id=$bot" | jq -r '.joined_rooms[]'); do
    [ "$room" = "$skip" ] && continue
    curl -s -G -H "$H" "$B/rooms/$room/messages" --data-urlencode "user_id=$bot" \
      --data-urlencode dir=b --data-urlencode limit=100 --data-urlencode "filter=$filter" |
      jq -r '.chunk[] | select((.content.body // "") | test("^!(wa|tg) set-relay |will now be relayed through")) | .event_id' |
      while read -r event; do
        curl -sf -X PUT -H "$H" -H "Content-Type: application/json" -d '{}' \
          "$B/rooms/$room/redact/$(jq -rn --arg e "$event" '$e|@uri')/relay-cleanup-$(date +%s%N)?user_id=$(jq -rn --arg u "$bot" '$u|@uri')" >/dev/null &&
          echo "redacted $event in $room"
      done
  done
done
EOF
```

## First install (done 2026-10-06)

1. A records `chat`, `matrix` and `connect` → 87.99.156.47 in Vercel.
2. Configure the stack:

   ```sh
   TELEGRAM_API_ID=... TELEGRAM_API_HASH=... SERVER_NAME=matrix.cirqlecirqle.com \
   RELAY_BOT_URL=http://relay-bot:9010 BOT_HOMESERVER_URL=http://tuwunel:8008 \
   CONNECTION_PUBLIC_URL=https://connect.cirqlecirqle.com CONNECTION_LISTEN_HOST=0.0.0.0 \
   TELEGRAM_PROVISIONING_URL=http://mautrix-telegram:29317 \
   WHATSAPP_PROVISIONING_URL=http://mautrix-whatsapp:29318 ./configure.sh prod
   ```
3. Issue certificates, then install `nginx/team-messenger.conf`.
4. Bootstrap the server:
   - with `TUWUNEL_ALLOW_REGISTRATION=true`, register `admin` (the first user becomes server admin), then the staff accounts;
   - in `#admins:matrix.cirqlecirqle.com`, send `!admin users make-user-admin @relay-bot:matrix.cirqlecirqle.com`;
   - set registration back to `false`.
5. Directory: `DIRECTORY_PORTAL_TEAM_MESSENGER_URL=http://relay-bot:9020` and
   `DIRECTORY_PORTAL_TEAM_MESSENGER_TOKEN` = `TEAM_MESSENGER_ADMIN_API_TOKEN` from
   `data/relay-bot.env`.

## Respond.io

Managers answer the private chats of WhatsApp numbers from Respond.io. Which
numbers is a switch per inbox in Directory («Messenger inboxes», off by
default); switching off takes the adapter's user out of that number's chats at
once. Personal numbers stay off. The adapter's README has the flow and the
one-time setup; Respond.io workspace 442922, one Custom Channel for all numbers.
To stop everything, `docker compose stop respond-io` and disconnect the channel
in Respond.io.

## Who gets in

An administrator grants or revokes access on the employee card in Directory
(Доступы → «Мессенджер CIRQLE»). Granting does two things:

1. gives the Keycloak realm role `team-messenger`, without which Keycloak
   refuses the sign-in to Element;
2. adds the uid to the relay bot's staff list (`POST /api/staff/<uid>/grant`),
   which creates the Matrix account if missing and joins it to the chats of
   every inbox the person reads.

Which inboxes (WhatsApp numbers, teachers' Telegram accounts) a person reads is
a separate list per inbox (`/api/inboxes`, see the relay bot's README). An
inbox Directory has not set is read by all staff.

The staff list also decides Learning Center access: the bot re-registers the
`learning-center` appservice with exactly these people, so they get the
`team_messenger__*` tools in the company MCP and the indexed chats in GBrain.

Revoking undoes all of it: the person leaves every chat at once, can no longer
sign in, and the company MCP can no longer act as them. An Element tab they
already have open stays signed in, but empty. Blocking or deleting the employee
in Directory revokes as well.

`TEAM_MESSENGER_STAFF` in `data/relay-bot.env` is only the starting list; once
Directory changes anything, the list lives on the homeserver.

## Learning Center

One-time, before the first relay bot release that registers Learning Center's
appservice (re-running `configure.sh` on this box needs every prod variable from
"First install", so add the two tokens by hand):

```sh
ssh root@87.99.156.47 'cd /opt/team-messenger/prod && for v in TEAM_MESSENGER_LEARNING_CENTER_AS_TOKEN TEAM_MESSENGER_LEARNING_CENTER_HS_TOKEN; do grep -q "^$v=" data/relay-bot.env || echo "$v=$(openssl rand -hex 32)" >> data/relay-bot.env; done'
```

Learning Center reads `TEAM_MESSENGER_LEARNING_CENTER_AS_TOKEN` from the
mode-0400 file named by its `LEARNING_CENTER_TEAM_MESSENGER_AS_TOKEN_PATH`, with
`LEARNING_CENTER_TEAM_MESSENGER_HOMESERVER_URL=https://matrix.cirqlecirqle.com`.
Check the registration in `#admins` with `!admin appservices show learning-center`.

## Teacher Telegram numbers

One-time, before the first relay bot release with the number pool: the service
sessions sign in with the bridge's Telegram app, and their secrets are sealed
with a key of the relay bot's own (added by hand for the same reason as above):

```sh
ssh root@87.99.156.47 'cd /opt/team-messenger/prod && f=data/relay-bot.env
  id=$(grep -oE "api_id: *[0-9]+" data/telegram/config.yaml | grep -oE "[0-9]+")
  hash=$(grep -oE "api_hash: *\"?[0-9a-f]{32}" data/telegram/config.yaml | grep -oE "[0-9a-f]{32}")
  grep -q ^TEAM_MESSENGER_TELEGRAM_API_ID= $f || echo TEAM_MESSENGER_TELEGRAM_API_ID=$id >> $f
  grep -q ^TEAM_MESSENGER_TELEGRAM_API_HASH= $f || echo TEAM_MESSENGER_TELEGRAM_API_HASH=$hash >> $f
  grep -q ^TEAM_MESSENGER_TELEGRAM_SECRETS_KEY= $f || echo TEAM_MESSENGER_TELEGRAM_SECRETS_KEY=$(openssl rand -hex 32) >> $f'
```

`TEAM_MESSENGER_TELEGRAM_SECRETS_KEY` opens every number's service session and
cloud password; nobody else knows those passwords, so losing the key means
re-registering the numbers. Keep a copy of it in Vaultwarden.

After the release, add the numbers already connected (the first one is
+447877300139) in Directory → «Telegram» → «Добавить номер»: the bridge is
connected, so the service session signs in within a minute.

## Sign-in

https://chat.cirqlecirqle.com sends people straight to Keycloak
(`sso_redirect_options.immediate` in the client's `config.json`, element-web `cirqle/config.json`; `element-config.json` is the stock container's). Password login is
off (`TUWUNEL_LOGIN_WITH_PASSWORD=false`), so Keycloak is the only way in. For
an emergency login as `admin`, set it to `true`, run
`docker compose up -d tuwunel`, and set it back afterwards.

- Keycloak realm `CirqleStaff` has a confidential client `team-messenger` with
  redirect URI
  `https://matrix.cirqlecirqle.com/_matrix/client/unstable/login/sso/callback/team-messenger`.
  Its browser flow is overridden by `team-messenger-browser`: the usual
  cookie / password / OTP login, then «Deny access» («Нет доступа к
  мессенджеру CIRQLE…») for anyone without the realm role `team-messenger`.
- `data/tuwunel.env` holds `TUWUNEL_IDENTITY_PROVIDER__0__*`: brand `keycloak`,
  name `CIRQLE`, client id `team-messenger`, its secret, issuer
  `https://id.cirqlecirqle.com/realms/CirqleStaff`, that callback URL,
  `DEFAULT=true` and `TRUSTED=true`. `TRUSTED` lets a Keycloak login take over
  the Matrix account with the same username, so `vchizhov` in Keycloak is
  `@vchizhov:matrix.cirqlecirqle.com`.
- `TUWUNEL_OIDC_REGISTRATION_ALLOWED_REDIRECT_HOSTS=["chat.cirqlecirqle.com","element.io","io.element.android","im.fluffychat.auth","fluffychat.im"]` (FluffyChat on phones since 2026-10-23: its app scheme and site)
  in the same file lists the apps that may sign in, and skips tuwunel's
  "Authorize application" page for them: Element Web, Element X on iPhone
  (returns to `https://element.io/oauth/ios/…`) and on Android
  (`io.element.android:/`). Any other app's registration is refused, so an app
  missing here fails with "Something went wrong" (2026-10-11: Element X's QR
  sign-in did, until the two mobile entries were added).

After editing `data/tuwunel.env`, run `docker compose up -d tuwunel`.

Bridged chats are unencrypted, so they can be exported. nginx serves
`/.well-known/matrix/client` with `io.element.e2ee.default: false`, so rooms
staff create start unencrypted too.

Element (v1.12) shows «Verify this device» on every device the account's own
cross-signing keys have not signed, encrypted rooms or not. On a person's first
sign-in Element creates those keys and signs that device by itself; tuwunel
accepts the first key upload without asking to sign in again. A second device
of the same person opens with «Confirm your digital identity»: confirm it from
the first device. Until 2026-10-09 the well-known also had `force_disable`,
which made Element skip creating the keys, so no device could be verified and
the prompt came back every two days. An account still without keys (on
2026-10-09: `adubrovsky`) gets them, and a verified device, after one sign-out
and sign-in.

## WhatsApp bridge build

The WhatsApp bridge runs our fork,
[tesla-prep/mautrix-whatsapp](https://github.com/tesla-prep/mautrix-whatsapp)
(AGPL, public), branch `cirqle`: upstream v0.2609.0 plus WhatsApp channels
(create, delete, photos and videos in channels; list in its `CIRQLE.md`). Every
push to `cirqle` builds `ghcr.io/tesla-prep/mautrix-whatsapp:cirqle-<sha>`; put
that tag in `compose.yaml`. The package is private, so the server loads the
image from the build's artifact. Before switching images, keep a way back:

```sh
gh run download <run id> -R tesla-prep/mautrix-whatsapp -n image -D /tmp/wa-image
ssh root@87.99.156.47 'gunzip -c | docker load' < /tmp/wa-image/image.tar.gz
ssh root@87.99.156.47 'cd /opt/team-messenger/prod && d=/opt/team-messenger/backups/$(date +%F)-whatsapp && mkdir -p $d &&
  docker tag "$(docker inspect -f "{{.Image}}" team-messenger-mautrix-whatsapp-1)" team-messenger-whatsapp:before-$(date +%F) &&
  sqlite3 data/whatsapp/bridge.db ".backup $d/bridge.db" &&
  docker compose up -d mautrix-whatsapp'
```

Rollback: put `team-messenger-whatsapp:before-<date>` as the image in
`compose.yaml` and run `docker compose up -d mautrix-whatsapp`; the old bridge
reads the same database.

Contacts are named as on WhatsApp, without the bridge's default " (WA)"
(`network.displayname_template`, set by `configure.sh`). A contact is renamed
when the bridge next syncs it; `sync contacts` in each number's management room
with the bridge bot renames everyone in its contact list at once.

Both bridges send `com.beeper.message_send_status` (`matrix.message_status_events`,
set by `configure.sh`), so CIRQLE Messenger can show what WhatsApp or Telegram
refused.

### WhatsApp history

Production services use rotating JSON logs (five files of 50 MB each).
Docker applies these options when a container is recreated, so each service
picks them up at its own next `up -d --no-deps`. Keep WhatsApp config
private (mode 600). The setup script retains custom device labels and routes.
Per-login routes require a bridge build supporting `network.login_proxies`.
Check the pinned image before configuring them.

A chat's history comes from the phone once, when the number is linked. Without
a full sync WhatsApp sends about three months, and for older chats often only
the last message; with `network.history_sync.request_full_sync` (set by
`configure.sh`, `days_limit: 60`, `size_mb_limit: 512`) it requests up to 60 days.
The bridge puts up to `backfill.max_initial_messages` (100) of them into each new chat. Tuwunel has
no batch sending, so the bridge cannot add older messages to a chat that already
exists: a number linked before the change keeps its history, and relinking it
only brings messages newer than the last one bridged. Fuller history for such a
number needs its chats recreated (`delete-portal`) before relinking, which
changes their room IDs.

Staff create a channel with Element's own «New room», set to public (relay
bot README, «Element's own buttons»); Element opens the channel's room, where
text, photos and videos go out as channel posts. WhatsApp has no Channels on some numbers
(on 2026-10-22 a +7 number, whose app shows «Статус» instead of «Обновления»);
there the relay bot answers that WhatsApp did not create the channel and to create it on the phone.
Staff reactions reach the channel through the number: the relay bot repeats them
as the account (the bridge drops reactions of relayed users).

## Push notifications

CIRQLE Messenger shows customers' new messages on staff's phones and computers
even when it is closed (Web Push; element-web CIRQLE.md, «Notifications»). Each
device that turns it on registers a pusher on tuwunel; for every customer message
tuwunel posts the notification to Sygnal, which encrypts it for that browser's
push service (Google's FCM for Chrome and Android, Apple for Safari and iPhone,
Mozilla, Windows):

```text
tuwunel ── https://matrix.cirqlecirqle.com/_matrix/push/v1/notify ── nginx ──> sygnal 127.0.0.1:5000 ──> FCM / Apple / Mozilla / Windows ──> browser
```

tuwunel refuses pusher addresses in private ranges, so it reaches Sygnal through
nginx at the public address, not over the Docker network. Sygnal's config is
`sygnal.yaml` (app id `com.cirqlecirqle.chat.web`, only the browsers' push
services as endpoints, messages kept by the push service for a day). Which
messages notify is decided by push rules CIRQLE Messenger keeps on each account
(`com.cirqle.*`): customers' messages notify, staff, the numbers themselves and
bots do not, which also stops them from making a chat unread.

**VAPID keys.** The browser accepts pushes signed with the key it subscribed with.
`sygnal-keys.sh prod` makes the pair once in `data/sygnal/` and keeps it on every
later run; never replace it, every subscribed device would stop getting
notifications until it is turned on again. The public key, base64url of the
uncompressed point, is in `data/sygnal/vapid_public_key.txt`; element-web's
`cirqle/deploy.sh` reads it over ssh into the client's `config.json`
(`cirqle_push.vapid_public_key`). A client deployed without it has no
notifications and shows nothing about them.

First install, server before client:

```sh
# after the rsync of «Update» (sygnal-keys.sh, sygnal.yaml, compose.yaml, nginx/)
ssh root@87.99.156.47 'cd /opt/team-messenger && ./sygnal-keys.sh prod'
ssh root@87.99.156.47 'cd /opt/team-messenger/prod && docker compose up -d --no-deps sygnal'
ssh root@87.99.156.47 'cp /opt/team-messenger/prod/nginx/team-messenger.conf /etc/nginx/conf.d/ && nginx -t && systemctl reload nginx'
# Sygnal answers through nginx (an empty notification is refused with 400):
curl -s -o /dev/null -w '%{http_code}
' -X POST https://matrix.cirqlecirqle.com/_matrix/push/v1/notify -d '{}'
# then the client: element-web ./cirqle/deploy.sh
```

Always `docker compose up -d --no-deps sygnal` for Sygnal alone, never a bare
`docker compose up`, which may recreate tuwunel and the bridges. `docker compose
logs sygnal` shows each notification tuwunel sent (`POST /_matrix/push/v1/notify`)
and what the push service answered.

Rollback: remove the `location = /_matrix/push/v1/notify` block from
`/etc/nginx/conf.d/team-messenger.conf`, `nginx -t && systemctl reload nginx`, then
`docker compose stop sygnal`. tuwunel's posts then fail and the devices simply get
nothing; the client keeps working. Put the location back and `docker compose up -d
--no-deps sygnal` to bring it back with the same keys.

## Limits worth knowing

- Memory limits: tuwunel 1 GB, Telegram bridge 768 MB, WhatsApp bridge 512 MB,
  relay bot 256 MB, Sygnal 128 MB (about 55 MB in use), Element 64 MB. A spike here cannot starve Keycloak.
- The disk is 40 GB, shared with SSO. Media of every bridged chat lands in
  `data/tuwunel`, so watch `df -h /`.
- The Telegram app keys (my.telegram.org app "claude") belong to whichever
  account created them. Move them to a company account before many teachers
  connect, because switching keys later may require logging teachers in again.
