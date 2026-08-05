# Invoice Agent Telegram ingress

This application receives Telegram text messages, documents, and photos through
grammY long polling. It currently validates only the transport boundary: the
callback records non-sensitive trace identifiers, but does not persist or parse
the message. Durable handoff belongs to the next Invoice Agent change.

## Local smoke check

Run these commands from the repository root:

```sh
npm install
npm run build --workspace @cirqle/invoice-agent
printf 'Telegram bot token: '
IFS= read -r -s TELEGRAM_BOT_TOKEN
printf '\n'
export TELEGRAM_BOT_TOKEN
npm start --workspace @cirqle/invoice-agent
```

The hidden prompt keeps the token out of the command itself and shell history.
Do not put it in the repository, a committed `.env` file, or application logs.

In the test chat, send:

1. A text message.
2. A document, including one with a caption.
3. A photo, including one with a caption.
4. A multi-photo album.
5. A voice message or another unsupported type.

The first three inputs should receive `Сообщение принято.`. The album should
receive that response exactly once while every photo is still processed. An
unsupported input should receive a response listing text, documents, and
photos. Stop the process with `Ctrl+C` after the check.

Only one long-polling process may use a bot token at a time. Before moving the
check between a local machine and the VPS, stop the previous process and wait
for it to exit; otherwise Telegram will terminate one of the competing polling
requests.
