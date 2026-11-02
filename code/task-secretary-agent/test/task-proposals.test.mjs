import assert from "node:assert/strict";
import test from "node:test";

import { planIssueDescription } from "../dist/plan-board.js";
import { parseChatDay } from "../dist/qbrain-chat-day.js";
import { toTaskProposalDrafts } from "../dist/task-extraction.js";
import { taskTitleKey } from "../dist/task-proposals.js";
import { renderTaskProposalCard } from "../dist/telegram-cards.js";

const chatDayMarkdown = `# Telegram: Tesla - Задачи по IT / 2026-10-29

## Chat Metadata

- Chat id: \`-1003504975912\`
- Chat title: Tesla - Задачи по IT
- Chat type: supergroup
- Chat date: \`2026-10-29\`

## Message Timeline

### 09:37:59Z - Aleksandra Lukasik \\(utc \\+8\\)

- Message id: \`494\`
- Update kind: \`message\`

> Лиза, подготовь разбор к пятнице
>
> и пришли в чат

### 09:43:17Z - Andrey

- Message id: \`501\`
- Body kind: \`none\`

> [no text body]

Image analysis (photo):

> ## Visual analysis
`;

const day = parseChatDay(chatDayMarkdown);
const [message] = day.messages;

test("chat-day pages become messages with ids, times, authors and quoted text only", () => {
  assert.equal(day.chatId, "-1003504975912");
  assert.equal(day.chatTitle, "Tesla - Задачи по IT");
  assert.deepEqual(day.messages, [
    {
      messageId: 494,
      sentAt: "2026-10-29T09:37:59.000Z",
      author: "Aleksandra Lukasik (utc +8)",
      text: "Лиза, подготовь разбор к пятнице\n\nи пришли в чат",
    },
  ]);
});

function extracted(overrides) {
  return {
    messageId: 494,
    title: "Подготовить разбор",
    summary: "Лиза готовит разбор.",
    assignee: "Лиза",
    dueDate: "2026-10-30",
    duePhrase: "к пятнице",
    ...overrides,
  };
}

test("a deadline survives only when its words are in the message", () => {
  const [named] = toTaskProposalDrafts(day, [message], [extracted({})]);
  assert.equal(named.dueDate, "2026-10-30");
  assert.equal(named.messageLink, "https://t.me/c/3504975912/494");
  const [invented] = toTaskProposalDrafts(day, [message], [
    extracted({ duePhrase: "до среды", dueDate: "2026-11-04" }),
  ]);
  assert.equal(invented.dueDate, null);
});

test("a date that is not on the calendar is dropped before the card is rendered", () => {
  const [draft] = toTaskProposalDrafts(day, [message], [
    extracted({ dueDate: "2026-99-99" }),
  ]);
  assert.equal(draft.dueDate, null);
  assert.doesNotThrow(() => renderTaskProposalCard(draft, "America/Chicago"));
  const [february] = toTaskProposalDrafts(day, [message], [
    extracted({ dueDate: "2026-02-30" }),
  ]);
  assert.equal(february.dueDate, null);
});

test("two tasks from one message get different proposal keys", () => {
  const drafts = toTaskProposalDrafts(day, [message], [
    extracted({}),
    extracted({ title: "Прислать разбор в чат" }),
  ]);
  assert.deepEqual(
    drafts.map(draft => draft.proposalKey),
    ["-1003504975912/494/1", "-1003504975912/494/2"],
  );
});

test("tasks that point at messages outside this scan are dropped", () => {
  assert.deepEqual(
    toTaskProposalDrafts(day, [message], [extracted({ messageId: 400 })]),
    [],
  );
});

test("basic groups have no message link", () => {
  const [draft] = toTaskProposalDrafts(
    { ...day, chatId: "-5138809962" },
    [message],
    [extracted({})],
  );
  assert.equal(draft.messageLink, null);
});

test("title keys ignore case, punctuation and ё", () => {
  assert.equal(
    taskTitleKey("Подготовить  разбор — к пятнице!"),
    taskTitleKey("подготовить разбор к пятнице"),
  );
  assert.equal(taskTitleKey("Ещё раз"), taskTitleKey("еще раз"));
});

test("the Plan description names the assignee, quotes the message and ends with the source marker", () => {
  const [draft] = toTaskProposalDrafts(day, [message], [extracted({})]);
  assert.equal(
    planIssueDescription(draft),
    [
      "Лиза готовит разбор.",
      "",
      "Исполнитель: Лиза",
      "",
      "Aleksandra Lukasik (utc +8) в чате «Tesla - Задачи по IT»:",
      "> Лиза, подготовь разбор к пятнице",
      "> ",
      "> и пришли в чат",
      "",
      "https://t.me/c/3504975912/494",
      "[Telegram -1003504975912/494/1]",
    ].join("\n"),
  );
});

test("the card escapes chat text", () => {
  const [draft] = toTaskProposalDrafts(day, [message], [
    extracted({ title: "<script>" }),
  ]);
  const card = renderTaskProposalCard(draft, "America/Chicago");
  assert.match(card, /^<b>&lt;script&gt;<\/b>/);
  assert.match(card, /<b>Срок:<\/b> пт, 30 октября/);
});
