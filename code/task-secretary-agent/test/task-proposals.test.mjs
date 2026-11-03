import assert from "node:assert/strict";
import test from "node:test";

import { planIssueDescription } from "../dist/plan-board.js";
import { parseChatDay } from "../dist/qbrain-chat-day.js";
import { TaskExtractor, toTaskProposalDrafts } from "../dist/task-extraction.js";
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
      attachments: "",
    },
    {
      messageId: 501,
      sentAt: "2026-10-29T09:43:17.000Z",
      author: "Andrey",
      text: "",
      attachments: "Image analysis (photo):\n## Visual analysis",
    },
  ]);
});

const mediaDayMarkdown = `# Telegram: Work / 2026-11-02

## Chat Metadata

- Chat id: \`-1003504975912\`
- Chat title: Work
- Chat type: supergroup
- Chat date: \`2026-11-02\`

## Message Timeline

### 14:58:25Z - Andrey

- Message id: \`2371\`
- Update kind: \`message\`
- Body kind: \`none\`
- Attachment metadata count: 1

> [no text body]

Voice transcript (voice, 105s):

> Юра, обнови сайт до пятницы.
>
> И пришли ссылку.

### 15:01:00Z - Алексей

- Message id: \`2372\`
- Body kind: \`caption\`
- Attachment metadata count: 1

> Посмотри расход

Image analysis (photo):

> ## Visual analysis
>
> Скриншот расходов: 8 469 ₽.
`;

test("voice transcripts and picture descriptions reach the model and the card", () => {
  const media = parseChatDay(mediaDayMarkdown);
  assert.deepEqual(
    media.messages.map(({ messageId, text, attachments }) => ({ messageId, text, attachments })),
    [
      {
        messageId: 2371,
        text: "",
        attachments: "Voice transcript (voice, 105s):\nЮра, обнови сайт до пятницы.\n\nИ пришли ссылку.",
      },
      {
        messageId: 2372,
        text: "Посмотри расход",
        attachments: "Image analysis (photo):\n## Visual analysis\n\nСкриншот расходов: 8 469 ₽.",
      },
    ],
  );
  const [voice] = toTaskProposalDrafts(media, media.messages, [
    extracted({ messageId: 2371, title: "Обновить сайт", assignee: "Юра", dueDate: "2026-11-06", duePhrase: "до пятницы" }),
  ]);
  assert.equal(voice.dueDate, "2026-11-06");
  assert.match(voice.quote, /^Voice transcript \(voice, 105s\):\nЮра, обнови сайт/);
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

test("the model gets known tasks in full and is told how to tell a duplicate from a new task", async () => {
  const requests = [];
  const credentials = {
    async fetch(scope, url, init) {
      requests.push({ scope, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ tasks: [extracted({})] }) }] }],
        }),
        { status: 200 },
      );
    },
  };
  const known = { title: "Сделать воронку", assignee: "Аня", dueDate: "2026-11-06", summary: "Воронка для запуска." };
  const drafts = await new TaskExtractor("https://brain.example.test", credentials, "UTC").extract(day, [message], [known]);
  assert.equal(drafts.length, 1);
  const [{ scope, body }] = requests;
  assert.equal(scope, "model_invocation");
  assert.deepEqual(JSON.parse(body.input[0].content).knownTasks, [known]);
  assert.match(body.instructions, /same work for the same person as a known task is a duplicate/);
  assert.match(body.instructions, /same work for a different person is a new task/);
  assert.match(body.instructions, /new deadline or detail for it is not a new task/);
});
