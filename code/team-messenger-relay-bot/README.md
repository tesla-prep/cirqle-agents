# Team Messenger relay bot

Lets the whole team read and answer CIRQLE's WhatsApp number and teachers'
Telegram accounts from Element or Cinny, each staff member under their own
Matrix login.

## Why it exists

mautrix bridges are built for one person per account: a bridged chat only
contains the Matrix user who logged in, and only that user's messages reach
WhatsApp or Telegram. For every new bridged chat this bot:

1. joins it as the account owner (`@account_<bridge>_<name>`),
2. turns on relay mode with `!wa set-relay` / `!tg set-relay`, so staff
   messages go out through the account without a name prefix,
3. invites every staff member as the owner and joins them through the
   tuwunel admin room (`force-join-room`), so nobody accepts invites,
4. removes local people who are no longer staff (`force-leave-room`).

The same staff membership is applied to the per-account spaces, so each
connected account shows up in the sidebar.

## How it runs

It is a Matrix appservice: tuwunel pushes events to `PUT
/_matrix/app/v1/transactions/{id}`, and the bot acts as owners through the
appservice token. It reconciles every account's rooms on start and every
`TEAM_MESSENGER_RECONCILE_INTERVAL_MS`, which also picks up staff changes.

Requirements on the homeserver side:

- the registration from `deploy/team-messenger/local/configure.sh`
  (`relay-bot.yaml`) owns `@account_.*`;
- `@relay-bot` is a server admin (`!admin users make-user-admin`) and joined
  to `#admins:<server>`;
- every owner is an `admin` in its bridge's `bridge.permissions`.

Configuration is in [`.env.example`](.env.example). Local setup and the
end-to-end check are in [`deploy/team-messenger/local`](../../deploy/team-messenger/local/README.md).

```sh
npm run check:team-messenger-relay-bot
npm run build:team-messenger-relay-bot
node code/team-messenger-relay-bot/dist/main.js
```
