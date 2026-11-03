# Task Secretary Agent

Task Secretary reads new messages from CIRQLE work chats in QBrain every two
hours, finds tasks in them, and sends each task to one reviewer (Andrey) as a
private Telegram card with **✓ Approve** and **✕ Reject**. Approve creates a
card in the Backlog of one It's a Plan project; Reject creates nothing. Nothing
reaches It's a Plan without the button.

## How it works

```text
QBrain telegram-chat-day pages (read-only GBrain client, work chats only)
        |  every TASK_SECRETARY_SCAN_INTERVAL_MS
        v
taskSecretaryWorkflow (Temporal, workflow id "task-secretary")
        |  scanChatsForTasks: new messages -> model -> task drafts
        |  sendTaskProposalCard: Telegram card to the reviewer
        v
reviewer presses a button -> ingress -> decideTaskProposal update
        |  Approve: createPlanIssue (It's a Plan REST, Backlog column)
        v
ingress removes the buttons and replies with the card link or "rejected"
```

- **Only new messages.** The workflow keeps a QBrain cursor: the
  `list_pages` keyset (`updated_at_iso`, slug), the last message id seen in
  each chat and the time the workflow first started. A message is considered
  once. A new workflow starts from now, so history is not proposed; in a chat
  the agent has not seen yet, every message sent after that start counts.
- **Voice messages and pictures.** QBrain puts a voice or video transcript and
  a description of a picture or file under the message. The agent passes them
  to the model as the message's attachments; a voice message without text is
  quoted on the card by its transcript. The quote shows media as plain text
  ("🎤 голосовое:", "🖼 картинка:", "🎬 видео:", "📎 файл …:") without QBrain's
  technical labels and markdown headings.
  QBrain adds them asynchronously, so a message with an attachment but no
  transcript or description yet is kept in the cursor (`waitingMediaByChat`)
  and read again once its page shows the transcript or description; it stops
  waiting a day after it was sent (a transcript already on the page is read
  first, so only content that is still missing after a day is given up). Its text, if any, is read right away.
  Only the `Message Timeline` section of the page is read.
- **Large pages.** QBrain returns a page over 256 KB as windows; the agent
  reads them one by one along `next_cursor` and joins them. A page whose body
  cannot be read is skipped with a warning, and the scan goes on with the
  other pages.
- **No own tables.** Pending proposals, cards not yet delivered and the
  cursor live in the workflow state, carried through `continueAsNew` every 48
  scans. Reject only removes the proposal; nothing about it is remembered, so
  a later task with a similar title is proposed again.
- **A failure does not stop the agent.** A failed scan keeps the cursor and is
  retried on the next scan. A card Telegram did not accept stays in the state
  and is sent again on the next scan. A failed Approve keeps the proposal and
  the reviewer is asked to press Approve again.
- **Duplicates are decided by the model.** Before the model runs, the scan
  reads the open cards of the It's a Plan project (title, assignee from the
  field or the "Исполнитель:" line, due date, the first paragraph of the
  description) and adds the pending and undelivered proposals and the drafts
  already found in this scan. The model skips the same work for the same
  person, and a question, reminder or new deadline about a known task; the
  same work for another person is a new task. Code drops only an exact repeat
  (same title and assignee) within one scan.
- **Model output is untrusted.** A task must point at a message from the
  current scan. A deadline is a date by which the work has to be done; the
  date of an event the work is for ("фотограф на корпоратив 20 ноября") is not
  one. For a weekday deadline the model gets the dates of the next seven days
  after the message, so "до вторника" written on a Tuesday is the next week's
  Tuesday. A deadline is kept only when the words the model cites as the
  deadline are in the message; otherwise the card has no deadline. The quote
  on the card is the message text itself, not model output.
- **Assignee.** When the person named in the chat is a member of the It's a
  Plan project (the name, the first name or the username of exactly one
  `get_project` assignee of kind `member`, read at the moment of Approve), the
  card is assigned to them.
  Anyone else is named in the description as "Исполнитель: …".
- **Message links.** Supergroup messages get a `https://t.me/c/…` link.
  Basic groups have no message links in Telegram; their cards show the chat,
  author and time instead.
- **Approve is idempotent.** Every description ends with a
  `[Telegram <chat id>/<message id>/<task number>]` marker; the task number
  tells apart several tasks from one message. Before creating, the activity
  searches the project for that marker and returns the existing card if there
  is one, so an activity retry cannot create a second card.

## Processes

- `dist/main.js` — ingress. Starts the workflow if it is not running and
  long-polls Telegram for button presses only. Holds the bot token and the
  Temporal connection. A press is accepted only in a private chat from
  `TASK_SECRETARY_REVIEWER_TELEGRAM_USER_ID`.
- `dist/worker-main.js` — Temporal worker. Holds the GBrain client, the
  It's a Plan key and the bot token (to send cards). Checks It's a Plan, the bot
  and QBrain before it starts polling.

## External setup

- **It's a Plan.** Project `CIRQLE Tasks` (`7.TASK`, team `xypma.03`) with
  the default columns, and the external AI agent `secretary` attached to that
  project only. Cards are created with the agent's API key
  (`TASK_SECRETARY_PLAN_API_KEY`); regenerate it in the team's AI agents
  settings.
- **GBrain.** OAuth client `cirqle-task-secretary`, `client_credentials`,
  scopes `read model_invocation`. Its `federated_read` list is the set of work
  chats the agent reads (Telegram sources `tg-*`; personal chats, legal, parent
  calls and contractor chats are excluded). A new work chat is read only after
  its source is added to that list on the GBrain host.
- **Telegram.** Bot `@cirqle_tasks_bot`. The reviewer must press Start once so
  the bot can write to them.

## Configuration

See [.env.example](.env.example). The ingress needs the Telegram, reviewer,
scan interval and Temporal variables; the worker needs all of them.

## Local checks

```sh
npm ci --ignore-scripts
npm run check:task-secretary-agent
```

## Deployment (Nebius, by hand)

There is no GitHub workflow for this agent; merging to `main` does not deploy
it.

1. On the host, check out the merged commit into
   `/opt/cirqle-agents/task-secretary/releases/<commit>`, run
   `npm ci --ignore-scripts && npm run build:task-secretary-agent` there, and
   point `/opt/cirqle-agents/task-secretary/current` at it.
2. Write `/opt/cirqle-agents/task-secretary/shared/task-secretary-ingress.env`
   and `task-secretary-worker.env` (owner `andrey`, mode `0600`) from
   `.env.example`. Temporal uses the shared Cloud namespace and the
   `task-secretary-v1` queue.
3. Install `deploy/task-secretary-agent/*.service` into
   `/etc/systemd/system`, `systemctl daemon-reload`, start the worker, wait
   for `task_secretary_worker_started` in its journal, then start the ingress.

Rollback: stop `cirqle-task-secretary-agent.service` (no more button presses
and no workflow start), then `cirqle-task-secretary-worker.service`. The
workflow and its state stay in Temporal; starting the services again continues
from the saved cursor. Revoke the GBrain client or the It's a Plan agent key to
cut access completely.
