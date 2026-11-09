import assert from "node:assert/strict";
import test from "node:test";

import { TaskSecretary, initialTaskSecretaryState } from "../dist/task-secretary.js";
import { createTaskSecretaryActivities } from "../dist/temporal/activities.js";

const START = Date.parse("2026-11-01T00:00:00.000Z");
const REVIEWER = { telegramUserId: 1, isReviewer: true };

function draft(title, assignee = null, proposalKey = `-100/${title}/${assignee}`) {
  return {
    proposalKey,
    chatId: "-100",
    chatTitle: "Work",
    messageId: 1,
    messageLink: null,
    sentAt: "2026-11-01T00:00:00.000Z",
    author: "Andrey",
    quote: title,
    title,
    summary: title,
    assignee,
    dueDate: null,
  };
}

function fakeActivities() {
  const calls = { scans: [], sent: [], created: [] };
  let nextTelegramMessageId = 100;
  return {
    calls,
    drafts: [],
    scanError: null,
    sendError: null,
    createError: null,
    async scanChatsForTasks(input) {
      calls.scans.push(structuredClone(input));
      if (this.scanError) throw this.scanError;
      const drafts = this.drafts;
      this.drafts = [];
      return { cursor: { ...input.cursor, updatedAfter: `scan-${calls.scans.length}` }, drafts };
    },
    async sendTaskProposalCard(proposal) {
      if (this.sendError) throw this.sendError;
      assert.equal(proposal.recipientTelegramUserId, undefined);
      calls.sent.push(proposal.title);
      nextTelegramMessageId += 1;
      return nextTelegramMessageId;
    },
    async createPlanIssue(proposal) {
      if (this.createError) throw this.createError;
      calls.created.push(proposal.proposalKey);
      return { identifier: "TASK-9", url: "https://plan.example.test/7/issue/TASK-9" };
    },
  };
}

function secretary(activities, state = initialTaskSecretaryState(START)) {
  const warnings = [];
  const agent = new TaskSecretary(state, activities, event => warnings.push(event), () => START);
  return { agent, warnings };
}

test("cards are sent without touching It's a Plan until Approve", async () => {
  const activities = fakeActivities();
  const { agent } = secretary(activities);
  activities.drafts = [draft("Подготовить разбор"), draft("Обновить сайт")];
  await agent.scan();
  assert.deepEqual(activities.calls.sent, ["Подготовить разбор", "Обновить сайт"]);
  assert.deepEqual(activities.calls.created, []);
  assert.equal(agent.state.pending.length, 2);

  const [first] = agent.state.pending;
  const result = await agent.decide({ ...REVIEWER, telegramMessageId: first.telegramMessageId, decision: "approve" });
  assert.equal(result.kind, "created");
  assert.deepEqual(activities.calls.created, [first.proposalKey]);
  const again = await agent.decide({ ...REVIEWER, telegramMessageId: first.telegramMessageId, decision: "approve" });
  assert.equal(again.kind, "missing");
  assert.equal(activities.calls.created.length, 1);
  assert.equal(agent.state.pending.length, 1);
});

test("a failed Approve keeps the proposal so the reviewer can press again", async () => {
  const activities = fakeActivities();
  const { agent, warnings } = secretary(activities);
  activities.drafts = [draft("Подготовить разбор")];
  await agent.scan();
  const [pending] = agent.state.pending;
  activities.createError = new Error("Plan is down");
  const failed = await agent.decide({ ...REVIEWER, telegramMessageId: pending.telegramMessageId, decision: "approve" });
  assert.equal(failed.kind, "failed");
  assert.deepEqual(warnings, ["task_secretary_plan_issue_failed"]);
  assert.equal(agent.state.pending.length, 1);
  activities.createError = null;
  const created = await agent.decide({ ...REVIEWER, telegramMessageId: pending.telegramMessageId, decision: "approve" });
  assert.equal(created.kind, "created");
});

test("Reject writes nothing to It's a Plan and the rejected title does not stop a later task", async () => {
  const activities = fakeActivities();
  const { agent } = secretary(activities);
  activities.drafts = [draft("Подготовить разбор")];
  await agent.scan();
  const [pending] = agent.state.pending;
  const result = await agent.decide({ ...REVIEWER, telegramMessageId: pending.telegramMessageId, decision: "reject" });
  assert.equal(result.kind, "rejected");
  assert.deepEqual(activities.calls.created, []);
  assert.equal(agent.state.pending.length, 0);

  assert.deepEqual(Object.keys(agent.state).sort(), ["cursor", "journal", "pending", "summarySentAt", "team", "unsent"]);

  activities.drafts = [draft("Подготовить разбор")];
  await agent.scan();
  assert.deepEqual(activities.calls.scans.at(-1).knownTasks, []);
  assert.deepEqual(activities.calls.sent, ["Подготовить разбор", "Подготовить разбор"]);
});

test("a failed card delivery keeps the task and the agent goes on scanning", async () => {
  const activities = fakeActivities();
  const { agent, warnings } = secretary(activities);
  activities.drafts = [draft("Подготовить разбор")];
  activities.sendError = new Error("Telegram is down");
  await agent.scan();
  assert.equal(agent.state.cursor.updatedAfter, "scan-1");
  assert.deepEqual(agent.state.unsent.map(task => task.title), ["Подготовить разбор"]);
  assert.deepEqual(warnings, ["task_secretary_card_delivery_failed"]);

  await agent.scan();
  assert.equal(agent.state.unsent.length, 1);
  assert.deepEqual(activities.calls.scans.at(-1).knownTasks, [
    { title: "Подготовить разбор", assignee: null, dueDate: null, summary: "Подготовить разбор" },
  ]);

  activities.sendError = null;
  await agent.scan();
  assert.deepEqual(agent.state.unsent, []);
  assert.deepEqual(agent.state.pending.map(task => task.title), ["Подготовить разбор"]);
});

test("undecided cards go to the scan in full, and only an exact repeat within one scan is dropped by code", async () => {
  const activities = fakeActivities();
  const { agent } = secretary(activities);
  activities.drafts = [draft("Сделать воронку", "Аня")];
  await agent.scan();
  activities.drafts = [
    draft("Сделать воронку", "Юра"),
    draft("Сделать воронку", "Аня"),
    draft("сделать воронку!", "@аня", "-100/2/1"),
  ];
  await agent.scan();
  assert.deepEqual(activities.calls.scans.at(-1).knownTasks, [
    { title: "Сделать воронку", assignee: "Аня", dueDate: null, summary: "Сделать воронку" },
  ]);
  assert.deepEqual(
    agent.state.pending.map(task => `${task.title} / ${task.assignee}`),
    ["Сделать воронку / Аня", "Сделать воронку / Юра", "Сделать воронку / Аня"],
  );
});

test("a failed scan keeps the cursor and the pending proposals", async () => {
  const activities = fakeActivities();
  const { agent, warnings } = secretary(activities);
  activities.drafts = [draft("Подготовить разбор")];
  await agent.scan();
  activities.scanError = new Error("QBrain is down");
  await agent.scan();
  assert.equal(agent.state.cursor.updatedAfter, "scan-1");
  assert.equal(agent.state.pending.length, 1);
  assert.deepEqual(warnings, ["task_secretary_scan_failed"]);
});

test("the state carried into the next run keeps the cursor, pending and unsent tasks", async () => {
  const activities = fakeActivities();
  const { agent } = secretary(activities);
  activities.drafts = [draft("Подготовить разбор"), draft("Обновить сайт")];
  await agent.scan();
  const [rejected, approved] = agent.state.pending;
  await agent.decide({ ...REVIEWER, telegramMessageId: rejected.telegramMessageId, decision: "reject" });
  activities.sendError = new Error("Telegram is down");
  activities.drafts = [draft("Позвонить юристу")];
  await agent.scan();

  const carried = JSON.parse(JSON.stringify(agent.state));
  const next = secretary(activities, carried).agent;
  activities.sendError = null;
  await next.scan();
  assert.equal(activities.calls.scans.at(-1).cursor.updatedAfter, "scan-2");
  assert.deepEqual(
    activities.calls.scans.at(-1).knownTasks.map(task => task.title),
    ["Обновить сайт", "Позвонить юристу"],
  );
  assert.deepEqual(activities.calls.sent, ["Подготовить разбор", "Обновить сайт", "Позвонить юристу"]);
  const result = await next.decide({ ...REVIEWER, telegramMessageId: approved.telegramMessageId, decision: "approve" });
  assert.equal(result.kind, "created");
});

const chatDay = (messages) => `# Telegram: Work / 2026-11-01

## Chat Metadata

- Chat id: \`-1001\`
- Chat title: Work
- Chat type: supergroup
- Chat date: \`2026-11-01\`

## Message Timeline
${messages
  .map(
    ([id, time, text]) => `
### ${time}Z - Andrey

- Message id: \`${id}\`
- Update kind: \`message\`

> ${text}
`,
  )
  .join("")}`;

test("a scan proposes only messages it has not seen, even when the chat-day page changes", async () => {
  let page = chatDay([[10, "10:00:00", "Лиза, подготовь разбор"]]);
  const extracted = [];
  const activities = createTaskSecretaryActivities({
    qbrain: {
      async listChatDaysUpdatedAfter() {
        return [{ sourceId: "tg-work", slug: "chats/work/2026-11-01", updatedAt: "2026-11-01T12:00:00Z" }];
      },
      async readChatDay() {
        return page;
      },
    },
    extractor: {
      async extract(day, fresh) {
        extracted.push(fresh.map(message => message.messageId));
        return [];
      },
    },
    plan: { async listOpenTasks() { return []; } },
    telegram: {},
    reviewerTelegramUserId: 1,
    timeZone: "UTC",
  });
  const first = await activities.scanChatsForTasks({
    cursor: { startedAt: "2026-11-01T09:00:00.000Z", updatedAfter: "2026-11-01T09:00:00.000Z", updatedAfterSlug: "", lastMessageIdByChat: {}, waitingMediaByChat: {} },
    knownTasks: [], team: [], pastDecisions: [],
  });
  assert.deepEqual(first.cursor.lastMessageIdByChat, { "-1001": 10 });
  await activities.scanChatsForTasks({ cursor: first.cursor, knownTasks: [], team: [], pastDecisions: [] });
  page = chatDay([
    [10, "10:00:00", "Лиза, подготовь разбор"],
    [11, "11:00:00", "Юра, обнови сайт"],
  ]);
  const third = await activities.scanChatsForTasks({ cursor: first.cursor, knownTasks: [], team: [], pastDecisions: [] });
  assert.deepEqual(extracted, [[10], [11]]);
  assert.deepEqual(third.cursor.lastMessageIdByChat, { "-1001": 11 });
});

test("the model sees board cards, undecided cards and earlier drafts of the scan, and code does not drop same-titled tasks", async () => {
  const board = { title: "Сделать воронку", assignee: "Аня", dueDate: "2026-11-06", summary: "Воронка для запуска." };
  const undecided = { title: "Обновить сайт", assignee: "Юра", dueDate: null, summary: "Обновить сайт." };
  const seen = [];
  const activities = createTaskSecretaryActivities({
    qbrain: {
      async listChatDaysUpdatedAfter() {
        return [
          { sourceId: "tg-a", slug: "chats/a/2026-11-01", updatedAt: "2026-11-01T12:00:00Z" },
          { sourceId: "tg-b", slug: "chats/b/2026-11-01", updatedAt: "2026-11-01T12:00:01Z" },
        ];
      },
      async readChatDay(page) {
        return chatDay([[seen.length + 10, "10:00:00", "Юра, сделай воронку"]]).replace("-1001", page.sourceId === "tg-a" ? "-1001" : "-1002");
      },
    },
    extractor: {
      async extract(day, fresh, knownTasks) {
        seen.push(structuredClone(knownTasks));
        return [{ ...draft("Сделать воронку", "Юра"), chatId: day.chatId }];
      },
    },
    plan: { async listOpenTasks() { return [board]; } },
    telegram: {},
    reviewerTelegramUserId: 1,
    timeZone: "UTC",
  });
  const result = await activities.scanChatsForTasks({
    cursor: { startedAt: "2026-11-01T09:00:00.000Z", updatedAfter: "2026-11-01T09:00:00.000Z", updatedAfterSlug: "", lastMessageIdByChat: {}, waitingMediaByChat: {} },
    knownTasks: [undecided], team: [], pastDecisions: [],
  });
  assert.deepEqual(seen[0], [board, undecided]);
  assert.deepEqual(seen[1], [
    board,
    undecided,
    { title: "Сделать воронку", assignee: "Юра", dueDate: null, summary: "Сделать воронку" },
  ]);
  assert.equal(result.drafts.length, 2);
});

test("a new workflow starts from now, and a chat seen later still gets every message sent since the start", async () => {
  const state = initialTaskSecretaryState(Date.parse("2026-11-01T10:30:00.000Z"));
  assert.equal(state.cursor.startedAt, "2026-11-01T10:30:00.000Z");
  assert.equal(state.cursor.updatedAfter, "2026-11-01T10:30:00.000Z");
  let pages = [{ sourceId: "tg-a", slug: "chats/a/2026-11-01", updatedAt: "2026-11-01T12:00:00Z" }];
  const listed = [];
  const extracted = [];
  const activities = createTaskSecretaryActivities({
    qbrain: {
      async listChatDaysUpdatedAfter(cursor) {
        listed.push(cursor.updatedAfter);
        return pages;
      },
      async readChatDay(page) {
        return page.sourceId === "tg-a"
          ? chatDay([[10, "10:00:00", "старое: Лиза, подготовь разбор"], [11, "11:00:00", "Юра, обнови сайт"]])
          : chatDay([[20, "11:30:00", "Аня, сделай воронку"]]).replace("-1001", "-1002");
      },
    },
    extractor: {
      async extract(day, fresh) {
        extracted.push(fresh.map(message => message.messageId));
        return [];
      },
    },
    plan: { async listOpenTasks() { return []; } },
    telegram: {},
    reviewerTelegramUserId: 1,
    timeZone: "UTC",
  });
  const first = await activities.scanChatsForTasks({ cursor: state.cursor, knownTasks: [], team: [], pastDecisions: [] });
  pages = [{ sourceId: "tg-b", slug: "chats/b/2026-11-01", updatedAt: "2026-11-01T12:05:00Z" }];
  await activities.scanChatsForTasks({ cursor: first.cursor, knownTasks: [], team: [], pastDecisions: [] });
  assert.deepEqual(listed, ["2026-11-01T10:30:00.000Z", "2026-11-01T12:00:00Z"]);
  assert.deepEqual(extracted, [[11], [20]]);
});

const mediaPage = (messages) => `# Telegram: Work / 2026-11-03

## Chat Metadata

- Chat id: \`-1001\`
- Chat title: Work
- Chat type: supergroup
- Chat date: \`2026-11-03\`

## Message Timeline
${messages.join("")}
## Source Debug Metadata

- Projection type: \`telegram-chat-day\`
`;

const voice = (id, transcript) => `
### 10:00:00Z - Andrey

- Message id: \`${id}\`
- Body kind: \`none\`
- Attachment metadata count: 1

> [no text body]
${transcript ? `\nVoice transcript (voice, 12s):\n\n> ${transcript}\n` : ""}`;

const photo = (id, caption, analysis) => `
### 10:30:00Z - Andrey

- Message id: \`${id}\`
- Body kind: \`caption\`
- Attachment metadata count: 1

> ${caption}
${analysis ? `\nImage analysis (photo):\n\n> ${analysis}\n` : ""}`;

const text = (id, time, body) => `
### ${time}Z - Лиза

- Message id: \`${id}\`
- Update kind: \`message\`

> ${body}
`;

test("a voice transcript or picture analysis that arrives after the first scan still reaches the model", async () => {
  let page = mediaPage([voice(10), photo(11, "Посмотри макет"), text(12, "11:00:00", "Спасибо")]);
  const seen = [];
  const activities = createTaskSecretaryActivities({
    qbrain: {
      async listChatDaysUpdatedAfter() {
        return [{ sourceId: "tg-work", slug: "chats/work/2026-11-03", updatedAt: "2026-11-03T12:00:00Z" }];
      },
      async readChatDay() {
        return page;
      },
    },
    extractor: {
      async extract(day, fresh) {
        seen.push(fresh.map(message => `${message.messageId}:${message.text}|${message.attachments}`));
        return [];
      },
    },
    plan: { async listOpenTasks() { return []; } },
    telegram: {},
    reviewerTelegramUserId: 1,
    timeZone: "UTC",
  });
  const startedAt = "2026-11-03T09:00:00.000Z";
  const first = await activities.scanChatsForTasks({
    cursor: { startedAt, updatedAfter: startedAt, updatedAfterSlug: "", lastMessageIdByChat: {}, waitingMediaByChat: {} },
    knownTasks: [], team: [], pastDecisions: [],
  });
  assert.deepEqual(seen, [["11:Посмотри макет|", "12:Спасибо|"]]);
  assert.deepEqual(first.cursor.lastMessageIdByChat, { "-1001": 12 });
  assert.deepEqual(
    first.cursor.waitingMediaByChat["-1001"].map(media => media.messageId),
    [10, 11],
  );

  page = mediaPage([
    voice(10, "Лиза, подготовь разбор к пятнице"),
    photo(11, "Посмотри макет", "Макет лендинга с ошибкой в цене"),
    text(12, "11:00:00", "Спасибо"),
    text(13, "11:30:00", "Юра, обнови сайт"),
  ]);
  const second = await activities.scanChatsForTasks({ cursor: first.cursor, knownTasks: [], team: [], pastDecisions: [] });
  assert.deepEqual(seen[1], [
    "10:|Voice transcript (voice, 12s):\nЛиза, подготовь разбор к пятнице",
    "11:Посмотри макет|Image analysis (photo):\nМакет лендинга с ошибкой в цене",
    "13:Юра, обнови сайт|",
  ]);
  assert.deepEqual(second.cursor.waitingMediaByChat, {});
  assert.deepEqual(second.cursor.lastMessageIdByChat, { "-1001": 13 });
});

test("media that never gets a transcript or analysis stops waiting after a day", async () => {
  const activities = createTaskSecretaryActivities({
    qbrain: {
      async listChatDaysUpdatedAfter() {
        return [{ sourceId: "tg-other", slug: "chats/other/2026-11-03", updatedAt: "2026-11-03T12:00:00Z" }];
      },
      async readChatDay() {
        return mediaPage([]).replace("-1001", "-1002");
      },
    },
    extractor: {},
    plan: { async listOpenTasks() { return []; } },
    telegram: {},
    reviewerTelegramUserId: 1,
    timeZone: "UTC",
  });
  const cursor = {
    startedAt: "2026-11-01T09:00:00.000Z",
    updatedAfter: "2026-11-01T09:00:00.000Z",
    updatedAfterSlug: "",
    lastMessageIdByChat: { "-1001": 12 },
    waitingMediaByChat: {
      "-1001": [
        { messageId: 10, sentAt: new Date(Date.now() - 25 * 60 * 60 * 1_000).toISOString() },
        { messageId: 11, sentAt: new Date(Date.now() - 60 * 60 * 1_000).toISOString() },
      ],
    },
  };
  const result = await activities.scanChatsForTasks({ cursor, knownTasks: [], team: [], pastDecisions: [] });
  assert.deepEqual(result.cursor.waitingMediaByChat["-1001"].map(media => media.messageId), [11]);
});

test("a transcript that is ready more than a day later is still read before the wait is dropped", async () => {
  const sent = new Date(Date.now() - 25 * 60 * 60 * 1_000);
  const date = sent.toISOString().slice(0, 10);
  const time = sent.toISOString().slice(11, 19);
  const page = mediaPage([
    voice(10, "Лиза, подготовь разбор к пятнице").replace("10:00:00", time),
  ]).replaceAll("2026-11-03", date);
  const seen = [];
  const activities = createTaskSecretaryActivities({
    qbrain: {
      async listChatDaysUpdatedAfter() {
        return [{ sourceId: "tg-work", slug: `chats/work/${date}`, updatedAt: new Date().toISOString() }];
      },
      async readChatDay() {
        return page;
      },
    },
    extractor: {
      async extract(day, fresh) {
        seen.push(fresh.map(message => message.messageId));
        return [];
      },
    },
    plan: { async listOpenTasks() { return []; } },
    telegram: {},
    reviewerTelegramUserId: 1,
    timeZone: "UTC",
  });
  const result = await activities.scanChatsForTasks({
    cursor: {
      startedAt: "2026-11-01T09:00:00.000Z",
      updatedAfter: "2026-11-01T09:00:00.000Z",
      updatedAfterSlug: "",
      lastMessageIdByChat: { "-1001": 11 },
      waitingMediaByChat: { "-1001": [{ messageId: 10, sentAt: sent.toISOString() }] },
    },
    knownTasks: [], team: [], pastDecisions: [],
  });
  assert.deepEqual(seen, [[10]]);
  assert.deepEqual(result.cursor.waitingMediaByChat, {});
});
