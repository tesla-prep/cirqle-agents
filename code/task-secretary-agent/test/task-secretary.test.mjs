import assert from "node:assert/strict";
import test from "node:test";

import { REJECTED_TASK_MEMORY_MS } from "../dist/task-proposals.js";
import { TaskSecretary, initialTaskSecretaryState } from "../dist/task-secretary.js";
import { createTaskSecretaryActivities } from "../dist/temporal/activities.js";

const START = Date.parse("2026-11-01T00:00:00.000Z");

function draft(title, proposalKey = `-100/${title.length}/1`) {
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
    assignee: null,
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

function secretary(activities, clock = { now: START }, state = initialTaskSecretaryState(START)) {
  const warnings = [];
  const agent = new TaskSecretary(state, activities, () => clock.now, event => warnings.push(event));
  return { agent, warnings, clock };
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
  const result = await agent.decide({ telegramMessageId: first.telegramMessageId, decision: "approve" });
  assert.equal(result.kind, "created");
  assert.deepEqual(activities.calls.created, [first.proposalKey]);
  const again = await agent.decide({ telegramMessageId: first.telegramMessageId, decision: "approve" });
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
  const failed = await agent.decide({ telegramMessageId: pending.telegramMessageId, decision: "approve" });
  assert.equal(failed.kind, "failed");
  assert.deepEqual(warnings, ["task_secretary_plan_issue_failed"]);
  assert.equal(agent.state.pending.length, 1);
  activities.createError = null;
  const created = await agent.decide({ telegramMessageId: pending.telegramMessageId, decision: "approve" });
  assert.equal(created.kind, "created");
});

test("Reject writes nothing and is remembered for exactly 14 days", async () => {
  const activities = fakeActivities();
  const { agent, clock } = secretary(activities);
  activities.drafts = [draft("Подготовить разбор")];
  await agent.scan();
  const [pending] = agent.state.pending;
  const result = await agent.decide({ telegramMessageId: pending.telegramMessageId, decision: "reject" });
  assert.equal(result.kind, "rejected");
  assert.deepEqual(activities.calls.created, []);
  assert.equal(agent.state.pending.length, 0);

  clock.now = START + REJECTED_TASK_MEMORY_MS;
  activities.drafts = [draft("подготовить  разбор!")];
  await agent.scan();
  assert.deepEqual(activities.calls.scans.at(-1).knownTaskTitles, ["подготовить разбор"]);
  assert.deepEqual(activities.calls.sent, ["Подготовить разбор"]);

  clock.now = START + REJECTED_TASK_MEMORY_MS + 1;
  activities.drafts = [draft("Подготовить разбор")];
  await agent.scan();
  assert.deepEqual(agent.state.rejected, []);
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

  activities.drafts = [draft("Подготовить разбор")];
  await agent.scan();
  assert.equal(agent.state.unsent.length, 1);

  activities.sendError = null;
  await agent.scan();
  assert.deepEqual(agent.state.unsent, []);
  assert.deepEqual(agent.state.pending.map(task => task.title), ["Подготовить разбор"]);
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

test("the state carried into the next run keeps the cursor, pending, unsent and rejected tasks", async () => {
  const activities = fakeActivities();
  const { agent } = secretary(activities);
  activities.drafts = [draft("Подготовить разбор"), draft("Обновить сайт")];
  await agent.scan();
  const [rejected, approved] = agent.state.pending;
  await agent.decide({ telegramMessageId: rejected.telegramMessageId, decision: "reject" });
  activities.sendError = new Error("Telegram is down");
  activities.drafts = [draft("Позвонить юристу")];
  await agent.scan();

  const carried = JSON.parse(JSON.stringify(agent.state));
  const next = secretary(activities, { now: START }, carried).agent;
  activities.sendError = null;
  activities.drafts = [draft("Подготовить разбор")];
  await next.scan();
  assert.equal(activities.calls.scans.at(-1).cursor.updatedAfter, "scan-2");
  assert.deepEqual(activities.calls.sent, ["Подготовить разбор", "Обновить сайт", "Позвонить юристу"]);
  const result = await next.decide({ telegramMessageId: approved.telegramMessageId, decision: "approve" });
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
    plan: { async listOpenIssueTitles() { return []; } },
    telegram: {},
    reviewerTelegramUserId: 1,
    timeZone: "UTC",
  });
  const first = await activities.scanChatsForTasks({
    cursor: { updatedAfter: "2026-11-01T09:00:00.000Z", updatedAfterSlug: "", lastMessageIdByChat: {} },
    knownTaskTitles: [],
  });
  assert.deepEqual(first.cursor.lastMessageIdByChat, { "-1001": 10 });
  await activities.scanChatsForTasks({ cursor: first.cursor, knownTaskTitles: [] });
  page = chatDay([
    [10, "10:00:00", "Лиза, подготовь разбор"],
    [11, "11:00:00", "Юра, обнови сайт"],
  ]);
  const third = await activities.scanChatsForTasks({ cursor: first.cursor, knownTaskTitles: [] });
  assert.deepEqual(extracted, [[10], [11]]);
  assert.deepEqual(third.cursor.lastMessageIdByChat, { "-1001": 11 });
});
